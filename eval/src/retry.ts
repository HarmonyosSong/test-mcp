/**
 * 网络类错误重试（2026-12-07 拍板）：内网网关间歇性断连时，
 * agent 诊断轮与 judge 评分遇连接类错误自动重试，用尽次数才判死。
 * 代价：抖动期会多烧少量 token（重试发生在连接阶段，烧的是小请求）。
 */

/** 可重试的网络类错误标记（真实报错原文钉住，大小写不敏感）。 */
const NETWORK_ERROR_MARKERS = [
  'cannot connect to api',
  'connect timeout',
  'etimedout',
  'econnreset',
  'econnrefused',
  'eai_again',
  'enotfound',
  'fetch failed',
  'socket hang up',
  '不可达',
  // 兜底：连接/读写超时形态多样，统一按可重试处理；最坏后果是持久性故障多试两次后同样判死。
  'timeout',
];

/** 判断错误消息是否属于可重试的网络类错误（连接超时/断连类）。 */
export function isRetriableNetworkError(message: string | null | undefined): boolean {
  if (!message) return false;
  const lower = message.toLowerCase();
  return NETWORK_ERROR_MARKERS.some((marker) => lower.includes(marker));
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export type WithRetryOptions<T> = {
  /** 额外重试次数（不含首次调用）。 */
  retries: number;
  /** 各次重试前的退避毫秒；长度不足时复用最后一个值。 */
  backoffMs: number[];
  /** 返回 true 才进入下一次重试。 */
  shouldRetry: (result: T) => boolean;
};

/** 通用重试循环：首次调用后按 shouldRetry 判定，退避后重试，用尽次数返回最后结果。 */
export async function withRetry<T>(fn: () => Promise<T>, options: WithRetryOptions<T>): Promise<T> {
  let result = await fn();
  let used = 0;
  while (used < options.retries && options.shouldRetry(result)) {
    await sleep(options.backoffMs[Math.min(used, options.backoffMs.length - 1)]!);
    used += 1;
    result = await fn();
  }
  return result;
}
