import assert from 'node:assert/strict';
import test from 'node:test';

import { aggregateReport } from '../src/eval-lab/report.js';

/** 报告聚合（Task 3）：口径与 eval/README「指标口径」一致。 */

function row(caseId: string, metadata: Record<string, unknown>) {
  return { vars: { case_id: caseId }, response: { metadata } };
}

const SUCCESS_META = {
  run_completed: true,
  rule_passed: true,
  judge_status: 'ok',
  success: true,
  unsupported_claims: [],
  verdict: '已定位',
  scope_mismatch: false,
  tokens: { input: 100, output: 50, cache_read: 80 },
  elapsed_ms: 1000,
};

test('聚合：成功率/幻觉率/verdict 分布/scope_mismatch/每题聚合', () => {
  const report = {
    results: {
      results: [
        row('case-a', SUCCESS_META),
        row('case-a', { ...SUCCESS_META, success: false, verdict: '可能定位', elapsed_ms: 3000 }),
        row('case-a', { ...SUCCESS_META, unsupported_claims: ['编造的 commit'], verdict: '已定位' }),
        row('case-b', { ...SUCCESS_META, judge_status: 'skipped', success: false, rule_passed: false, run_completed: false, verdict: null }),
        row('case-b', { ...SUCCESS_META, scope_mismatch: true, verdict: '证据不足' }),
      ],
    },
  };
  const aggregate = aggregateReport(report);
  assert.ok(aggregate);
  assert.equal(aggregate!.total_cases, 2);
  assert.equal(aggregate!.total_runs, 5);
  // 成功率：3/5（case-a 第二遍 success=false、case-b 第一遍未完成）
  assert.equal(aggregate!.success_rate, 0.6);
  // 幻觉率：仅 judge_status==='ok' 进分母（4 遍），1 遍有 unsupported_claims
  assert.equal(aggregate!.hallucination_rate, 0.25);
  assert.deepEqual(aggregate!.verdict_dist, { 已定位: 2, 可能定位: 1, 证据不足: 1 });
  assert.equal(aggregate!.scope_mismatch, 1);

  const caseA = aggregate!.cases.find((item) => item.case_id === 'case-a')!;
  assert.equal(caseA.runs, 3);
  assert.equal(caseA.success, 2);
  assert.equal(caseA.hallucination, 1);
  assert.equal(caseA.avg_elapsed_ms, 1667);
  assert.equal(caseA.avg_tokens, 150);
  assert.deepEqual(caseA.verdicts, { 已定位: 2, 可能定位: 1 });
});

test('judge_error 遍不算成功、不进幻觉分母', () => {
  const report = {
    results: {
      results: [
        row('case-a', SUCCESS_META),
        row('case-a', { ...SUCCESS_META, judge_status: 'judge_error', success: false }),
      ],
    },
  };
  const aggregate = aggregateReport(report);
  assert.equal(aggregate!.success_rate, 0.5);
  assert.equal(aggregate!.hallucination_rate, 0);
});

test('空 results / 坏结构 → null 不崩', () => {
  assert.equal(aggregateReport({ results: { results: [] } }), null);
  assert.equal(aggregateReport({}), null);
  assert.equal(aggregateReport('垃圾'), null);
});
