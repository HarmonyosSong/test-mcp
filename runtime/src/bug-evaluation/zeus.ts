import type { ZeusOnlineBugRow } from './types.js';

export const ZEUS_DETAIL_URL_PREFIX =
  'https://pmp.speiyou.cn/index.php?m=feedback&f=view&feedbackID=';

export function zeusDetailUrl(bugId: string): string {
  return `${ZEUS_DETAIL_URL_PREFIX}${encodeURIComponent(bugId)}`;
}

export function openedAtFromMs(openedDate: number | null | undefined): string | null {
  if (openedDate == null || !Number.isFinite(openedDate)) return null;
  const date = new Date(openedDate);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

export function isValidDateYmd(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export class ZeusOnlineBugError extends Error {
  constructor(
    message: string,
    readonly status: 502 | 503 = 502,
  ) {
    super(message);
    this.name = 'ZeusOnlineBugError';
  }
}

export type ZeusOnlineBugConfig = {
  baseUrl: string;
  auth: string;
  mode: string;
  productId: number;
  timeoutMs: number;
};

export async function fetchZeusOnlineBugs(
  config: ZeusOnlineBugConfig,
  range: { startDate: string; endDate: string },
): Promise<ZeusOnlineBugRow[]> {
  const auth = config.auth.trim();
  if (!auth) {
    throw new ZeusOnlineBugError('未配置 HARMONY_AGENT_ZEUS_ONLINE_BUG_AUTH', 503);
  }
  const url = new URL(config.baseUrl);
  url.searchParams.set('productId', String(config.productId));
  url.searchParams.set('startDate', range.startDate);
  url.searchParams.set('endDate', range.endDate);

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        accept: 'application/json, text/plain, */*',
        authorization: auth,
        mode: config.mode || 'testMode',
        origin: 'https://apidoc.speiyou.cn',
        referer: 'https://apidoc.speiyou.cn/',
      },
      signal: controller.signal,
    });
    const text = await response.text();
    if (!response.ok) {
      throw new ZeusOnlineBugError(
        `宙斯列表请求失败 (${response.status}): ${text.slice(0, 200)}`,
        502,
      );
    }
    let payload: unknown;
    try {
      payload = JSON.parse(text) as unknown;
    } catch {
      throw new ZeusOnlineBugError('宙斯列表返回非 JSON', 502);
    }
    if (!payload || typeof payload !== 'object') {
      throw new ZeusOnlineBugError('宙斯列表返回格式无效', 502);
    }
    const record = payload as { code?: unknown; message?: unknown; data?: unknown };
    if (record.code !== 200 && record.code !== '200') {
      throw new ZeusOnlineBugError(
        `宙斯列表业务失败: ${String(record.message ?? record.code ?? 'unknown')}`,
        502,
      );
    }
    if (!Array.isArray(record.data)) {
      throw new ZeusOnlineBugError('宙斯列表 data 不是数组', 502);
    }
    return record.data as ZeusOnlineBugRow[];
  } catch (error) {
    if (error instanceof ZeusOnlineBugError) throw error;
    if (error instanceof Error && error.name === 'AbortError') {
      throw new ZeusOnlineBugError('宙斯列表请求超时', 502);
    }
    throw new ZeusOnlineBugError(
      error instanceof Error ? error.message : '宙斯列表请求失败',
      502,
    );
  } finally {
    clearTimeout(timer);
  }
}
