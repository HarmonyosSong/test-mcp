import assert from 'node:assert/strict';
import test from 'node:test';

import { aggregateReport, extractAttempts } from '../src/eval-lab/report.js';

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

test('extractAttempts：逐遍提取 case_id/success/verdict/judge_status/步骤序列/耗时；坏报告 → null', () => {
  const report = {
    results: {
      results: [
        row('case-a', { ...SUCCESS_META, steps_summary: [{ tool: 'prepare_source', ok: true }, { tool: 'read_project_file', ok: true }], elapsed_ms: 1200 }),
        row('case-a', { ...SUCCESS_META, success: false, verdict: '证据不足', judge_status: 'skipped', steps_summary: [{ tool: 'query_logs', ok: false }], elapsed_ms: 800 }),
      ],
    },
  };
  const attempts = extractAttempts(report);
  assert.ok(attempts);
  assert.equal(attempts!.length, 2);
  assert.equal(attempts![0]!.case_id, 'case-a');
  assert.equal(attempts![0]!.success, true);
  assert.deepEqual(attempts![0]!.steps.map((step) => step.tool), ['prepare_source', 'read_project_file']);
  assert.equal(attempts![0]!.elapsed_ms, 1200);
  assert.equal(attempts![1]!.verdict, '证据不足');
  assert.equal(attempts![1]!.judge_status, 'skipped');

  assert.equal(extractAttempts({}), null);
  assert.equal(extractAttempts({ results: { results: 'bad' } }), null);
});

test('extractAttempts：失败归因分类与理由透传（rule_failures/judge_reason/judge_error/幻觉断言）', () => {
  const report = {
    results: {
      results: [
        // 成功：judge 理由透传
        row('case-a', { ...SUCCESS_META, judge_reason: '结论与 gold 一致', judge_error: null, rule_failures: [] }),
        // 规则门失败（多端绑定缺失）：rule_failures 透传
        row('case-a', { ...SUCCESS_META, success: false, rule_passed: false, judge_status: 'skipped', rule_failures: ['范围绑定不符：多端绑定缺失：缺 android'] }),
        // judge 判失败：judge_reason + 幻觉断言透传
        row('case-a', { ...SUCCESS_META, success: false, judge_reason: '方向与 gold 相反', unsupported_claims: [{ claim: '编造 -1 约定', why: 'gold 无此约定' }] }),
        // judge 调用失败：judge_error 透传
        row('case-a', { ...SUCCESS_META, success: false, judge_status: 'judge_error', judge_error: 'judge 输出为空：推理占满 max_tokens' }),
        // 诊断未完成
        row('case-a', { ...SUCCESS_META, success: false, run_completed: false, rule_passed: false, judge_status: 'skipped', verdict: null }),
      ],
    },
  };
  const attempts = extractAttempts(report)!;
  assert.equal(attempts.length, 5);
  assert.equal(attempts[0]!.failure_category, 'success');
  assert.equal(attempts[0]!.judge_reason, '结论与 gold 一致');
  assert.equal(attempts[1]!.failure_category, 'rule');
  assert.deepEqual(attempts[1]!.rule_failures, ['范围绑定不符：多端绑定缺失：缺 android']);
  assert.equal(attempts[2]!.failure_category, 'judge_fail');
  assert.equal(attempts[2]!.judge_reason, '方向与 gold 相反');
  assert.deepEqual(attempts[2]!.unsupported_claims, [{ claim: '编造 -1 约定', why: 'gold 无此约定' }]);
  assert.equal(attempts[3]!.failure_category, 'judge_error');
  assert.equal(attempts[3]!.judge_error, 'judge 输出为空：推理占满 max_tokens');
  assert.equal(attempts[4]!.failure_category, 'incomplete');
});
