import {
  ConversationWriteConflictError,
  type ProductStore,
} from './store.js';
import type { ConversationRecord } from '../domain/schemas.js';

/**
 * CAS 写通道公共辅助：读-施加-CAS 循环。
 * 冲突（record_hash 已变）时重新读取最新记录并重新施加增量，最多 maxAttempts 次；
 * 仍失败抛末次 ConversationWriteConflictError，由调用方决定 409 或日志降级。
 * 非冲突错误（如瞬时 DB 故障）立即上抛——是否兜底重试是调用方自己的事
 * （persistTerminalConversation 的外层循环负责终态写者的瞬时重试）。
 * 会话已删：ProductNotFoundError 立即上抛，不重试不复活（防复活主机制的一部分）。
 */
export async function saveWithRetry(
  store: ProductStore,
  conversationId: string,
  apply: (record: ConversationRecord) => ConversationRecord | Promise<ConversationRecord>,
  options?: { maxAttempts?: number },
): Promise<{ record: ConversationRecord; recordHash: string }> {
  const maxAttempts = Math.max(1, options?.maxAttempts ?? 3);
  let lastError: ConversationWriteConflictError | undefined;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const latest = await store.getConversationWithHash(conversationId);
    const applied = await apply(latest.record);
    try {
      return await store.saveConversationCAS(applied, latest.recordHash);
    } catch (error) {
      if (error instanceof ConversationWriteConflictError) {
        lastError = error;
        if (attempt < maxAttempts - 1) {
          await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
        }
        continue;
      }
      throw error;
    }
  }
  // maxAttempts ≥ 1 时循环必然因冲突退出过至少一次，lastError 必有值。
  throw lastError!;
}
