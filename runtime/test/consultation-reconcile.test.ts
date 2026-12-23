import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { YachChannel } from '../src/channels/yach/channel.js';
import type { YachCli, YachSendTarget } from '../src/channels/yach/cli.js';
import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { RuntimeConfig } from '../src/config.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import { hasActionablePriorConsultation } from '../src/diagnosis/final-answer-validator.js';
import { ChatMessageSchema, type ConversationRecord } from '../src/domain/schemas.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { expireSentConsultation, ExternalConsultationError, type ExternalConsultation } from '../src/orchestration/consultation.js';
import { InMemoryRunAdmission } from '../src/orchestration/admission.js';
import { reconcileInterruptedConsultations, RESTART_EXPIRED_NOTICE } from '../src/product/consultation-reconcile.js';
import { ProductStore } from '../src/product/store.js';

/** 重启后在途协查对账（写路径一致性 Task 4）的夹具与回归。 */

function makeConsultation(overrides: Partial<ExternalConsultation>): ExternalConsultation {
  const now = new Date().toISOString();
  const outboundText = '外发正文';
  return {
    id: 'consult-1',
    conversation_id: 'conv-1',
    message_id: 'msg-1',
    run_id: 'run-1',
    status: 'sent',
    reason: '测试协查',
    outbound_text: outboundText,
    outbound_digest: createHash('sha256').update(outboundText).digest('hex'),
    redaction_version: 'runtime-v1',
    attachment_items: [],
    expires_at: now,
    task_id: null,
    context_id: null,
    restart_notified_at: null,
    created_at: now,
    updated_at: now,
    ...overrides,
  };
}

async function withStore(run: (store: ProductStore, directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'consultation-reconcile-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  try {
    await run(store, directory);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

async function waitUntil(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test('expireSentConsultation：sent 转 expired；pending/completed 抛 invalid_state；digest 校验', () => {
  const sent = makeConsultation({ status: 'sent' });
  const expired = expireSentConsultation(sent, new Date());
  assert.equal(expired.status, 'expired');
  assert.ok(expired.updated_at !== sent.updated_at || expired.updated_at >= sent.updated_at);
  assert.throws(
    () => expireSentConsultation({ ...sent, status: 'pending' }, new Date()),
    (error) => error instanceof ExternalConsultationError && error.code === 'invalid_state',
  );
  assert.throws(
    () => expireSentConsultation({ ...sent, status: 'completed' }, new Date()),
    (error) => error instanceof ExternalConsultationError && error.code === 'invalid_state',
  );
  assert.throws(
    () => expireSentConsultation({ ...sent, outbound_text: '被篡改' }, new Date()),
    (error) => error instanceof ExternalConsultationError && error.code === 'digest_mismatch',
  );
});

test('对账：超时 sent 转 expired + 说明消息 + 事件落盘；未超时不动；二次运行幂等', async () => {
  await withStore(async (store) => {
    const timeoutMs = 60 * 60 * 1000;
    const staleAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const freshAt = new Date(Date.now() - 5 * 60 * 1000).toISOString();

    const stale = await store.createConversation({ title: '超时协查' });
    stale.consultations.push(makeConsultation({
      id: 'consult-stale',
      conversation_id: stale.id,
      status: 'sent',
      updated_at: staleAt,
    }));
    await store.saveConversation(stale);

    const fresh = await store.createConversation({ title: '未超时协查' });
    fresh.consultations.push(makeConsultation({
      id: 'consult-fresh',
      conversation_id: fresh.id,
      status: 'sent',
      updated_at: freshAt,
    }));
    await store.saveConversation(fresh);

    const events: Array<{ conversationId: string; event: Record<string, unknown> }> = [];
    const result = await reconcileInterruptedConsultations({
      store,
      timeoutMs,
      recordEvent: (conversationId, _createdAt, event) => {
        events.push({ conversationId, event: event as unknown as Record<string, unknown> });
      },
    });

    assert.equal(result.expired, 1);
    const staleAfter = await store.getConversation(stale.id);
    assert.equal(staleAfter.consultations.find((item) => item.id === 'consult-stale')?.status, 'expired');
    const notice = staleAfter.messages.find((message) => message.content === RESTART_EXPIRED_NOTICE);
    assert.ok(notice, '说明消息必须追加');
    assert.equal(notice?.role, 'assistant');
    assert.equal(notice?.status, 'completed');
    assert.equal(events.length, 1);
    assert.equal(events[0]!.conversationId, stale.id);
    assert.equal(events[0]!.event.kind, 'compass_followup_expired');

    const freshAfter = await store.getConversation(fresh.id);
    assert.equal(freshAfter.consultations.find((item) => item.id === 'consult-fresh')?.status, 'sent');
    assert.equal(freshAfter.messages.length, 0);

    // 已 expired 的协查不再豁免「协查在途」的声称校验（假在途回归）。
    assert.equal(hasActionablePriorConsultation([{ status: 'expired' }]), false);

    // 二次运行幂等：已 expired 不再处理，消息不重复追加。
    const second = await reconcileInterruptedConsultations({ store, timeoutMs });
    assert.equal(second.expired, 0);
    const staleAgain = await store.getConversation(stale.id);
    assert.equal(staleAgain.messages.filter((message) => message.content === RESTART_EXPIRED_NOTICE).length, 1);
  });
});

// —— 知音楼启动补通知夹具 ——

class FakeYachCli {
  readonly sent: Array<{ target: YachSendTarget; text: string }> = [];
  private notify: (() => void) | null = null;
  private closed = false;

  async *events(): AsyncGenerator<unknown> {
    while (!this.closed) {
      await new Promise<void>((resolve) => { this.notify = resolve; });
    }
  }

  async sendMarkdown(target: YachSendTarget, text: string): Promise<void> {
    this.sent.push({ target, text });
  }

  async createCard(_target: YachSendTarget): Promise<string> {
    return 'card-1';
  }

  async pushCard(_cardId: string, _content: string): Promise<void> {}
  async closeCard(_cardId: string): Promise<void> {}
  async groupHistory(): Promise<unknown[]> {
    return [];
  }

  async close(): Promise<void> {
    this.closed = true;
    this.notify?.();
  }
}

test('知音楼启动补通知：近 24h expired 的 yach_im 会话按 mapping 反查补发一次', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'yach-expired-notify-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  const mappingFile = join(directory, 'mapping.json');
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });

  // mapping 预置：conv-notify → 群 group-1 的 w12345。
  await writeFile(mappingFile, JSON.stringify({ 'im:app-key:g:group-1:w12345': 'conv-notify' }));

  // 近 24h 内 expired 的 yach_im 会话：应补发。
  const recent = await store.createConversation({
    id: 'conv-notify',
    channel: 'yach_im',
    title: 'IM群测试',
  } as Partial<ConversationRecord>);
  recent.consultations.push(makeConsultation({
    id: 'consult-expired-recent',
    conversation_id: recent.id,
    status: 'expired',
    updated_at: new Date().toISOString(),
  }));
  await store.saveConversation(recent);

  // 24h 前 expired 的会话：不补发（mapping 同群另一条映射）。
  const ancient = await store.createConversation({ channel: 'yach_im', title: '陈旧会话' });
  ancient.consultations.push(makeConsultation({
    id: 'consult-expired-ancient',
    conversation_id: ancient.id,
    status: 'expired',
    updated_at: new Date(Date.now() - 72 * 60 * 60 * 1000).toISOString(),
  }));
  await store.saveConversation(ancient);

  const cli = new FakeYachCli();
  const config = {
    yachEnabled: true,
    yachAppKey: 'app-key',
    yachAppSecret: 'app-secret',
    yachCliPath: 'yach-cli',
    yachBotName: '培优问题排查助手',
    yachSessionMappingFile: mappingFile,
    yachAdmissionWaitSeconds: 600,
  } as unknown as RuntimeConfig;
  const channel = new YachChannel({
    config,
    store,
    admission: new InMemoryRunAdmission(2),
    cli: cli as unknown as YachCli,
    diagnosisAgent: {} as DiagnosisAgent,
    capabilities: {} as CapabilityMcp,
    modelConfiguration: { enabled: true } as ModelConfiguration,
  });
  t.after(() => channel.close());

  channel.start();
  await waitUntil(() => cli.sent.some((m) => m.text === RESTART_EXPIRED_NOTICE));
  const notified = cli.sent.filter((m) => m.text === RESTART_EXPIRED_NOTICE);
  assert.equal(notified.length, 1, '同会话不得重复补发');
  assert.equal(notified[0]!.target.toId, 'group-1');
  assert.equal(notified[0]!.target.conversationType, '2');

  // 真重启模拟（终审 Important 2 回归）：全新实例内存去重集合为空，旧实现会重扫重发；
  // 去重必须持久化在记录上（restart_notified_at）。先给首个实例的标记落库留窗口。
  await new Promise((resolve) => setTimeout(resolve, 300));
  // 同一会话后续又有遗留协查到期，只补发新的一批，不能被首次通知去重吞掉。
  const afterBoot = await store.getConversation(recent.id);
  afterBoot.consultations.push(makeConsultation({
    id: 'consult-expired-later', conversation_id: recent.id, status: 'expired',
  }));
  await store.saveConversation(afterBoot);
  await channel.notifyExpiredConsultations(recent.id);
  await channel.notifyExpiredConsultations(recent.id);
  assert.equal(cli.sent.filter((m) => m.text === RESTART_EXPIRED_NOTICE).length, 2);
  assert.ok((await store.getConversation(recent.id)).consultations.every((item) => item.restart_notified_at));
  const cli2 = new FakeYachCli();
  const channel2 = new YachChannel({
    config,
    store,
    admission: new InMemoryRunAdmission(2),
    cli: cli2 as unknown as YachCli,
    diagnosisAgent: {} as DiagnosisAgent,
    capabilities: {} as CapabilityMcp,
    modelConfiguration: { enabled: true } as ModelConfiguration,
  });
  t.after(() => channel2.close());
  channel2.start();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(
    cli2.sent.filter((m) => m.text === RESTART_EXPIRED_NOTICE).length,
    0,
    '真重启后不得重复补发：去重须持久化在记录上',
  );
});

test('快速重启：仅对账启动时的遗留任务，按截止时间收尾，关闭时取消复查', async (t) => {
  await withStore(async (store) => {
    const now = Date.now();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now });
    const conversation = await store.createConversation();
    const item = (id: string, start: number) => makeConsultation({
      id, conversation_id: conversation.id, updated_at: new Date(start).toISOString(),
    });
    conversation.consultations.push(
      item('old', now - 1000),
      item('already-finished', now - 1000),
      item('later', now),
    );
    await store.saveConversation(conversation);
    let notify!: (id: string) => void;
    const notified = new Promise<string>((resolve) => { notify = resolve; });
    const events: string[][] = [];
    const reconciliation = await reconcileInterruptedConsultations({
      store,
      timeoutMs: 60_000,
      recordEvent: (_, __, event) => { events.push(event.data?.consultation_ids as string[]); },
      onDeferredExpiry: notify,
    });
    try {
      assert.equal(reconciliation.expired, 0);
      conversation.consultations[1]!.status = 'completed';
      conversation.consultations.push(item('new', now - 1000));
      await store.saveConversation(conversation);
      t.mock.timers.tick(58_999);
      assert.deepEqual(events, []);
      t.mock.timers.tick(1);
      assert.equal(await notified, conversation.id);
      assert.deepEqual(events, [['old']]);
      const saved = await store.getConversation(conversation.id);
      assert.deepEqual(saved.consultations.map((entry) => entry.status), ['expired', 'completed', 'sent', 'sent']);
      assert.equal(saved.messages.filter((entry) => entry.content === RESTART_EXPIRED_NOTICE).length, 1);
      reconciliation.close();
      t.mock.timers.tick(60_000);
      assert.equal((await store.getConversation(conversation.id)).consultations[2]?.status, 'sent');
    } finally {
      reconciliation.close();
      t.mock.timers.reset();
    }
  });
});


test('重启对账把知音楼在途终稿落为明确中断状态，不长期假装处理中', async () => {
  await withStore(async (store) => {
    const staleAt = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    const conversation = await store.createConversation({ channel: 'yach_im', title: '中断轮次' });
    conversation.messages.push(
      ChatMessageSchema.parse({
        id: 'msg-waiting',
        role: 'assistant',
        content: '内部初稿',
        final_delivery: { status: 'waiting_consult', updated_at: staleAt },
      }),
      ChatMessageSchema.parse({
        id: 'msg-sending',
        role: 'assistant',
        content: '判定：信息查询\n答案',
        final_delivery: { status: 'sending', updated_at: staleAt, attempt_id: 'attempt-1' },
      }),
    );
    conversation.consultations.push(
      makeConsultation({ id: 'consult-waiting', conversation_id: conversation.id, message_id: 'msg-waiting', updated_at: staleAt }),
      makeConsultation({ id: 'consult-sending', conversation_id: conversation.id, message_id: 'msg-sending', updated_at: staleAt }),
    );
    await store.saveConversation(conversation);

    const result = await reconcileInterruptedConsultations({ store, timeoutMs: 60_000 });
    assert.equal(result.expired, 2);
    const saved = await store.getConversation(conversation.id);
    assert.equal(saved.consultations.every((item) => item.status === 'expired'), true);
    const waiting = saved.messages.find((message) => message.id === 'msg-waiting')!;
    assert.equal(waiting.final_delivery?.status, 'failed');
    assert.equal(waiting.final_delivery?.error, 'restart_interrupted');
    const sending = saved.messages.find((message) => message.id === 'msg-sending')!;
    assert.equal(sending.final_delivery?.status, 'unknown');
    assert.equal(sending.final_delivery?.error, 'restart_interrupted');
    assert.equal(saved.messages.filter((message) => message.content === RESTART_EXPIRED_NOTICE).length, 1);
  });
});

test('知音楼重启补通知跳过已发送终稿，仅对中断轮次发明确说明', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'yach-expired-final-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  const mappingFile = join(directory, 'mapping.json');
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await writeFile(mappingFile, JSON.stringify({
    'im:app-key:g:group-1:w12345': 'conv-sent-final',
    'im:app-key:g:group-2:w12345': 'conv-interrupted-final',
  }));
  const now = new Date().toISOString();
  const sentFinal = await store.createConversation({ id: 'conv-sent-final', channel: 'yach_im', title: '已发终稿' });
  sentFinal.consultations.push(makeConsultation({
    id: 'consult-sent-final', conversation_id: sentFinal.id, message_id: 'msg-sent', status: 'expired', updated_at: now,
  }));
  sentFinal.messages.push(ChatMessageSchema.parse({
    id: 'msg-sent', role: 'assistant', content: '判定：信息查询\n已发送答案',
    final_delivery: { status: 'sent', updated_at: now },
  }));
  await store.saveConversation(sentFinal);

  const interrupted = await store.createConversation({ id: 'conv-interrupted-final', channel: 'yach_im', title: '中断终稿' });
  interrupted.consultations.push(makeConsultation({
    id: 'consult-interrupted-final', conversation_id: interrupted.id,
    message_id: 'msg-interrupted', status: 'expired', updated_at: now,
  }));
  interrupted.messages.push(ChatMessageSchema.parse({
    id: 'msg-interrupted', role: 'assistant', content: '内部初稿',
    final_delivery: { status: 'failed', updated_at: now, error: 'restart_interrupted' },
  }));
  await store.saveConversation(interrupted);

  const cli = new FakeYachCli();
  const config = {
    yachEnabled: true,
    yachAppKey: 'app-key',
    yachAppSecret: 'app-secret',
    yachCliPath: 'yach-cli',
    yachBotName: '培优问题排查助手',
    yachSessionMappingFile: mappingFile,
    yachAdmissionWaitSeconds: 600,
  } as unknown as RuntimeConfig;
  const channel = new YachChannel({
    config,
    store,
    admission: new InMemoryRunAdmission(2),
    cli: cli as unknown as YachCli,
    diagnosisAgent: {} as DiagnosisAgent,
    capabilities: {} as CapabilityMcp,
    modelConfiguration: { enabled: true } as ModelConfiguration,
  });
  t.after(() => channel.close());

  await channel.notifyExpiredConsultations(sentFinal.id);
  assert.equal(cli.sent.length, 0, '已成功发送终稿后不再补发第二份说明');

  await channel.notifyExpiredConsultations(interrupted.id);
  assert.equal(cli.sent.length, 1);
  assert.equal(cli.sent[0]!.text, RESTART_EXPIRED_NOTICE);
  assert.equal(cli.sent[0]!.target.toId, 'group-2');
});
