import { apiPath } from '../auth/paths.ts';
import { authenticatedFetch } from '../auth/session-fetch.ts';
import type {
  BadcaseItem,
  DatasetFileSummary,
  EvalCaseItem,
  EvalRunDetail,
  EvalRunRecord,
  FixtureCaptureResult,
  FixtureSummary,
  RunAggregate,
  RunAttempt,
  SkippedCase,
} from './types';
import type { EvalCasePayload } from './utils';

/** eval-lab API 封装：与 runtime /api/eval-lab/* 对齐；错误统一抛 EvalApiError（带服务端 error 明细与 HTTP status）。 */

/** 携带 HTTP status 的请求错误：页面据 status===409 识别乐观锁冲突（If-Match 过期）。 */
export class EvalApiError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

async function requestRaw(path: string, init?: RequestInit): Promise<Response> {
  const response = await authenticatedFetch(apiPath(path), {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
    cache: 'no-store',
  });
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // 保留状态码描述
    }
    throw new EvalApiError(message, response.status);
  }
  return response;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  return (await (await requestRaw(path, init)).json()) as T;
}

export function fetchDatasets(): Promise<{ datasets: DatasetFileSummary[] }> {
  return request('/eval-lab/datasets');
}

/** 从线上同步（单副本拉取）：远端覆盖本地同名题库文件，本地独有保留；未配置远端 → 400。 */
export function syncPull(): Promise<{ files: Array<{ file: string; case_count: number }> }> {
  return request<{ sync: { files: Array<{ file: string; case_count: number }> } }>('/eval-lab/sync-pull', { method: 'POST' })
    .then((body) => body.sync);
}

export function fetchBadcases(): Promise<{ badcases: BadcaseItem[] }> {
  return request('/eval-lab/badcases');
}

/** 题目列表 + 响应 ETag（文件内容哈希）：后续更新/删除带 If-Match 乐观锁用；无 ETag 头 → null。 */
export async function fetchCases(file: string): Promise<{ cases: EvalCaseItem[]; skipped: SkippedCase[]; etag: string | null }> {
  const response = await requestRaw(`/eval-lab/datasets/${encodeURIComponent(file)}/cases`);
  const data = (await response.json()) as { cases: EvalCaseItem[]; skipped: SkippedCase[] };
  return { ...data, etag: response.headers.get('ETag') };
}

export function createCase(file: string, payload: EvalCasePayload): Promise<{ case: EvalCaseItem }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

/** 更新单题；ifMatch（fetchCases 返回的 ETag）带上则走 If-Match 乐观锁，过期服务端 409。 */
export function updateCase(file: string, id: string, payload: EvalCasePayload, ifMatch?: string): Promise<{ case: EvalCaseItem }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
    ...(ifMatch ? { headers: { 'If-Match': ifMatch } } : {}),
  });
}

/** 删除单题；可选 ifMatch 乐观锁，过期服务端 409。 */
export function deleteCase(file: string, id: string, ifMatch?: string): Promise<{ ok: boolean }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    ...(ifMatch ? { headers: { 'If-Match': ifMatch } } : {}),
  });
}

export function startRun(input: { dataset?: string; case_id?: string; repeat?: number }): Promise<{ run: EvalRunRecord }> {
  return request('/eval-lab/runs', { method: 'POST', body: JSON.stringify(input) });
}

export function fetchRuns(): Promise<{ runs: EvalRunRecord[] }> {
  return request('/eval-lab/runs');
}

export function fetchRun(id: string): Promise<{ run: EvalRunDetail; aggregate: RunAggregate | null; attempts: RunAttempt[] | null }> {
  return request(`/eval-lab/runs/${encodeURIComponent(id)}`);
}

export function cancelRun(id: string): Promise<{ run: EvalRunRecord }> {
  return request(`/eval-lab/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
}

/** 捕获源会话日志工具观测为题目 fixture（精确回放）：题目须已存在（404）；观测未接入 503，错误原样透传。 */
export function captureLogFixtures(file: string, id: string, conversationId: string): Promise<{ fixtures: FixtureCaptureResult }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases/${encodeURIComponent(id)}/capture-log-fixtures`, {
    method: 'POST',
    body: JSON.stringify({ conversation_id: conversationId }),
  });
}

/** fixture 摘要（列表徽标用）：fixtures 为 null 表示未捕获；请求失败由调用方决定兜底。 */
export function fetchFixtureSummary(file: string, id: string): Promise<{ fixtures: FixtureSummary | null }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases/${encodeURIComponent(id)}/log-fixtures`);
}
