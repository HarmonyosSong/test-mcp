import assert from 'node:assert/strict';
import test from 'node:test';

import { classifyResponseIntent, followupResponseContext } from '../src/diagnosis/response-context.js';
import { ChatMessageSchema, ConversationRecordSchema } from '../src/domain/schemas.js';
import { assessInvestigationScope } from '../src/diagnosis/investigation-scope.js';

test('意图分类：逻辑/规则解释、学员查询、真实异常与含糊输入分开', () => {
  assert.equal(classifyResponseIntent('这个 getter 读取失败会怎样', { scope: 'client_source' }), 'explanation');
  assert.equal(classifyResponseIntent('接口有哪些必填参数', { scope: 'server_contract' }), 'explanation');
  assert.equal(classifyResponseIntent('失败时返回什么错误码', { scope: 'server_contract' }), 'explanation');
  assert.equal(classifyResponseIntent('客户端如何收集字段并生成 sign？服务端按什么规则校验？', { scope: 'mixed' }), 'explanation');
  assert.equal(classifyResponseIntent('查一下这个学员最近登录的设备', { scope: 'ordinary' }), 'lookup');
  assert.equal(classifyResponseIntent('这位学员今天支付失败，提示某个错误', { scope: 'incident' }), 'incident');
  assert.equal(classifyResponseIntent('启动白屏', { scope: 'incident' }), 'incident');
  assert.equal(classifyResponseIntent('你好'), 'unknown');
});

test('明确更正为只问逻辑时覆盖现场故障信号', () => {
  assert.equal(classifyResponseIntent('我没有遇到报错，就是问一下逻辑', { scope: 'incident' }), 'explanation');
  assert.equal(classifyResponseIntent('今天支付失败，提示错误。等等，我只是问逻辑，没有故障', { scope: 'incident' }), 'explanation');
});

test('追问可继承上轮意图，但强信号与明确更正不继承', () => {
  assert.equal(classifyResponseIntent('那这个呢', { previous: 'incident' }), 'incident');
  assert.equal(classifyResponseIntent('继续', { previous: 'explanation' }), 'explanation');
  assert.equal(classifyResponseIntent('查一下这个学员最近登录设备', { previous: 'incident' }), 'lookup');
  assert.equal(classifyResponseIntent('我没有遇到报错，只是问一下逻辑', { previous: 'incident' }), 'explanation');
});

test('response_context 可选且旧消息可读，新回执消息可绑定原问题与父消息', () => {
  const timestamp = '2026-12-22T00:00:00.000Z';
  const legacy = ConversationRecordSchema.parse({
    id: 'c1', title: 't', messages: [{ id: 'm1', role: 'assistant', content: 'ok', created_at: timestamp }],
    created_at: timestamp, updated_at: timestamp,
  });
  assert.equal(legacy.messages[0]!.response_context, undefined);

  const message = ChatMessageSchema.parse({
    id: 'm2', role: 'assistant', content: 'ok', created_at: timestamp,
    response_context: followupResponseContext({
      intent: 'explanation', questionMessageId: 'm0', parentMessageId: 'm1',
    }),
  });
  assert.deepEqual(message.response_context, {
    intent: 'explanation', stage: 'supplement', question_message_id: 'm0', parent_message_id: 'm1',
  });
  assert.throws(() => ChatMessageSchema.parse({
    id: 'm3', role: 'assistant', content: 'ok', created_at: timestamp,
    response_context: { intent: 'bad', stage: 'answer', question_message_id: 'm0' },
  }));
});

test('真实故障事件优先于解释词与缺少日志表述，规则查询与明确更正保持解释', () => {
  for (const question of [
    '这次支付失败，提示错误码2，是什么意思？',
    '这位学员今天支付失败后怎么处理？',
    '这次支付失败，没有异常日志，帮忙排查一下',
    '支付失败，是什么意思？',
  ]) {
    assert.equal(classifyResponseIntent(question, { scope: assessInvestigationScope(question).scope }), 'incident', question);
  }
  for (const question of [
    '读取失败时返回什么',
    '这个 getter 读取失败会怎样',
    '失败时返回什么错误码',
    '我没有遇到报错，只是问一下逻辑',
    '没有异常日志的接口失败时返回什么',
  ]) {
    assert.equal(classifyResponseIntent(question), 'explanation', question);
  }
  assert.equal(classifyResponseIntent('我没有遇到报错，只是问一下逻辑'), 'explanation');
});

test('预期与实际不符属于真实异常，假设性规则查询仍为解释', () => {
  const mismatches = [
    '鸿蒙端7.105.0学而思app 点击跨报---成功记录---多退少补情况下，应该展示「去结算」按钮，实际上没有展示',
    '这个页面应该显示入口，但实际没有显示',
    '预期下单会成功，实际未成功',
    '本应展示按钮却没展示',
  ];
  for (const q of mismatches) {
    assert.equal(classifyResponseIntent(q), 'incident', q);
  }
  for (const q of [
    '这个按钮在什么情况下应该展示',
    '哪些条件下会显示去结算按钮',
    '失败时返回什么错误码',
    '这个接口的必填参数有哪些',
  ]) {
    assert.equal(classifyResponseIntent(q), 'explanation', q);
  }
  assert.equal(classifyResponseIntent(mismatches[0]!, { scope: assessInvestigationScope(mismatches[0]!).scope }), 'incident');
});
