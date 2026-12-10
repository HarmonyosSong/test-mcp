/**
 * Opik 评测请求作用域：用 AsyncLocalStorage 在 HTTP 请求上下文里携带
 * `x_opik_request_id`，供 OTEL span metadata 注入与回调 header 透传。
 *
 * 仅 /opik/chat/messages 入口会 run；其他请求无 store，getOpikRequestId() 返回 undefined。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const storage = new AsyncLocalStorage<string>();

/** 在 requestId 作用域内执行 fn；fn 内及跨 await 的调用都能 getOpikRequestId。 */
export function runWithOpikRequestId<T>(requestId: string, fn: () => T): T {
  return storage.run(requestId, fn);
}

/** 取当前请求的 Opik request id；不在作用域内返回 undefined。 */
export function getOpikRequestId(): string | undefined {
  return storage.getStore();
}
