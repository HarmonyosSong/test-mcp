/**
 * Opik 远程观测：官方 @mastra/otel-exporter（OTLP/HTTP JSON）。
 * 仅负责推送到 Opik；本地会话文件观测仍由 ConversationSpanFileExporter 负责。
 *
 * 注意：上报发生在 Node 服务端 → Opik，不是浏览器请求，DevTools Network 里看不到。
 */
import { createHash } from 'node:crypto';

import type { InitExporterOptions, TracingEvent } from '@mastra/core/observability';
import { SpanType } from '@mastra/core/observability';
import { BaseExporter } from '@mastra/observability';
import { OtelExporter } from '@mastra/otel-exporter';
import { ExportResultCode, type ExportResult } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { ReadableSpan, SpanExporter } from '@opentelemetry/sdk-trace-base';

import { integrationError, integrationInfo, integrationWarn } from './integration-log.js';

export type OpikOtelExporterConfig = {
  /** 例如 https://host/eval-backend/api */
  baseUrl: string;
  projectName: string;
  apiKey?: string;
  workspace?: string;
};

function trimSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

export function tracesEndpoint(baseUrl: string): string {
  return `${trimSlash(baseUrl)}/v1/private/otel/v1/traces`;
}

const OPIK_TEXT_LIMIT = 32_000;

function clipOpikText(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  if (!text) return undefined;
  return text.length <= OPIK_TEXT_LIMIT ? text : `${text.slice(0, OPIK_TEXT_LIMIT)}…`;
}

function findAttrBySuffix(attrs: Record<string, unknown>, suffix: string): unknown {
  for (const [key, value] of Object.entries(attrs)) {
    if (key.endsWith(suffix) && value !== undefined && value !== null && value !== '') return value;
  }
  return undefined;
}

/**
 * Opik 展示 Input/Output 优先认 `input.value` / `output.value`（及 gen_ai.*）。
 * 官方 Mastra 转换对 AGENT_RUN 等写成 `mastra.agent_run.input`，Opik 界面就会像「没实质内容」。
 * 在真正 HTTP 上报前补齐 OpenInference 字段，根 span 的 value 也会成为 Trace 级 Input/Output。
 */
export function enrichReadableSpanForOpik(span: ReadableSpan): void {
  const attrs = span.attributes as Record<string, unknown> | undefined;
  if (!attrs) return;

  if (attrs['input.value'] === undefined) {
    const input = attrs['gen_ai.input.messages']
      ?? attrs['gen_ai.prompt']
      ?? attrs['gen_ai.tool.call.arguments']
      ?? findAttrBySuffix(attrs, '.input');
    const clipped = clipOpikText(input);
    if (clipped) attrs['input.value'] = clipped;
  }

  if (attrs['output.value'] === undefined) {
    const output = attrs['gen_ai.output.messages']
      ?? attrs['gen_ai.completion']
      ?? attrs['gen_ai.tool.call.result']
      ?? findAttrBySuffix(attrs, '.output');
    const clipped = clipOpikText(output);
    if (clipped) attrs['output.value'] = clipped;
  }

  if (attrs['opik.span_type'] === undefined) {
    const mastraType = String(attrs['mastra.span.type'] ?? '');
    if (
      mastraType.includes('MODEL')
      || attrs['gen_ai.request.model']
      || attrs['gen_ai.response.model']
    ) {
      attrs['opik.span_type'] = 'llm';
    } else if (mastraType.includes('TOOL')) {
      attrs['opik.span_type'] = 'tool';
    } else {
      attrs['opik.span_type'] = 'general';
    }
  }
}

/**
 * 包一层 OTLP HTTP exporter：补齐 Opik 可读字段，并在上报结果回调里打成功/失败日志。
 */
export function createLoggingOtlpTraceExporter(input: {
  endpoint: string;
  headers: Record<string, string>;
  timeoutMillis?: number;
}): SpanExporter {
  const timeoutMillis = input.timeoutMillis ?? 60_000;
  const inner = new OTLPTraceExporter({
    url: input.endpoint,
    headers: input.headers,
    timeoutMillis,
  });

  /**
   * Opik 调 /opik/chat/messages 时带 x_opik_request_id，经 tracingOptions.metadata
   * 注入 span，SpanConverter 转成 mastra.metadata.x_opik_request_id attribute。
   * 这里取出来加到回调 HTTP header，让 Opik 关联评测请求与 trace。
   * OTLPTraceExporter 的 headers 构造时固定，故按 request id 临时新建 exporter。
   */
  function pickOpikRequestId(spans: ReadableSpan[]): string | undefined {
    for (const span of spans) {
      const value = span.attributes?.['mastra.metadata.x_opik_request_id'];
      if (typeof value === 'string' && value) return value;
    }
    return undefined;
  }

  return {
    export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
      for (const span of spans) enrichReadableSpanForOpik(span);
      const count = spans.length;
      const withInput = spans.filter((span) => span.attributes?.['input.value'] !== undefined).length;
      const withOutput = spans.filter((span) => span.attributes?.['output.value'] !== undefined).length;
      const opikRequestId = pickOpikRequestId(spans);
      // 有 request id 时临时新建带该 header 的 exporter；否则复用默认 inner。
      const exporter = opikRequestId
        ? new OTLPTraceExporter({
          url: input.endpoint,
          headers: { ...input.headers, x_opik_request_id: opikRequestId },
          timeoutMillis,
        })
        : inner;
      exporter.export(spans, (result) => {
        if (result.code === ExportResultCode.SUCCESS) {
          integrationInfo('opik', '日志上报成功', {
            transport: 'http/json',
            method: 'POST',
            endpoint: input.endpoint,
            spans: count,
            withInput,
            withOutput,
            ...(opikRequestId ? { opikRequestId } : {}),
          });
        } else {
          integrationWarn('opik', '日志上报失败', {
            transport: 'http/json',
            method: 'POST',
            endpoint: input.endpoint,
            spans: count,
            error: result.error?.message ?? 'unknown',
            ...(opikRequestId ? { opikRequestId } : {}),
          });
        }
        resultCallback(result);
      });
    },
    async shutdown(): Promise<void> {
      await inner.shutdown();
    },
    async forceFlush(): Promise<void> {
      await inner.forceFlush?.();
    },
  };
}

/**
 * 官方 BatchSpanProcessor 默认约 5s 才送出；诊断 SSE 结束后若进程忙/重启，缓冲可能迟迟不上报。
 * 这里在 AGENT_RUN / 根 span 结束时强制 flush，恢复「一轮诊断立刻可见」的行为。
 */
export class OpikFlushingExporter extends BaseExporter {
  name = 'opik-flushing-exporter';

  constructor(private readonly inner: OtelExporter) {
    super();
  }

  init(options: InitExporterOptions): void {
    this.inner.init?.(options);
  }

  protected async _exportTracingEvent(event: TracingEvent): Promise<void> {
    try {
      await this.inner.exportTracingEvent(event);
    } catch (error) {
      integrationError('opik', 'span 导出异常', error);
      return;
    }

    if (event.type !== 'span_ended') return;
    const span = event.exportedSpan as {
      id?: string;
      traceId?: string;
      parentSpanId?: string;
      type?: string;
      metadata?: Record<string, unknown>;
    };
    const isRoot = !span?.parentSpanId;
    const isAgentRun = span?.type === SpanType.AGENT_RUN;
    if (!isRoot && !isAgentRun) return;

    integrationInfo('opik', '诊断轮结束，立即 flush 上报', {
      traceId: span.traceId,
      spanId: span.id,
      conversationId: typeof span.metadata?.conversation_id === 'string'
        ? span.metadata.conversation_id
        : undefined,
    });
    try {
      await this.inner.flush();
    } catch (error) {
      integrationError('opik', 'flush 失败', error, {
        traceId: span.traceId,
        spanId: span.id,
      });
    }
  }

  async flush(): Promise<void> {
    await this.inner.flush();
  }

  async shutdown(): Promise<void> {
    await this.inner.shutdown();
  }
}

/** 组装官方 OtelExporter，并包一层「诊断结束立即 flush」。 */
export function createOpikOtelExporter(config: OpikOtelExporterConfig): OpikFlushingExporter {
  const endpoint = tracesEndpoint(config.baseUrl);
  const projectName = config.projectName.trim() || 'troubleshoot-odyssey';
  const headers: Record<string, string> = { projectName };
  const apiKey = config.apiKey?.trim() ?? '';
  const workspace = config.workspace?.trim() ?? '';
  if (apiKey) headers.Authorization = apiKey;
  if (workspace) headers['Comet-Workspace'] = workspace;

  integrationInfo('opik', 'exporter enabled', {
    endpoint,
    projectName,
    workspace: workspace || '(default)',
    hasApiKey: Boolean(apiKey),
    via: '@mastra/otel-exporter',
    transport: 'http/json',
    flushOnAgentRun: true,
  });

  const otel = new OtelExporter({
    provider: {
      custom: {
        endpoint,
        protocol: 'http/json',
        headers,
      },
    },
    exporter: createLoggingOtlpTraceExporter({ endpoint, headers }),
    // 与 probe 一致：资源属性带上项目名，避免 Opik 侧落到默认项目。
    resourceAttributes: {
      'opik.project_name': projectName,
    },
    metadataMapping: {
      conversation_id: 'opik.metadata.conversation_id',
      message_id: 'opik.metadata.message_id',
    },
    // 小批次，减少滞留；根 span 仍会强制 flush。
    batchSize: 4,
    signals: { traces: true, logs: false },
  });

  return new OpikFlushingExporter(otel);
}

type OtlpAttribute = { key: string; value: { stringValue: string } };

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
  const attr = (key: string, value: string): OtlpAttribute => ({ key, value: { stringValue: value } });
  const payload = {
    resourceSpans: [
      {
        resource: {
          attributes: [
            attr('service.name', 'troubleshoot-odyssey'),
            attr('opik.project_name', projectName),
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
                  attr('input.value', 'connectivity probe from troubleshoot-odyssey'),
                  attr('output.value', 'ok'),
                  attr('opik.span_type', 'general'),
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
  const apiKey = config.apiKey?.trim() ?? '';
  const workspace = config.workspace?.trim() ?? '';
  if (apiKey) headers.Authorization = apiKey;
  if (workspace) headers['Comet-Workspace'] = workspace;

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      integrationError('opik', 'probe 上报失败', undefined, {
        status: response.status,
        endpoint,
        error: body.slice(0, 300) || response.statusText,
      });
      return {
        ok: false,
        status: response.status,
        endpoint,
        otelTraceId,
        error: body.slice(0, 300) || response.statusText,
      };
    }
    integrationInfo('opik', '日志上报成功', {
      transport: 'http/json',
      method: 'POST',
      endpoint,
      via: 'probe',
    });
    return { ok: true, status: response.status, endpoint, otelTraceId };
  } catch (error) {
    integrationError('opik', 'probe 上报失败', error, { endpoint });
    return {
      ok: false,
      endpoint,
      otelTraceId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
