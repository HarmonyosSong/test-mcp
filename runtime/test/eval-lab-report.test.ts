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

test('零有效判分与零幻觉分开，未知 token 不参与平均', () => {
  const a = row('c', { judge_status: 'skipped', tokens: { input: null, output: 10 } });
  const b = row('c', { judge_status: 'judge_error', tokens: { input: 80, output: 20 } });
  const report = aggregateReport({ results: { results: [a, b] } })!;
  assert.equal(report.hallucination_rate, null);
  assert.equal(report.judged_runs, 0);
  assert.equal(report.cases[0]?.avg_tokens, 100);
  assert.equal(report.cases[0]?.token_samples, 1);
  assert.equal(aggregateReport({ results: { results: [a] } })!.cases[0]?.avg_tokens, null);
});

test('聚合失败归因，并单独统计 badcase 回归样本与成功率', () => {
  const report = aggregateReport({ results: { results: [
    row('badcase-20261214-Ab12', SUCCESS_META),
    row('badcase-20261214-Ab12', { ...SUCCESS_META, success: false, judge_reason: '根因错误' }),
    row('case-ordinary', { ...SUCCESS_META, run_completed: false, rule_passed: false, judge_status: 'skipped' }),
    row('badcase-20261214-no_dash', { ...SUCCESS_META, rule_passed: false, judge_status: 'skipped' }),
    row('badcase-2026121-Ab12', { ...SUCCESS_META, rule_passed: false, judge_status: 'skipped' }),
  ] } })!;

  assert.deepEqual(report.failure_categories, {
    incomplete: 1, rule: 2, judge_error: 0, judge_fail: 1, success: 1,
  });
  assert.deepEqual(report.badcase_regression, {
    cases: 2, runs: 3, success: 1, success_rate: 1 / 3,
  });
  assert.deepEqual(report.cases.find((item) => item.case_id === 'badcase-20261214-Ab12')?.failure_categories, {
    incomplete: 0, rule: 0, judge_error: 0, judge_fail: 1, success: 1,
  });
});

test('没有 badcase 回归样本时成功率为 null', () => {
  const report = aggregateReport({ results: { results: [row('ordinary-case', SUCCESS_META)] } })!;
  assert.deepEqual(report.badcase_regression, { cases: 0, runs: 0, success: 0, success_rate: null });
});

test('冲突证据保留率只按 judge 成功评估计分，标注机会包含 skipped/error 遍', () => {
  const report = aggregateReport({ results: { results: [
    row('conflict-case', {
      ...SUCCESS_META,
      evidence_conflict_ids: ['a', 'b'],
      evidence_conflicts: [
        { conflict_id: 'a', preserved: true, reason: '两侧都有呈现' },
        { conflict_id: 'b', preserved: false, reason: '报告漏掉一侧' },
      ],
    }),
    row('conflict-case', { ...SUCCESS_META, judge_status: 'judge_error', evidence_conflict_ids: ['a', 'b'] }),
    row('plain-case', SUCCESS_META),
  ] } })!;
  assert.deepEqual(report.evidence_conflict_retention, { labeled: 4, assessed: 2, preserved: 1, rate: 0.5 });
  assert.deepEqual(extractAttempts({ results: { results: [row('conflict-case', {
    ...SUCCESS_META,
    evidence_conflicts: [{ conflict_id: 'a', preserved: true, reason: '保留冲突' }],
  })] } })?.[0]?.evidence_conflicts, [{ conflict_id: 'a', preserved: true, reason: '保留冲突' }]);
});

test('冲突证据汇总忽略未知、重复和重复标注 id，避免虚增评估覆盖', () => {
  const report = aggregateReport({ results: { results: [row('conflict-case', {
    ...SUCCESS_META,
    evidence_conflict_ids: ['a', 'a', 'b'],
    evidence_conflicts: [
      { conflict_id: 'a', preserved: true, reason: '第一条' },
      { conflict_id: 'a', preserved: true, reason: '重复条目' },
      { conflict_id: 'unknown', preserved: true, reason: '没有对应标注' },
    ],
  })] } })!;
  assert.deepEqual(report.evidence_conflict_retention, { labeled: 2, assessed: 0, preserved: 0, rate: null });
});

test('已定位复核只计有效判分，结论失败与缺支撑同时出现只标记一遍', () => {
  const raw = { results: { results: [
    row('ok', SUCCESS_META),
    row('wrong', { ...SUCCESS_META, success: false }),
    row('unsupported', { ...SUCCESS_META, unsupported_claims: [{ claim: 'x', why: 'y' }] }),
    row('both', { ...SUCCESS_META, success: false, unsupported_claims: [{ claim: 'x', why: 'y' }] }),
    row('rule', { ...SUCCESS_META, rule_passed: false, judge_status: 'skipped' }),
    row('error', { ...SUCCESS_META, judge_status: 'judge_error' }),
    row('partial', { ...SUCCESS_META, success: undefined }),
    row('probable', { ...SUCCESS_META, verdict: '可能定位', success: false }),
    row('unfinished', { ...SUCCESS_META, run_completed: false }),
  ] } };
  assert.deepEqual(aggregateReport(raw)?.located_review, { total: 7, assessed: 4, flagged: 3, rate: 0.75 });
  assert.deepEqual(extractAttempts(raw)?.map(a => a.located_review),
    ['passed', 'flagged', 'flagged', 'flagged', 'unassessed', 'unassessed', 'unassessed', null, null]);
  assert.deepEqual(aggregateReport({ results: { results: [raw.results.results[4]] } })?.located_review,
    { total: 1, assessed: 0, flagged: 0, rate: null });
});

test('冲突判分缺布尔值、理由为空、重复或错误时，明细与分母都不算有效', () => {
  const raw = { results: { results: [row('a', {
    ...SUCCESS_META,
    evidence_conflict_ids: ['a', 'b', 'c', 'd'],
    evidence_conflicts: [null, { conflict_id: 'a', preserved: 'false', reason: 'x' },
      { conflict_id: 'b', preserved: true, reason: '  ' },
      { conflict_id: 'c', preserved: true, reason: 'x' }, { conflict_id: 'c' },
      { conflict_id: 'd', preserved: false, reason: '未说明差异' }],
  })] } };
  assert.deepEqual(aggregateReport(raw)?.evidence_conflict_retention, { labeled: 4, assessed: 1, preserved: 0, rate: 0 });
  assert.deepEqual(extractAttempts(raw)?.[0]?.evidence_conflicts, [{ conflict_id: 'd', preserved: false, reason: '未说明差异' }]);
});

test('按轮建题计入 badcase 回归，格式不符的题号除外', () => {
  const report = aggregateReport({ results: { results: [
    row('badcase-turn-1234567890abcdef12345678', SUCCESS_META),
    row('badcase-turn-invalid', SUCCESS_META),
  ] } })!;
  assert.deepEqual(report.badcase_regression, { cases: 1, runs: 1, success: 1, success_rate: 1 });
});

test('日志回放覆盖将历史计数与新分类分开汇总，旧报告保留未知状态', () => {
  const report = aggregateReport({ results: { results: [
    row('case-new', {
      ...SUCCESS_META,
      log_fixtures: {
        hits: 3,
        misses: 2,
        entries: 4,
        diagnostics: {
          hit_kinds: { log_records: 1, aggregate: 1, metadata: 1, empty: 0, incomplete: 0, unknown: 0 },
          miss_kinds: { truncated_entry: 1, unrecorded_query: 1, unrecorded_tool: 0 },
        },
      },
    }),
    row('case-old', { ...SUCCESS_META, log_fixtures: { hits: 2, misses: 1, entries: 3 } }),
  ] } })!;

  assert.deepEqual(report.log_fixture_coverage, {
    runs: 2,
    hits: 5,
    misses: 3,
    unclassified_runs: 1,
    runs_with_misses: 2, runs_with_logs: 1, runs_without_calls: 0,
    hit_kinds: { log_records: 1, aggregate: 1, metadata: 1, empty: 0, incomplete: 0, unknown: 0 },
    miss_kinds: { truncated_entry: 1, unrecorded_query: 1, unrecorded_tool: 0 },
  });
  const attempts = extractAttempts({ results: { results: [
    row('case-new', { ...SUCCESS_META, log_fixtures: { hits: 1, misses: 0, entries: 1 } }),
    row('case-unavailable', SUCCESS_META),
  ] } })!;
  assert.equal(attempts[0]!.log_fixtures?.diagnostics, null);
  assert.equal(attempts[1]!.log_fixtures, null);
});

test('回放分项必须与总数一致，不能透传额外字段，未调用也不算一次命中', () => {
  const diagnostics = {
    hit_kinds: { log_records: 1, aggregate: 0, metadata: 0, empty: 0, incomplete: 0, unknown: 0, debug: 'private' },
    miss_kinds: { truncated_entry: 0, unrecorded_query: 0, unrecorded_tool: 0 },
  };
  const raw = { results: { results: [1, 0, -1].map(hits => row('test', {
    ...SUCCESS_META, log_fixtures: { hits, misses: 0, entries: 1, diagnostics },
  })) } };
  const attempts = extractAttempts(raw)!;
  assert.ok(attempts[0]!.log_fixtures?.diagnostics);
  assert.equal(attempts[1]!.log_fixtures?.diagnostics, null);
  assert.equal(attempts[2]!.log_fixtures, null);
  assert.ok(!JSON.stringify(attempts).includes('private'));
  assert.equal(aggregateReport(raw)?.log_fixture_coverage.runs_without_calls, 1);
});
