import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveAgentStatus } from '../src/components/chat/agentStatus.ts';

function assistant(overrides = {}) {
  return {
    id: 'assistant-1',
    role: 'assistant',
    content: '',
    steps: [],
    status: 'streaming',
    created_at: '2026-12-01T12:00:00Z',
    ...overrides,
  };
}

function resolve(messages, overrides = {}) {
  return resolveAgentStatus({
    messages,
    sending: false,
    followupPending: false,
    ...overrides,
  });
}

test('空会话保持待命，不伪造诊断进度', () => {
  assert.deepEqual(resolve([]), {
    state: 'idle',
    stage: -1,
    text: '待命中 · 描述问题后开始诊断',
  });
});

test('发送初期进入模型思考并展示真实进度文字', () => {
  const model = resolve([], { sending: true, progressText: '正在检查应用' });
  assert.equal(model.state, 'thinking');
  assert.equal(model.stage, 1);
  assert.equal(model.text, '正在检查应用');
});

test('工具步骤出现后进入工具检索状态', () => {
  const step = {
    id: 'tool-1', tool: 'search_code', status: 'running', summary: '检索支付调用链', created_at: '2026-12-01T12:00:00Z',
  };
  const model = resolve([assistant({ steps: [step] })], { sending: true });
  assert.equal(model.state, 'tool');
  assert.equal(model.stage, 2);
  assert.match(model.text, /search_code/);
});

test('模型正文开始流式输出后进入证据汇总', () => {
  const model = resolve([assistant({ content: '根据现有证据' })], { sending: true });
  assert.equal(model.state, 'evidence');
  assert.equal(model.stage, 3);
});

test('后台协查等待独立于发送状态', () => {
  const model = resolve([assistant({ status: 'completed' })], { followupPending: true });
  assert.equal(model.state, 'waiting');
  assert.equal(model.stage, 3);
});

test('完成与失败分别点亮结论和错误节点', () => {
  assert.equal(resolve([assistant({ status: 'completed' })]).state, 'success');
  const failed = resolve([assistant({ status: 'failed', error: '连接中断' })]);
  assert.equal(failed.state, 'error');
  assert.equal(failed.text, '连接中断');
});

test('后台 streaming（评测/重进会话，sending=false）仍视为进行中，不误报中断', () => {
  const model = resolve([assistant({ status: 'streaming', content: '' })]);
  assert.equal(model.state, 'thinking');
  assert.equal(model.stage, 1);
  assert.match(model.text, /规划排查/);
});

test('工具异常、未通过校验以及旧回执晚到都不能冒充成功定位', () => {
  assert.equal(resolve([assistant({status:'completed',content:'判定：工具异常'})]).state,'error');
  assert.equal(resolve([assistant({status:'completed',investigation:{validation:'degraded'}})]).text,'结论待核实');
  assert.equal(resolve([assistant(),assistant({status:'completed',content:'【服务端协查结果】'})]).state,'thinking');
});
