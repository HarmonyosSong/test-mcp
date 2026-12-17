import { citationIds, observationsIn } from '../../runtime/src/diagnosis/investigation.js';
import { platformReferences } from '../../runtime/src/diagnosis/source-binding.js';
import { ConversationRecordSchema } from '../../runtime/src/domain/schemas.js';
import { resolvePromptSourceContext, PromptVersionContextError } from '../../runtime/src/capabilities/prompt-version-context.js';
import { versionMismatch } from '../../runtime/src/capabilities/version-evidence.js';
import type { EvalCase } from './dataset.js';

type Outcome = { case_id?: string; completed?: boolean; report?: string; verdict?: string };

export function auditCitations(raw: unknown, cases: EvalCase[]) {
  const { case_id, conversation, outcome } = (raw ?? {}) as {
    case_id?: string; conversation?: unknown; outcome?: Outcome;
  };
  if (!outcome || !case_id || case_id !== outcome.case_id) return 'invalid';
  if (outcome.completed === false) return 'incomplete';
  const seed = cases.find(item => item.id === case_id);
  if (!seed) return 'unknown_case';
  const parsed = ConversationRecordSchema.safeParse(conversation);
  if (!parsed.success || outcome.completed !== true || typeof outcome.report !== 'string' || !outcome.report.trim()) return 'invalid';
  const record = parsed.data;
  const questions = record.messages.filter(message => message.role === 'user');
  if (questions.length !== 1 || questions[0].content.trim() !== seed.question.trim()) return 'changed_question';
  const answer = record.messages.find(message => message.role === 'assistant' && message.status === 'completed'
    && message.content === outcome.report && !message.tool_usage.compass_followup);
  if (!answer) return 'invalid';
  const entries = observationsIn(record.evidence_state);
  const available = new Set(entries.map(entry => entry.id));
  const cited = [...citationIds(outcome.report)].filter(id => !id.startsWith('ev-user-'));
  const positive = outcome.verdict === '已定位' || outcome.verdict === '可能定位';
  const platforms = seed.expected_scope?.platforms ?? [];
  const refs = platformReferences(entries, record);
  const observed = platforms.filter(platform => refs.has(platform));
  const missing = observed.filter(platform => !cited.some(id => refs.get(platform)?.has(id)));
  const expected = seed.expected_scope;
  // Select annotated cases independently of runtime recognition. Otherwise
  // a parser regression could simply remove a hard example from the audit.
  const pair = seed.gold.evidence_conflicts?.flatMap(conflict => {
    const sides = [conflict.observation_a,conflict.observation_b];
    const reported = sides.find(side => /报障|工单/.test(side) && !/日志/.test(side));
    const observed = sides.find(side => /日志/.test(side) && !/报障|工单/.test(side));
    const version = (text?:string) => {
      const values = text?.match(/\d+\.\d+\.\d+(?:\.\d+)?/g);
      return values?.length === 1 ? values[0] : undefined;
    };
    const a = version(reported), b = version(observed);
    return a && b && a !== b ? [{reported:a,observed:b}] : [];
  });
  // Keep the archived binding separate from the current parser's prediction.
  // No prior session fields or gold values enter the parser.
  let versionAudit;
  if (pair?.length === 1 && expected?.version && expected.platform && !platforms.length) {
    let prediction;
    try {
      prediction = resolvePromptSourceContext(seed.question, {
        platform:null, product_line:null, form_factor:null, version:null, build:null,
      });
    } catch (error) {
      if (!(error instanceof PromptVersionContextError)) throw error;
    }
    versionAudit = {
      parsed: prediction?.version === expected.version && prediction?.platform === expected.platform,
      archived: record.version === expected.version && record.platform === expected.platform,
      mismatch: versionMismatch(outcome.report.replace(/```[\s\S]*?```/g,''),pair[0]!),
    };
  }
  return {
    case_id, positive, versionAudit,
    no_citations: !cited.length,
    unknown_citation: cited.some(id => !available.has(id)),
    multi: platforms.length > 1,
    observed: observed.length,
    missing: missing.length,
    unverifiable: platforms.length - observed.length,
  };
}

export async function summarizeCitations(files: string[], cases: EvalCase[], read: (file: string) => Promise<unknown>) {
  const ids = new Set<string>();
  const versionCases = new Map<string,boolean>();
  const stats = {
    files: files.length, invalid: 0, incomplete: 0, unknown_case: 0, changed_question: 0,
    matched: 0, no_citations: 0, unknown_citation: 0, positive: 0, positive_without_citations: 0,
    multi: 0, observed_platforms: 0, missing_platform_citations: 0, unverifiable_platforms: 0,
    multi_with_missing_citations: 0, fully_attributable: 0,
    version_conflict_runs: 0, archived_scope_matches: 0, archived_version_mismatches: 0,
  };
  for (const file of files) {
    const result = auditCitations(await read(file), cases);
    if (typeof result === 'string') {
      stats[result]++;
      continue;
    }
    ids.add(result.case_id);
    stats.matched++;
    if (result.no_citations) stats.no_citations++;
    if (result.unknown_citation) stats.unknown_citation++;
    if (result.versionAudit) {
      versionCases.set(result.case_id,result.versionAudit.parsed);
      stats.version_conflict_runs++;
      if (result.versionAudit.archived) stats.archived_scope_matches++;
      if (result.versionAudit.mismatch) stats.archived_version_mismatches++;
    }
    if (result.positive) {
      stats.positive++;
      if (result.no_citations) stats.positive_without_citations++;
    }
    if (result.multi) {
      stats.multi++;
      stats.observed_platforms += result.observed;
      stats.missing_platform_citations += result.missing;
      stats.unverifiable_platforms += result.unverifiable;
      if (!result.unverifiable) stats.fully_attributable++;
      if (result.missing) stats.multi_with_missing_citations++;
    }
  }
  return { ...stats, distinct_cases: ids.size, version_conflict_cases: versionCases.size,
    parsed_scope_matches: [...versionCases.values()].filter(Boolean).length };
}
