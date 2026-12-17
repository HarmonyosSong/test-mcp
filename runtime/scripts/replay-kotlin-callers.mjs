// Validate actual observed read pages and printed ranges against the Kotlin fixtures.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pairedSummary } from '../src/evaluation/paired.ts';
import { rebuildReads } from './rebuild-fixture-reads.mjs';

const raw = readFileSync(new URL('../src/evaluation/datasets/kotlin-callers.jsonl', import.meta.url), 'utf8');
const cases = raw.trim().split('\n').map(JSON.parse);
const paths = process.argv.slice(2);
assert(paths.length, 'Pass one or more live-eval artifact paths, with the baseline first');
const runs = paths.map(path => JSON.parse(readFileSync(path, 'utf8')));
const results = [];
for (const [index, run] of runs.entries()) {
  const { candidate: score } = pairedSummary(raw, runs[0], run);
  let delivered = 0;
  let printed = 0;
  let required = 0;
  const missed = [];
  for (const [i, row] of run.rows.entries()) {
    // Current live reports keep source identities in investigation and tool
    // arguments in event summaries. Content hashes must still match the replay.
    const normalized = {
      ...row,
      evidence: row.evidence ?? row.investigation?.evidence.filter(
        entry => entry.source === 'mcp:read_project_file'),
      steps: row.steps.map(step => ({ ...step,
        args: step.args ?? JSON.parse(step.arguments_summary),
      })),
    };
    assert(Array.isArray(normalized.evidence), 'Artifact lacks observed source identities');
    const { pages, refs } = rebuildReads(cases[i], normalized, {allowFailed:true});
    assert.equal(row.steps.length, row.attempted);
    const ranges = [];
    for (const [, id, path, first, last] of row.response.matchAll(/(ev-[a-f0-9]{16})\s*（(?:`([^`]+)`\s*)?(?:第\s*)?(\d+)(?:[–-](\d+))?\s*行(?=[），：])/g)) {
      ranges.push({ id, path, first: Number(first), last: Number(last ?? first) });
    }
    for (const [, path, list, id] of row.response.matchAll(/([\w/]+\.(?:ets|kt)):(\d+(?:[-–]\d+)?(?:、:\d+)*)（\[\[(ev-[a-f0-9]{16})\]\]）/g)) {
      for (const part of list.split('、:')) {
        const [first, last = first] = part.split(/[-–]/).map(Number);
        ranges.push({ id, path, first, last });
      }
    }
    for (const { platform, path, line } of cases[i].expected[0].required_platform_lines) {
      required++;
      const contains = (id, first, last) => {
        const page = pages.get(id);
        if (!page || !refs.get(platform)?.has(id)) return false;
        const start = Number(page.location.split(':').at(-1));
        return page.location === path + ':' + start && start <= first && first <= line &&
          line <= last && last <= page.observation_context.delivered_end_line;
      };
      if ([...pages.keys()].some(id => contains(id, line, line))) delivered++;
      if (ranges.some(range => (!range.path || range.path === path) && contains(range.id, range.first, range.last))) printed++;
      else missed.push({ case_id: row.case_id, platform, path, line });
    }
  }
  results.push({ artifact: paths[index], model: run.model.model_name,
    passed: score.passed, turns: score.turns,
    toolCalls: score.tool_attempts, tokens: [score.input_tokens, score.output_tokens],
    reviewTokens: [score.review_input_tokens, score.review_output_tokens],
    delivered, printed, required, missed });
}
console.log(JSON.stringify(results, null, 2));
