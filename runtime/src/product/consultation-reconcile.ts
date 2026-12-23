import { randomUUID } from 'node:crypto';

import type { ChatMessage } from '../domain/schemas.js';
import { recordConversationEvent } from '../observability/conversation-span-file-exporter.js';
import { expireSentConsultation } from '../orchestration/consultation.js';
import { saveWithRetry } from './write-retry.js';
import { ProductNotFoundError, type ProductStore } from './store.js';

/** 对账补入会话的说明消息：落库后 web 工作台可见，知音楼由 channel.start 补通知另发。 */
export const RESTART_EXPIRED_NOTICE = '服务端协查因服务重启未能完成，未收到结论；如需协查请重新提问发起。';

export interface ReconcileTimelineEvent {
  kind: string;
  title: string;
  detail?: string;
  data?: Record<string, unknown>;
  at?: string;
}

export interface ReconcileOptions {
  store: ProductStore;
  /** sent 协查失联阈值：updated_at 距今超过该时长即判定失联。 */
  timeoutMs: number;
  /** 生产入口注册延迟复查，限于启动时看到的 sent，避免误伤本进程新协查。 */
  onDeferredExpiry?: (conversationId: string) => Promise<void> | void;
  /** 时间线事件通道：缺省真实 exporter（best-effort）；测试注入记录型假实现。 */
  recordEvent?: (
    conversationId: string,
    createdAt: string | null | undefined,
    event: ReconcileTimelineEvent,
  ) => Promise<void> | void;
}

/**
 * 重启后在途协查对账：进程重启时远端 A2A 任务状态不可恢复（settle 回调已随进程消失），
 * 超阈值未完成的 sent 协查判定失联转 expired，并向会话补一条说明消息。
 * CAS 落库：与在途轮次/其他写者交错时重读重施加，不覆写其增量；启动时的补发由 channel.start
 * 完成，未超时的遗留任务则按原截止时间延迟复查并通知。
 */
export async function reconcileInterruptedConsultations(
  options: ReconcileOptions,
): Promise<{ expired: number; close: () => void }> {
  let expired = 0;
  const timers = new Set<NodeJS.Timeout>();
  const conversations = await options.store.listConversationRecords();
  for (const conversation of conversations) {
    const sent = conversation.consultations.filter((item) => item.status === 'sent');
    if (!sent.length) continue;
    const deadlines = sent.map((item) => ({
      id: item.id, at: Date.parse(item.updated_at) + options.timeoutMs,
    }));
    const now = Date.now();
    const stale = deadlines.filter((item) => item.at <= now);
    if (stale.length) {
      expired += await expireOrphans(options, conversation.id, new Set(stale.map((item) => item.id)));
    }
    if (!options.onDeferredExpiry) continue;
    const deferred = deadlines.filter((item) => item.at > now);
    if (deferred.length) scheduleExpiry(options, conversation.id, deferred, timers);
  }
  return { expired, close: () => { for (const timer of timers) clearTimeout(timer); } };
}

function scheduleExpiry(
  options: ReconcileOptions,
  conversationId: string,
  pending: { id: string; at: number }[],
  timers: Set<NodeJS.Timeout>,
): void {
  const next = Math.min(...pending.map((item) => item.at));
  const timer = setTimeout(() => {
    timers.delete(timer);
    const now = Date.now();
    const due = pending.filter((item) => item.at <= now);
    const remaining = pending.filter((item) => item.at > now);
    if (remaining.length) scheduleExpiry(options, conversationId, remaining, timers);
    if (!due.length) return;
    void expireOrphans(options, conversationId, new Set(due.map((item) => item.id)))
      .then((count) => count ? options.onDeferredExpiry?.(conversationId) : undefined)
      .catch((error) => console.warn('[consultation-reconcile] 延迟对账失败', error));
  }, Math.max(0, next - Date.now()));
  timer.unref();
  timers.add(timer);
}

async function expireOrphans(
  options: ReconcileOptions,
  conversationId: string,
  staleIds: Set<string>,
): Promise<number> {
  const { store, timeoutMs } = options;
  const recordEvent = options.recordEvent
    ?? ((conversationId, createdAt, event) =>
      recordConversationEvent(conversationId, createdAt, event).catch(() => undefined));
  const notice: ChatMessage = {
    id: `msg-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
    role: 'assistant',
    content: RESTART_EXPIRED_NOTICE,
    steps: [],
    status: 'completed',
    error: null,
    report: null,
    input_tokens: null,
    output_tokens: null,
    context_tokens: null,
    context_cache_read_tokens: null,
    analysis_feedback: null,
    tool_usage: {},
    created_at: new Date().toISOString(),
  };
  const migrated = new Set<string>();
  try {
    const saved = await saveWithRetry(store, conversationId, (latest) => {
      // 施加前再查状态：settle 可能已落终态（completed/failed），不得退回 expired；
      // 说明消息只在确实迁移了至少一条时才追加。
      migrated.clear();
      const reconciledAt = new Date().toISOString();
      for (const item of latest.consultations) {
        if (staleIds.has(item.id) && item.status === 'sent' && Date.now() - Date.parse(item.updated_at) >= timeoutMs) {
          Object.assign(item, expireSentConsultation(item));
          migrated.add(item.id);
          // 在途轮次不能长期假装处理中：只在消息尚无最终发送结论时落明确中断态。
          // sending 可能已出站，按结果未知处理，绝不自动改发第二份结论。
          const parent = latest.messages.find((message) => message.id === item.message_id);
          const status = parent?.final_delivery?.status;
          if (parent && (status === 'investigating' || status === 'waiting_consult' || status === 'ready')) {
            parent.final_delivery = {
              ...parent.final_delivery,
              status: 'failed',
              updated_at: reconciledAt,
              error: 'restart_interrupted',
            };
          } else if (parent && status === 'sending') {
            parent.final_delivery = {
              ...parent.final_delivery,
              status: 'unknown',
              updated_at: reconciledAt,
              error: 'restart_interrupted',
            };
          }
        }
      }
      if (migrated.size && !latest.messages.some((message) => message.id === notice.id)) {
        latest.messages.push(notice);
      }
      return latest;
    });
    if (!migrated.size) return 0;
    await recordEvent(conversationId, saved.record.created_at, {
      kind: 'compass_followup_expired',
      title: '服务端协查因服务重启未收到结论',
      detail: RESTART_EXPIRED_NOTICE,
      data: { consultation_ids: [...migrated], timeout_ms: timeoutMs },
    });
    return migrated.size;
  } catch (error) {
    if (!(error instanceof ProductNotFoundError)) {
      console.warn(`[consultation-reconcile] 会话 ${conversationId} 对账失败（跳过）`, error);
    }
    return 0;
  }
}
