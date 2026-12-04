import assert from 'node:assert/strict';
import test from 'node:test';

import { evaluateRuleGate, VERDICT_TERMS } from '../src/rules.js';

/** 规则判定层（Task 2）：硬门槛 + scope 归因，纯函数。 */

const baseRun = { completed: true, verdict: '已定位', error: null };

test('completed + verdict 命中 gold → passed', () => {
  const gate = evaluateRuleGate({
    run: baseRun,
    goldVerdict: '已定位',
    expectedScope: { platform: 'android', version: '7.90.0' },
    actualBinding: { platform: 'android', version: '7.90.0' },
  });
  assert.equal(gate.passed, true);
  assert.equal(gate.failures.length, 0);
  assert.equal(gate.scope_mismatch, false);
});

test('未完成 → passed=false 且 failures 含「未完成」', () => {
  const gate = evaluateRuleGate({
    run: { completed: false, verdict: null, error: 'RUN_ERROR' },
    actualBinding: { platform: null, version: null },
  });
  assert.equal(gate.passed, false);
  assert.ok(gate.failures.some((f) => f.includes('未完成')));
});

test('verdict 不可解析或不在词表 → passed=false', () => {
  const gate = evaluateRuleGate({
    run: { completed: true, verdict: '疑似缺陷', error: null },
    actualBinding: { platform: null, version: null },
  });
  assert.equal(gate.passed, false);
  assert.ok(gate.failures.some((f) => f.includes('verdict 不可解析')));
});

test('goldVerdict 提供且不等 → passed=false 且含「verdict 不一致」', () => {
  const gate = evaluateRuleGate({
    run: { completed: true, verdict: '信息查询', error: null },
    goldVerdict: '已定位',
    actualBinding: { platform: null, version: null },
  });
  assert.equal(gate.passed, false);
  assert.ok(gate.failures.some((f) => f.includes('verdict 不一致')));
});

test('expectedScope platform 不符 → scope_mismatch=true 且含「范围绑定不符」', () => {
  const gate = evaluateRuleGate({
    run: baseRun,
    goldVerdict: '已定位',
    expectedScope: { platform: 'ios', version: '7.90.0' },
    actualBinding: { platform: 'android', version: '7.90.0' },
  });
  assert.equal(gate.passed, false);
  assert.equal(gate.scope_mismatch, true);
  assert.ok(gate.failures.some((f) => f.includes('范围绑定不符')));
});

test('expectedScope 缺省 → scope_mismatch=false', () => {
  const gate = evaluateRuleGate({
    run: baseRun,
    goldVerdict: '已定位',
    actualBinding: { platform: 'android', version: null },
  });
  assert.equal(gate.scope_mismatch, false);
});

test('词表五词与数据集校验同源', () => {
  assert.deepEqual([...VERDICT_TERMS], ['已定位', '可能定位', '证据不足', '工具异常', '信息查询']);
});
