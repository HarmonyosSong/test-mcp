/**
 * 日志 fixture IO 层（2026-12-10，A 方案精确回放 Task 2）。
 *
 * 职责：读源会话 trace（主源）与 evidence-offload（补超大结果）→ 调 captureLogFixtures 纯函数
 * → 抓真 log-mcp tools/list 的 inputSchema 快照 → 写 datasets/fixtures/<case-id>.json；
 * 另导出 readFixtureFile 供 GET 摘要与评测 harness（Task 4）读取。
 * 捕获规则（join 唯一性/截断判定/去重）全部在 log-fixtures.ts，本模块只做 IO 与编排。
 */
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { MCPClient } from '@mastra/mcp';
import { noopLogger } from '@mastra/core/logger';

import { MCP_TOOL_DISCOVERY_TIMEOUT_MS } from '../capabilities/mcp.js';
import { LOG_MCP_TOOL_NAMES } from '../model/metadata.js';
import { findConversationObservabilityDir } from '../observability/conversation-span-file-exporter.js';
import { EvalLabBadRequestError, EvalLabNotFoundError } from './dataset-store.js';
import {
  captureLogFixtures,
  FIXTURES_DIRNAME,
  type LogFixtureEntry,
  type LogFixtureFile,
} from './log-fixtures.js';

/** id 白名单（与题目 id/数据集路径同口径）：挡路径穿越，caseId/conversationId 都拼进文件路径。 */
const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function assertSafeId(value: string, label: string): void {
  if (!SAFE_ID_PATTERN.test(value) || value.includes('..')) {
    throw new EvalLabBadRequestError(`非法${label}：${value}`);
  }
}

/** fixture 文件路径：datasets/fixtures/<case-id>.json（随题库 git 走）。 */
function fixtureFilePath(datasetsDir: string, caseId: string): string {
  return join(datasetsDir, FIXTURES_DIRNAME, `${caseId}.json`);
}

/**
 * 读 fixture 文件（Task 4 harness 与 GET 摘要共用入口）。
 * 不存在 → null（无 fixture 题行为零变化）；损坏/形状不符 → BadRequest（不静默当不存在，
 * 与题库「文件损坏不得当不存在」同语义）；非法 caseId → BadRequest。
 */
export async function readFixtureFile(datasetsDir: string, caseId: string): Promise<LogFixtureFile | null> {
  assertSafeId(caseId, '题 id');
  let raw: string;
  try {
    raw = await readFile(fixtureFilePath(datasetsDir, caseId), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
  const corrupted = (): never => {
    throw new EvalLabBadRequestError(`fixture 文件损坏：${caseId}.json——请重新捕获或 git 还原`);
  };
  let parsed: LogFixtureFile;
  try {
    parsed = JSON.parse(raw) as LogFixtureFile;
  } catch {
    return corrupted();
  }
  if (
    parsed === null || typeof parsed !== 'object'
    || parsed.case_id !== caseId
    || typeof parsed.source_conversation !== 'string'
    || typeof parsed.captured_at !== 'string'
    || parsed.tool_schemas === null || typeof parsed.tool_schemas !== 'object'
    || !Array.isArray(parsed.entries)
    || !Array.isArray(parsed.dropped)
  ) {
    return corrupted();
  }
  return parsed;
}

/** schema 抓取函数签名：可注入替身（测试不触网）；缺省走真 log-mcp tools/list。 */
export type FetchLogToolSchemas = (logMcpUrl: string) => Promise<Record<string, unknown>>;

/**
 * 从真 log-mcp 抓 inputSchema 快照：listToolDefinitions 返回 tools/list 原始 JSON Schema
 * （不经 zod 转换，参数描述原样保留——它是模型生成 args 的主要依据，防 schema 漂移致系统性 miss）。
 * 只收 LOG_MCP_TOOL_NAMES 内工具；服务端缺的工具不编造（mock 侧对缺省 schema 宽松兜底）。
 */
export async function fetchLogToolSchemasFromMcp(logMcpUrl: string): Promise<Record<string, unknown>> {
  const client = new MCPClient({
    id: `eval-fixture-schemas-${Date.now()}`,
    timeout: MCP_TOOL_DISCOVERY_TIMEOUT_MS,
    registerProcessHooks: false,
    servers: {
      log: { url: new URL(logMcpUrl), timeout: MCP_TOOL_DISCOVERY_TIMEOUT_MS },
    },
  });
  client.__setLogger(noopLogger);
  try {
    const discovered = await client.listToolDefinitionsWithErrors({ perServerTimeoutMs: MCP_TOOL_DISCOVERY_TIMEOUT_MS });
    if (discovered.errors.log) throw new Error(`log-mcp tools/list 失败：${discovered.errors.log}`);
    const definitions = discovered.definitions.log ?? {};
    const schemas: Record<string, unknown> = {};
    for (const name of LOG_MCP_TOOL_NAMES) {
      const definition = definitions[name];
      if (definition) schemas[name] = definition.inputSchema;
    }
    return schemas;
  } finally {
    await client.disconnect().catch(() => undefined);
  }
}

/** trace 文件里的工具观测形状（conversation-span-file-exporter FlowTool 的捕获相关子集）。 */
type TraceFlowTool = {
  success?: boolean | null;
  name?: unknown;
  input_preview?: string;
  output_preview?: string;
  started_at?: string | null;
};

/** trace 文件形状（schema_version 2）：steps[].tools + orphan_tools（未挂到步的工具同样是真实调用）。 */
type TraceFile = {
  conversation_id?: string;
  message_id?: string;
  trace_id?: string;
  steps?: Array<{ tools?: TraceFlowTool[] }>;
  orphan_tools?: TraceFlowTool[];
};

/**
 * 读源会话全部 trace 工具观测（manifest → 文件，与 http/conversations.ts 同款读法）。
 * manifest 按追加顺序即时间先后（面板展示才倒序，捕获保持原序——同键去重「保持首条」即最早观测）。
 * 目录/清单不存在 → NotFound（捕获端点校验会话存在，防捕错会话）；单个 trace 文件坏 → 跳过不拖累整体。
 */
export async function readConversationTraceTools(
  observabilityDir: string,
  conversationId: string,
  messageId?: string,
  strictIdentity = false,
) {
  assertSafeId(conversationId, '会话 id');
  const dir = await findConversationObservabilityDir(observabilityDir, conversationId);
  if (!dir) throw new EvalLabNotFoundError(`会话观测目录不存在：${conversationId}（无法捕获 fixture）`);
  let raw: string;
  try {
    raw = await readFile(join(dir, 'manifest.jsonl'), 'utf8');
  } catch {
    throw new EvalLabNotFoundError(`会话 trace 清单不存在：${conversationId}（无法捕获 fixture）`);
  }
  const tools: Array<{ name: string; success?: boolean | null; input_preview?: string; output_preview?: string; started_at?: string }> = [];
  let readableTraces = 0;
  const seen = new Set<string>();
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    let entry: { trace_id?: string; file?: string; message_id?: string };
    try {
      entry = JSON.parse(line) as { trace_id?: string; file?: string };
    } catch {
      continue; // 跳过坏行（与面板读法一致）
    }
    if (!entry.trace_id || !entry.file || (messageId && entry.message_id !== messageId)) continue;
    const fileName = entry.file.replace(/^traces\//, '');
    if (!/^[\w.-]+\.json$/.test(fileName)) continue; // 文件名白名单（与面板同款，挡穿越）
    let trace: TraceFile;
    try {
      trace = JSON.parse(await readFile(join(dir, 'traces', fileName), 'utf8')) as TraceFile;
    } catch {
      continue; // 单文件缺失/损坏跳过
    }
    // Older exports may omit IDs. Never trust a manifest over conflicting file metadata.
    if (!trace || seen.has(entry.trace_id)
      || ((strictIdentity || trace.trace_id != null) && trace.trace_id !== entry.trace_id)
      || ((strictIdentity || trace.conversation_id != null) && trace.conversation_id !== conversationId)
      || ((strictIdentity || trace.message_id != null) && entry.message_id && trace.message_id !== entry.message_id)) continue;
    seen.add(entry.trace_id);
    readableTraces += 1;
    const flowTools = [...(trace.steps ?? []).flatMap((step) => step.tools ?? []), ...(trace.orphan_tools ?? [])];
    for (const tool of flowTools) {
      if (typeof tool?.name !== 'string') continue;
      tools.push({
        name: tool.name,
        success: tool.success,
        input_preview: tool.input_preview,
        output_preview: tool.output_preview,
        // FlowTool.started_at 可为 null；纯函数约定 undefined 表缺失
        started_at: tool.started_at ?? undefined,
      });
    }
  }
  if (readableTraces === 0) throw new EvalLabNotFoundError(`会话无可读 trace：${conversationId}（无法捕获 fixture）`);
  return tools;
}

/** offload 条目形状（context-eviction EvidenceOffloadStore.put 的落盘子集）。 */
type OffloadEntry = { message_id?: string; tool: string; args_summary: string; result_text: string; stored_at: string };

/**
 * 读源会话 offload 目录（<offloadDir>/<convId>/*.json，文件名＝toolCallId）。
 * 目录不存在 → 空（offload 只覆盖超大结果，多数会话没有，属正常）；坏文件跳过。
 */
async function readOffloadEntries(offloadDir: string, conversationId: string, messageId?: string): Promise<OffloadEntry[]> {
  const dir = join(offloadDir, conversationId);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const entries: OffloadEntry[] = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as Partial<OffloadEntry> | null;
      if (
        (!messageId || parsed?.message_id === messageId) && typeof parsed?.tool === 'string'
        && typeof parsed.args_summary === 'string'
        && typeof parsed.result_text === 'string'
        && typeof parsed.stored_at === 'string'
      ) {
        entries.push({ tool: parsed.tool, args_summary: parsed.args_summary, result_text: parsed.result_text, stored_at: parsed.stored_at });
      }
    } catch {
      // 坏文件跳过（offload 是补充源，不阻断捕获）
    }
  }
  return entries;
}

/** 捕获结果统计（POST 响应 fixtures 字段）。 */
export type CaptureLogFixturesResult = {
  entries: LogFixtureEntry[];
  full_count: number;
  truncated_count: number;
  dropped_count: number;
};

/**
 * 捕获编排：trace 主源 + offload 补充 → 纯函数捕获 → schema 快照 → 原子落盘。
 * schema 抓取失败原样抛出（500）——不静默降级空 schema：参数描述缺失会致回放系统性 miss，
 * 失败可见优于假成功。logMcpUrl 未注入时 tool_schemas 为空对象（mock 侧宽松兜底）。
 */
export async function captureConversationLogFixtures(options: {
  datasetsDir: string;
  caseId: string;
  conversationId: string;
  messageId?: string;
  observabilityDir: string;
  offloadDir: string;
  logMcpUrl?: string;
  fetchToolSchemas?: FetchLogToolSchemas;
}): Promise<CaptureLogFixturesResult> {
  assertSafeId(options.caseId, '题 id');
  assertSafeId(options.conversationId, '会话 id');
  const traceTools = await readConversationTraceTools(options.observabilityDir, options.conversationId, options.messageId);
  const offloadEntries = await readOffloadEntries(options.offloadDir, options.conversationId, options.messageId);
  const toolSchemas = options.logMcpUrl
    ? await (options.fetchToolSchemas ?? fetchLogToolSchemasFromMcp)(options.logMcpUrl)
    : {};
  // 去重键与回放匹配同口径：传入 schema 快照，稀疏与写满默认值的观测按规范化键去重（存储 args 保持原样）。
  const { entries, dropped } = captureLogFixtures({ traceTools, offloadEntries, logToolNames: LOG_MCP_TOOL_NAMES, toolSchemas });
  const file: LogFixtureFile = {
    case_id: options.caseId,
    source_conversation: options.conversationId,
    source_message: options.messageId,
    captured_at: new Date().toISOString(),
    tool_schemas: toolSchemas,
    entries,
    dropped,
  };
  // fixtures 目录按需创建；tmp + rename 原子替换（与题库写盘同款，防并发 GET 读到半截文件）
  const fixturesDir = join(options.datasetsDir, FIXTURES_DIRNAME);
  await mkdir(fixturesDir, { recursive: true });
  const tmp = join(fixturesDir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(tmp, `${JSON.stringify(file, null, 2)}\n`, 'utf8');
  await rename(tmp, fixtureFilePath(options.datasetsDir, options.caseId));
  return {
    entries,
    full_count: entries.filter((entry) => entry.fidelity === 'full').length,
    truncated_count: entries.filter((entry) => entry.fidelity === 'truncated').length,
    dropped_count: dropped.length,
  };
}
