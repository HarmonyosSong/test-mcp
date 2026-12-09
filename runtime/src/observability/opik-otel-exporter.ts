/**
 * Opik 远程观测：原生 REST API 上报 trace + spans（保留 span 树结构）。
 *
 * 为什么不用官方 @mastra/otel-exporter（OTLP/HTTP）：
 *   Opik 的 OTEL 接收端不会把 span attributes 映射到 trace metadata，
 *   trace metadata 里永远只有 integration/otelTraceId/otelSpanId 三个固定字段。
 *   而原生 REST API（POST /v1/private/traces）的 body 里直接带 metadata 字段，
 *   写什么就是什么——x_opik_request_id 等 per-request 关联字段必须走这条路。
 *
 * 本 exporter 仍继承 Mastra 的 BaseExporter：span_ended 时把 ExportedSpan
 * 原样映射成 Opik REST 的 trace + span，parent_id 串起完整树结构。
 *
 * 注意：上报发生在 Node 服务端 → Opik，不是浏览器请求，DevTools Network 里看不到。
 */
import type { AnyExportedSpan, InitExporterOptions, TracingEvent } from '@mastra/core/observability';
import { BaseExporter } from '@mastra/observability';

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

// ─── UUID v7 生成 ───────────────────────────────────────────────
// Opik 要求 trace/span id 是 UUID v7（时间戳前缀），v4 会 400。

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

// ─── Mastra span → Opik span 类型映射 ────────────────────────────

type OpikSpanType = 'general' | 'tool' | 'llm';

function mapSpanType(mastraType: string | undefined): OpikSpanType {
  const t = mastraType ?? '';
  if (t.includes('MODEL')) return 'llm';
  if (t.includes('TOOL')) return 'tool';
  return 'general';
}

// ─── 时间格式 ────────────────────────────────────────────────────
// Opik 接受 ISO 8601（如 2026-12-09T20:04:09.752Z）。

function toIso(date: Date | undefined): string | undefined {
  return date ? date.toISOString() : undefined;
}

// ─── REST exporter ───────────────────────────────────────────────

interface PendingTrace {
  opikTraceId: string;
  createdAt: number;
  /** trace 建好前排队的子 span；建好后逐条 flush。 */
  pendingSpans: AnyExportedSpan[];
  /** Mastra span id → Opik span UUID v7。Opik 要求 span id/parent_span_id 都是 UUID v7。 */
  spanIdMap: Map<string, string>;
}

export class OpikRestExporter extends BaseExporter {
  name = 'opik-rest-exporter';

  private readonly apiBase: string;
  private readonly headers: Record<string, string>;
  /** Mastra traceId → Opik trace 状态（含排队子 span）。 */
  private readonly traceMap = new Map<string, PendingTrace>();

  constructor(config: OpikOtelExporterConfig) {
    super();
    const base = trimSlash(config.baseUrl);
    this.apiBase = `${base}/v1/private`;
    const projectName = config.projectName.trim() || 'troubleshoot-odyssey';
    const headers: Record<string, string> = { projectName };
    const apiKey = config.apiKey?.trim() ?? '';
    const workspace = config.workspace?.trim() ?? '';
    if (apiKey) headers.Authorization = apiKey;
    if (workspace) headers['Comet-Workspace'] = workspace;
    this.headers = headers;

    integrationInfo('opik', 'REST exporter enabled', {
      apiBase: this.apiBase,
      projectName,
      workspace: workspace || '(default)',
      hasApiKey: Boolean(apiKey),
      transport: 'rest',
    });
  }

  init(_options: InitExporterOptions): void {
    // 无需特殊初始化。
  }

  protected async _exportTracingEvent(event: TracingEvent): Promise<void> {
    if (event.type !== 'span_ended') return;
    const span = event.exportedSpan;
    if (!span?.traceId || !span?.id) return;

    const isRoot = !span.parentSpanId;
    try {
      if (isRoot) {
        // 根 span 到达：建 trace，flush 排队的子 span，再发根 span 自己。
        await this.createTrace(span);
        const pending = this.traceMap.get(span.traceId);
        if (pending) {
          // 先预分配所有排队 span 的 Opik span id，保证 child 查 parent 时映射已存在。
          for (const buffered of pending.pendingSpans) {
            pending.spanIdMap.set(buffered.id, uuidV7());
          }
          for (const buffered of pending.pendingSpans) {
            await this.createSpan(buffered, pending.opikTraceId, pending);
          }
          pending.pendingSpans = [];
        }
        if (pending) await this.createSpan(span, pending.opikTraceId, pending);
      } else {
        // 子 span 到达：trace 已建就直发，否则入队等根 span 到达时 flush。
        const existing = this.traceMap.get(span.traceId);
        if (existing && existing.opikTraceId) {
          await this.createSpan(span, existing.opikTraceId, existing);
        } else {
          this.ensurePending(span.traceId).pendingSpans.push(span);
        }
      }
    } catch (error) {
      integrationError('opik', 'REST 上报异常', error, {
        traceId: span.traceId,
        spanId: span.id,
        spanType: span.type,
        isRoot,
      });
    }
  }

  /** 确保某个 mastraTraceId 有 pending 条目（用于子 span 先到时占位）。 */
  private ensurePending(mastraTraceId: string): PendingTrace {
    let entry = this.traceMap.get(mastraTraceId);
    if (!entry) {
      entry = { opikTraceId: '', createdAt: Date.now(), pendingSpans: [], spanIdMap: new Map() };
      this.traceMap.set(mastraTraceId, entry);

      // 清理超过 5 分钟的旧映射，防内存泄漏。
      if (this.traceMap.size > 200) {
        const cutoff = Date.now() - 5 * 60 * 1000;
        for (const [key, val] of this.traceMap) {
          if (val.createdAt < cutoff) this.traceMap.delete(key);
        }
      }
    }
    return entry;
  }

  /** 根 span 到达时建 Opik trace，记下 mastraTraceId → opikTraceId 映射。 */
  private async createTrace(span: AnyExportedSpan): Promise<void> {
    const opikTraceId = uuidV7();
    const pending = this.ensurePending(span.traceId);
    pending.opikTraceId = opikTraceId;

    const metadata: Record<string, unknown> = {
      ...(span.metadata ?? {}),
      integration: 'troubleshoot-odyssey-rest',
    };
    const body: Record<string, unknown> = {
      id: opikTraceId,
      name: span.name || 'troubleshoot-odyssey trace',
      project_name: this.headers.projectName,
      start_time: toIso(span.startTime),
      end_time: toIso(span.endTime),
      metadata,
    };
    const input = clipOpikText(span.input);
    if (input) body.input = JSON.parse(input);
    const output = clipOpikText(span.output);
    if (output) body.output = JSON.parse(output);

    const response = await fetch(`${this.apiBase}/traces`, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`POST trace HTTP ${response.status}: ${text.slice(0, 300)}`);
    }

    integrationInfo('opik', 'trace 上报成功', {
      opikTraceId,
      mastraTraceId: span.traceId,
      name: body.name,
      metadataKeys: Object.keys(metadata),
      opikRequestId: typeof metadata.x_opik_request_id === 'string' ? metadata.x_opik_request_id : undefined,
    });
  }

  /** 每个 span（含根）都 POST 到 /spans，parent_span_id 串起树结构。 */
  private async createSpan(span: AnyExportedSpan, opikTraceId: string | undefined, pending: PendingTrace): Promise<void> {
    if (!opikTraceId) {
      integrationWarn('opik', 'span 跳过：未找到对应 trace', {
        mastraTraceId: span.traceId,
        spanId: span.id,
      });
      return;
    }

    // Opik 要求 span id 是 UUID v7；Mastra 的 span id 是 16 位 hex，不兼容。
    // 为每个 Mastra span id 生成一个 Opik UUID v7，存映射，parent_span_id 查映射。
    // 排队 span 的 id 在 flush 前已预分配，这里查已有的；没有就现生成。
    const opikSpanId = pending.spanIdMap.get(span.id) ?? uuidV7();
    pending.spanIdMap.set(span.id, opikSpanId);
    const parentOpikSpanId = span.parentSpanId
      ? pending.spanIdMap.get(span.parentSpanId) ?? null
      : null;

    const metadata = {
      ...(span.metadata ?? {}),
      mastra_span_type: span.type,
    };
    const body: Record<string, unknown> = {
      id: opikSpanId,
      trace_id: opikTraceId,
      parent_span_id: parentOpikSpanId,
      name: span.name || span.type || 'span',
      type: mapSpanType(span.type),
      project_name: this.headers.projectName,
      start_time: toIso(span.startTime),
      end_time: toIso(span.endTime),
      metadata,
    };    const input = clipOpikText(span.input);
    if (input) body.input = JSON.parse(input);
    const output = clipOpikText(span.output);
    if (output) body.output = JSON.parse(output);
    if (span.model) body.model = span.model;
    if (span.provider) body.provider = span.provider;
    if (span.errorInfo) body.error_info = span.errorInfo;

    const response = await fetch(`${this.apiBase}/spans`, {
      method: 'POST',
      headers: { ...this.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      const text = await response.text().catch(() => '');
      throw new Error(`POST span HTTP ${response.status}: ${text.slice(0, 300)}`);
    }

    integrationInfo('opik', 'span 上报成功', {
      opikTraceId,
      spanName: body.name,
      spanType: body.type,
      hasParent: Boolean(span.parentSpanId),
    });
  }

  async flush(): Promise<void> {
    // REST exporter 每个 span_ended 即时上报，无缓冲，flush 无需做事。
  }

  async shutdown(): Promise<void> {
    this.traceMap.clear();
  }
}

/** 组装 REST exporter。 */
export function createOpikOtelExporter(config: OpikOtelExporterConfig): OpikRestExporter {
  return new OpikRestExporter(config);
}

// ─── 保留：OTEL 直连探测（probe 脚本用，不经 Mastra） ───────────

/** 直连探测：不经 Mastra，方便先确认内网 Opik OTEL 入口是否通。 */
export async function probeOpikOtel(config: OpikOtelExporterConfig): Promise<{
  ok: boolean;
  status?: number;
  endpoint: string;
  otelTraceId: string;
  error?: string;
}> {
  const endpoint = tracesEndpoint(config.baseUrl);
  // probe 仍用 OTEL 端点做连通性检查（只是探测入口可达，不涉及 metadata）。
  const otelTraceId = crypto.randomUUID().replace(/-/g, '').slice(0, 32);
  const spanId = crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const now = Date.now();
  const projectName = config.projectName.trim() || 'troubleshoot-odyssey';
  const attr = (key: string, value: string): { key: string; value: { stringValue: string } } => ({
    key,
    value: { stringValue: value },
  });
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
