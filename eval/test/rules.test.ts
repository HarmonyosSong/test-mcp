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

test('引用不存在的证据编号 → passed=false 含「引用了不存在的证据编号」，不算 scope_mismatch', () => {
  const gate = evaluateRuleGate({
    run: baseRun,
    goldVerdict: '已定位',
    actualBinding: { platform: null, version: null },
    missingEvidenceCitations: ['ev-ffffffffffffffff'],
  });
  assert.equal(gate.passed, false);
  assert.equal(gate.scope_mismatch, false);
  assert.ok(gate.failures.some((f) => f.includes('引用了不存在的证据编号') && f.includes('ev-ffffffffffffffff')));
});

test('引用全部存在（缺失清单为空）→ 不影响门槛', () => {
  const gate = evaluateRuleGate({
    run: baseRun,
    goldVerdict: '已定位',
    actualBinding: { platform: null, version: null },
    missingEvidenceCitations: [],
  });
  assert.equal(gate.passed, true);
});

test('expectedScope.platforms：成功绑定集合缺端 → scope_mismatch + 「多端绑定缺失」', () => {
  const gate = evaluateRuleGate({
    run: baseRun,
    expectedScope: { platforms: ['harmony', 'android', 'ios'] },
    actualBinding: { platform: 'android', version: '7.106.0' },
    actualBoundPlatforms: ['android', 'ios'],
  });
  assert.equal(gate.passed, false);
  assert.equal(gate.scope_mismatch, true);
  assert.ok(gate.failures.some((f) => f.includes('多端绑定缺失') && f.includes('harmony')));
});

test('expectedScope.platforms 三端齐绑 → 不多端失败；未传 platforms 的旧题不受影响', () => {
  const full = evaluateRuleGate({
    run: baseRun,
    expectedScope: { platforms: ['harmony', 'android', 'ios'] },
    actualBinding: { platform: 'harmony', version: null },
    actualBoundPlatforms: ['android', 'harmony', 'ios'],
  });
  assert.equal(full.passed, true);
  assert.equal(full.scope_mismatch, false);

  const legacy = evaluateRuleGate({
    run: baseRun,
    expectedScope: { platform: 'android' },
    actualBinding: { platform: 'android', version: null },
    actualBoundPlatforms: ['android'],
  });
  assert.equal(legacy.passed, true);
});

test('已绑定且有观测但没引用，归入证据缺失，范围仍可正确', () => {
  const gate = evaluateRuleGate({
    run: baseRun, actualBinding: { platform: 'android', version: null },
    actualBoundPlatforms: ['android', 'ios'], expectedScope: { platforms: ['android', 'ios'] },
    missingPlatformCitations: ['ios'],
  });
  assert.equal(gate.passed, false);
  assert.equal(gate.scope_mismatch, false);
  assert.match(gate.failures.join(' '), /缺少对应平台引用.*ios/);
});
