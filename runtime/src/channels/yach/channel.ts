/** Yach IM channel: CLI event inbound + diagnosis + CLI markdown outbound. */

import { randomUUID } from 'node:crypto';

import type { RuntimeConfig } from '../../config.js';
import type { CapabilityMcp } from '../../capabilities/mcp.js';
import type { DiagnosisAgent } from '../../diagnosis/agent.js';
import { runDiagnosisRound, type RunDiagnosisRoundOptions } from '../../diagnosis/run-round.js';
import { extractCurrentQuestion } from './history.js';
import { formatYachDisplayReply, truncateYachMessage } from './display.js';
import { claimYachFinalDelivery, classifyYachSendFailure, updateYachFinalDelivery, waitForAbortable } from './delivery.js';
import type { ModelConfiguration } from '../../model/configuration.js';
import type { RunAdmission } from '../../orchestration/admission.js';
import { waitForAdmissionGrant } from '../../orchestration/admission-wait.js';
import { saveWithRetry } from '../../product/write-retry.js';
import { RESTART_EXPIRED_NOTICE } from '../../product/consultation-reconcile.js';
import type { ProductStore } from '../../product/store.js';
import { ChatMessageSchema, type ChatMessage, type ConversationRecord, type ResponseIntent } from '../../domain/schemas.js';
import { IM_MESSAGE_LIMIT, YachCli } from './cli.js';
import { buildGroupDiagnosisContent, summarizeGroupHistory } from './history.js';
import { isTopicSwitch } from './topic-switch.js';
import { yachHistory, yachInbound, yachInboundSkipped, yachOutbound } from './log.js';
import { InvalidYachEvent, parseYachEvent, peekWorkCode, type YachEvent } from './parse.js';
import { YachProgressCard } from './progress.js';
import { enrichSimulationLoginReply } from '../../capabilities/simulation-login-reply.js';
import { clearSimulationLoginTokens } from '../../capabilities/simulation-login-tokens.js';
import {
  appendArchiveSection,
  archiveAckText,
  findArchivableMessage,
  isFaultFinalAnswer,
  parseArchiveFeedback,
  type ArchiveVerdict,
} from './archive.js';
import { createSessionMappingStore, type SessionMappingStore } from './session-mapping-store.js';

const DEDUPE_LIMIT = 4096;
const DEDUPE_TTL_MS = 15 * 60 * 1000;

interface EmployeeSession {
  queue: YachEvent[];
  running: boolean;
  conversationId: string | null;
  abort: AbortController | null;
  /** 当前在跑轮次的进度卡：/stop 时立即收尾关闭，不等待在途请求返回。 */
  progress?: YachProgressCard;
  /** 群历史下界（秒）：/new 时设为当时时刻，其前的群消息不再注入新会话上下文。 */
  historyFloorSec: number | null;
}

function truncateReply(text: string): string {
  return truncateYachMessage(text, IM_MESSAGE_LIMIT);
}

/**
 * 知音楼最终回复：统一确定性展示适配（移除系统判定锚点与已注册引用）。
 * 展示不改变正文事实、数字、否定、范围与缺口；锚点缺失/空正文按意图降级。
 */
export function formatYachFinalReply(
  text: string | null | undefined,
  options: Parameters<typeof formatYachDisplayReply>[1] = {},
): string {
  return formatYachDisplayReply(text, options);
}

/** 群聊里 @机器人 的消息带「@机器人名 」前缀；剥掉后指令（/new、/stop）与归档识别才生效。 */
export function stripBotMention(text: string, botNames: string): string {
  for (const name of botNames.split(',').map((n) => n.trim()).filter(Boolean)) {
    if (text.startsWith(`@${name}`)) return text.slice(name.length + 1).trim();
  }
  return text;
}


function evidenceIdsForDisplay(
  message: { investigation?: { evidence?: Array<{ id: string }> }; followup_evidence?: { entries?: Array<{ id: string }> } },
  conversation: ConversationRecord,
  parent?: { investigation?: { evidence?: Array<{ id: string }> } },
): string[] {
  const ids = new Set<string>();
  for (const entry of message.investigation?.evidence ?? []) ids.add(entry.id);
  for (const entry of message.followup_evidence?.entries ?? []) ids.add(entry.id);
  for (const entry of parent?.investigation?.evidence ?? []) ids.add(entry.id);
  const stateEntries = (conversation.evidence_state as { entries?: Array<{ id?: string }> } | undefined)?.entries ?? [];
  for (const entry of stateEntries) if (entry?.id) ids.add(entry.id);
  return [...ids];
}

function originalQuestionForFollowup(
  message: { response_context?: { question_message_id?: string }; tool_usage?: Record<string, unknown> },
  conversation: ConversationRecord,
): string {
  const questionId = message.response_context?.question_message_id;
  const question = conversation.messages.find((item) => item.id === questionId && item.role === 'user');
  return question ? extractCurrentQuestion(question.content) : '';
}

const ACTIVE_FINAL_DELIVERY_STATUSES = new Set(['investigating', 'waiting_consult', 'ready']);
const CLOSED_FINAL_DELIVERY_STATUSES = new Set(['sending', 'sent', 'failed', 'unknown', 'cancelled', 'superseded']);

function consultationFailureText(intent: ResponseIntent | undefined): string {
  return `判定：${intent === 'incident' ? '证据不足' : '信息查询'}\n\n目前还没有取得可确认的服务端结论，先保留已确认的事实与缺口。`;
}

/**
 * 把渠道级异常落成一条可认领的终稿。发送前必须先有持久化消息和 CAS 状态，
 * 避免外层 catch 绕过 final_delivery 造成重复出站。
 */
async function persistYachChannelFailure(
  store: ProductStore,
  conversationId: string,
): Promise<{ conversation: ConversationRecord; message: ChatMessage } | null> {
  const fallback = '判定：工具异常\n\n诊断失败：服务调用异常，请稍后重试。';
  const newMessage = ChatMessageSchema.parse({
    id: `msg-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
    role: 'assistant',
    content: fallback,
    status: 'failed',
    error: 'channel_error',
    final_delivery: { status: 'ready', updated_at: new Date().toISOString() },
  });
  let targetId = newMessage.id;
  try {
    const saved = await saveWithRetry(store, conversationId, (latest) => {
      const existing = [...latest.messages].reverse().find((item) =>
        item.role === 'assistant' && item.final_delivery &&
        (ACTIVE_FINAL_DELIVERY_STATUSES.has(item.final_delivery.status)
          || CLOSED_FINAL_DELIVERY_STATUSES.has(item.final_delivery.status)));
      if (existing) {
        targetId = existing.id;
        if (existing.final_delivery && ACTIVE_FINAL_DELIVERY_STATUSES.has(existing.final_delivery.status)) {
          existing.content = fallback;
          existing.status = 'failed';
          existing.error = 'channel_error';
          existing.final_delivery = { status: 'ready', updated_at: new Date().toISOString() };
        }
      } else {
        latest.messages.push(newMessage);
      }
      latest.updated_at = new Date().toISOString();
      return latest;
    });
    const message = saved.record.messages.find((item) => item.id === targetId);
    return message ? { conversation: saved.record, message } : null;
  } catch {
    return null;
  }
}

export interface YachChannelDeps {
  config: RuntimeConfig;
  store: ProductStore;
  diagnosisAgent: DiagnosisAgent;
  capabilities: CapabilityMcp;
  modelConfiguration: ModelConfiguration;
  /** 与 web 共用的准入闸：session.queue 管同员工同群串行，admission 管全局与会话级互斥。 */
  admission: RunAdmission;
  /** 测试注入口子：缺省时按配置创建真实 YachCli。 */
  cli?: YachCli;
  /** 测试注入口子：缺省时走真实 runDiagnosisRound（硬 import 不可 mock）。 */
  runRound?: typeof runDiagnosisRound;
  /** 与网页诊断共用：缺省时 IM 会走 legacy 路径，无法自动 Compass A2A。 */
  diagnosisOptions?: RunDiagnosisRoundOptions;
}

export class YachChannel {
  private readonly cli: YachCli;
  private readonly runRound: typeof runDiagnosisRound;
  private readonly sessions = new Map<string, EmployeeSession>();
  private readonly seen = new Map<string, number>();
  /** 群/私聊 → 会话 ID：落盘持久化，进程重启后同学员的追问仍能找回原会话。 */
  private readonly mapping: SessionMappingStore;
  private loop: Promise<void> | null = null;
  private closed = false;
  /** 进程内已补通知的 expired 协查 ID 集合：防同一进程重复启动补发。 */
  private readonly expiredNotified = new Set<string>();

  constructor(private readonly deps: YachChannelDeps) {
    const { config } = deps;
    this.cli = deps.cli ?? new YachCli({
      cliPath: config.yachCliPath,
      appKey: config.yachAppKey,
      appSecret: config.yachAppSecret,
    });
    this.runRound = deps.runRound ?? runDiagnosisRound;
    this.mapping = createSessionMappingStore(config.yachSessionMappingFile);
  }

  start(): void {
    if (this.loop) return;
    this.loop = this.consume();
    // 重启对账补通知：对账只落库对群不可见，承诺在群里发出就必须在群里兑现。
    void this.notifyExpiredConsultations().catch((error) => {
      yachInboundSkipped('expired_consultation_notify_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const session of this.sessions.values()) {
      session.abort?.abort();
      session.queue = [];
    }
    await this.cli.close();
    if (this.loop) await this.loop.catch(() => undefined);
  }

  private mappingKey(event: YachEvent): string {
    if (event.groupId) {
      return `im:${this.deps.config.yachAppKey}:g:${event.groupId}:${event.workCode}`;
    }
    return `im:${this.deps.config.yachAppKey}:${event.workCode}`;
  }

  private sessionKey(event: YachEvent): string {
    return event.groupId ? `${event.workCode}:g:${event.groupId}` : event.workCode;
  }

  private sessionFor(event: YachEvent): EmployeeSession {
    const key = this.sessionKey(event);
    let session = this.sessions.get(key);
    if (!session) {
      session = { queue: [], running: false, conversationId: null, abort: null, progress: undefined, historyFloorSec: null };
      this.sessions.set(key, session);
    }
    return session;
  }

  private rememberMessage(messageId: string): boolean {
    const now = Date.now();
    for (const [id, at] of this.seen) {
      if (now - at > DEDUPE_TTL_MS) this.seen.delete(id);
    }
    if (this.seen.has(messageId)) return false;
    this.seen.set(messageId, now);
    while (this.seen.size > DEDUPE_LIMIT) {
      const first = this.seen.keys().next().value;
      if (first === undefined) break;
      this.seen.delete(first);
    }
    return true;
  }

  private async reply(event: YachEvent, text: string): Promise<void> {
    try {
      await this.cli.sendMarkdown(event, text);
      yachOutbound(event, text, 'ok');
    } catch (error) {
      yachOutbound(event, text, 'error', error instanceof Error ? error.message : String(error));
      throw error;
    }
  }

  /**
   * 重启对账补通知：扫近 24h 内转 expired 且未补发过的 yach_im 会话，经 mapping 反查
   * 群/私聊补发同文案一次，发送成功后把 restart_notified_at 写回记录——去重持久化在
   * 数据上，真重启（新实例）不再重发（终审 Important 2）。仅落库对群不可见；窗口外
   * （>24h）的陈旧 expired 不补发，避免长时间停机后轰炸群聊。
   */
  async notifyExpiredConsultations(conversationId?: string): Promise<void> {
    const sinceMs = Date.now() - 24 * 60 * 60 * 1000;
    const conversations = conversationId
      ? [await this.deps.store.getConversation(conversationId)]
      : await this.deps.store.listConversationRecords();
    for (const conversation of conversations) {
      if (this.closed || conversation.channel !== 'yach_im') continue;
      const pendingIds = new Set(conversation.consultations.filter((item) => {
        if (item.status !== 'expired'
          || Date.parse(item.updated_at) < sinceMs
          || item.restart_notified_at != null
          || this.expiredNotified.has(item.id)) return false;
        // 已发终稿、已取消或发送结果已定的轮次，重启对账不得再补发第二份说明；
        // 中断对账写入的 restart_interrupted 例外：它需要这条明确终态通知。
        const parent = conversation.messages.find((message) => message.id === item.message_id);
        const delivery = parent?.final_delivery;
        if (!delivery) return true;
        if (delivery.status === 'failed' && delivery.error === 'restart_interrupted') return true;
        return !['sent', 'sending', 'failed', 'unknown', 'cancelled', 'superseded'].includes(delivery.status);
      }).map((item) => item.id));
      if (!pendingIds.size) continue;
      const key = this.mapping.findKey(conversation.id);
      if (!key) continue;
      const target = this.eventFromMappingKey(key, conversation.id);
      if (!target) continue;
      for (const id of pendingIds) this.expiredNotified.add(id);
      try {
        await this.reply(target, RESTART_EXPIRED_NOTICE);
        // 发送成功后持久化已通知标记；落库失败仅日志（下次重启重发一次，best-effort）。
        const notifiedAt = new Date().toISOString();
        await saveWithRetry(this.deps.store, conversation.id, (latest) => {
          for (const item of latest.consultations) {
            if (pendingIds.has(item.id) && item.status === 'expired'
              && Date.parse(item.updated_at) >= sinceMs
              && item.restart_notified_at == null) {
              item.restart_notified_at = notifiedAt;
            }
          }
          return latest;
        });
      } catch {
        // ignore — reply() 已记录 yachOutbound error
      }
    }
  }

  /** mapping key（im:{appKey}:g:{groupId}:{workCode} 或 im:{appKey}:{workCode}）还原出站目标。 */
  private eventFromMappingKey(key: string, conversationId: string): YachEvent | null {
    const parts = key.split(':');
    if (parts.length < 3 || parts[0] !== 'im' || parts[1] !== this.deps.config.yachAppKey) return null;
    if (parts[2] === 'g' && parts.length === 5) {
      const groupId = parts[3]!;
      const workCode = parts[4]!;
      return {
        workCode,
        displayName: '',
        messageId: `reconcile-expired-${conversationId}`,
        senderId: workCode,
        text: '',
        toId: groupId,
        conversationType: '2',
        remoteConversationId: groupId,
        groupId,
      };
    }
    if (parts.length === 3) {
      const workCode = parts[2]!;
      return {
        workCode,
        displayName: '',
        messageId: `reconcile-expired-${conversationId}`,
        senderId: workCode,
        text: '',
        toId: workCode,
        conversationType: '1',
        remoteConversationId: workCode,
        groupId: null,
      };
    }
    return null;
  }

  private async consume(): Promise<void> {
    for await (const payload of this.cli.events()) {
      if (this.closed) break;
      try {
        const event = parseYachEvent(payload);
        if (!this.rememberMessage(event.messageId)) {
          yachInboundSkipped('duplicate', { messageId: event.messageId });
          continue;
        }
        yachInbound(event);
        await this.enqueue(event);
      } catch (error) {
        if (error instanceof InvalidYachEvent) {
          let chat: string | undefined;
          try {
            const msg = payload && typeof payload === 'object'
              ? (payload as Record<string, unknown>)
              : {};
            const data = typeof msg.data === 'string' ? JSON.parse(msg.data) : (msg.data ?? msg);
            if (data && typeof data === 'object') {
              chat = String((data as Record<string, unknown>).conversationType ?? '') === '2'
                ? 'group'
                : 'private';
            }
          } catch {
            // ignore
          }
          yachInboundSkipped(error.message, {
            chat,
            workCode: peekWorkCode(payload) ?? '(absent)',
          });
          continue;
        }
        yachInboundSkipped('handler_error', {
          error: error instanceof Error ? error.message : String(error),
          workCode: peekWorkCode(payload) ?? '(absent)',
        });
      }
    }
  }

  private async enqueue(event: YachEvent): Promise<void> {
    const session = this.sessionFor(event);
    // 统一剥掉群聊 @机器人 前缀：/stop、/new、归档回执的识别都基于净文本。
    event.text = stripBotMention(event.text, this.deps.config.yachBotName);
    if (event.text === '/stop') {
      session.abort?.abort();
      session.queue = [];
      const activeProgress = session.progress;
      session.progress = undefined;
      void activeProgress?.finish('已取消').catch(() => undefined);
      try {
        await this.reply(event, '已停止当前诊断。');
      } catch {
        // ignore
      }
      return;
    }
    if (session.running) {
      if (event.text === '/new') {
        session.queue = [event];
        return;
      }
      // 归档回执轻量且必须送达：不占排队限额、不被「仍在诊断」拒绝；
      // 随队列串行处理，避免与在途诊断轮并发写同一会话。
      if (parseArchiveFeedback(event.text)) {
        session.queue.push(event);
        return;
      }
      if (session.queue.length >= 1) {
        try {
          await this.reply(event, '上一轮仍在诊断，请稍后再试。');
        } catch {
          // ignore
        }
        return;
      }
      session.queue.push(event);
      return;
    }
    session.running = true;
    void this.runSession(event);
  }

  private async runSession(first: YachEvent): Promise<void> {
    const session = this.sessionFor(first);
    let current: YachEvent | undefined = first;
    try {
      while (current && !this.closed) {
        await this.handleEvent(session, current);
        current = session.queue.shift();
      }
    } finally {
      session.running = false;
      session.abort = null;
      const next = session.queue.shift();
      if (next) {
        session.running = true;
        void this.runSession(next);
      }
    }
  }

  private async resolveConversation(
    session: EmployeeSession,
    event: YachEvent,
    forceNew: boolean,
    /** 当前消息原文：非强制复用时先跑话题切换检测，命中即开新会话。 */
    incomingText?: string,
  ): Promise<ConversationRecord> {
    const key = this.mappingKey(event);
    if (!forceNew) {
      const existingId = session.conversationId ?? this.mapping.get(key);
      if (existingId) {
        try {
          const existing = await this.deps.store.getConversation(existingId);
          // 群里话题换了还复用旧会话，历史会扰乱新问题；强信号命中即弃旧开新。
          const switchTopic = incomingText
            ? isTopicSwitch({
              text: incomingText,
              historyUserTexts: existing.messages
                .filter((message) => message.role === 'user')
                .map((message) => message.content),
              conversationUpdatedAt: existing.updated_at,
            })
            : false;
          if (!switchTopic) {
            session.conversationId = existing.id;
            this.mapping.set(key, existing.id);
            return existing;
          }
        } catch {
          // create below
        }
      }
    }
    // 同一人/群的话题会话多了会撞名，标题带时分便于在工作台列表区分。
    const now = new Date();
    const stamp = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const title = event.groupId
      ? `IM群 · ${event.displayName || event.workCode} · ${stamp}`
      : `IM · ${event.displayName || event.workCode} · ${stamp}`;
    const created = await this.deps.store.createConversation({
      title,
      channel: 'yach_im',
      owner_subject: event.workCode,
      owner_display_name: event.displayName?.trim() || null,
    });
    session.conversationId = created.id;
    this.mapping.set(key, created.id);
    return created;
  }

  private async diagnosisContent(session: EmployeeSession, event: YachEvent): Promise<string> {
    if (!event.groupId) return event.text;
    try {
      const rows = await this.cli.groupHistory(event.groupId, 30, session.historyFloorSec ?? undefined);
      const summary = summarizeGroupHistory(rows, {
        excludeSenders: this.deps.config.yachBotName.split(',').map((name) => name.trim()).filter(Boolean),
      });
      yachHistory(event.groupId, rows.length, summary.length);
      if (!summary) {
        yachInboundSkipped('group_history_empty_summary', {
          groupId: event.groupId,
          rows: rows.length,
        });
      }
      return buildGroupDiagnosisContent(event.text, summary);
    } catch (error) {
      yachInboundSkipped('group_history_failed', {
        groupId: event.groupId,
        error: error instanceof Error ? error.message : String(error),
      });
      return event.text;
    }
  }

  /** 归档回执落库：写入当前会话最近一条故障终稿；重复点击以最新覆盖（允许点错纠正）。 */
  private async recordArchiveFeedback(
    session: EmployeeSession,
    event: YachEvent,
    verdict: ArchiveVerdict,
  ): Promise<void> {
    // 不传 incomingText：跳过话题切换检测，晚到的归档仍落回原会话。
    const conversation = await this.resolveConversation(session, event, false);
    const target = findArchivableMessage(conversation.messages);
    if (!target) {
      await this.reply(event, '当前会话还没有可归档的故障结论，无需归档。');
      return;
    }
    const feedback = {
      verdict,
      by_work_code: event.workCode || null,
      by_name: event.displayName || null,
      at: new Date().toISOString(),
    };
    // CAS 轻量写者：按 id 更新 analysis_feedback，冲突重读重施加；
    // 重试耗尽力抛错由 handleEvent 外层 catch 静默降级（不打扰群）。
    await saveWithRetry(this.deps.store, conversation.id, (latest) => {
      const message = latest.messages.find((item) => item.id === target.id);
      if (message) {
        message.analysis_feedback = { ...message.analysis_feedback, ...feedback };
        if (verdict === 'correct') delete message.analysis_feedback.failure_reason;
      }
      return latest;
    });
    await this.reply(event, archiveAckText(verdict));
  }

  private async handleEvent(session: EmployeeSession, event: YachEvent): Promise<void> {
    if (event.text === '/new') {
      // 群历史下界同步抬到此刻：新会话的诊断不再吃进 /new 之前的群消息。
      session.historyFloorSec = Math.floor(Date.now() / 1000);
      await this.resolveConversation(session, event, true);
      await this.reply(event, '已开启新的诊断会话，请发送问题。');
      return;
    }

    // 问题归档回执：只回写最近一条故障终稿 + 发确认，不触发诊断；不要求模型已配置。
    const archiveVerdict = parseArchiveFeedback(event.text);
    if (archiveVerdict) {
      try {
        await this.recordArchiveFeedback(session, event, archiveVerdict);
      } catch {
        // 归档落库失败不打扰群；skipped 日志由上层兜底。
      }
      return;
    }

    if (!this.deps.modelConfiguration.enabled) {
      await this.reply(event, '诊断服务尚未配置模型，请先在网页工作台完成模型设置。');
      return;
    }

    let activeConversation: ConversationRecord | null = null;
    const conversation = await this.resolveConversation(session, event, false, event.text);
    activeConversation = conversation;
    // AbortController 在准入等待前创建：等待期间 /stop 也能取消等待，不只是取消在跑诊断。
    const abort = new AbortController();
    session.abort = abort;
    // 收到即建进度卡：首屏确认已收到；排队时更新真实排队提示；失败不阻断终稿。
    const progress = new YachProgressCard(this.cli, event, {
      roundId: conversation.id,
      onInitialDeliveryFailed: async () => {
        try {
          await this.reply(event, '收到，我来核实一下。');
        } catch {
          // 首屏普通消息兜底失败也不阻断后续诊断。
        }
      },
    });
    session.progress = progress;
    let grant: { runId: string } | null = null;
    let deliveryAttempted = false;
    try {
      // admission 是全局第二层：acquire 失败进入等待循环，被任意 release 唤醒重试；
      // 实际进入排队时才更新一次明确排队提示，不编造名次或预计耗时。
      const admissionOutcome = await waitForAdmissionGrant(this.deps.admission, {
        conversationId: conversation.id,
        signal: abort.signal,
        timeoutMs: this.deps.config.yachAdmissionWaitSeconds * 1000,
        onWait: () => progress.update('当前请求较多，问题已排队，轮到后会继续处理'),
      });
      if (admissionOutcome.status === 'aborted') {
        if (session.abort === abort) session.abort = null;
        await progress.finish('已取消');
        return;
      }
      if (admissionOutcome.status === 'timeout') {
        if (session.abort === abort) session.abort = null;
        await progress.finish('排队超时，未开始处理');
        try {
          await this.reply(event, '系统繁忙，请稍后再发。');
        } catch {
          // ignore
        }
        return;
      }
      grant = admissionOutcome.grant;
      const content = await this.diagnosisContent(session, event);
      const {
        onCompassFollowupSettled: _ignoredSettled,
        onCompassFollowupClosed: _ignoredClosed,
        ...sharedDiagnosisOptions
      } = this.deps.diagnosisOptions ?? {};
      const result = await this.runRound({
        store: this.deps.store,
        diagnosisAgent: this.deps.diagnosisAgent,
        capabilities: this.deps.capabilities,
        modelConfiguration: this.deps.modelConfiguration,
        conversation,
        content,
        abortSignal: abort.signal,
        options: {
          ...sharedDiagnosisOptions,
          knowledgeQueryLog: this.deps.config.knowledgeQueryLog,
          caseArchiveDir: this.deps.config.caseArchiveDir,
        },
        onEvent: (streamEvent) => {
          if (streamEvent.type === 'completed' || streamEvent.type === 'failed') return;
          progress.onStreamEvent(streamEvent);
        },
      });

      if (abort.signal.aborted) {
        clearSimulationLoginTokens(result.assistantMessage.id);
        await updateYachFinalDelivery(this.deps.store, result.conversation.id, result.assistantMessage.id, 'cancelled');
        await progress.finish('已取消');
        return;
      }

      // 主轮失败也只走一次最终出口；后台若有迟到回执只留档，不再由渠道补发。
      if (result.terminal !== 'completed') {
        clearSimulationLoginTokens(result.assistantMessage.id);
        const failureClaim = await claimYachFinalDelivery(
          this.deps.store, result.conversation.id, result.assistantMessage.id,
        );
        if (failureClaim.claimed) {
          deliveryAttempted = true;
          try {
            await this.reply(event, '诊断失败：服务调用异常，请稍后重试。');
            await updateYachFinalDelivery(this.deps.store, result.conversation.id, result.assistantMessage.id, 'sent');
          } catch (error) {
            const status = classifyYachSendFailure(error);
            await updateYachFinalDelivery(this.deps.store, result.conversation.id, result.assistantMessage.id, status,
              status === 'unknown' ? 'timeout' : 'platform_error');
          }
        }
        await progress.finish('处理失败');
        return;
      }

      let finalConversation = result.conversation;
      let finalMessage = result.assistantMessage;
      let finalText = result.text;
      if (result.compassFollowupPending && result.followupSettlement) {
        progress.update('正在核对服务端信息，完成后统一回复');
        const pendingSettlement = result.followupSettlement;
        const waited = await waitForAbortable(pendingSettlement, abort.signal);
        if (waited.status === 'aborted' || abort.signal.aborted) {
          clearSimulationLoginTokens(result.assistantMessage.id);
          await updateYachFinalDelivery(this.deps.store, result.conversation.id, result.assistantMessage.id, 'cancelled');
          // 取消与收尾落库交错时，迟到的可展示回执也要降为已取消，不能留在 active ready 状态。
          void pendingSettlement.then(async (late) => {
            if (!late?.message || late.message.id === result.assistantMessage.id) return;
            const latest = await this.deps.store.getConversation(result.conversation.id).catch(() => null);
            const target = latest?.messages.find((message) => message.id === late.message.id);
            const status = target?.final_delivery?.status;
            if (status === 'ready' || status === 'investigating' || status === 'waiting_consult') {
              await updateYachFinalDelivery(this.deps.store, result.conversation.id, late.message.id, 'cancelled');
            }
          }).catch(() => undefined);
          await progress.finish('已取消');
          return;
        }
        const settled = waited.value;
        if (settled?.message) {
          finalConversation = settled.conversation;
          finalMessage = settled.message;
          finalText = finalMessage.content;
          if (result.assistantMessage.id !== finalMessage.id) {
            await updateYachFinalDelivery(
              this.deps.store, result.conversation.id, result.assistantMessage.id, 'superseded',
            );
          }
        } else {
          // 收尾内部失败时不能把仍处于 preliminary/waiting_consult 的初稿直接发出。
          // 持久化一条明确保留缺口的终稿，再走同一认领出口。
          const safeText = consultationFailureText(result.assistantMessage.response_context?.intent);
          const saved = await saveWithRetry(this.deps.store, result.conversation.id, (latest) => {
            const target = latest.messages.find((item) => item.id === result.assistantMessage.id);
            if (target) {
              target.content = safeText;
              target.status = 'completed';
              target.error = null;
              target.response_context = target.response_context
                ? { ...target.response_context, stage: 'answer' }
                : target.response_context;
              target.final_delivery = { status: 'ready', updated_at: new Date().toISOString() };
            }
            return latest;
          });
          finalConversation = saved.record;
          finalMessage = saved.record.messages.find((item) => item.id === result.assistantMessage.id)
            ?? result.assistantMessage;
          finalText = finalMessage.content;
        }
      }

      const parentId = typeof finalMessage.tool_usage?.parent_message_id === 'string'
        ? finalMessage.tool_usage.parent_message_id : undefined;
      const parent = parentId ? finalConversation.messages.find((item) => item.id === parentId) : undefined;
      const question = originalQuestionForFollowup(finalMessage, finalConversation) || extractCurrentQuestion(event.text);
      const messageIntent = finalMessage.response_context?.intent ?? parent?.response_context?.intent;
      const knownEvidence = evidenceIdsForDisplay(finalMessage, finalConversation, parent);
      let body = formatYachDisplayReply(finalText, {
        knownEvidenceIds: knownEvidence,
        question,
        intent: messageIntent,
      });
      try {
        const enriched = await enrichSimulationLoginReply({
          text: body,
          persistText: finalMessage.content,
          messageId: finalMessage.id,
          owner: event.workCode || finalConversation.owner_subject || 'anonymous',
          config: this.deps.config,
        });
        body = enriched.outbound;
        if (enriched.persist !== finalMessage.content) {
          finalMessage.content = enriched.persist;
          await saveWithRetry(this.deps.store, finalConversation.id, (latest) => {
            const target = latest.messages.find((item) => item.id === finalMessage.id);
            if (target) target.content = enriched.persist;
            return latest;
          });
        }
      } catch {
        // 出图失败不阻断知音楼终态发送。
      }

      const archiveEligible = finalMessage.response_context?.stage !== 'preliminary'
        && finalMessage.investigation?.validation !== 'degraded'
        && isFaultFinalAnswer(finalMessage.content, messageIntent);
      const outbound = archiveEligible ? appendArchiveSection(body, IM_MESSAGE_LIMIT) : body;
      // /stop 可能发生在综合等待刚结束或正文整理期间：出站前再查一次取消。
      if (abort.signal.aborted) {
        clearSimulationLoginTokens(finalMessage.id);
        await updateYachFinalDelivery(this.deps.store, finalConversation.id, finalMessage.id, 'cancelled');
        await progress.finish('已取消');
        return;
      }
      progress.update('正在整理答复');
      const claim = await claimYachFinalDelivery(this.deps.store, finalConversation.id, finalMessage.id);
      if (!claim.claimed) {
        const finishLabel = claim.previous === 'sent' ? '已回复'
          : claim.previous === 'cancelled' ? '已取消'
            : claim.previous === 'superseded' ? '已替代' : '处理中';
        await progress.finish(finishLabel);
        return;
      }
      deliveryAttempted = true;
      if (abort.signal.aborted) {
        await updateYachFinalDelivery(this.deps.store, finalConversation.id, finalMessage.id, 'cancelled');
        await progress.finish('已取消');
        return;
      }
      try {
        await this.reply(event, outbound);
        await updateYachFinalDelivery(this.deps.store, finalConversation.id, finalMessage.id, 'sent');
        await progress.finish('已回复');
      } catch (error) {
        const status = classifyYachSendFailure(error);
        await updateYachFinalDelivery(this.deps.store, finalConversation.id, finalMessage.id, status,
          status === 'unknown' ? 'timeout' : 'platform_error');
        await progress.finish(status === 'unknown' ? '发送状态未知' : '发送失败');
      }
    } catch (error) {
      if (abort.signal.aborted) {
        await progress.finish('已取消');
        return;
      }
      await progress.finish('处理失败');
      // 内部错误细节（含堆栈/本机路径的原始报错）不外泄到群——群聊历史会被再次注入 prompt。
      // 细节已由 yachOutbound/服务端日志记录。只允许这一个对外终态出口。
      if (!deliveryAttempted) {
        const failure = activeConversation
          ? await persistYachChannelFailure(this.deps.store, activeConversation.id)
          : null;
        if (failure) {
          const claim = await claimYachFinalDelivery(this.deps.store, failure.conversation.id, failure.message.id);
          if (claim.claimed) {
            deliveryAttempted = true;
            try {
              await this.reply(event, formatYachDisplayReply(failure.message.content));
              await updateYachFinalDelivery(this.deps.store, failure.conversation.id, failure.message.id, 'sent');
            } catch (sendError) {
              const status = classifyYachSendFailure(sendError);
              await updateYachFinalDelivery(
                this.deps.store, failure.conversation.id, failure.message.id, status,
                status === 'unknown' ? 'timeout' : 'platform_error',
              );
            }
          }
        }
      }
    } finally {
      // release 无条件：持久化失败路径也释放（泄漏 grant 会永久占住准入名额）。
      if (grant) await this.deps.admission.release(grant.runId);
      if (session.abort === abort) session.abort = null;
      if (session.progress === progress) session.progress = undefined;
    }
  }
}

export function isYachImConfigured(
  config: Pick<RuntimeConfig, 'yachEnabled' | 'yachAppKey' | 'yachAppSecret'>,
): boolean {
  return Boolean(config.yachEnabled && config.yachAppKey.trim() && config.yachAppSecret.trim());
}
