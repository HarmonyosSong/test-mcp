import { apiPath } from './auth/paths';
import { authenticatedFetch } from './auth/session-fetch';
import type {
  AttachmentConfig,
  ChatImageAttachment,
  AiTraceSummary,
  AiTraceOrEventDetail,
  ChatConversation,
  ChatConversationSummary,
  ChatMessage,
  CaseReview,
  CreateConversationInput,
  EvidenceCodeResponse,
  HealthResponse,
  MetaResponse,
  ModelConfigInput,
  ModelConnectionResult,
  ModelProviderPreset,
  ModelStatus,
  ToolStepResultResponse,
} from './types';

const REQUEST_TIMEOUT_MS = 5_000;

export class ApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  path: string,
  init?: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<T> {
  const controller = new AbortController();
  const timeout = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await authenticatedFetch(apiPath(path), {
      ...init,
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        ...init?.headers,
      },
      signal: controller.signal,
    });

    if (!response.ok) {
      let message = `请求失败 (${response.status})`;
      try {
        const body = (await response.json()) as { detail?: string; message?: string };
        message = body.detail || body.message || message;
      } catch {
        // The status code still provides a useful error when no JSON body exists.
      }
      throw new ApiError(message, response.status);
    }

    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  } catch (error) {
    if (error instanceof DOMException && error.name === 'AbortError') {
      throw new ApiError('连接诊断服务超时');
    }
    throw error;
  } finally {
    window.clearTimeout(timeout);
  }
}

export interface VideoFrameUploadMeta {
  group_id: string;
  filename: string;
  duration_ms: number;
  timestamp_ms: number;
  index: number;
  total: number;
}

export async function uploadAttachmentImage(
  file: File | Blob,
  filename = 'image.png',
  signal?: AbortSignal,
  videoFrame?: VideoFrameUploadMeta,
): Promise<ChatImageAttachment> {
  const timeoutSignal = AbortSignal.timeout(60_000);
  const response = await authenticatedFetch(apiPath('/attachments'), {
    method: 'POST',
    headers: {
      'Content-Type': file.type || 'application/octet-stream',
      'X-Filename': encodeURIComponent(filename || 'image.png'),
      ...(videoFrame ? { 'X-Video-Frame': encodeURIComponent(JSON.stringify(videoFrame)) } : {}),
    },
    body: file,
    signal: signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal,
  });
  if (!response.ok) {
    let message = `图片上传失败 (${response.status})`;
    try {
      const body = (await response.json()) as { detail?: string; message?: string };
      message = body.detail || body.message || message;
    } catch {
      // 保留状态码错误文案
    }
    throw new ApiError(message, response.status);
  }
  return (await response.json()) as ChatImageAttachment;
}

export const api = {
  attachmentConfig: () => request<AttachmentConfig>('/attachments/config'),
  uploadAttachmentImage,
  health: () => request<HealthResponse>('/health'),
  meta: () => request<MetaResponse>('/meta'),
  modelProviders: () => request<ModelProviderPreset[]>('/model/providers'),
  availableModels: () => request<string[]>('/model/available-models'),
  probeModels: (input: {
    provider: string;
    base_url?: string;
    api_key?: string;
    no_api_key: boolean;
  }) =>
    request<string[]>(
      '/model/available-models',
      { method: 'POST', body: JSON.stringify(input) },
      20_000,
    ),
  modelStatus: () => request<ModelStatus>('/model/status'),
  configureModel: (input: ModelConfigInput) =>
    request<ModelStatus>('/model/config', {
      method: 'PUT',
      body: JSON.stringify(input),
    }),
  testModel: (input: ModelConfigInput) =>
    request<ModelConnectionResult>(
      '/model/test',
      {
        method: 'POST',
        body: JSON.stringify(input),
      },
      25_000,
    ),
  disableModel: () =>
    request<ModelStatus>('/model/config', {
      method: 'DELETE',
    }),
  listConversations: () => request<ChatConversationSummary[]>('/conversations'),
  createConversation: (input: CreateConversationInput) =>
    request<ChatConversation>('/conversations', {
      method: 'POST',
      body: JSON.stringify(input),
    }),
  getConversation: (id: string) => request<ChatConversation>(`/conversations/${id}`),
  updateConversation: (
    id: string,
    patch: { title?: string; model_override?: string },
  ) =>
    request<ChatConversation>(`/conversations/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(patch),
    }),
  deleteConversation: (id: string) =>
    request<void>(`/conversations/${id}`, { method: 'DELETE' }),
  listAiTraces: (id: string) => request<AiTraceSummary[]>(`/conversations/${id}/ai-traces`),
  /** 归档评价：对故障终稿提交/覆盖 正确/模糊/失败（与知音楼归档同口径）。 */
  submitMessageFeedback: (
    conversationId: string,
    messageId: string,
    verdict: 'correct' | 'vague' | 'failed',
    details?: Pick<NonNullable<ChatMessage['analysis_feedback']>,
      'actual_cause' | 'resolution' | 'resolution_state' | 'failure_reason'>,
  ) =>
    request<{ ok: true; feedback: ChatMessage['analysis_feedback'] }>(
      `/conversations/${conversationId}/messages/${messageId}/feedback`,
      { method: 'POST', body: JSON.stringify({ verdict, ...details }) },
    ),
  caseReview: (conversationId: string, messageId: string) =>
    request<{ revision: string; eligible_ids: string[]; review: CaseReview | null;
      legacy?: Array<{ id: string; kind: string; source: string; location: string; commit: string }> }>(
      `/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/case-review`,
      { cache: 'no-store' },
    ),
  saveCaseReview: (conversationId: string, messageId: string, review: CaseReview & { revision: string }) =>
    request<{ ok: true }>(
      `/conversations/${encodeURIComponent(conversationId)}/messages/${encodeURIComponent(messageId)}/case-review`,
      { method: 'PUT', body: JSON.stringify(review) },
    ),
  getAiTrace: (id: string, traceId: string) =>
    request<AiTraceOrEventDetail>(`/conversations/${id}/ai-traces/${traceId}`),
  getEvidenceCode: (id: string, evId: string, offset = 0, limit = 200) =>
    request<EvidenceCodeResponse>(
      `/conversations/${encodeURIComponent(id)}/evidence/${encodeURIComponent(evId)}/code?offset=${offset}&limit=${limit}`,
      { cache: 'no-store' },
      20_000,
    ),
  getToolStepResult: (id: string, stepId: string) =>
    request<ToolStepResultResponse>(
      `/conversations/${encodeURIComponent(id)}/tool-steps/${encodeURIComponent(stepId)}/result`,
      { cache: 'no-store' },
      20_000,
    ),
};
