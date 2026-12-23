import assert from 'node:assert/strict';
import test from 'node:test';

import { createClient } from '@libsql/client';

import {
  claimYachFinalDelivery,
  classifyYachSendFailure,
  updateYachFinalDelivery,
  waitForAbortable,
} from '../src/channels/yach/delivery.js';
import { YachCliError } from '../src/channels/yach/cli.js';
import { ChatMessageSchema, type FinalDeliveryStatus } from '../src/domain/schemas.js';
import { ProductStore } from '../src/product/store.js';

async function makeStore(t: { after: (fn: () => Promise<void>) => void }): Promise<ProductStore> {
  const store = new ProductStore(createClient({ url: ':memory:' }));
  t.after(async () => { await store.close(); });
  return store;
}

test('最终发送认领原子且幂等：重复调用/并发认领只成功一次', async (t) => {
  const store = await makeStore(t);
  const conversation = await store.createConversation({ channel: 'yach_im', title: '认领测试' });
  conversation.messages.push(ChatMessageSchema.parse({
    id: 'msg-ready',
    role: 'assistant',
    content: '判定：信息查询\n答案',
    final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
  }));
  await store.saveConversation(conversation);

  const first = await claimYachFinalDelivery(store, conversation.id, 'msg-ready');
  assert.equal(first.claimed, true);
  assert.equal(first.previous, 'ready');
  const saved = await store.getConversation(conversation.id);
  assert.equal(saved.messages[0]!.final_delivery?.status, 'sending');
  assert.ok(saved.messages[0]!.final_delivery?.attempt_id);

  const duplicate = await claimYachFinalDelivery(store, conversation.id, 'msg-ready');
  assert.equal(duplicate.claimed, false);
  assert.equal(duplicate.previous, 'sending');

  conversation.messages.push(ChatMessageSchema.parse({
    id: 'msg-race',
    role: 'assistant',
    content: '判定：信息查询\n并发答案',
    final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
  }));
  await store.saveConversation(conversation);
  const concurrent = await Promise.all([
    claimYachFinalDelivery(store, conversation.id, 'msg-race'),
    claimYachFinalDelivery(store, conversation.id, 'msg-race'),
    claimYachFinalDelivery(store, conversation.id, 'msg-race'),
  ]);
  assert.equal(concurrent.filter((result) => result.claimed).length, 1);
});

test('已发送/取消/失败/未知/被替代的终稿不能再认领', async (t) => {
  const store = await makeStore(t);
  const conversation = await store.createConversation({ channel: 'yach_im', title: '终态测试' });
  const statuses: FinalDeliveryStatus[] = ['sent', 'failed', 'unknown', 'cancelled', 'superseded'];
  for (const [index, status] of statuses.entries()) {
    conversation.messages.push(ChatMessageSchema.parse({
      id: `msg-${index}`,
      role: 'assistant',
      content: '判定：信息查询\n答案',
      final_delivery: { status, updated_at: new Date().toISOString() },
    }));
  }
  await store.saveConversation(conversation);
  for (const [index, status] of statuses.entries()) {
    const result = await claimYachFinalDelivery(store, conversation.id, `msg-${index}`);
    assert.equal(result.claimed, false, status);
    assert.equal(result.previous, status);
  }
  const saved = await store.getConversation(conversation.id);
  assert.deepEqual(saved.messages.map((m) => m.final_delivery?.status), statuses);
  await updateYachFinalDelivery(store, conversation.id, 'msg-0', 'sent');
  assert.equal((await store.getConversation(conversation.id)).messages[0]!.final_delivery?.status, 'sent');
});

test('发送失败分类：平台明确失败与超时/异常未知分开', () => {
  assert.equal(classifyYachSendFailure(new YachCliError('platform rejected')), 'failed');
  assert.equal(classifyYachSendFailure(new Error('request timed out')), 'unknown');
  assert.equal(classifyYachSendFailure(new Error('request timeout')), 'unknown');
  assert.equal(classifyYachSendFailure(new Error('socket aborted')), 'unknown');
  assert.equal(classifyYachSendFailure(new Error('unexpected')), 'unknown');
});

test('waitForAbortable：已取消立即返回，取消后不再等待，正常完成返回结果', async () => {
  const preAborted = new AbortController();
  preAborted.abort();
  let settled = false;
  const pending = new Promise<number>((resolve) => {
    void resolve;
  }).finally(() => { settled = true; });
  const immediate = await waitForAbortable(pending, preAborted.signal);
  assert.deepEqual(immediate, { status: 'aborted' });

  const controller = new AbortController();
  let resolveLater!: (value: number) => void;
  const later = new Promise<number>((resolve) => { resolveLater = resolve; });
  const waiting = waitForAbortable(later, controller.signal);
  controller.abort();
  assert.deepEqual(await waiting, { status: 'aborted' });
  resolveLater(42);
  assert.equal(settled, false, '底层 Promise 未被取消，仍可独立收尾留档');

  const normalController = new AbortController();
  assert.deepEqual(await waitForAbortable(Promise.resolve(7), normalController.signal), {
    status: 'settled', value: 7,
  });
});
