/** Yach IM channel: CLI event inbound + diagnosis + CLI markdown outbound. */

import type { RuntimeConfig } from '../../config.js';
import type { CapabilityMcp } from '../../capabilities/mcp.js';
import type { DiagnosisAgent } from '../../diagnosis/agent.js';
import { runDiagnosisRound, type RunDiagnosisRoundOptions } from '../../diagnosis/run-round.js';
import { parseVerdictMarker, trimToVerdictAnchor } from '../../diagnosis/final-answer-validator.js';
import type { ModelConfiguration } from '../../model/configuration.js';
import type { RunAdmission } from '../../orchestration/admission.js';
import { waitForAdmissionGrant } from '../../orchestration/admission-wait.js';
import { saveWithRetry } from '../../product/write-retry.js';
import { RESTART_EXPIRED_NOTICE } from '../../product/consultation-reconcile.js';
import type { ProductStore } from '../../product/store.js';
import type { ConversationRecord } from '../../domain/schemas.js';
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
  /** 群历史下界（秒）：/new 时设为当时时刻，其前的群消息不再注入新会话上下文。 */
  historyFloorSec: number | null;
}

function truncateReply(text: string): string {
  if (text.length <= IM_MESSAGE_LIMIT) return text;
  const budget = Math.max(0, IM_MESSAGE_LIMIT - 20);
  return `${text.slice(0, budget).trimEnd()}\n\n…（已截断）`;
}

/**
 * 知音楼最终回复：直接使用经校验的最终回答文本（首行「判定：」锚点即结论标签）。
 * 锚点缺失说明该文本未通过校验约定，只发兜底句，避免放出未校验内容。
 */
/** 锚点后的正文达到此长度才裁掉锚点前文本：避免把「结论正文+句尾锚点」式回复裁成只剩锚点。 */
const MIN_ANCHOR_BODY_CHARS = 120;

export function formatYachFinalReply(text: string | null | undefined): string {
  // 累计文本可能以模型步骤播报开头（工具间叙述）；锚点后正文足够长（模板化结论）
  // 时裁掉播报段，只发判定锚点起的最终结论。
  let body = text?.trim() ?? '';
  const trimmed = trimToVerdictAnchor(body);
  if (trimmed !== body && trimmed.length >= MIN_ANCHOR_BODY_CHARS) body = trimmed;
  if (!body || !parseVerdictMarker(body)) {
    return truncateReply('诊断已完成，请打开工作台查看详情。');
  }
  return truncateReply(body);
}

/** 协查进行中的群消息提示行：追加在初步判定正文末尾，让群里知道结果还会自动同步。 */
const FOLLOWUP_PENDING_NOTICE = '⏳ 服务端协查进行中，结论出来后自动同步，无需重复提问。';

/** 给最终回复追加「协查中」提示行（初步判定轮且后台协查在途时用）。
 *  整体仍受 IM 长度上限约束：正文超长时先裁正文，提示行始终保留。 */
export function appendFollowupPendingNotice(body: string): string {
  const truncatedSuffix = '\n…（已截断）';
  // 预算扣除：提示行 + 两个换行 + 可能的截断后缀，保证任何情况下整体不超上限。
  const budget = Math.max(0, IM_MESSAGE_LIMIT - FOLLOWUP_PENDING_NOTICE.length - 2 - truncatedSuffix.length);
  const trimmed = body.length > budget ? `${body.slice(0, budget).trimEnd()}${truncatedSuffix}` : body;
  return `${trimmed}\n\n${FOLLOWUP_PENDING_NOTICE}`;
}

/** 群聊里 @机器人 的消息带「@机器人名 」前缀；剥掉后指令（/new、/stop）与归档识别才生效。 */
export function stripBotMention(text: string, botNames: string): string {
  for (const name of botNames.split(',').map((n) => n.trim()).filter(Boolean)) {
    if (text.startsWith(`@${name}`)) return text.slice(name.length + 1).trim();
  }
  return text;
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
      session = { queue: [], running: false, conversationId: null, abort: null, historyFloorSec: null };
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
      const pendingIds = new Set(conversation.consultations.filter(
        (item) => item.status === 'expired'
          && Date.parse(item.updated_at) >= sinceMs
          && item.restart_notified_at == null
          && !this.expiredNotified.has(item.id),
      ).map((item) => item.id));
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

    const conversation = await this.resolveConversation(session, event, false, event.text);
    // AbortController 在准入等待前创建：等待期间 /stop 也能取消等待，不只是取消在跑诊断。
    const abort = new AbortController();
    session.abort = abort;
    // admission 是全局第二层（session.queue 只管同员工同群串行）：acquire 失败进入
    // 等待循环，被任意 release 唤醒重试，超时跨唤醒累计，期间不回复「繁忙」。
    const admissionOutcome = await waitForAdmissionGrant(this.deps.admission, {
      conversationId: conversation.id,
      signal: abort.signal,
      timeoutMs: this.deps.config.yachAdmissionWaitSeconds * 1000,
    });
    if (admissionOutcome.status === 'aborted') {
      // /stop 分支已发「已停止当前诊断。」回执；这里只收尾，不再开跑。
      if (session.abort === abort) session.abort = null;
      return;
    }
    if (admissionOutcome.status === 'timeout') {
      if (session.abort === abort) session.abort = null;
      try {
        await this.reply(event, '系统繁忙，请稍后再发。');
      } catch {
        // ignore
      }
      return;
    }
    const grant = admissionOutcome.grant;
    // 进度卡晚到拿到准入后再建：等待期间不产出卡片，超时/取消不留下悬空卡。
    const progress = new YachProgressCard(this.cli, event);
    const content = await this.diagnosisContent(session, event);
    let sawText = false;
    try {
      const result = await this.runRound({
        store: this.deps.store,
        diagnosisAgent: this.deps.diagnosisAgent,
        capabilities: this.deps.capabilities,
        modelConfiguration: this.deps.modelConfiguration,
        conversation,
        content,
        abortSignal: abort.signal,
        options: {
          knowledgeQueryLog: this.deps.config.knowledgeQueryLog,
          caseArchiveDir: this.deps.config.caseArchiveDir,
          ...this.deps.diagnosisOptions,
          // 后台协查出结果后主动推送到群/私聊。
          onCompassFollowupSettled: async ({ message }) => {
            try {
              // 综合终稿同样挂「问题归档」区（仅出站展示，不落库）。
              await this.reply(event, isFaultFinalAnswer(message.content)
                ? appendArchiveSection(message.content, IM_MESSAGE_LIMIT)
                : message.content);
            } catch {
              // 推送失败不影响落库结果，用户下一轮仍能在工作台看到。
            }
          },
        },
        onEvent: (streamEvent) => {
          if (streamEvent.type === 'text') {
            if (sawText) return;
            sawText = true;
          }
          // 本地分支可能在 A2A 联合阶段前完成；不能让进度卡提前宣布整轮诊断结束。
          if (streamEvent.type === 'completed' || streamEvent.type === 'failed') return;
          progress.onStreamEvent(streamEvent);
        },
      });
      // /stop 已发确认；取消时只关进度卡，不再发终态正文。
      if (abort.signal.aborted) {
        clearSimulationLoginTokens(result.assistantMessage.id);
        await progress.finish('已取消');
        return;
      }
      // 失败轮不走出站后处理：登记在本轮消息上的 Token 直接清掉，不等 TTL。
      if (result.terminal !== 'completed') clearSimulationLoginTokens(result.assistantMessage.id);
      progress.onStreamEvent(result.terminal === 'completed'
        ? {
          type: 'completed',
          text: result.text,
          report: result.assistantMessage.report,
          verdict: null,
          evidence_state: result.conversation.evidence_state,
          messages_state: result.conversation.messages_state,
          input_tokens: result.assistantMessage.input_tokens ?? null,
          output_tokens: result.assistantMessage.output_tokens ?? null,
          context_tokens: result.assistantMessage.context_tokens ?? null,
          context_cache_read_tokens: result.assistantMessage.context_cache_read_tokens ?? null,
          tool_usage: {},
        }
        : {
          type: 'failed',
          error: result.assistantMessage.error || '诊断失败',
          failure_category: 'runtime_error',
          evidence_state: result.conversation.evidence_state,
          input_tokens: result.assistantMessage.input_tokens ?? null,
          output_tokens: result.assistantMessage.output_tokens ?? null,
          context_tokens: result.assistantMessage.context_tokens ?? null,
          context_cache_read_tokens: result.assistantMessage.context_cache_read_tokens ?? null,
          tool_usage: {},
        });
      await progress.finish(result.terminal === 'completed'
        // 协查在途时进度卡收尾行如实说明，避免「诊断完成」让群里误以为已查完。
        ? (result.compassFollowupPending ? '初步判定完成，服务端协查进行中' : '诊断完成')
        : '诊断失败');
      let body = result.terminal === 'completed'
        ? formatYachFinalReply(result.text)
        // 失败原因可能含堆栈/路径等内部细节，不进群消息；服务端已落日志。
        : '诊断失败：服务调用异常，请稍后重试或打开网页工作台。';
      if (result.terminal === 'completed') {
        try {
          const enriched = await enrichSimulationLoginReply({
            text: body,
            // 落库基准是未截断的完整答复：IM 格式化/截断版绝不可覆盖消息正文。
            persistText: result.assistantMessage.content,
            messageId: result.assistantMessage.id,
            owner: event.workCode || result.conversation.owner_subject || 'anonymous',
            config: this.deps.config,
          });
          body = enriched.outbound;
          // 只有真正追加了 Token 代码块才写库（persist 不含签名 URL）。
          // CAS 轻量写者：按 id 更新正文，不覆写 settle/归档等增量；重试耗尽力降级。
          if (enriched.persist !== result.assistantMessage.content) {
            result.assistantMessage.content = enriched.persist;
            await saveWithRetry(this.deps.store, result.conversation.id, (latest) => {
              const target = latest.messages.find((item) => item.id === result.assistantMessage.id);
              if (target) target.content = enriched.persist;
              return latest;
            });
          }
        } catch {
          // 出图失败不阻断知音楼终态发送。
        }
      }
      // 初步判定轮 + 协查在途：正文末尾确定性追加提示行（不依赖模型记得写「初步」）。
      // 故障终稿（非初步、判定四选一）：末尾挂「问题归档」区，供支持老师回评正确率；
      // 信息查询与兜底句不挂。归档区只在出站追加，落库正文保持原样。
      await this.reply(event, result.terminal === 'completed' && result.compassFollowupPending
        ? appendFollowupPendingNotice(body)
        : result.terminal === 'completed' && result.assistantMessage.investigation?.validation !== 'degraded'
          && isFaultFinalAnswer(body)
          ? appendArchiveSection(body, IM_MESSAGE_LIMIT)
          : body);
    } catch (error) {
      if (abort.signal.aborted) {
        await progress.finish('已取消');
        return;
      }
      await progress.finish('诊断失败');
      // 内部错误细节（含堆栈/本机路径的原始报错）不外泄到群——群聊历史会被再次注入 prompt。
      // 细节已由 yachOutbound/服务端日志记录。
      try {
        await this.reply(event, truncateReply('诊断失败：服务调用异常，请稍后重试'));
      } catch {
        // ignore
      }
    } finally {
      // release 无条件：持久化失败路径也释放（泄漏 grant 会永久占住准入名额）。
      await this.deps.admission.release(grant.runId);
      if (session.abort === abort) session.abort = null;
    }
  }
}

export function isYachImConfigured(
  config: Pick<RuntimeConfig, 'yachEnabled' | 'yachAppKey' | 'yachAppSecret'>,
): boolean {
  return Boolean(config.yachEnabled && config.yachAppKey.trim() && config.yachAppSecret.trim());
}
