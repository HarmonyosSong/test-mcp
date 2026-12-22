/**
 * 离线回放 trace-entry-card-expanded-2026-12-21 的 60 份答案：
 * 使用冻结 raw 轨迹重建 ObservationRegistry，调用修改后的 validateFinalAnswer；
 * 不调用模型、不修改原始运行。
 */
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateFinalAnswer, parseVerdictMarker } from '../../../runtime/src/diagnosis/final-answer-validator.js';
import { ObservationRegistry } from '../../../runtime/src/diagnosis/observations.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const EXPANDED = resolve(HERE, '../trace-entry-card-expanded-2026-12-21/raw');
const OUTPUT = resolve(HERE, 'replay-results.json');
const TASKS = ['arkts-portrait-chain', 'java-localcache-write', 'swift-setmode-callers'];
const ARMS = ['control', 'hint'];
// 来自 trace-entry-card-expanded-2026-12-21/reviews-v6.json 的证据覆盖失败样例
const EXPECTED_REJECTIONS = [
  'control/swift-setmode-callers/r6',
  'control/swift-setmode-callers/r8',
  'hint/java-localcache-write/r3',
  'hint/java-localcache-write/r10',
];
const PLATFORM: Record<string, string> = { arkts: 'harmony', java: 'android', swift: 'ios' };

type RawRun = {
  arm: string;
  task_id: string;
  repeat: number;
  language: string;
  original_prompt: string;
  text: string;
  evidence_state: unknown;
  source_bindings?: {
    source_repositories?: Array<{ repository_id: string; resolved_commit: string }>;
  };
};

async function main() {
const rows: Array<Record<string, unknown>> = [];
for (const arm of ARMS) {
  for (const task of TASKS) {
    for (let repeat = 1; repeat <= 10; repeat += 1) {
      const path = join(EXPANDED, arm, `${task}__r${repeat}.json`);
      const run = JSON.parse(await readFile(path, 'utf8')) as RawRun;
      const registry = ObservationRegistry.restore(run.evidence_state);
      const repositories = (run.source_bindings?.source_repositories ?? [])
        .map(repo => ({ repository_id: repo.repository_id, resolved_commit: repo.resolved_commit }));
      const scope = { platform: PLATFORM[run.language], source_repositories: repositories };
      const check = validateFinalAnswer(run.text, registry, {
        question: run.original_prompt,
        scope,
      });
      const key = `${arm}/${task}/r${repeat}`;
      const expectedEvidenceFailure = EXPECTED_REJECTIONS.includes(key);
      rows.push({
        key,
        arm,
        task_id: task,
        repeat,
        verdict: parseVerdictMarker(run.text),
        expected_evidence_failure: expectedEvidenceFailure,
        validator_ok: check.ok,
        validator_feedback: check.ok ? null : check.feedback,
        matched_expectation: expectedEvidenceFailure === !check.ok,
      });
    }
  }
}
const actualRejections = rows.filter(row => row.validator_ok === false).map(row => row.key);
const result = {
  schema_version: 1,
  experiment_id: 'evidence-discipline-2026-12-21',
  source_experiment: 'trace-entry-card-expanded-2026-12-21',
  total: rows.length,
  expected_rejections: EXPECTED_REJECTIONS,
  actual_rejections: actualRejections,
  matched_expectation: rows.every(row => row.matched_expectation === true),
  rows,
};
await writeFile(OUTPUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
console.log(JSON.stringify({ total: result.total, actual_rejections: result.actual_rejections, matched_expectation: result.matched_expectation }));
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
