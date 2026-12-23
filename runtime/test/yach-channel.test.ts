import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { formatYachFinalReply, stripBotMention, YachChannel } from '../src/channels/yach/channel.js';
import { IM_MESSAGE_LIMIT, YachCliError, type YachCli, type YachSendTarget } from '../src/channels/yach/cli.js';
import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { RuntimeConfig } from '../src/config.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import type { CompassFollowupSettlement, RunDiagnosisRoundInput, RunDiagnosisRoundOptions, RunDiagnosisRoundResult } from '../src/diagnosis/run-round.js';
import { ChatMessageSchema, ConversationRecordSchema, type ChatMessage, type ConversationRecord } from '../src/domain/schemas.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { InMemoryRunAdmission } from '../src/orchestration/admission.js';
import { ConversationWriteConflictError, ProductNotFoundError, type ProductStore } from '../src/product/store.js';

test('知音楼发送校验后的最终回答全文，展示移除首行系统判定锚点', () => {
  const text = '判定：可能定位\n启动白屏源于 LoginPage.ets:42 访问缺失字段抛出 TypeError。\n仍需补充：当前版本号。';
  const reply = formatYachFinalReply(text);

  assert.doesNotMatch(reply, /判定：/);
  assert.match(reply, /^启动白屏源于 LoginPage\.ets:42/);
  assert.match(reply, /补充：当前版本号/);
  assert.doesNotMatch(reply, /完整报告请打开工作台/);
});

test('步骤播报混在判定锚点前时，IM 只发锚点起的最终结论', () => {
  const text = '我会先加载定位技能并查询知识库。源码快照未绑定成功；我将重试。已获得播放日志。判定：可能定位\n'
    + '【给支持老师】\n该问题归属鸿蒙端，请同步鸿蒙客户端研发同学跟进。\n'
    + '【问题原因】\n现象：单曲循环播放中途自行停止。直接原因：播放器进度回调中断，'
    + '日志可见连续3s无新进度回调的插桩告警，isPlaying=true 但进度停滞。';
  const reply = formatYachFinalReply(text);
  assert.doesNotMatch(reply, /判定：/);
  assert.match(reply, /【给支持老师】/);
  assert.doesNotMatch(reply, /我会先加载定位技能|源码快照未绑定成功；我将重试/);
});

test('结论正文在锚点之前（句尾锚点）时不误裁正文', () => {
  const text = '磨耳朵单曲循环停播是播放器进度回调中断导致的，日志可见连续3s无进度回调的插桩告警。判定：已定位';
  const reply = formatYachFinalReply(text);
  assert.match(reply, /磨耳朵单曲循环停播/);
  assert.doesNotMatch(reply, /判定：已定位/);
});

test('判定锚点缺失时只发兜底句，不放出未校验文本', () => {
  const info = formatYachFinalReply('判定：信息查询\n\n【学员信息】\nUID：5570040\n\n【最近登录设备（近3天）】\n- 最近 3 天未登录');
  assert.doesNotMatch(info, /判定：/);
  assert.match(info, /最近 3 天未登录/);

  const reply = formatYachFinalReply('没有锚点的回答正文');
  assert.match(reply, /已处理，请打开工作台查看详情/);
  assert.doesNotMatch(reply, /没有锚点的回答正文/);

  const empty = formatYachFinalReply('');
  assert.match(empty, /已处理，请打开工作台查看详情/);
  const missing = formatYachFinalReply(null);
  assert.match(missing, /已处理，请打开工作台查看详情/);
});

test('超长回答截断到 IM 上限，不再追加工作台链接', () => {
  const text = `判定：已定位\n${'很长的结论。'.repeat(2000)}`;
  const reply = formatYachFinalReply(text);
  assert.ok(reply.length <= IM_MESSAGE_LIMIT);
  assert.match(reply, /已截断/);
  assert.doesNotMatch(reply, /完整报告请打开工作台/);
});

test('群聊 @机器人 前缀剥除：指令与归档识别基于净文本', () => {
  assert.equal(stripBotMention('@beta-培优问题排查助手 /new', 'beta-培优问题排查助手'), '/new');
  assert.equal(stripBotMention('@beta-培优问题排查助手 问题分析正确', 'beta-培优问题排查助手'), '问题分析正确');
  // 多机器人名（逗号分隔配置）按任一匹配。
  assert.equal(stripBotMention('@助手二号 /stop', 'beta-培优问题排查助手,助手二号'), '/stop');
  // 私聊/无 @ 前缀的消息原样保留；@ 的是别人则不剥。
  assert.equal(stripBotMention('/new', 'beta-培优问题排查助手'), '/new');
  assert.equal(stripBotMention('@宋一博 看一下', 'beta-培优问题排查助手'), '@宋一博 看一下');
});

// —— 实例级夹具：知音楼 admission 准入接线（Task 2）——

type SentMarkdown = { target: YachSendTarget; text: string };

/** 假 CLI：事件队列由测试推送，发送/卡片调用全部记录，不触碰外部进程。 */
class FakeYachCli {
  readonly sent: SentMarkdown[] = [];
  readonly cardPushes: Array<{ cardId: string; content: string }> = [];
  readonly closedCards: string[] = [];
  sendAttempts = 0;
  sendErrors: Error[] = [];
  createError: Error | null = null;
  private cardSeq = 0;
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
    this.sendAttempts += 1;
    const error = this.sendErrors.shift();
    if (error) throw error;
    this.sent.push({ target, text });
  }

  async createCard(_target: YachSendTarget): Promise<string> {
    if (this.createError) throw this.createError;
    this.cardSeq += 1;
    return `card-${this.cardSeq}`;
  }

  async pushCard(cardId: string, content: string): Promise<void> {
    this.cardPushes.push({ cardId, content });
  }

  async closeCard(cardId: string): Promise<void> {
    this.closedCards.push(cardId);
  }
  async groupHistory(): Promise<unknown[]> {
    return [];
  }

  async close(): Promise<void> {
    this.closed = true;
    this.notify?.();
  }
}

/** 内存会话存储：id 按创建顺序可预期（conv-1、conv-2…），便于预占准入。 */
class FakeConversationStore {
  private readonly conversations = new Map<string, ConversationRecord>();
  private readonly hashes = new Map<string, string>();
  private sequence = 0;

  async getConversation(id: string): Promise<ConversationRecord> {
    const conversation = this.conversations.get(id);
    if (!conversation) throw new ProductNotFoundError(`conversation not found: ${id}`);
    return conversation;
  }

  async createConversation(input: Partial<ConversationRecord> = {}): Promise<ConversationRecord> {
    this.sequence += 1;
    const conversation = ConversationRecordSchema.parse({
      ...input,
      id: input.id ?? `conv-${this.sequence}`,
      messages: input.messages ?? [],
      messages_state: input.messages_state ?? [],
      evidence_state: input.evidence_state ?? {},
    });
    this.conversations.set(conversation.id, conversation);
    this.hashes.set(conversation.id, '0');
    return conversation;
  }

  async saveConversation(conversation: ConversationRecord): Promise<ConversationRecord> {
    this.conversations.set(conversation.id, conversation);
    this.hashes.set(conversation.id, String(Number(this.hashes.get(conversation.id) ?? '0') + 1));
    return conversation;
  }

  async getConversationWithHash(id: string): Promise<{ record: ConversationRecord; recordHash: string }> {
    const record = await this.getConversation(id);
    return { record, recordHash: this.hashes.get(id) ?? '0' };
  }

  async saveConversationCAS(
    conversation: ConversationRecord,
    recordHash: string,
  ): Promise<{ record: ConversationRecord; recordHash: string }> {
    const current = this.hashes.get(conversation.id) ?? '0';
    if (current !== recordHash) {
      throw new ConversationWriteConflictError('write conflict', {
        record: await this.getConversation(conversation.id),
        recordHash: current,
      });
    }
    const nextHash = String(Number(current) + 1);
    this.conversations.set(conversation.id, conversation);
    this.hashes.set(conversation.id, nextHash);
    return { record: conversation, recordHash: nextHash };
  }
}

interface Harness {
  channel: YachChannel;
  cli: FakeYachCli;
  admission: InMemoryRunAdmission;
  store: FakeConversationStore;
  runCalls: RunDiagnosisRoundInput[];
  cleanup: () => Promise<void>;
}

function makeGroupPayload(text: string, messageId: string): Record<string, unknown> {
  return {
    msgtype: 'text',
    conversationType: '2',
    msgId: messageId,
    conversationId: 'group-1',
    senderUUid: 'sender-1',
    createAt: Math.floor(Date.now() / 1000),
    content: text,
    userJson: { workCode: 'w12345', name: '张三' },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean, timeoutMs = 4_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await sleep(15);
  }
}

function fakeRoundResult(
  conversation: ConversationRecord,
  terminal: 'completed' | 'failed',
): RunDiagnosisRoundResult {
  const assistantMessage = ChatMessageSchema.parse({
    id: `assistant-${conversation.id}`,
    role: 'assistant',
    content: terminal === 'completed' ? '判定：信息查询\n测试结论' : '',
    status: terminal,
    error: terminal === 'failed' ? '持久化失败' : null,
    final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
  });
  const nextConversation: ConversationRecord = {
    ...conversation,
    messages: [...conversation.messages, assistantMessage],
  };
  return {
    conversation: nextConversation,
    assistantMessage,
    runId: `run-${conversation.id}`,
    terminal,
    terminalPersisted: terminal === 'completed',
    text: assistantMessage.content,
    compassFollowupPending: false,
  };
}

async function makeHarness(options: {
  maxRuns?: number;
  waitSeconds?: number;
  diagnosisOptions?: RunDiagnosisRoundOptions;
  runRound: (input: RunDiagnosisRoundInput) => Promise<RunDiagnosisRoundResult>;
}): Promise<Harness> {
  const directory = await mkdtemp(join(tmpdir(), 'yach-admission-'));
  const cli = new FakeYachCli();
  const admission = new InMemoryRunAdmission(options.maxRuns ?? 2);
  const store = new FakeConversationStore();
  const runCalls: RunDiagnosisRoundInput[] = [];
  const config = {
    yachEnabled: true,
    yachAppKey: 'app-key',
    yachAppSecret: 'app-secret',
    yachCliPath: 'yach-cli',
    yachBotName: '培优问题排查助手',
    yachSessionMappingFile: join(directory, 'session-mapping.json'),
    yachAdmissionWaitSeconds: options.waitSeconds ?? 600,
  } as unknown as RuntimeConfig;
  const channel = new YachChannel({
    config,
    store: store as unknown as ProductStore,
    admission,
    cli: cli as unknown as YachCli,
    diagnosisAgent: {} as DiagnosisAgent,
    capabilities: {} as CapabilityMcp,
    modelConfiguration: { enabled: true } as ModelConfiguration,
    diagnosisOptions: options.diagnosisOptions,
    runRound: async (input) => {
      runCalls.push(input);
      const result = await options.runRound(input);
      // 测试夹具把主轮终态落库：最终发送认领依赖持久化消息状态。
      await store.saveConversation(result.conversation);
      return result;
    },
  });
  const cleanup = async () => {
    await channel.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { channel, cli, admission, store, runCalls, cleanup };
}

test('知音楼准入：会话在跑时新消息进入等待循环，释放后被唤醒开跑', async (t) => {
  const harness = await makeHarness({
    waitSeconds: 5,
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => harness.cleanup());

  // 预占会话准入（模拟另一渠道在跑同会话）；fake store 首个会话 id=conv-1。
  await harness.admission.acquire({ conversationId: 'conv-1', runId: 'holder' });
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-wait-1'));

  // 等待期间：不回复「系统繁忙」、不开跑。
  await sleep(200);
  assert.equal(harness.runCalls.length, 0);
  assert.equal(harness.cli.sent.some((m) => m.text.includes('系统繁忙')), false);

  // 持有者释放 → 等待循环被唤醒 → 开跑并回复终稿。
  await harness.admission.release('holder');
  await waitUntil(() => harness.runCalls.length === 1);
  assert.equal(harness.runCalls[0]!.conversation.id, 'conv-1');
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('测试结论')));
});

test('知音楼准入：全局满等待超时回复「系统繁忙，请稍后再发」，诊断不开跑', async (t) => {
  const harness = await makeHarness({
    maxRuns: 1,
    waitSeconds: 1,
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => harness.cleanup());
  await harness.admission.acquire({ conversationId: 'other-conv', runId: 'holder' });
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-busy-1'));

  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('系统繁忙，请稍后再发')), 6_000);
  assert.equal(harness.runCalls.length, 0);
  // 未泄漏：全局仍只有 holder 一个活跃 grant。
  assert.equal(harness.admission.activeRunCount, 1);
});

test('知音楼准入：等待准入期间 /stop 取消等待，诊断不开跑且不残留 grant', async (t) => {
  const harness = await makeHarness({
    waitSeconds: 30,
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => harness.cleanup());
  await harness.admission.acquire({ conversationId: 'conv-1', runId: 'holder' });
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-stop-1'));
  await sleep(200); // 让 handleEvent 进入等待循环
  harness.cli.push(makeGroupPayload('/stop', 'msg-stop-2'));

  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('已停止当前诊断')));
  // 释放持有者后也不再开跑：aborted 的等待不会再 acquire。
  await harness.admission.release('holder');
  await sleep(250);
  assert.equal(harness.runCalls.length, 0);
  assert.equal(harness.admission.activeRunCount, 0);
});

test('知音楼准入：终态持久化失败路径也在 finally 释放 grant，不泄漏准入', async (t) => {
  let releaseRound!: (result: RunDiagnosisRoundResult) => void;
  const blocked = new Promise<RunDiagnosisRoundResult>((resolve) => { releaseRound = resolve; });
  const harness = await makeHarness({
    waitSeconds: 5,
    runRound: async () => blocked,
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-leak-1'));

  await waitUntil(() => harness.runCalls.length === 1);
  const conversationId = harness.runCalls[0]!.conversation.id;
  // 轮次在跑时必须持有 grant。
  assert.equal(await harness.admission.isConversationBusy(conversationId), true);

  releaseRound(fakeRoundResult(harness.runCalls[0]!.conversation, 'failed'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('诊断失败')));
  assert.equal(await harness.admission.isConversationBusy(conversationId), false);
  assert.equal(harness.admission.activeRunCount, 0);
});


test('查询型证据不足终稿不挂故障归档，展示移除系统锚点与已注册引用', async (t) => {
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：证据不足\n接口参数仍需核实（ev-aaaaaaaaaaaaaaaa）。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'explanation', stage: 'answer', question_message_id: 'u1',
      };
      result.conversation.evidence_state = { entries: [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external', source: 'compass:compass_followup' }] };
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('这个接口有哪些必填参数', 'msg-query-1'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('接口参数仍需核实')));
  const text = harness.cli.sent.find((m) => m.text.includes('接口参数仍需核实'))!.text;
  assert.doesNotMatch(text, /判定：/);
  assert.doesNotMatch(text, /ev-aaaaaaaaaaaaaaaa/);
  assert.doesNotMatch(text, /【问题归档】/);
});

test('故障型终稿挂归档且展示不带系统锚点', async (t) => {
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：已定位\n登录页读取空配置导致白屏。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'incident', stage: 'answer', question_message_id: 'u1',
      };
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏了', 'msg-fault-1'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('登录页读取空配置')));
  const text = harness.cli.sent.find((m) => m.text.includes('登录页读取空配置'))!.text;
  assert.doesNotMatch(text, /判定：/);
  assert.match(text, /【问题归档】/);
});

test('排队时进度卡更新真实排队提示，释放后运行并关闭；排队超时关闭卡片', async (t) => {
  const harness = await makeHarness({
    waitSeconds: 5,
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => harness.cleanup());
  await harness.admission.acquire({ conversationId: 'conv-1', runId: 'holder' });
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-queue-1'));
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('当前请求较多，问题已排队')));
  assert.equal(harness.runCalls.length, 0);
  await harness.admission.release('holder');
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('测试结论')));
  await waitUntil(() => harness.cli.closedCards.includes('card-1'));

  const timeoutHarness = await makeHarness({
    maxRuns: 1,
    waitSeconds: 1,
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => timeoutHarness.cleanup());
  await timeoutHarness.admission.acquire({ conversationId: 'other', runId: 'holder' });
  timeoutHarness.channel.start();
  timeoutHarness.cli.push(makeGroupPayload('启动白屏', 'msg-queue-timeout'));
  await waitUntil(() => timeoutHarness.cli.sent.some((m) => m.text.includes('系统繁忙，请稍后再发')), 6_000);
  assert.ok(timeoutHarness.cli.cardPushes.some((p) => p.content.includes('排队超时，未开始处理')));
  assert.ok(timeoutHarness.cli.cardPushes.some((p) => p.content.includes('当前请求较多，问题已排队')));
  assert.equal(timeoutHarness.cli.closedCards.length, 1);
});

const completedOutcome = {
  state: 'completed' as const,
  text: '字段必填',
  taskId: 'task-1',
  contextId: 'ctx-1',
  truncated: false,
  limitations: [],
  durationMs: 1,
};

test('协查等待期间只更新进度卡，完成后只发送一份合并终稿', async (t) => {
  let resolveSettlement!: (value: CompassFollowupSettlement | null) => void;
  let finalConversation!: ConversationRecord;
  let finalMessage!: ChatMessage;
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：信息查询\n内部初稿不应出站。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'explanation', stage: 'preliminary', question_message_id: 'user-original',
      };
      result.assistantMessage.final_delivery = { status: 'waiting_consult', updated_at: new Date().toISOString() };
      result.compassFollowupPending = true;
      const question = ChatMessageSchema.parse({ id: 'user-original', role: 'user', content: '这个接口有哪些必填参数' });
      finalMessage = ChatMessageSchema.parse({
        id: 'assistant-final',
        role: 'assistant',
        content: '判定：信息查询\n服务端要求字段必填（ev-aaaaaaaaaaaaaaaa）。',
        response_context: {
          intent: 'explanation', stage: 'answer',
          question_message_id: question.id, parent_message_id: result.assistantMessage.id,
        },
        final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
        tool_usage: { parent_message_id: result.assistantMessage.id },
      });
      finalConversation = {
        ...result.conversation,
        messages: [question, result.assistantMessage, finalMessage],
        evidence_state: {
          entries: [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external', source: 'compass:compass_followup' }],
        },
      };
      result.followupSettlement = new Promise<CompassFollowupSettlement | null>((resolve) => {
        resolveSettlement = resolve;
      });
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('这个接口有哪些必填参数', 'msg-single-1'));

  await waitUntil(() => harness.runCalls.length === 1);
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('正在核对服务端信息，完成后统一回复')));
  assert.equal(harness.cli.sent.length, 0, '等待协查期间不得发送内部初稿');
  assert.equal(harness.cli.sent.some((m) => m.text.includes('内部初稿')), false);

  await harness.store.saveConversation(finalConversation);
  resolveSettlement({ conversation: finalConversation, message: finalMessage, outcome: completedOutcome });
  await waitUntil(() => harness.cli.sent.length === 1);
  const text = harness.cli.sent[0]!.text;
  assert.match(text, /服务端要求字段必填/);
  assert.doesNotMatch(text, /内部初稿|补充刚才|判定：|ev-aaaaaaaaaaaaaaaa/);
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('已回复')));
  const saved = await harness.store.getConversation(finalConversation.id);
  assert.equal(saved.messages.find((m) => m.id === finalMessage.id)?.final_delivery?.status, 'sent');
});

test('协查先于主轮返回时合并一次发送，旧回调不会二次出站', async (t) => {
  let oldCallbackCalls = 0;
  const harness = await makeHarness({
    diagnosisOptions: {
      onCompassFollowupSettled: () => { oldCallbackCalls += 1; },
    },
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：信息查询\n初稿不出站。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'explanation', stage: 'preliminary', question_message_id: 'user-original',
      };
      result.assistantMessage.final_delivery = { status: 'waiting_consult', updated_at: new Date().toISOString() };
      result.compassFollowupPending = true;
      const question = ChatMessageSchema.parse({ id: 'user-original', role: 'user', content: '这个接口有哪些必填参数' });
      const finalMessage = ChatMessageSchema.parse({
        id: 'assistant-fast-final',
        role: 'assistant',
        content: '判定：信息查询\n服务端快速返回：字段必填。',
        response_context: {
          intent: 'explanation', stage: 'answer',
          question_message_id: question.id, parent_message_id: result.assistantMessage.id,
        },
        final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
        tool_usage: { parent_message_id: result.assistantMessage.id },
      });
      const finalConversation = {
        ...result.conversation,
        messages: [question, result.assistantMessage, finalMessage],
      };
      result.conversation = finalConversation;
      result.followupSettlement = Promise.resolve({
        conversation: finalConversation, message: finalMessage, outcome: completedOutcome,
      });
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('这个接口有哪些必填参数', 'msg-fast-1'));

  await waitUntil(() => harness.cli.sent.length === 1);
  assert.match(harness.cli.sent[0]!.text, /服务端快速返回：字段必填/);
  assert.doesNotMatch(harness.cli.sent[0]!.text, /初稿不出站/);
  assert.equal(oldCallbackCalls, 0, '旧协查回调必须被渠道剥离');
  await sleep(150);
  assert.equal(harness.cli.sent.length, 1, '不得重复发送');
  assert.equal(harness.cli.sendAttempts, 1);
});

test('协查失败或超时只发送一份带缺口的最终答复', async (t) => {
  let resolveSettlement!: (value: CompassFollowupSettlement | null) => void;
  let finalConversation!: ConversationRecord;
  let finalMessage!: ChatMessage;
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：证据不足\n内部初稿不发送。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'incident', stage: 'preliminary', question_message_id: 'user-original',
      };
      result.assistantMessage.final_delivery = { status: 'waiting_consult', updated_at: new Date().toISOString() };
      result.compassFollowupPending = true;
      const question = ChatMessageSchema.parse({ id: 'user-original', role: 'user', content: '支付为什么失败' });
      finalMessage = ChatMessageSchema.parse({
        id: 'assistant-timeout-final',
        role: 'assistant',
        content: '判定：证据不足\n目前还没有取得可确认的服务端结论，先保留已确认的事实与缺口。',
        response_context: {
          intent: 'incident', stage: 'answer',
          question_message_id: question.id, parent_message_id: result.assistantMessage.id,
        },
        final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
        tool_usage: { parent_message_id: result.assistantMessage.id },
      });
      finalConversation = { ...result.conversation, messages: [question, result.assistantMessage, finalMessage] };
      result.followupSettlement = new Promise<CompassFollowupSettlement | null>((resolve) => {
        resolveSettlement = resolve;
      });
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('支付为什么失败', 'msg-timeout-1'));
  await waitUntil(() => harness.runCalls.length === 1);
  await harness.store.saveConversation(finalConversation);
  resolveSettlement({
    conversation: finalConversation,
    message: finalMessage,
    outcome: {
      state: 'failed', text: '', taskId: null, contextId: null,
      truncated: false, limitations: [], durationMs: 600_000, error: 'Compass A2A timed out after 600s',
    },
  });
  await waitUntil(() => harness.cli.sent.length === 1);
  const text = harness.cli.sent[0]!.text;
  assert.match(text, /目前还没有取得可确认的服务端结论/);
  assert.doesNotMatch(text, /内部初稿不发送/);
  await sleep(100);
  assert.equal(harness.cli.sendAttempts, 1);
});

test('/stop 在协查等待期间立即关闭进度卡，迟到回执留档且不再出站', async (t) => {
  let resolveSettlement!: (value: CompassFollowupSettlement | null) => void;
  let lateConversation!: ConversationRecord;
  let lateMessage!: ChatMessage;
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：信息查询\n内部初稿。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'explanation', stage: 'preliminary', question_message_id: 'user-original',
      };
      result.assistantMessage.final_delivery = { status: 'waiting_consult', updated_at: new Date().toISOString() };
      result.compassFollowupPending = true;
      const question = ChatMessageSchema.parse({ id: 'user-original', role: 'user', content: '这个接口有哪些必填参数' });
      lateMessage = ChatMessageSchema.parse({
        id: 'assistant-late',
        role: 'assistant',
        content: '判定：信息查询\n迟到的服务端回执不应出站。',
        response_context: {
          intent: 'explanation', stage: 'answer',
          question_message_id: question.id, parent_message_id: result.assistantMessage.id,
        },
        final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
        tool_usage: { parent_message_id: result.assistantMessage.id },
      });
      lateConversation = {
        ...result.conversation,
        messages: [question, result.assistantMessage, lateMessage],
      };
      result.followupSettlement = new Promise<CompassFollowupSettlement | null>((resolve) => {
        resolveSettlement = resolve;
      });
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('这个接口有哪些必填参数', 'msg-stop-wait-1'));
  await waitUntil(() => harness.runCalls.length === 1);
  await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes('正在核对服务端信息')));
  harness.cli.push(makeGroupPayload('/stop', 'msg-stop-wait-2'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('已停止当前诊断')));
  await waitUntil(() => harness.cli.closedCards.includes('card-1'));
  const latest = await harness.store.getConversation(lateConversation.id);
  lateConversation = { ...latest, messages: [...latest.messages, lateMessage] };
  await harness.store.saveConversation(lateConversation);
  resolveSettlement({ conversation: lateConversation, message: lateMessage, outcome: completedOutcome });
  await sleep(150);
  assert.equal(harness.cli.sent.some((m) => m.text.includes('迟到的服务端回执')), false);
  assert.equal(harness.cli.sent.some((m) => m.text.includes('内部初稿')), false);
  const saved = await harness.store.getConversation(lateConversation.id);
  assert.ok(saved.messages.some((m) => m.id === lateMessage.id), '迟到回执保留在会话记录中');
  assert.equal(saved.messages.find((m) => m.id === `assistant-${lateConversation.id}`)?.final_delivery?.status, 'cancelled');
});

test('/stop 在主轮调查期间立即关闭进度卡并取消发送', async (t) => {
  let resolveRound!: (result: RunDiagnosisRoundResult) => void;
  const harness = await makeHarness({
    runRound: async () => new Promise<RunDiagnosisRoundResult>((resolve) => {
      resolveRound = resolve;
    }),
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-stop-main-1'));
  await waitUntil(() => harness.runCalls.length === 1);
  await waitUntil(() => harness.cli.cardPushes.length > 0);
  harness.cli.push(makeGroupPayload('/stop', 'msg-stop-main-2'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('已停止当前诊断')));
  await waitUntil(() => harness.cli.closedCards.includes('card-1'));
  resolveRound(fakeRoundResult(harness.runCalls[0]!.conversation, 'completed'));
  await sleep(150);
  assert.equal(harness.cli.sent.some((m) => m.text.includes('测试结论')), false);
  const conversation = await harness.store.getConversation(harness.runCalls[0]!.conversation.id);
  assert.equal(conversation.messages.at(-1)?.final_delivery?.status, 'cancelled');
});

test('主轮失败只发送一次固定失败提示，迟到协查回执不另发正文', async (t) => {
  let resolveSettlement!: (value: CompassFollowupSettlement | null) => void;
  let lateConversation!: ConversationRecord;
  let lateMessage!: ChatMessage;
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'failed');
      const question = ChatMessageSchema.parse({ id: 'user-original', role: 'user', content: '支付为什么失败' });
      lateMessage = ChatMessageSchema.parse({
        id: 'assistant-late-after-fail',
        role: 'assistant',
        content: '判定：信息查询\n迟到的正常结论不应补发。',
        final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
      });
      lateConversation = {
        ...result.conversation,
        messages: [question, result.assistantMessage, lateMessage],
      };
      result.compassFollowupPending = true;
      result.followupSettlement = new Promise<CompassFollowupSettlement | null>((resolve) => {
        resolveSettlement = resolve;
      });
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('支付为什么失败', 'msg-fail-main-1'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('诊断失败')));
  await harness.store.saveConversation(lateConversation);
  resolveSettlement({ conversation: lateConversation, message: lateMessage, outcome: completedOutcome });
  await sleep(150);
  assert.equal(harness.cli.sent.filter((m) => m.text.includes('诊断失败')).length, 1);
  assert.equal(harness.cli.sent.some((m) => m.text.includes('迟到的正常结论')), false);
  assert.equal(harness.cli.sendAttempts, 1);
});

test('主轮抛出异常时，渠道级失败兜底也先持久化并认领终稿', async (t) => {
  const harness = await makeHarness({
    runRound: async () => {
      throw new Error('fixture: diagnosis crashed');
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-channel-error-1'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('诊断失败：服务调用异常')));
  assert.equal(harness.cli.sendAttempts, 1);
  const conversation = await harness.store.getConversation('conv-1');
  const message = conversation.messages.find((item) => item.role === 'assistant');
  assert.ok(message, '渠道异常需要留下可审计的终稿消息');
  assert.equal(message?.final_delivery?.status, 'sent');
  await sleep(100);
  assert.equal(harness.cli.sendAttempts, 1, '异常路径不得绕过认领导致重复发送');
});

test('协查收尾返回空结果时不发送正在核对中的初稿', async (t) => {
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      result.assistantMessage.content = '判定：证据不足\n正在核对服务端信息，完成后统一回复。';
      result.text = result.assistantMessage.content;
      result.assistantMessage.response_context = {
        intent: 'incident', stage: 'preliminary', question_message_id: 'user-consult-null',
      };
      result.assistantMessage.final_delivery = { status: 'waiting_consult', updated_at: new Date().toISOString() };
      result.compassFollowupPending = true;
      result.followupSettlement = Promise.resolve(null);
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('支付为什么失败', 'msg-consult-null-1'));
  await waitUntil(() => harness.cli.sent.length === 1);
  const text = harness.cli.sent[0]!.text;
  assert.match(text, /目前还没有取得可确认的服务端结论/);
  assert.doesNotMatch(text, /正在核对服务端信息|完成后统一回复/);
  const conversation = await harness.store.getConversation('conv-1');
  const message = conversation.messages.find((item) => item.role === 'assistant');
  assert.equal(message?.final_delivery?.status, 'sent');
  assert.match(message?.content ?? '', /目前还没有取得可确认的服务端结论/);
});

for (const scenario of [
  {
    name: '平台明确失败',
    error: new YachCliError('platform rejected'),
    status: 'failed',
    detail: 'platform_error',
    progress: '发送失败',
  },
  {
    name: '发送超时结果未知',
    error: new Error('request timeout'),
    status: 'unknown',
    detail: 'timeout',
    progress: '发送状态未知',
  },
] as const) {
  test(`最终发送${scenario.name}：状态如实记录且不重试`, async (t) => {
    const harness = await makeHarness({
      runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
    });
    t.after(() => harness.cleanup());
    harness.cli.sendErrors.push(scenario.error);
    harness.channel.start();
    harness.cli.push(makeGroupPayload('启动白屏', `msg-send-${scenario.status}`));
    await waitUntil(() => harness.cli.cardPushes.some((p) => p.content.includes(scenario.progress)));
    const conversation = await harness.store.getConversation('conv-1');
    const message = conversation.messages.find((m) => m.role === 'assistant')!;
    assert.equal(message.final_delivery?.status, scenario.status);
    assert.equal(message.final_delivery?.error, scenario.detail);
    assert.equal(harness.cli.sendAttempts, 1);
    assert.equal(harness.cli.sent.length, 0);
    await sleep(120);
    assert.equal(harness.cli.sendAttempts, 1, '不得盲目重试或改发另一份结论');
  });
}

test('进度卡创建失败不阻塞最终正文，首屏普通消息兜底只发一次', async (t) => {
  const harness = await makeHarness({
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => harness.cleanup());
  harness.cli.createError = new YachCliError('card create failed');
  harness.channel.start();
  harness.cli.push(makeGroupPayload('启动白屏', 'msg-card-fail-1'));
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('测试结论')));
  assert.equal(harness.cli.sent.filter((m) => m.text.includes('收到，我来核实一下')).length, 1);
  assert.equal(harness.cli.sent.filter((m) => m.text.includes('测试结论')).length, 1);
  assert.equal(harness.cli.sent.length, 2);
});

test('重复入站事件只触发一次诊断与一次最终发送', async (t) => {
  const harness = await makeHarness({
    runRound: async (input) => fakeRoundResult(input.conversation, 'completed'),
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  const payload = makeGroupPayload('启动白屏', 'msg-dup-1');
  harness.cli.push(payload);
  harness.cli.push(payload);
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('测试结论')));
  await sleep(120);
  assert.equal(harness.runCalls.length, 1);
  assert.equal(harness.cli.sent.filter((m) => m.text.includes('测试结论')).length, 1);
});

test('协查等待期间新问题进入排队，原问题与回执不混用', async (t) => {
  let resolveFirst!: (value: CompassFollowupSettlement | null) => void;
  let firstFinalConversation: ConversationRecord | undefined;
  let firstFinalMessage: ChatMessage | undefined;
  const harness = await makeHarness({
    runRound: async (input) => {
      const result = fakeRoundResult(input.conversation, 'completed');
      if (input.content.includes('第一个问题')) {
        result.assistantMessage.content = '判定：信息查询\n第一题内部初稿。';
        result.text = result.assistantMessage.content;
        result.assistantMessage.response_context = {
          intent: 'explanation', stage: 'preliminary', question_message_id: 'first-q',
        };
        result.assistantMessage.final_delivery = { status: 'waiting_consult', updated_at: new Date().toISOString() };
        result.compassFollowupPending = true;
        const question = ChatMessageSchema.parse({ id: 'first-q', role: 'user', content: '第一个问题' });
        firstFinalMessage = ChatMessageSchema.parse({
          id: 'first-final',
          role: 'assistant',
          content: '判定：信息查询\n第一题最终答复。',
          response_context: {
            intent: 'explanation', stage: 'answer', question_message_id: question.id,
            parent_message_id: result.assistantMessage.id,
          },
          final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
          tool_usage: { parent_message_id: result.assistantMessage.id },
        });
        firstFinalConversation = {
          ...result.conversation,
          messages: [question, result.assistantMessage, firstFinalMessage],
        };
        result.followupSettlement = new Promise<CompassFollowupSettlement | null>((resolve) => {
          resolveFirst = resolve;
        });
      } else {
        result.assistantMessage.id = 'assistant-second';
        result.assistantMessage.content = '判定：信息查询\n第二题最终答复。';
        result.text = result.assistantMessage.content;
      }
      return result;
    },
  });
  t.after(() => harness.cleanup());
  harness.channel.start();
  harness.cli.push(makeGroupPayload('第一个问题', 'msg-queue-wait-1'));
  await waitUntil(() => harness.runCalls.length === 1);
  harness.cli.push(makeGroupPayload('第二个问题', 'msg-queue-wait-2'));
  await sleep(80);
  assert.equal(harness.runCalls.length, 1, '旧轮等待协查时不得并行开启新轮');
  assert.equal(harness.cli.sent.some((m) => m.text.includes('上一轮仍在诊断')), false, '首条排队不拒绝');

  await harness.store.saveConversation(firstFinalConversation!);
  resolveFirst({
    conversation: firstFinalConversation!,
    message: firstFinalMessage!,
    outcome: completedOutcome,
  });
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('第一题最终答复')));
  await waitUntil(() => harness.runCalls.length === 2);
  assert.equal(harness.runCalls[1]!.content, '第二个问题');
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('第二题最终答复')));
  assert.equal(harness.cli.sent.some((m) => m.text.includes('第一题') && m.text.includes('第二题')), false);
});
