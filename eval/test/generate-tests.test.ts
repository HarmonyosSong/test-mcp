import assert from 'node:assert/strict';
import test from 'node:test';

import { buildPromptfooTests } from '../src/promptfoo-tests.js';
import type { EvalCase } from '../src/dataset.js';
import { caseFromVars } from '../promptfoo-provider.js';

/**
 * 2026-12-04 事故钉死：promptfoo 的 generateVarCombinations 会把数组型 vars
 * （gold_key_facts/gold_trace/expected_platforms）做笛卡尔积展开——
 * android_0001（2 facts × 21 trace）被展开成 42 组合 × repeat 10 = 420 次调用。
 * 生成的每个 test 必须带 options.disableVarExpansion=true。
 */

const CASE_WITH_ARRAYS: EvalCase = {
  id: 'case-a',
  question: '三端对比下支付实现',
  expected_scope: { platforms: ['harmony', 'android', 'ios'] },
  gold: {
    root_cause: 'x',
    key_facts: ['事实一', '事实二'],
    trace: ['步骤一', '步骤二', '步骤三'],
    evidence_conflicts: [{
      id: 'empty-value',
      description: '三端空值传法不同',
      observation_a: 'iOS 省略字段',
      observation_b: '鸿蒙传 0，Android 传空串',
    }],
  },
};

test('生成的 test 带 options.disableVarExpansion（数组 vars 不做组合展开）', () => {
  const tests = buildPromptfooTests([CASE_WITH_ARRAYS]);
  assert.equal(tests.length, 1);
  assert.equal(tests[0]!.options?.disableVarExpansion, true);
});

test('数组型 vars 原样保留（不 stringify、不拆行）', () => {
  const tests = buildPromptfooTests([CASE_WITH_ARRAYS]);
  const vars = tests[0]!.vars as Record<string, unknown>;
  assert.deepEqual(vars.gold_key_facts, ['事实一', '事实二']);
  assert.deepEqual(vars.gold_trace, ['步骤一', '步骤二', '步骤三']);
  assert.deepEqual(vars.gold_evidence_conflicts, CASE_WITH_ARRAYS.gold.evidence_conflicts);
  assert.deepEqual(vars.expected_platforms, ['harmony', 'android', 'ios']);
  assert.equal(vars.case_id, 'case-a');
  assert.equal(vars.question, '三端对比下支付实现');
});

test('provider 将生成的人工冲突标注带入 EvalCase.gold', () => {
  const vars = buildPromptfooTests([CASE_WITH_ARRAYS])[0]!.vars;
  const evalCase = caseFromVars('题目', vars);
  assert.deepEqual(evalCase.gold.evidence_conflicts, CASE_WITH_ARRAYS.gold.evidence_conflicts);
});
