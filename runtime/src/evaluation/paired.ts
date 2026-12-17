import { needsReview, reviewVersion } from './evidence-review.js';
import { createHash } from 'node:crypto';
import { compare, parseDataset, summarize, type LiveCase } from './live.js';

type Row = Record<string, unknown>;
type Run = { model: {model_name:string}; review_version:string; dataset_sha256:string;
  complete:boolean; rows:Row[]; expected_turns:number };
type Expected = LiveCase['expected'][number];

const checks = {
  verdict: 'expected_verdict_pass', required_sources: 'source_coverage_pass', location: 'correct_location',
  required_terms: 'required_terms_pass', forbidden_terms: 'forbidden_terms_pass', required_log_lines: 'log_line_coverage_pass',
  required_platforms: 'platform_coverage_pass', required_platform_sources: 'platform_source_coverage_pass',
  required_platform_lines: 'platform_line_coverage_pass', clarification_terms: 'appropriate_clarification',
} satisfies Record<keyof Expected, string>;

function evaluate(row:Row, expected:Expected, version:string) {
  const missing:string[] = [];
  const failed:string[] = [];
  if (row.status !== 'completed') failed.push('execution');
  for (const key of Object.keys(expected) as (keyof Expected)[]) {
    if (key === 'clarification_terms' && !expected[key]?.length) continue;
    const field = checks[key];
    if (!field || typeof row[field] !== 'boolean') missing.push(key);
    else if (!row[field]) failed.push(field);
  }
  const acceptable = Array.isArray(expected.verdict) ? expected.verdict : [expected.verdict];
  const expectedPass = typeof row.verdict === 'string' && acceptable.includes(row.verdict);
  if (expected.verdict && row.expected_verdict_pass !== undefined && row.expected_verdict_pass !== expectedPass) {
    throw new Error('Inconsistent verdict score for ' + row.case_id);
  }
  const located = row.verdict === 'located';
  const positive = located || row.verdict === 'probable';
  const review = row.evidence_review as {status?:string; result?:string} | undefined;
  // Pre-v5 reports explicitly skipped abstentions, including cited ones.
  const limited = row.verdict === 'insufficient_evidence' &&
    (version === reviewVersion ? needsReview(row.verdict, String(row.response ?? '')) :
      !!review && review.status !== 'not_applicable');
  const reviewed = (positive || limited) && review?.status === 'assessed' && row.review_complete === true
    && ['supported','insufficient','contradicted'].includes(review.result ?? '')
    && row.unsupported_conclusion === (review.result !== 'supported');
  const unsupported = reviewed && row.unsupported_conclusion === true;
  const hardPass = !failed.length && !missing.length && !!row.verdict;
  if (!row.verdict) missing.push('verdict');
  if ((positive || limited) && !reviewed) missing.push('review');
  if (unsupported) failed.push('unsupported_conclusion');
  return {
    hardPass, pass:hardPass && !missing.length && !failed.length,
    located, positive, limited, reviewed, unsupported, missing, failed,
    // Only cases explicitly labelled as unresolvable count towards this risk.
    shouldAbstain: acceptable.length === 1 && acceptable[0] === 'insufficient_evidence',
  };
}

function metrics(rows:Row[], expected:Expected[], version:string) {
  const scores = rows.map((row,i) => evaluate(row,expected[i]!,version));
  const duration = rows.flatMap(row => typeof row.elapsed_ms === 'number' ? [row.elapsed_ms] : []).sort((a,b)=>a-b);
  const quantile = (p:number) => duration.length === rows.length ? duration[Math.ceil(duration.length*p)-1]! : null;
  const cost = summarize(rows).cost as Record<string,{total:number|null}>;
  const input = cost.input_tokens!.total;
  const output = cost.output_tokens!.total;
  const count = (f:(score:ReturnType<typeof evaluate>)=>boolean) => scores.filter(f).length;
  const coverage = (field:'required_sources'|'required_log_lines'|'required_platform_lines') => {
    const required = rows.filter((_,i)=>expected[i]![field]?.length);
    return {required:required.length,passed:required.filter(row=>row.status==='completed' && row[checks[field]]===true).length};
  };
  const passed = count(s=>s.pass);
  return {
    turns:rows.length, passed, hard_passed:count(s=>s.hardPass), verdict_passed:rows.filter(r=>r.expected_verdict_pass === true).length,
    source_citations:coverage('required_sources'),log_citations:coverage('required_log_lines'),
    platform_line_citations:coverage('required_platform_lines'), tool_attempts:cost.attempted!.total,
    trace_turns: rows.every(row=>Array.isArray(row.steps)) ? rows.filter(row=>
      (row.steps as Row[]).some(step=>step?.tool==='trace_code_path' && step.status==='completed')).length : null,
    abstention_cases:count(s=>s.shouldAbstain), located_without_basis:count(s=>s.shouldAbstain && s.located),
    positive:count(s=>s.positive), reviewed:count(s=>s.positive && s.reviewed), unsupported:count(s=>s.positive && s.unsupported),
    limited:count(s=>s.limited), limited_reviewed:count(s=>s.limited && s.reviewed),
    limited_unsupported:count(s=>s.limited && s.unsupported),
    missing:count(s=>!!s.missing.length), median_ms:duration.length === rows.length
      ? (duration[Math.floor((duration.length-1)/2)]! + duration[Math.floor(duration.length/2)]!)/2 : null,
    p90_ms:quantile(.9), input_tokens:input, output_tokens:output, model_requests:cost.model_requests!.total,
    tokens_per_pass: passed && input != null && output != null ? Math.round((input+output)/passed) : null,
    review_calls:cost.review_calls!.total, review_input_tokens:cost.review_input_tokens!.total,
    review_output_tokens:cost.review_output_tokens!.total, review_elapsed_ms:cost.review_elapsed_ms!.total,
  };
}

export function pairedSummary(raw:string, legacy:Run, candidate:Run) {
  const hash = createHash('sha256').update(raw).digest('hex');
  const cases = parseDataset(raw);
  const turns = cases.flatMap(item=>item.expected.map((expected, i)=>({
    case_id:item.id+':'+i, prompt:item.prompts[i], expected,
  })));
  for (const run of [legacy,candidate]) {
    if (!run.complete || run.dataset_sha256 !== hash || run.expected_turns !== turns.length ||
        !run.model?.model_name || !run.review_version || run.rows.length !== turns.length ||
        turns.some(({case_id,prompt},i)=>run.rows[i]?.case_id !== case_id || run.rows[i]?.input !== prompt)) {
      throw new Error('Incomplete or mismatched benchmark artifact');
    }
  }
  const comparison = compare({...candidate,summary:summarize(candidate.rows)}, {...legacy,summary:summarize(legacy.rows)});
  const pairs = turns.map(({case_id,expected},i) => {
    const left = evaluate(legacy.rows[i]!,expected,legacy.review_version);
    const right = evaluate(candidate.rows[i]!,expected,candidate.review_version);
    const change = left.pass === right.pass ? (right.pass ? 'both_pass' : 'both_fail') : right.pass ? 'improved' : 'regressed';
    return {case_id,change,legacy:left,candidate:right};
  });
  const expected = turns.map(turn=>turn.expected);
  return {
    model:candidate.model.model_name, dataset_sha256:hash, review_version:candidate.review_version, cases:cases.length,
    legacy:metrics(legacy.rows,expected,legacy.review_version),candidate:metrics(candidate.rows,expected,candidate.review_version),
    improved:pairs.filter(pair=>pair.change==='improved').length,
    regressed:pairs.filter(pair=>pair.change==='regressed').length,
    pairs, comparison,
  };
}
