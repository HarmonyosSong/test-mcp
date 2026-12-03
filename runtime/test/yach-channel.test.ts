import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { appendFollowupPendingNotice, formatYachFinalReply, stripBotMention, YachChannel } from '../src/channels/yach/channel.js';
import { IM_MESSAGE_LIMIT, type YachCli, type YachSendTarget } from '../src/channels/yach/cli.js';
import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { RuntimeConfig } from '../src/config.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import type { RunDiagnosisRoundInput, RunDiagnosisRoundResult } from '../src/diagnosis/run-round.js';
import { ChatMessageSchema, ConversationRecordSchema, type ConversationRecord } from '../src/domain/schemas.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { InMemoryRunAdmission } from '../src/orchestration/admission.js';
import { ProductNotFoundError, type ProductStore } from '../src/product/store.js';

test('知音楼发送校验后的最终回答全文，首行判定锚点即结论标签', () => {
  const text = '判定：可能定位\n启动白屏源于 LoginPage.ets:42 访问缺失字段抛出 TypeError。\n仍需补充：当前版本号。';
  const reply = formatYachFinalReply(text);

  assert.match(reply, /^判定：可能定位/);
  assert.match(reply, /LoginPage\.ets:42/);
  assert.match(reply, /补充：当前版本号/);
  assert.doesNotMatch(reply, /完整报告请打开工作台/);
});

test('步骤播报混在判定锚点前时，IM 只发锚点起的最终结论', () => {
  const text = '我会先加载定位技能并查询知识库。源码快照未绑定成功；我将重试。已获得播放日志。判定：可能定位\n'
    + '【给支持老师】\n该问题归属鸿蒙端，请同步鸿蒙客户端研发同学跟进。\n'
    + '【问题原因】\n现象：单曲循环播放中途自行停止。直接原因：播放器进度回调中断，'
    + '日志可见连续3s无新进度回调的插桩告警，isPlaying=true 但进度停滞。';
  const reply = formatYachFinalReply(text);
  assert.match(reply, /^判定：可能定位/);
  assert.match(reply, /【给支持老师】/);
  assert.doesNotMatch(reply, /我会先加载定位技能|源码快照未绑定成功；我将重试/);
});

test('结论正文在锚点之前（句尾锚点）时不误裁正文', () => {
  const text = '磨耳朵单曲循环停播是播放器进度回调中断导致的，日志可见连续3s无进度回调的插桩告警。判定：已定位';
  const reply = formatYachFinalReply(text);
  assert.match(reply, /磨耳朵单曲循环停播/);
  assert.match(reply, /判定：已定位/);
});

test('判定锚点缺失时只发兜底句，不放出未校验文本', () => {
  const info = formatYachFinalReply('判定：信息查询\n\n【学员信息】\nUID：5570040\n\n【最近登录设备（近3天）】\n- 最近 3 天未登录');
  assert.match(info, /^判定：信息查询/);
  assert.match(info, /最近 3 天未登录/);

  const reply = formatYachFinalReply('没有锚点的回答正文');
  assert.match(reply, /诊断已完成，请打开工作台查看详情/);
  assert.doesNotMatch(reply, /没有锚点的回答正文/);

  const empty = formatYachFinalReply('');
  assert.match(empty, /诊断已完成，请打开工作台查看详情/);
  const missing = formatYachFinalReply(null);
  assert.match(missing, /诊断已完成，请打开工作台查看详情/);
});

test('超长回答截断到 IM 上限，不再追加工作台链接', () => {
  const text = `判定：已定位\n${'很长的结论。'.repeat(2000)}`;
  const reply = formatYachFinalReply(text);
  assert.ok(reply.length <= IM_MESSAGE_LIMIT);
  assert.match(reply, /已截断/);
  assert.doesNotMatch(reply, /完整报告请打开工作台/);
});

test('协查在途时最终回复确定性追加提示行，不依赖模型记得写「初步」', () => {
  const reply = appendFollowupPendingNotice(formatYachFinalReply('判定：可能定位\n播放心跳超时阈值疑似过短。'));
  assert.match(reply, /^判定：可能定位/);
  assert.match(reply, /服务端协查进行中/);
  assert.match(reply, /无需重复提问/);
});

test('协查提示行优先保留：正文超长时先裁正文，整体不超 IM 上限', () => {
  const longBody = formatYachFinalReply(`判定：可能定位\n${'很长的结论。'.repeat(2000)}`);
  const reply = appendFollowupPendingNotice(longBody);
  assert.ok(reply.length <= IM_MESSAGE_LIMIT, `超长: ${reply.length}`);
  assert.match(reply, /已截断/);
  assert.ok(reply.trimEnd().endsWith('无需重复提问。'), '提示行必须完整保留在末尾');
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

/** 内存会话存储：id 按创建顺序可预期（conv-1、conv-2…），便于预占准入。 */
class FakeConversationStore {
  private readonly conversations = new Map<string, ConversationRecord>();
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
    return conversation;
  }

  async saveConversation(conversation: ConversationRecord): Promise<ConversationRecord> {
    this.conversations.set(conversation.id, conversation);
    return conversation;
  }
}

interface Harness {
  channel: YachChannel;
  cli: FakeYachCli;
  admission: InMemoryRunAdmission;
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
  });
  return {
    conversation,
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
    runRound: async (input) => {
      runCalls.push(input);
      return options.runRound(input);
    },
  });
  const cleanup = async () => {
    await channel.close();
    await rm(directory, { recursive: true, force: true });
  };
  return { channel, cli, admission, runCalls, cleanup };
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
  await waitUntil(() => harness.cli.sent.some((m) => m.text.includes('判定：信息查询')));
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
    runRound: async (input) => {
      const result = await blocked;
      return { ...result, conversation: input.conversation };
    },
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
