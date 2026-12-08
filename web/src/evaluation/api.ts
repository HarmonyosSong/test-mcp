import { apiPath } from '../auth/paths';
import { authenticatedFetch } from '../auth/session-fetch';
import type {
  EvalCaseItem,
  EvalCasesResponse,
  EvalRunSseEvent,
  EvalRunsResponse,
  ManualEvalCaseInput,
  SourceListResponse,
  StartEvalRunResponse,
  ZeusOnlineBugRow,
} from './types';

async function request<T>(
  pathWithQuery: string,
  init?: RequestInit,
  signal?: AbortSignal,
): Promise<T> {
  const qIndex = pathWithQuery.indexOf('?');
  const pathOnly = qIndex >= 0 ? pathWithQuery.slice(0, qIndex) : pathWithQuery;
  const query = qIndex >= 0 ? pathWithQuery.slice(qIndex) : '';
  const url = `${apiPath(pathOnly)}${query}`;
  const response = await authenticatedFetch(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
    cache: 'no-store',
    signal,
  });
  if (!response.ok) {
    let message = `请求失败 (${response.status})`;
    try {
      const body = (await response.json()) as { detail?: string };
      if (body.detail) message = body.detail;
    } catch {
      // keep status message
    }
    throw new Error(message);
  }
  if (response.status === 204) return undefined as T;
  return (await response.json()) as T;
}

export function fetchEvalSource(
  startDate: string,
  endDate: string,
  signal?: AbortSignal,
): Promise<SourceListResponse> {
  const query = new URLSearchParams({ startDate, endDate });
  return request<SourceListResponse>(`/eval/source?${query}`, undefined, signal);
}

export function importEvalSource(
  bugId: string,
  sourceRow: ZeusOnlineBugRow,
  signal?: AbortSignal,
): Promise<unknown> {
  return request(
    `/eval/source/${encodeURIComponent(bugId)}/import`,
    { method: 'POST', body: JSON.stringify(sourceRow) },
    signal,
  );
}

export function deleteEvalSource(bugId: string, signal?: AbortSignal): Promise<unknown> {
  return request(
    `/eval/source/${encodeURIComponent(bugId)}`,
    { method: 'DELETE' },
    signal,
  );
}

export function fetchEvalCases(signal?: AbortSignal): Promise<EvalCasesResponse> {
  return request<EvalCasesResponse>('/eval/cases', undefined, signal);
}

export function fetchEvalCase(bugId: string, signal?: AbortSignal): Promise<EvalCaseItem> {
  return request<EvalCaseItem>(`/eval/cases/${encodeURIComponent(bugId)}`, undefined, signal);
}

export function saveEvalClean(
  bugId: string,
  input: { description: string; reason: string },
  signal?: AbortSignal,
): Promise<EvalCaseItem> {
  return request<EvalCaseItem>(
    `/eval/cases/${encodeURIComponent(bugId)}/clean`,
    { method: 'PUT', body: JSON.stringify(input) },
    signal,
  );
}

export function createManualEvalCase(
  input: ManualEvalCaseInput,
  signal?: AbortSignal,
): Promise<EvalCaseItem> {
  return request<EvalCaseItem>(
    '/eval/cases/manual',
    { method: 'POST', body: JSON.stringify(input) },
    signal,
  );
}

export function fetchEvalRuns(bugId: string, signal?: AbortSignal): Promise<EvalRunsResponse> {
  return request<EvalRunsResponse>(
    `/eval/cases/${encodeURIComponent(bugId)}/runs`,
    undefined,
    signal,
  );
}

export function startEvalRun(
  bugId: string,
  signal?: AbortSignal,
): Promise<StartEvalRunResponse> {
  return request<StartEvalRunResponse>(
    `/eval/cases/${encodeURIComponent(bugId)}/run`,
    { method: 'POST' },
    signal,
  );
}

export function deleteEvalRun(runId: string, signal?: AbortSignal): Promise<unknown> {
  return request(
    `/eval/runs/${encodeURIComponent(runId)}`,
    { method: 'DELETE' },
    signal,
  );
}

/** 订阅单轮评测 SSE，直至 completed/failed。 */
export async function subscribeEvalRunEvents(
  runId: string,
  options: {
    signal?: AbortSignal;
    onEvent?: (event: EvalRunSseEvent) => void;
  } = {},
): Promise<EvalRunSseEvent> {
  const url = apiPath(`/eval/runs/${encodeURIComponent(runId)}/events`);
  const response = await authenticatedFetch(url, {
    method: 'GET',
    headers: { Accept: 'text/event-stream' },
    cache: 'no-store',
    signal: options.signal,
  });
  if (!response.ok) {
    let message = `订阅评测事件失败 (${response.status})`;
    try {
      const body = (await response.json()) as { detail?: string };
      if (body.detail) message = body.detail;
    } catch {
      // keep status message
    }
    throw new Error(message);
  }
  if (!response.body) throw new Error('评测事件流为空');

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastEvent: EvalRunSseEvent | null = null;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const chunks = buffer.split('\n\n');
    buffer = chunks.pop() ?? '';
    for (const chunk of chunks) {
      const lines = chunk.split('\n');
      let eventName = 'message';
      const dataLines: string[] = [];
      for (const line of lines) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
        else if (line.startsWith(':')) continue;
      }
      if (!dataLines.length) continue;
      try {
        const payload = JSON.parse(dataLines.join('\n')) as EvalRunSseEvent;
        const event = { ...payload, type: eventName as EvalRunSseEvent['type'] };
        lastEvent = event;
        options.onEvent?.(event);
        if (event.type === 'completed' || event.type === 'failed') {
          return event;
        }
      } catch {
        // skip malformed
      }
    }
  }

  if (lastEvent && (lastEvent.type === 'completed' || lastEvent.type === 'failed')) {
    return lastEvent;
  }
  throw new Error('评测事件流意外结束');
}
