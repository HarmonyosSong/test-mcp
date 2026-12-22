import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { assessInvestigationScope } from '../src/diagnosis/investigation-scope.js';

const matrix = JSON.parse(readFileSync(
  new URL('../../experiments/agent_e2e/adaptive-investigation-planner-2026-12-21/ROUTING-MATRIX.json', import.meta.url),
  'utf8',
)) as { cases: Array<{ id: string; question: string; scope: string; required_evidence: string[]; a2a_required: boolean }> };

test('路由矩阵 24 题：范围、证据需求和 A2A 需求全部匹配冻结矩阵', () => {
  assert.equal(matrix.cases.length, 24);
  for (const item of matrix.cases) {
    const result = assessInvestigationScope(item.question);
    assert.equal(result.scope, item.scope, `${item.id}: ${item.question}`);
    assert.equal(result.confidence, 'high', `${item.id}: confidence`);
    assert.deepEqual(result.needs.map(need => need.source).sort(), [...item.required_evidence].sort(), `${item.id}: needs`);
    assert.equal(result.a2aRequired, item.a2a_required, `${item.id}: a2a`);
    assert.equal(result.adjustable, true, `${item.id}: adjustable`);
  }
});

test('证据需求可随观测满足但不修改原对象；纯函数可复算', () => {
  const question = '后端接口需要哪些参数？';
  const before = assessInvestigationScope(question, {});
  const after = assessInvestigationScope(question, { compass: true });
  assert.equal(before.scope, 'server_contract');
  assert.equal(before.needs.find(need => need.source === 'compass')?.satisfied, false);
  assert.equal(after.needs.find(need => need.source === 'compass')?.satisfied, true);
  assert.equal(before.needs.find(need => need.source === 'compass')?.satisfied, false);

  const mixedBefore = assessInvestigationScope('客户端传了哪些参数，后端是否接受这些参数？', { source: true });
  assert.equal(mixedBefore.scope, 'mixed');
  assert.equal(mixedBefore.needs.find(need => need.source === 'source')?.satisfied, true);
  assert.equal(mixedBefore.needs.find(need => need.source === 'compass')?.satisfied, false);
  const mixedAfter = assessInvestigationScope('客户端传了哪些参数，后端是否接受这些参数？', { source: true, compass: true });
  assert.ok(mixedAfter.needs.every(need => need.satisfied));
});

test('可修正范围：追问继承先前范围，明确更正改为客户端源码范围', () => {
  const prior = assessInvestigationScope('后端接口需要哪些参数？');
  const continued = assessInvestigationScope('继续', {}, prior);
  assert.equal(continued.scope, 'server_contract');
  assert.equal(continued.confidence, prior.confidence);
  const corrected = assessInvestigationScope('不是后端问题，只看客户端源码。', {}, prior);
  assert.equal(corrected.scope, 'client_source');
  assert.ok(corrected.needs.some(need => need.source === 'source'));
  assert.equal(corrected.needs.some(need => need.source === 'compass'), false);
});

test('普通查询返回普通范围且不要求 A2A；空问题回到低置信度未知', () => {
  const ordinary = assessInvestigationScope('查一下这个学员最近登录的设备。');
  assert.equal(ordinary.scope, 'ordinary');
  assert.equal(ordinary.a2aRequired, false);
  assert.deepEqual(ordinary.needs.map(need => need.source), ['logs']);
  const unknown = assessInvestigationScope('   ');
  assert.equal(unknown.scope, 'unknown');
  assert.equal(unknown.confidence, 'low');
  assert.equal(unknown.adjustable, true);
});

test('具体接口场景：后端参数、客户端+服务端混合、客户端参数查询范围高置信度', () => {
  const server = assessInvestigationScope('后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？');
  assert.equal(server.scope, 'server_contract');
  assert.equal(server.confidence, 'high');
  assert.equal(server.a2aRequired, true);

  const mixed = assessInvestigationScope('Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？');
  assert.equal(mixed.scope, 'mixed');
  assert.equal(mixed.confidence, 'high');
  assert.equal(mixed.a2aRequired, true);

  const client = assessInvestigationScope('Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？反射 getter 失败时如何处理？');
  assert.equal(client.scope, 'client_source');
  assert.equal(client.confidence, 'high');
  assert.equal(client.a2aRequired, false);
});
