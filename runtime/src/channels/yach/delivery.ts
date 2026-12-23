import { randomUUID } from 'node:crypto';

import type { ConversationRecord, FinalDeliveryStatus } from '../../domain/schemas.js';
import { saveWithRetry } from '../../product/write-retry.js';
import type { ProductStore } from '../../product/store.js';
import { YachCliError } from './cli.js';

export type DeliveryClaimResult = {
  claimed: boolean;
  previous?: FinalDeliveryStatus;
};

/** 发送失败分类：超时/未知不重试；平台明确失败也不自动改发另一份结论。 */
export function classifyYachSendFailure(error: unknown): 'failed' | 'unknown' {
  const message = error instanceof Error ? error.message : String(error);
  if (/timed?\s*out|timeout|aborted/i.test(message)) return 'unknown';
  if (error instanceof YachCliError) return 'failed';
  return 'unknown';
}

/**
 * 原子认领最终发送权：只有未发送/仍为 ready 的消息可进入 sending。
 * 重复回调、CAS 重试或并发发送看到 sending/sent/failed/unknown/cancelled/superseded 都不会再发。
 */
export async function claimYachFinalDelivery(
  store: ProductStore,
  conversationId: string,
  messageId: string,
): Promise<DeliveryClaimResult> {
  let result: DeliveryClaimResult = { claimed: false };
  try {
    await saveWithRetry(store, conversationId, (latest: ConversationRecord) => {
      const target = latest.messages.find((message) => message.id === messageId);
      if (!target) {
        result = { claimed: false };
        return latest;
      }
      const previous = target.final_delivery?.status;
      if (previous && !['ready', 'investigating', 'waiting_consult'].includes(previous)) {
        result = { claimed: false, previous };
        return latest;
      }
      target.final_delivery = {
        status: 'sending',
        updated_at: new Date().toISOString(),
        attempt_id: randomUUID(),
      };
      result = { claimed: true, ...(previous ? { previous } : {}) };
      return latest;
    });
  } catch {
    return { claimed: false };
  }
  return result;
}

export async function updateYachFinalDelivery(
  store: ProductStore,
  conversationId: string,
  messageId: string,
  status: FinalDeliveryStatus,
  error?: string | null,
): Promise<void> {
  try {
    await saveWithRetry(store, conversationId, (latest: ConversationRecord) => {
      const target = latest.messages.find((message) => message.id === messageId);
      if (!target) return latest;
      target.final_delivery = {
        ...target.final_delivery,
        status,
        updated_at: new Date().toISOString(),
        ...(error !== undefined ? { error } : {}),
      };
      return latest;
    });
  } catch {
    // 状态是审计/去重辅助；落库失败不反向触发第二次发送。
  }
}

export type AbortableWait<T> =
  | { status: 'settled'; value: T }
  | { status: 'aborted' };

/** 等待协查收尾 promise，同时响应 /stop；中止后底层异步任务仍可留档，但调用方不再出站。 */
export function waitForAbortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<AbortableWait<T>> {
  if (signal.aborted) return Promise.resolve({ status: 'aborted' });
  return new Promise((resolve) => {
    let settled = false;
    const finish = (value: AbortableWait<T>) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      resolve(value);
    };
    const onAbort = () => finish({ status: 'aborted' });
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => finish({ status: 'settled', value }),
      () => finish({ status: 'settled', value: null as T }),
    );
  });
}
