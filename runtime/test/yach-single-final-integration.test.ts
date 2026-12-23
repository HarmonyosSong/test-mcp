import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';

import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import { YachChannel } from '../src/channels/yach/channel.js';
import type { YachCli, YachSendTarget } from '../src/channels/yach/cli.js';
import type { RuntimeConfig } from '../src/config.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import type { ConversationRecord } from '../src/domain/schemas.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { InMemoryRunAdmission } from '../src/orchestration/admission.js';
import type { AgentSlotRegistry, CapabilityResult } from '../src/orchestration/agent-slot-registry.js';
import { FollowupCapacity } from '../src/orchestration/compass-budget.js';
import { ProductStore } from '../src/product/store.js';

const fakeCapabilities = {
  async createKnowledgeSession() { return null; },
  async createLogSession() { return null; },
  async createCodeIndexSession() { return null; },
} as unknown as CapabilityMcp;

class FakeCli {
  readonly sent: Array<{ target: YachSendTarget; text: string }> = [];
  readonly cardPushes: Array<{ cardId: string; content: string }> = [];
  readonly closedCards: string[] = [];
  private seq = 0;
  private readonly inbox: unknown[] = [];
  private notify: (() => void) | null = null;
  private closed = false;

  push(payload: unknown): void {
    this.inbox.push(payload);
    this.notify?.();
  }

  async *events(): AsyncGenerator<unknown> {
    while (!this.closed) {
      const payload = this.inbox.shift();
      if (payload !== undefined) {
        yield payload;
        continue;
      }
      await new Promise<void>((resolve) => { this.notify = resolve; });
    }
  }

  async sendMarkdown(target: YachSendTarget, text: string): Promise<void> {
    this.sent.push({ target, text });
  }

  async createCard(): Promise<string> {
    this.seq += 1;
    return `card-${this.seq}`;
  }

  async pushCard(cardId: string, content: string): Promise<void> {
    this.cardPushes.push({ cardId, content });
  }

  async closeCard(cardId: string): Promise<void> {
    this.closedCards.push(cardId);
  }

  async groupHistory(): Promise<unknown[]> { return []; }

  async close(): Promise<void> {
    this.closed = true;
    this.notify?.();
  }
}

function groupPayload(text: string, messageId: string): Record<string, unknown> {
  return {
    msgtype: 'text',
    conversationType: '2',
    msgId: messageId,
    conversationId: 'group-1',
    senderUUid: 'sender-1',
    createAt: Math.floor(Date.now() / 1000),
    content: text,
    toId: 'group-1',
    senderName: '张三',
    userJson: { workCode: 'w12345', name: '张三' },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await sleep(15);
  }
}

type RoundTools = {
  round: {
    request_compass_followup: { execute: (args: unknown, ctx: unknown) => Promise<unknown> };
  };
};

async function makeIntegration(options: {
  remote: () => Promise<CapabilityResult>;
  beforeCompleted?: () => Promise<void>;
}) {
  const directory = await mkdtemp(join(tmpdir(), 'yach-single-final-'));
  const store = new ProductStore(createClient({ url: ':memory:' }));
  const cli = new FakeCli();
  const followupCapacity = new FollowupCapacity(1);
  const admission = new InMemoryRunAdmission(2);
  const slotRegistry = {
    resolve: async () => ({}),
    invoke: () => options.remote(),
  } as unknown as AgentSlotRegistry;
  let streamCalls = 0;
  let sawToolExecution = false;
  const diagnosisAgent = {
    async *stream({ toolsets }: { toolsets: RoundTools }) {
      streamCalls += 1;
      await toolsets.round.request_compass_followup.execute({
        question: '请核对服务端接口字段要求',
        key_evidence: ['2026-12-22 18:00:00 /api/pay httpCode=200 客户端判定失败'],
      }, {});
      sawToolExecution = true;
      if (options.beforeCompleted) await options.beforeCompleted();
      yield {
        type: 'completed' as const,
        text: '判定：可能定位\n内部初稿：客户端侧行为仍需核实。',
        verdict: 'probable',
        messages_state: [],
        evidence_state: {},
        input_tokens: 10,
        output_tokens: 5,
        tool_usage: {},
      };
    },
  } as unknown as DiagnosisAgent;
  const modelConfiguration = {
    enabled: true,
    languageModel: async () => { throw new Error('fixture: no external model'); },
  } as unknown as ModelConfiguration;
  const config = {
    yachEnabled: true,
    yachAppKey: 'app-key',
    yachAppSecret: 'app-secret',
    yachCliPath: 'yach-cli',
    yachBotName: '培优问题排查助手',
    yachSessionMappingFile: join(directory, 'mapping.json'),
    yachAdmissionWaitSeconds: 600,
  } as unknown as RuntimeConfig;
  const channel = new YachChannel({
    config,
    store,
    admission,
    cli: cli as unknown as YachCli,
    diagnosisAgent,
    capabilities: fakeCapabilities,
    modelConfiguration,
    diagnosisOptions: {
      compassAvailable: true,
      slotRegistry,
      followupCapacity,
      investigationBudget: { maxSeconds: 900, maxRemoteCalls: 4 },
    },
  });
  const conversation = async (): Promise<ConversationRecord> => {
    const records = await store.listConversationRecords();
    assert.equal(records.length, 1);
    return records[0]!;
  };
  return {
    channel,
    cli,
    store,
    followupCapacity,
    conversation,
    get streamCalls() { return streamCalls; },
    get sawToolExecution() { return sawToolExecution; },
    cleanup: async () => {
      await channel.close();
      await store.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const completedRemote = (): CapabilityResult => ({
  data: {
    state: 'TASK_STATE_COMPLETED',
    text: '服务端要求接口必须传 stu_id。',
    taskId: 'task-1',
    contextId: 'ctx-1',
  },
  truncated: false,
  limitations: [],
});

test('端到端：主轮结束等待协查期间只更新进度，完成后只发送一份合并终稿', async (t) => {
  const remote = deferred<CapabilityResult>();
  const harness = await makeIntegration({ remote: () => remote.promise });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(groupPayload('这次支付失败，帮忙排查一下', 'msg-e2e-success-1'));

  await waitUntil(() => harness.sawToolExecution && harness.streamCalls === 1);
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('正在核对服务端信息，完成后统一回复')));
  assert.equal(harness.cli.sent.length, 0, '协查等待期间不得发送内部初稿');
  assert.equal(harness.followupCapacity.inUse, 1);

  remote.resolve(completedRemote());
  await waitUntil(() => harness.cli.sent.length === 1);
  const text = harness.cli.sent[0]!.text;
  assert.match(text, /服务端要求接口必须传 stu_id/);
  assert.doesNotMatch(text, /内部初稿|判定：/);
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('已回复')));
  await waitUntil(() => harness.followupCapacity.inUse === 0);

  const saved = await harness.conversation();
  const assistantMessages = saved.messages.filter((message) => message.role === 'assistant');
  assert.equal(assistantMessages.length, 2, '保留内部初稿和唯一可展示终稿');
  const draft = assistantMessages.find((message) => message.response_context?.stage === 'preliminary')!;
  const final = assistantMessages.find((message) => message.response_context?.stage === 'answer')!;
  assert.equal(draft.final_delivery?.status, 'superseded');
  assert.equal(final.final_delivery?.status, 'sent');
  assert.equal(final.response_context?.question_message_id, saved.messages.find((m) => m.role === 'user')!.id);
});

test('端到端：远端失败或超时只发送一份带缺口的最终答复', async (t) => {
  const remote = deferred<CapabilityResult>();
  const harness = await makeIntegration({ remote: () => remote.promise });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(groupPayload('这次支付失败，帮忙排查一下', 'msg-e2e-fail-1'));
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('正在核对服务端信息')));
  remote.reject(new Error('Compass A2A timed out after 600s'));
  await waitUntil(() => harness.cli.sent.length === 1);
  const text = harness.cli.sent[0]!.text;
  assert.match(text, /目前还没有取得可确认的服务端结论/);
  assert.doesNotMatch(text, /内部初稿/);
  await sleep(80);
  assert.equal(harness.cli.sent.length, 1);
  const saved = await harness.conversation();
  const final = saved.messages.find((message) => message.role === 'assistant' && message.response_context?.stage === 'answer')!;
  assert.equal(final.final_delivery?.status, 'sent');
});

test('端到端：/stop 取消协查等待后迟到回执只留档为已取消，不再出站', async (t) => {
  const remote = deferred<CapabilityResult>();
  const harness = await makeIntegration({ remote: () => remote.promise });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(groupPayload('这次支付失败，帮忙排查一下', 'msg-e2e-cancel-1'));
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('正在核对服务端信息')));
  harness.cli.push(groupPayload('/stop', 'msg-e2e-cancel-2'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('已停止当前诊断')));
  await waitUntil(() => harness.cli.closedCards.includes('card-1'));

  remote.resolve(completedRemote());
  await waitUntil(async () => (await harness.conversation()).messages.some((message) =>
    message.role === 'assistant' && message.response_context?.stage === 'answer'),
  );
  await sleep(80);
  assert.equal(harness.cli.sent.some((m) => m.text.includes('服务端要求接口必须传 stu_id')), false);
  const saved = await harness.conversation();
  const draft = saved.messages.find((message) => message.response_context?.stage === 'preliminary')!;
  const late = saved.messages.find((message) => message.response_context?.stage === 'answer')!;
  assert.equal(draft.final_delivery?.status, 'cancelled');
  assert.equal(late.final_delivery?.status, 'cancelled');
  assert.match(late.content, /服务端要求接口必须传 stu_id/, '迟到回执仍保留在内部记录');
});

test('端到端：协查先完成、主轮后结束仍合并只发一次', async (t) => {
  const remote = deferred<CapabilityResult>();
  const gate = deferred<void>();
  const harness = await makeIntegration({
    remote: () => remote.promise,
    beforeCompleted: () => gate.promise,
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(groupPayload('这次支付失败，帮忙排查一下', 'msg-e2e-order-1'));
  await waitUntil(() => harness.sawToolExecution);
  remote.resolve(completedRemote());
  await sleep(60);
  assert.equal(harness.cli.sent.length, 0, '主轮未结束时不能出站');
  gate.resolve();
  await waitUntil(() => harness.cli.sent.length === 1);
  assert.match(harness.cli.sent[0]!.text, /服务端要求接口必须传 stu_id/);
  await sleep(100);
  assert.equal(harness.cli.sent.length, 1);
});
