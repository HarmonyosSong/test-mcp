import { createHash } from 'node:crypto';

import type { TracingEvent } from '@mastra/core/observability';
import { SpanType } from '@mastra/core/observability';
import { BaseExporter } from '@mastra/observability';

import { integrationError, integrationInfo, integrationWarn } from './integration-log.js';

const DEFAULT_PREVIEW_CHARS = 32_000;
const FLUSH_TIMEOUT_MS = 15_000;
/** REST API 单次请求超时。 */
const REST_TIMEOUT_MS = 30_000;

export type OpikOtelExporterConfig = {
  /** 例如 https://host/eval-backend/api */
  baseUrl: string;
  projectName: string;
  apiKey?: string;
  workspace?: string;
  serviceName?: string;
  /** input/output 截断；0 = 用默认 32k。 */
  previewChars?: number;
};

type BufferedSpan = {
  id: string;
  parentSpanId?: string;
  name: string;
  type: string;
  startTime: Date | null;
  endTime: Date | null;
  input?: unknown;
  output?: unknown;
  error?: unknown;
  attributes?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
};

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

/** OTLP 端点（probe 脚本用）。 */
export function tracesEndpoint(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/v1/private/otel/v1/traces`;
}

/** REST API trace 创建端点。 */
function restTracesEndpoint(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/v1/private/traces`;
}

/** REST API span 创建端点。 */
function restSpansEndpoint(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/v1/private/spans`;
}

/**
 * UUID v7 生成：Opik REST API 要求 trace/span id 是标准 36 字符 UUID。
 * v7 用时间戳前缀，保证单调递增；v4 会被 Opik 拒绝（400）。
 */
function uuidV7(): string {
  const ts = BigInt(Date.now());
  const rand = new Uint8Array(10);
  crypto.getRandomValues(rand);
  const b = new Uint8Array(16);
  b[0] = Number((ts >> 40n) & 0xffn);
  b[1] = Number((ts >> 32n) & 0xffn);
  b[2] = Number((ts >> 24n) & 0xffn);
  b[3] = Number((ts >> 16n) & 0xffn);
  b[4] = Number((ts >> 8n) & 0xffn);
  b[5] = Number(ts & 0xffn);
  b[6] = 0x70 | (rand[0]! & 0x0f); // version 7
  b[7] = rand[1]!;
  b[8] = 0x80 | (rand[2]! & 0x3f); // variant 10
  for (let i = 3; i < 10; i += 1) b[6 + i] = rand[i]!;
  const hex = Buffer.from(b).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function preview(value: unknown, limit: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return undefined;
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function mapSpanType(type: string): 'llm' | 'tool' | 'general' {
  if (
    type === SpanType.MODEL_GENERATION
    || type === SpanType.MODEL_STEP
    || type === SpanType.MODEL_INFERENCE
    || type === SpanType.MODEL_CHUNK
  ) {
    return 'llm';
  }
  if (type === SpanType.TOOL_CALL || type === SpanType.MCP_TOOL_CALL) return 'tool';
  return 'general';
}

function errorMessage(error: unknown): string | undefined {
  if (!error) return undefined;
  if (typeof error === 'string') return error;
  if (error instanceof Error) return error.message;
  if (typeof error === 'object' && error && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string') return message;
  }
  try {
    return JSON.stringify(error);
  } catch {
    return String(error);
  }
}

/**
 * 把 Mastra span 以 Opik REST API（POST /v1/private/traces + /spans）推到内网 Opik。
 *
 * 为什么不用 OTLP 端点（/v1/private/otel/v1/traces）：
 *   Opik 的 OTEL 接收端不会把 span attributes 映射到 trace metadata，
 *   trace metadata 里永远只有 integration/otelTraceId/otelSpanId 三个固定字段。
 *   而 REST API 的 body 里直接带 metadata 字段，写什么就是什么——
 *   x_opik_request_id 等 per-request 关联字段必须走这条路。
 *
 * 仍继承 Mastra 的 BaseExporter 挂接，缓冲/flush 逻辑与原 OTLP 版一致：
 * 子 span 先入队，根 span 到达时整包上报（先建 trace 再逐条发 span）。
 */
export class OpikOtelExporter extends BaseExporter {
  name = 'troubleshoot-opik-otel-exporter';

  readonly #restTracesUrl: string;
  readonly #restSpansUrl: string;
  readonly #projectName: string;
  readonly #apiKey: string;
  readonly #workspace: string;
  readonly #serviceName: string;
  readonly #previewChars: number;
  readonly #baseHeaders: Record<string, string>;
  readonly #buffers = new Map<string, BufferedSpan[]>();
  #inflight = Promise.resolve();
  #exports = 0;
  #failures = 0;

  constructor(config: OpikOtelExporterConfig) {
    super();
    const baseUrl = config.baseUrl.trim();
    if (!baseUrl) {
      this.setDisabled('OPIK_URL_OVERRIDE is empty');
      this.#restTracesUrl = '';
      this.#restSpansUrl = '';
      this.#projectName = '';
      this.#apiKey = '';
      this.#workspace = '';
      this.#serviceName = 'troubleshoot-odyssey';
      this.#previewChars = DEFAULT_PREVIEW_CHARS;
      this.#baseHeaders = {};
      return;
    }
    this.#restTracesUrl = restTracesEndpoint(baseUrl);
    this.#restSpansUrl = restSpansEndpoint(baseUrl);
    this.#projectName = config.projectName.trim() || 'troubleshoot-odyssey';
    this.#apiKey = config.apiKey?.trim() ?? '';
    this.#workspace = config.workspace?.trim() ?? '';
    this.#serviceName = config.serviceName?.trim() || 'troubleshoot-odyssey';
    this.#previewChars = config.previewChars && config.previewChars > 0
      ? config.previewChars
      : DEFAULT_PREVIEW_CHARS;

    const headers: Record<string, string> = { projectName: this.#projectName };
    if (this.#apiKey) headers.Authorization = this.#apiKey;
    if (this.#workspace) headers['Comet-Workspace'] = this.#workspace;
    this.#baseHeaders = headers;

    integrationInfo('opik', 'exporter enabled', {
      restTracesUrl: this.#restTracesUrl,
      restSpansUrl: this.#restSpansUrl,
      projectName: this.#projectName,
      workspace: this.#workspace || '(default)',
      hasApiKey: Boolean(this.#apiKey),
      transport: 'rest',
    });
  }

  get stats(): { exports: number; failures: number; bufferedTraces: number } {
    return {
      exports: this.#exports,
      failures: this.#failures,
      bufferedTraces: this.#buffers.size,
    };
  }

  protected async _exportTracingEvent(event: TracingEvent): Promise<void> {
    if (event.type !== 'span_ended') return;
    const span = event.exportedSpan as {
      id: string;
      traceId: string;
      parentSpanId?: string;
      name: string;
      type: string;
      startTime?: Date | null;
      endTime?: Date | null;
      input?: unknown;
      output?: unknown;
      error?: unknown;
      attributes?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    };
    if (!span?.traceId || !span.id) return;

    const list = this.#buffers.get(span.traceId) ?? [];
    list.push({
      id: span.id,
      parentSpanId: span.parentSpanId,
      name: span.name,
      type: String(span.type),
      startTime: span.startTime ?? null,
      endTime: span.endTime ?? null,
      input: span.input,
      output: span.output,
      error: span.error,
      attributes: span.attributes,
      metadata: span.metadata,
    });
    this.#buffers.set(span.traceId, list);

    // 根 span 结束时整包上报，便于你立刻在 Opik 后台看到一轮诊断。
    const isRoot = !span.parentSpanId;
    if (isRoot || span.type === SpanType.AGENT_RUN) {
      await this.#enqueueFlush(span.traceId);
    }
  }

  async flush(): Promise<void> {
    const traceIds = [...this.#buffers.keys()];
    for (const traceId of traceIds) {
      await this.#enqueueFlush(traceId);
    }
    await this.#inflight;
  }

  async shutdown(): Promise<void> {
    await this.flush();
  }

  #enqueueFlush(traceId: string): Promise<void> {
    this.#inflight = this.#inflight
      .then(() => this.#flushTrace(traceId))
      .catch(() => undefined);
    return this.#inflight;
  }

  async #flushTrace(traceId: string): Promise<void> {
    const spans = this.#buffers.get(traceId);
    if (!spans || spans.length === 0) return;
    this.#buffers.delete(traceId);

    // 找根 span（没有 parentSpanId 的那个），用于创建 trace。
    const rootSpan = spans.find((s) => !s.parentSpanId) ?? spans[0]!;

    // 从所有 span metadata 里提取 x_opik_request_id（通常根 span 上有）。
    const opikRequestId = spans
      .map((s) => s.metadata?.x_opik_request_id)
      .find((v): v is string => typeof v === 'string' && v.length > 0);

    // ── 1. 创建 trace ──────────────────────────────────────────
    // Opik REST API 要求 trace id 是 UUID v7；Mastra 的 traceId 是任意字符串，需映射。
    const opikTraceId = uuidV7();
    // REST API 的 trace body 里 metadata 字段直接写入，Opik 后台 metadata 列可见。
    const traceMetadata: Record<string, unknown> = {
      ...(rootSpan.metadata ?? {}),
      integration: 'troubleshoot-odyssey',
      mastra_trace_id: traceId,
    };

    const traceBody: Record<string, unknown> = {
      id: opikTraceId,
      name: rootSpan.name || rootSpan.type || 'troubleshoot-odyssey trace',
      project_name: this.#projectName,
      start_time: rootSpan.startTime?.toISOString(),
      end_time: rootSpan.endTime?.toISOString() ?? rootSpan.startTime?.toISOString(),
      metadata: traceMetadata,
    };
    const traceInput = preview(rootSpan.input, this.#previewChars);
    if (traceInput) traceBody.input = JSON.parse(traceInput);
    const traceOutput = preview(rootSpan.output, this.#previewChars);
    if (traceOutput) traceBody.output = JSON.parse(traceOutput);

    const traceHeaders: Record<string, string> = {
      ...this.#baseHeaders,
      'Content-Type': 'application/json',
    };
    // 透传 x_opik_request_id 到 HTTP header，让 Opik 关联评测请求与 trace。
    if (opikRequestId) traceHeaders['x_opik_request_id'] = opikRequestId;

    try {
      const traceOk = await this.#postJson(this.#restTracesUrl, traceBody, traceHeaders);
      if (!traceOk) {
        // trace 创建失败就不发 spans 了，等下次重试也没意义（span 依赖 trace）。
        return;
      }
    } catch (error) {
      this.#failures += 1;
      integrationError('opik', 'trace 创建异常', error, {
        endpoint: this.#restTracesUrl,
        opikTraceId,
        mastraTraceId: traceId,
      });
      return;
    }

    // ── 2. 逐条创建 span ──────────────────────────────────────
    // Opik REST API 要求 span id/parent_span_id 也是 UUID v7。
    // 为每个 Mastra span id 生成一个 Opik UUID v7，存映射，parent_span_id 查映射。
    const spanIdMap = new Map<string, string>();
    for (const span of spans) {
      spanIdMap.set(span.id, uuidV7());
    }

    let spanSuccess = 0;
    let spanFail = 0;

    for (const span of spans) {
      const spanMetadata: Record<string, unknown> = {
        ...(span.metadata ?? {}),
        mastra_span_type: span.type,
      };

      const spanBody: Record<string, unknown> = {
        id: spanIdMap.get(span.id)!,
        trace_id: opikTraceId,
        parent_span_id: span.parentSpanId
          ? spanIdMap.get(span.parentSpanId) ?? null
          : null,
        name: span.name || span.type || 'span',
        type: mapSpanType(span.type),
        project_name: this.#projectName,
        start_time: span.startTime?.toISOString(),
        end_time: span.endTime?.toISOString() ?? span.startTime?.toISOString(),
        metadata: spanMetadata,
      };
      const input = preview(span.input, this.#previewChars);
      if (input) spanBody.input = JSON.parse(input);
      const output = preview(span.output, this.#previewChars);
      if (output) spanBody.output = JSON.parse(output);

      const err = errorMessage(span.error);
      if (err) spanBody.error_info = err.slice(0, 500);

      const spanHeaders: Record<string, string> = {
        ...this.#baseHeaders,
        'Content-Type': 'application/json',
      };
      if (opikRequestId) spanHeaders['x_opik_request_id'] = opikRequestId;

      try {
        const ok = await this.#postJson(this.#restSpansUrl, spanBody, spanHeaders);
        if (ok) spanSuccess += 1;
        else spanFail += 1;
      } catch {
        spanFail += 1;
      }
    }

    if (spanFail > 0) {
      this.#failures += 1;
        integrationWarn('opik', 'span 上报部分失败', {
        opikTraceId,
        mastraTraceId: traceId,
        success: spanSuccess,
        failures: spanFail,
        total: spans.length,
        ...(opikRequestId ? { opikRequestId } : {}),
      });
    } else {
      this.#exports += 1;
      integrationInfo('opik', 'trace exported', {
        opikTraceId,
        mastraTraceId: traceId,
        spans: spans.length,
        spanSuccess,
        exports: this.#exports,
        transport: 'rest',
        ...(opikRequestId ? { opikRequestId } : {}),
      });
    }
  }

  /** POST JSON 到 Opik REST API，返回是否成功。 */
  async #postJson(
    url: string,
    body: unknown,
    headers: Record<string, string>,
  ): Promise<boolean> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REST_TIMEOUT_MS);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        integrationWarn('opik', 'REST 上报失败', {
          status: response.status,
          body: text.slice(0, 300),
          endpoint: url,
        });
        return false;
      }
      return true;
    } catch (error) {
      integrationError('opik', 'REST 上报异常', error, { endpoint: url });
      return false;
    } finally {
      clearTimeout(timer);
    }
  }
}

/** 直连探测：不经 Mastra，方便先确认内网 Opik OTEL 入口是否通。 */
export async function probeOpikOtel(config: OpikOtelExporterConfig): Promise<{
  ok: boolean;
  status?: number;
  endpoint: string;
  otelTraceId: string;
  error?: string;
}> {
  const endpoint = tracesEndpoint(config.baseUrl);
  const otelTraceId = createHash('sha256').update(`probe:${Date.now()}`).digest('hex').slice(0, 32);
  const spanId = createHash('sha256').update(`probe-span:${Date.now()}`).digest('hex').slice(0, 16);
  const now = Date.now();
  const projectName = config.projectName.trim() || 'troubleshoot-odyssey';
  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            { key: 'service.name', value: { stringValue: config.serviceName || 'troubleshoot-odyssey' } },
            { key: 'opik.project_name', value: { stringValue: projectName } },
          ],
        },
        scopeSpans: [
          {
            scope: { name: 'opik-probe' },
            spans: [
              {
                traceId: otelTraceId,
                spanId,
                name: 'opik_connectivity_probe',
                kind: 1,
                startTimeUnixNano: `${BigInt(now - 1) * 1_000_000n}`,
                endTimeUnixNano: `${BigInt(now) * 1_000_000n}`,
                attributes: [
                  { key: 'input.value', value: { stringValue: 'connectivity probe from troubleshoot-odyssey' } },
                  { key: 'output.value', value: { stringValue: 'ok' } },
                  { key: 'opik.span_type', value: { stringValue: 'general' } },
                ],
                status: { code: 1 },
              },
            ],
          },
        ],
      },
    ],
  };
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    projectName,
  };
  if (config.apiKey?.trim()) headers.Authorization = config.apiKey.trim();
  if (config.workspace?.trim()) headers['Comet-Workspace'] = config.workspace.trim();

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    return {
      ok: response.ok,
      status: response.status,
      endpoint,
      otelTraceId,
      ...(response.ok ? {} : { error: (await response.text().catch(() => '')).slice(0, 300) }),
    };
  } catch (error) {
    return {
      ok: false,
      endpoint,
      otelTraceId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
