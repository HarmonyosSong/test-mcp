import { createHash } from 'node:crypto';

import type { TracingEvent } from '@mastra/core/observability';
import { SpanType } from '@mastra/core/observability';
import { BaseExporter } from '@mastra/observability';

import { integrationError, integrationInfo, integrationWarn } from './integration-log.js';

const DEFAULT_PREVIEW_CHARS = 32_000;
const FLUSH_TIMEOUT_MS = 15_000;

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

type OtlpAnyValue =
  | { stringValue: string }
  | { intValue: string }
  | { doubleValue: number }
  | { boolValue: boolean };

type OtlpAttribute = { key: string; value: OtlpAnyValue };

type OtlpSpan = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpAttribute[];
  status: { code: number; message?: string };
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

function tracesEndpoint(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/v1/private/otel/v1/traces`;
}

function toOtelTraceId(id: string): string {
  if (/^[0-9a-f]{32}$/i.test(id)) return id.toLowerCase();
  return createHash('sha256').update(`trace:${id}`).digest('hex').slice(0, 32);
}

function toOtelSpanId(id: string): string {
  if (/^[0-9a-f]{16}$/i.test(id)) return id.toLowerCase();
  return createHash('sha256').update(`span:${id}`).digest('hex').slice(0, 16);
}

function toNano(date: Date | null | undefined, fallback: Date): string {
  const ms = (date ?? fallback).getTime();
  return `${BigInt(ms) * 1_000_000n}`;
}

function preview(value: unknown, limit: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return undefined;
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function attrString(key: string, value: string): OtlpAttribute {
  return { key, value: { stringValue: value } };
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
 * 把 Mastra span 以 OTLP/HTTP JSON 推到内网 Opik。
 * 不依赖 @mastra/otel（私有 npm 无包、且版本偏新），用现有 BaseExporter 挂接。
 */
export class OpikOtelExporter extends BaseExporter {
  name = 'troubleshoot-opik-otel-exporter';

  readonly #endpoint: string;
  readonly #projectName: string;
  readonly #apiKey: string;
  readonly #workspace: string;
  readonly #serviceName: string;
  readonly #previewChars: number;
  readonly #buffers = new Map<string, BufferedSpan[]>();
  #inflight = Promise.resolve();
  #exports = 0;
  #failures = 0;

  constructor(config: OpikOtelExporterConfig) {
    super();
    const baseUrl = config.baseUrl.trim();
    if (!baseUrl) {
      this.setDisabled('OPIK_URL_OVERRIDE is empty');
      this.#endpoint = '';
      this.#projectName = '';
      this.#apiKey = '';
      this.#workspace = '';
      this.#serviceName = 'troubleshoot-odyssey';
      this.#previewChars = DEFAULT_PREVIEW_CHARS;
      return;
    }
    this.#endpoint = tracesEndpoint(baseUrl);
    this.#projectName = config.projectName.trim() || 'troubleshoot-odyssey';
    this.#apiKey = config.apiKey?.trim() ?? '';
    this.#workspace = config.workspace?.trim() ?? '';
    this.#serviceName = config.serviceName?.trim() || 'troubleshoot-odyssey';
    this.#previewChars = config.previewChars && config.previewChars > 0
      ? config.previewChars
      : DEFAULT_PREVIEW_CHARS;
    integrationInfo('opik', 'exporter enabled', {
      endpoint: this.#endpoint,
      projectName: this.#projectName,
      workspace: this.#workspace || '(default)',
      hasApiKey: Boolean(this.#apiKey),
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

    const now = new Date();
    const otlpSpans: OtlpSpan[] = spans.map((span) => {
      const attributes: OtlpAttribute[] = [
        attrString('opik.span_type', mapSpanType(span.type)),
        attrString('mastra.span.type', span.type),
      ];
      const input = preview(span.input, this.#previewChars);
      const output = preview(span.output, this.#previewChars);
      if (input) attributes.push(attrString('input.value', input));
      if (output) attributes.push(attrString('output.value', output));

      const conversationId = typeof span.metadata?.conversation_id === 'string'
        ? span.metadata.conversation_id
        : undefined;
      if (conversationId) {
        attributes.push(attrString('thread_id', conversationId));
        attributes.push(attrString('opik.metadata.conversation_id', conversationId));
      }
      const messageId = typeof span.metadata?.message_id === 'string'
        ? span.metadata.message_id
        : undefined;
      if (messageId) attributes.push(attrString('opik.metadata.message_id', messageId));

      const err = errorMessage(span.error);
      if (err) attributes.push(attrString('error.message', err));

      return {
        traceId: toOtelTraceId(traceId),
        spanId: toOtelSpanId(span.id),
        ...(span.parentSpanId ? { parentSpanId: toOtelSpanId(span.parentSpanId) } : {}),
        name: span.name || span.type || 'span',
        kind: 1,
        startTimeUnixNano: toNano(span.startTime, now),
        endTimeUnixNano: toNano(span.endTime ?? span.startTime, now),
        attributes,
        status: err ? { code: 2, message: err.slice(0, 500) } : { code: 1 },
      };
    });

    const payload = {
      resourceSpans: [
        {
          resource: {
            attributes: [
              attrString('service.name', this.#serviceName),
              attrString('opik.project_name', this.#projectName),
            ],
          },
          scopeSpans: [
            {
              scope: { name: 'troubleshoot-odyssey', version: '0.1.0' },
              spans: otlpSpans,
            },
          ],
        },
      ],
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      projectName: this.#projectName,
    };
    if (this.#apiKey) headers.Authorization = this.#apiKey;
    if (this.#workspace) headers['Comet-Workspace'] = this.#workspace;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FLUSH_TIMEOUT_MS);
    try {
      const response = await fetch(this.#endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        this.#failures += 1;
        const body = await response.text().catch(() => '');
        integrationWarn('opik', 'export failed', {
          status: response.status,
          body: body.slice(0, 300),
          traceId: toOtelTraceId(traceId),
          spans: otlpSpans.length,
        });
        return;
      }
      this.#exports += 1;
      integrationInfo('opik', 'trace exported', {
        otelTraceId: toOtelTraceId(traceId),
        spans: otlpSpans.length,
        exports: this.#exports,
      });
    } catch (error) {
      this.#failures += 1;
      integrationError('opik', 'export request error', error, {
        endpoint: this.#endpoint,
        traceId: toOtelTraceId(traceId),
      });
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
            attrString('service.name', config.serviceName || 'troubleshoot-odyssey'),
            attrString('opik.project_name', projectName),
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
                  attrString('input.value', 'connectivity probe from troubleshoot-odyssey'),
                  attrString('output.value', 'ok'),
                  attrString('opik.span_type', 'general'),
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
