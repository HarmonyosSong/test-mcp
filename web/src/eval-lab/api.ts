import { apiPath } from '../auth/paths';
import { authenticatedFetch } from '../auth/session-fetch';
import type {
  BadcaseItem,
  DatasetFileSummary,
  EvalCaseItem,
  EvalRunDetail,
  EvalRunRecord,
  RunAggregate,
  RunAttempt,
  SkippedCase,
} from './types';
import type { EvalCasePayload } from './utils';

/** eval-lab API 封装：与 runtime /api/eval-lab/* 对齐；错误统一抛 Error（带服务端 error 明细）。 */

async function request<T>(path: string, init?: RequestInit): Promise<T> {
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
    throw new Error(message);
  }
  return (await response.json()) as T;
}

export function fetchDatasets(): Promise<{ datasets: DatasetFileSummary[] }> {
  return request('/eval-lab/datasets');
}

export function fetchBadcases(): Promise<{ badcases: BadcaseItem[] }> {
  return request('/eval-lab/badcases');
}

export function fetchCases(file: string): Promise<{ cases: EvalCaseItem[]; skipped: SkippedCase[] }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases`);
}

export function createCase(file: string, payload: EvalCasePayload): Promise<{ case: EvalCaseItem }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases`, {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function updateCase(file: string, id: string, payload: EvalCasePayload): Promise<{ case: EvalCaseItem }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases/${encodeURIComponent(id)}`, {
    method: 'PUT',
    body: JSON.stringify(payload),
  });
}

export function deleteCase(file: string, id: string): Promise<{ ok: boolean }> {
  return request(`/eval-lab/datasets/${encodeURIComponent(file)}/cases/${encodeURIComponent(id)}`, {
    method: 'DELETE',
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
