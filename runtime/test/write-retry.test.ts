import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { ChatMessageSchema } from '../src/domain/schemas.js';
import { saveWithRetry } from '../src/product/write-retry.js';
import { ConversationWriteConflictError, ProductNotFoundError, ProductStore } from '../src/product/store.js';

/** saveWithRetry（CAS 读-施加循环）单元：冲突重读重施加、重试上限、删除会话不复活。 */

async function withStore(run: (store: ProductStore) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'write-retry-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  try {
    await run(store);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

test('saveWithRetry 冲突后重读重施加：并发写者与本地增量都存活', async () => {
  await withStore(async (store) => {
    const conversation = await store.createConversation();
    const marker = ChatMessageSchema.parse({ id: 'msg-mine', role: 'assistant', content: '我的增量', status: 'completed' });
    let invocations = 0;
    const saved = await saveWithRetry(store, conversation.id, async (record) => {
      invocations += 1;
      if (invocations === 1) {
        // 模拟并发写者在「读」与「CAS」之间落笔：hash 变化使本次 CAS 必冲突。
        await store.saveConversation({ ...record, title: '并发改动' });
      }
      if (!record.messages.some((message) => message.id === marker.id)) record.messages.push(marker);
      return record;
    });

    assert.equal(invocations, 2, '首次冲突后必须重读并重新施加');
    assert.equal(saved.record.title, '并发改动', '并发写者的增量必须存活');
    assert.ok(saved.record.messages.some((message) => message.id === marker.id), '本地增量必须存活');
    const persisted = await store.getConversation(conversation.id);
    assert.equal(persisted.title, '并发改动');
    assert.ok(persisted.messages.some((message) => message.id === marker.id));
  });
});

test('saveWithRetry 每次尝试都冲突时，达到上限后抛 ConversationWriteConflictError', async () => {
  await withStore(async (store) => {
    const conversation = await store.createConversation();
    let invocations = 0;
    await assert.rejects(
      saveWithRetry(store, conversation.id, async (record) => {
        invocations += 1;
        // 每次施加前都制造一次并发写，CAS 永远冲突。
        await store.saveConversation({ ...record, title: `并发改动-${invocations}` });
        return { ...record, title: '我的改动' };
      }),
      (error) => error instanceof ConversationWriteConflictError,
    );
    assert.equal(invocations, 3, '默认重试上限为 3 次');
  });
});

test('saveWithRetry 对已删会话直接抛 ProductNotFoundError，不重试不复活', async () => {
  await withStore(async (store) => {
    const conversation = await store.createConversation();
    await store.deleteConversation(conversation.id);
    let invocations = 0;
    await assert.rejects(
      saveWithRetry(store, conversation.id, (record) => {
        invocations += 1;
        return record;
      }),
      (error) => error instanceof ProductNotFoundError,
    );
    assert.equal(invocations, 0, '读取即失败时不得进入施加/CAS 阶段');
    await assert.rejects(store.getConversation(conversation.id), ProductNotFoundError);
  });
});
