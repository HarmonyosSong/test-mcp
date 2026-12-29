import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, join, resolve, sep } from 'node:path';

import type { ConversationRecord } from '../domain/schemas.js';
import { findConversationObservabilityDir } from '../observability/conversation-span-file-exporter.js';

type FlowToolLike = {
  name?: string;
  kind?: string;
  duration_ms?: number | null;
  started_at?: string | null;
  ended_at?: string | null;
  success?: boolean | null;
  input_preview?: string;
  output_preview?: string;
  error?: string;
};

type NumberedLine = { lineNo: number; text: string };

export type EvidenceCodeResponse = {
  evidence_id: string;
  available: boolean;
  kind: 'read' | 'search' | 'other';
  source: 'trace' | 'snapshot' | 'excerpt' | null;
  path: string | null;
  repository_path?: string | null;
  platform?: string | null;
  repository_id?: string | null;
  commit?: string | null;
  start_line: number;
  end_line: number;
  delivered_start_line?: number;
  delivered_end_line?: number;
  lines: string[];
  offset: number;
  next_offset?: number | null;
  has_more_before?: boolean;
  has_more_after?: boolean;
  related_ev_ids?: string[];
  note?: string | null;
  reason?: string | null;
  highlight_line?: number | null;
};

export type ToolStepResultResponse = {
  found_step: boolean;
  step_id: string;
  available: boolean;
  tool?: string;
  success?: boolean | null;
  duration_ms?: number | null;
  input?: unknown;
  output?: unknown;
  input_is_json?: boolean;
  output_is_json?: boolean;
  output_truncated?: boolean;
  source?: 'trace';
  fallback_arguments?: string | null;
  fallback_result?: string | null;
  reason?: string | null;
};

const TRACE_CACHE_LIMIT = 32;
const traceFileCache = new Map<string, { mtimeMs: number; size: number; tools: FlowToolLike[] }>();
const EVIDENCE_ID_RE = /^ev-[A-Za-z0-9-]{1,80}$/;
const STEP_ID_RE = /^[A-Za-z0-9_-]{1,120}$/;
const SAFE_TRACE_FILE_RE = /^traces\/[A-Za-z0-9_.-]+\.json$/;
const MAX_SNAPSHOT_FILE_BYTES = 5_000_000;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonResult(text: string | undefined): { ok: boolean; value?: unknown } {
  if (typeof text !== 'string' || !text) return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function parseNumberedContent(content: string, fallbackStartLine: number): Map<number, string> {
  const map = new Map<number, string>();
  if (!content) return map;
  const rawLines = content.split('\n');
  rawLines.forEach((row, index) => {
    const match = row.match(/^(\d+): ?([\s\S]*)$/);
    if (match) {
      const lineNo = Number(match[1]);
      if (Number.isSafeInteger(lineNo) && lineNo > 0) map.set(lineNo, match[2] ?? '');
    } else {
      const lineNo = fallbackStartLine + index;
      if (!map.has(lineNo)) map.set(lineNo, row);
    }
  });
  return map;
}

function numberedSlice(map: Map<number, string>, start: number, end: number): NumberedLine[] {
  const out: NumberedLine[] = [];
  for (let n = start; n <= end; n++) {
    if (map.has(n)) out.push({ lineNo: n, text: map.get(n)! });
  }
  return out.sort((a, b) => a.lineNo - b.lineNo);
}

type EvidenceCodeBase = Omit<EvidenceCodeResponse,
  'start_line' | 'end_line' | 'lines' | 'offset' | 'has_more_before' | 'has_more_after' | 'next_offset'>;

function paginate(
  base: EvidenceCodeBase,
  allLines: NumberedLine[],
  offsetInput?: number,
  limitInput?: number,
): EvidenceCodeResponse {
  const total = allLines.length;
  const offset = Number.isSafeInteger(offsetInput) && (offsetInput as number) > 0 ? Math.min(offsetInput as number, total) : 0;
  const limit = Number.isSafeInteger(limitInput) && (limitInput as number) >= 20
    ? Math.min(limitInput as number, 400)
    : 200;
  const slice = allLines.slice(offset, offset + limit);
  return {
    ...base,
    start_line: slice[0]?.lineNo ?? allLines[0]?.lineNo ?? 0,
    end_line: slice.at(-1)?.lineNo ?? slice[0]?.lineNo ?? 0,
    lines: slice.map((item) => item.text),
    offset,
    next_offset: offset + slice.length < total ? offset + slice.length : null,
    has_more_before: offset > 0,
    has_more_after: offset + slice.length < total,
  };
}

function traceMetaForEntry(conversation: ConversationRecord, evId: string) {
  const state = conversation.evidence_state as { entries?: unknown[] } | undefined;
  const entries = Array.isArray(state?.entries) ? state!.entries! : [];
  const entry = entries.find((item): item is Record<string, unknown> => isRecord(item) && item.id === evId);
  if (!entry) return { entry: undefined, kind: 'read' as const, meta: {} as Record<string, unknown> };
  const kind = entry.source === 'mcp:search_project_text'
    ? ('search' as const)
    : entry.kind === 'source'
      ? ('read' as const)
      : ('other' as const);
  return {
    entry,
    kind,
    meta: {
      repository_path: isRecord(entry.source_context) && typeof entry.source_context.path === 'string'
        ? entry.source_context.path : null,
      repository_id: isRecord(entry.source_context) && typeof entry.source_context.repository_id === 'string'
        ? entry.source_context.repository_id : null,
      commit: isRecord(entry.source_context) && typeof entry.source_context.resolved_commit === 'string'
        ? entry.source_context.resolved_commit : null,
      platform: isRecord(entry.observation_context) && typeof entry.observation_context.file_platform === 'string'
        ? entry.observation_context.file_platform : null,
    },
  };
}

function pathFromLocation(location: unknown): { relPath: string | null; line: number } {
  if (typeof location !== 'string') return { relPath: null, line: 1 };
  const idx = location.lastIndexOf(':');
  if (idx <= 0) return { relPath: null, line: 1 };
  const line = Number(location.slice(idx + 1));
  return {
    relPath: location.slice(0, idx),
    line: Number.isSafeInteger(line) && line > 0 ? line : 1,
  };
}

async function listTraceFiles(observabilityDir: string | undefined, conversationId: string): Promise<string[]> {
  if (!observabilityDir) return [];
  const dir = await findConversationObservabilityDir(observabilityDir, conversationId);
  if (!dir) return [];
  try {
    const raw = await readFile(join(dir, 'manifest.jsonl'), 'utf8');
    const files: string[] = [];
    const seen = new Set<string>();
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as { file?: unknown };
        if (typeof entry.file === 'string' && SAFE_TRACE_FILE_RE.test(entry.file) && !seen.has(entry.file)) {
          seen.add(entry.file);
          files.push(join(dir, entry.file));
        }
      } catch {
        // ignore malformed manifest lines
      }
    }
    if (files.length) return files;
  } catch {
    // fall back to traces directory listing
  }
  try {
    const names = (await readdir(join(dir, 'traces')))
      .filter((name) => name.endsWith('.json'))
      .sort()
      .map((name) => join(dir, 'traces', name));
    return names;
  } catch {
    return [];
  }
}

async function loadTraceToolsFromFile(file: string): Promise<FlowToolLike[]> {
  try {
    const st = await stat(file);
    const cached = traceFileCache.get(file);
    if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.tools;
    const parsed = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
    const rawSteps = Array.isArray(parsed.steps) ? [...parsed.steps] : [];
    rawSteps.sort((a, b) => {
      const sa = isRecord(a) && typeof a.step_index === 'number' ? a.step_index : 0;
      const sb = isRecord(b) && typeof b.step_index === 'number' ? b.step_index : 0;
      return sa - sb;
    });
    const tools: FlowToolLike[] = [];
    for (const step of rawSteps) {
      if (isRecord(step) && Array.isArray(step.tools)) tools.push(...(step.tools as FlowToolLike[]));
    }
    if (Array.isArray(parsed.orphan_tools)) tools.push(...(parsed.orphan_tools as FlowToolLike[]));
    traceFileCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, tools });
    while (traceFileCache.size > TRACE_CACHE_LIMIT) {
      const oldest = traceFileCache.keys().next().value;
      if (oldest === undefined) break;
      traceFileCache.delete(oldest);
    }
    return tools;
  } catch {
    return [];
  }
}

export async function loadConversationTraceTools(
  observabilityDir: string | undefined,
  conversationId: string,
): Promise<FlowToolLike[]> {
  const files = await listTraceFiles(observabilityDir, conversationId);
  const lists = await Promise.all(files.map(loadTraceToolsFromFile));
  return lists.flat();
}

function findReadPageInTrace(
  tools: FlowToolLike[],
  evId: string,
): { path: string; lines: NumberedLine[]; start: number; end: number } | null {
  for (const tool of tools) {
    if (tool.name !== 'read_project_file' || typeof tool.output_preview !== 'string' || !tool.output_preview.includes(evId)) continue;
    const parsed = parseJsonResult(tool.output_preview);
    if (!parsed.ok || !isRecord(parsed.value)) continue;
    const root = parsed.value;
    const refs = Array.isArray(root.evidence_refs) ? root.evidence_refs : [];
    const refIndex = refs.findIndex((ref) => isRecord(ref) && ref.id === evId);
    if (refIndex < 0) continue;
    const result = isRecord(root.result) ? root.result : {};
    const pages = [result, ...(Array.isArray(result.additional_pages) ? result.additional_pages : [])].filter(isRecord);
    const page = pages.find((p) => {
      if (refIndex < 0 || !isRecord(refs[refIndex])) return false;
      const loc = refs[refIndex]!.location;
      return typeof loc === 'string' && loc === `${String(p.path)}:${String(p.start_line)}`;
    }) ?? pages[refIndex] ?? pages[0];
    if (!page || typeof page.content !== 'string' || typeof page.start_line !== 'number') continue;
    const start = page.start_line;
    const end = typeof page.end_line === 'number' ? page.end_line : start;
    const map = parseNumberedContent(page.content, start);
    const lines = numberedSlice(map, start, end);
    if (!lines.length) continue;
    return { path: String(page.path ?? ''), lines, start: lines[0]!.lineNo, end: lines.at(-1)!.lineNo };
  }
  return null;
}

function findMethodPageInTrace(
  tools: FlowToolLike[],
  evId: string,
): { path: string; lines: NumberedLine[]; relatedEvIds: string[]; segmentCount: number; segmentIndex: number } | null {
  for (const tool of tools) {
    if (tool.name !== 'ontology_read' || typeof tool.output_preview !== 'string' || !tool.output_preview.includes(evId)) continue;
    const parsed = parseJsonResult(tool.output_preview);
    if (!parsed.ok || !isRecord(parsed.value)) continue;
    const items = Array.isArray(parsed.value.items) ? parsed.value.items.filter(isRecord) : [];
    for (const item of items) {
      const evIds = Array.isArray(item.ev_ids) ? item.ev_ids.filter((x): x is string => typeof x === 'string') : [];
      const matches = item.ev_id === evId || evIds.includes(evId)
        || (Array.isArray(item.segments) && item.segments.some((s) => isRecord(s) && s.ev_id === evId));
      if (!matches || typeof item.content !== 'string') continue;
      const segments = Array.isArray(item.segments)
        ? item.segments.filter(isRecord).map((s) => ({
          start_line: Number(s.start_line),
          end_line: Number(s.end_line),
          ev_id: typeof s.ev_id === 'string' ? s.ev_id : '',
        })).filter((s) => Number.isSafeInteger(s.start_line) && Number.isSafeInteger(s.end_line))
        : [];
      const segIndex = segments.findIndex((s) => s.ev_id === evId);
      const seg = segIndex >= 0 ? segments[segIndex] : {
        start_line: Number(item.start_line) || 1,
        end_line: Number(item.end_line) || Number(item.start_line) || 1,
        ev_id: evId,
      };
      const map = parseNumberedContent(item.content, seg.start_line);
      const lines = numberedSlice(map, seg.start_line, seg.end_line);
      if (!lines.length) continue;
      return {
        path: String(item.relative_path ?? ''),
        lines,
        relatedEvIds: evIds.length ? evIds : [evId],
        segmentCount: segments.length || 1,
        segmentIndex: segIndex >= 0 ? segIndex : 0,
      };
    }
  }
  return null;
}

async function readWorkspaceNumberedLines(
  conversation: ConversationRecord,
  relPath: string,
  startLine: number,
  endLine: number,
): Promise<{ map: Map<number, string>; totalLines: number; resolvedPath: string } | null> {
  const wsRoot = conversation.workspace_path;
  if (!wsRoot || !relPath) return null;
  if (relPath.startsWith('/') || relPath.includes('\\')) return null;
  const parts = relPath.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  const baseName = parts.at(-1) ?? '';
  if (baseName.startsWith('.env')) return null;
  try {
    const realRoot = await realpath(wsRoot);
    const candidate = resolve(realRoot, relPath);
    const realTarget = await realpath(candidate);
    if (realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) return null;
    const st = await stat(realTarget);
    if (!st.isFile() || st.size > MAX_SNAPSHOT_FILE_BYTES) return null;
    const rawLines = (await readFile(realTarget, 'utf8')).split('\n');
    const totalLines = rawLines.length > 1 && rawLines.at(-1) === '' ? rawLines.length - 1 : rawLines.length;
    const map = new Map<number, string>();
    const safeStart = Math.max(1, startLine);
    const safeEnd = Math.min(totalLines, Math.max(safeStart, endLine));
    for (let n = safeStart; n <= safeEnd; n++) map.set(n, rawLines[n - 1] ?? '');
    return { map, totalLines, resolvedPath: realTarget };
  } catch {
    return null;
  }
}

export async function getEvidenceCode(input: {
  conversation: ConversationRecord;
  observabilityDir?: string;
  evId: string;
  offset?: number;
  limit?: number;
}): Promise<EvidenceCodeResponse> {
  const { conversation, observabilityDir, evId, offset, limit } = input;
  const { entry, kind, meta } = traceMetaForEntry(conversation, evId);

  const emptyBase = (over: Partial<EvidenceCodeResponse> = {}): EvidenceCodeBase => ({
    evidence_id: evId,
    available: false,
    kind: kind === 'other' ? 'other' : kind,
    source: null,
    path: null,
    repository_path: (meta.repository_path as string | null | undefined) ?? null,
    platform: (meta.platform as string | null | undefined) ?? null,
    repository_id: (meta.repository_id as string | null | undefined) ?? null,
    commit: (meta.commit as string | null | undefined) ?? null,
    reason: null,
    ...over,
  });

  if (!EVIDENCE_ID_RE.test(evId)) {
    return paginate(emptyBase({ reason: '证据 ID 格式不合法' }), [], 0, 20);
  }
  if (kind === 'other') {
    return paginate(emptyBase({ reason: '该证据不是源码观测（如日志或协查结论），不支持代码原文视图' }), [], 0, 20);
  }

  const tools = await loadConversationTraceTools(observabilityDir, conversation.id);
  const fromLocation = pathFromLocation(entry?.location);
  const displayPath = fromLocation.relPath ?? (meta.repository_path as string | null) ?? null;

  if (kind === 'read') {
    const direct = findReadPageInTrace(tools, evId);
    if (direct) {
      const response = paginate(emptyBase({
        available: true,
        source: 'trace',
        path: displayPath ?? direct.path,
        note: '当时实际交付的读页原文（与生成该证据 ID 的内容一致）',
      }), direct.lines, offset, limit);
      response.delivered_start_line = direct.start;
      response.delivered_end_line = direct.end;
      return response;
    }
    const method = findMethodPageInTrace(tools, evId);
    if (method) {
      const note = method.segmentCount > 1
        ? `当时交付的方法读页原文（该方法分 ${method.segmentCount} 段，当前为第 ${method.segmentIndex + 1} 段）`
        : '当时实际交付的读页原文（与生成该证据 ID 的内容一致）';
      const response = paginate(emptyBase({
        available: true,
        source: 'trace',
        path: displayPath ?? method.path,
        related_ev_ids: method.relatedEvIds,
        note,
      }), method.lines, offset, limit);
      response.delivered_start_line = method.lines[0]!.lineNo;
      response.delivered_end_line = method.lines.at(-1)!.lineNo;
      return response;
    }

    if (fromLocation.relPath) {
      const end = isRecord(entry?.observation_context) && typeof entry.observation_context.delivered_end_line === 'number'
        ? entry.observation_context.delivered_end_line
        : fromLocation.line + 100;
      const snap = await readWorkspaceNumberedLines(conversation, fromLocation.relPath, fromLocation.line, end);
      if (snap) {
        const all = numberedSlice(snap.map, fromLocation.line, end);
        const response = paginate(emptyBase({
          available: true,
          source: 'snapshot',
          path: displayPath,
          note: '该轮 trace 未检索到对应原文，已从本地绑定快照重读相同行段（快照内容未变更时与当时交付一致）',
        }), all, offset, limit);
        response.delivered_start_line = all[0]?.lineNo ?? fromLocation.line;
        response.delivered_end_line = all.at(-1)?.lineNo ?? fromLocation.line;
        return response;
      }
    }
    return paginate(emptyBase({
      reason: '本地未找到该证据对应的落盘读页原文，且源码快照目录已不可用（可能已清理）',
      path: displayPath,
    }), [], 0, 20);
  }

  const searchExcerpt = findSearchMatchInTrace(tools, evId);
  const targetLine = searchExcerpt?.line ?? fromLocation.line;
  if (fromLocation.relPath || searchExcerpt?.path) {
    const relPath = fromLocation.relPath ?? searchExcerpt?.path ?? '';
    const snap = await readWorkspaceNumberedLines(
      conversation, relPath, Math.max(1, targetLine - 8), targetLine + 8,
    );
    if (snap) {
      const all = numberedSlice(snap.map, Math.max(1, targetLine - 8), targetLine + 8);
      return paginate(emptyBase({
        available: true,
        kind: 'search',
        source: 'snapshot',
        path: displayPath ?? relPath,
        highlight_line: targetLine,
        note: `搜索命中片段：第 ${targetLine} 行上下各 8 行上下文（搜索命中本身非完整方法读页证据）`,
      }), all, offset, limit);
    }
  }
  if (searchExcerpt) {
    return paginate(emptyBase({
      available: true,
      kind: 'search',
      source: 'excerpt',
      path: searchExcerpt.path || displayPath,
      highlight_line: targetLine,
      note: '本地快照已不可用，仅显示搜索命中行摘要（非完整方法读页）',
    }), [{ lineNo: targetLine, text: searchExcerpt.excerpt }], 0, 20);
  }
  return paginate(emptyBase({ kind: 'search', reason: '未找到该搜索证据对应的命中记录' }), [], 0, 20);
}

function findSearchMatchInTrace(
  tools: FlowToolLike[],
  evId: string,
): { path: string; line: number; excerpt: string } | null {
  for (const tool of tools) {
    if (tool.name !== 'search_project_text' || typeof tool.output_preview !== 'string' || !tool.output_preview.includes(evId)) continue;
    const parsed = parseJsonResult(tool.output_preview);
    if (!parsed.ok || !isRecord(parsed.value)) continue;
    const root = parsed.value;
    const inner = isRecord(root.result) ? root.result : root;
    const refs = Array.isArray(root.evidence_refs) ? root.evidence_refs : [];
    const matches = Array.isArray(inner.matches) ? inner.matches.filter(isRecord) : [];
    const refIndex = refs.findIndex((ref) => isRecord(ref) && ref.id === evId);
    if (refIndex < 0) continue;
    const refLoc = isRecord(refs[refIndex]) ? refs[refIndex]!.location : undefined;
    const match = matches.find((m) => `${String(m.path)}:${String(m.line)}` === refLoc) ?? matches[refIndex];
    if (match && typeof match.path === 'string' && typeof match.excerpt === 'string') {
      return { path: match.path, line: Number(match.line) || 1, excerpt: match.excerpt };
    }
  }
  return null;
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export function summaryMatchesFull(summary: string | null | undefined, full: string | undefined): boolean {
  if (!summary) return true;
  if (typeof full !== 'string') return false;
  if (full === summary) return true;
  if (summary.endsWith('…') && full.startsWith(summary.slice(0, -1))) return true;
  if (!summary.endsWith('…')) {
    const a = parseJsonResult(summary);
    const b = parseJsonResult(full);
    if (a.ok && b.ok) {
      try {
        return canonicalJson(a.value) === canonicalJson(b.value);
      } catch {
        return false;
      }
    }
  }
  return false;
}

function findStepInConversation(conversation: ConversationRecord, stepId: string) {
  for (const message of conversation.messages) {
    for (const step of message.steps ?? []) {
      if (step.id === stepId) return step;
    }
  }
  return undefined;
}

export async function getToolStepResult(input: {
  conversation: ConversationRecord;
  observabilityDir?: string;
  stepId: string;
}): Promise<ToolStepResultResponse> {
  const { conversation, observabilityDir, stepId } = input;
  if (!STEP_ID_RE.test(stepId)) {
    return { found_step: false, step_id: stepId, available: false, reason: '工具调用 ID 格式不合法' };
  }
  const step = findStepInConversation(conversation, stepId);
  if (!step) {
    return { found_step: false, step_id: stepId, available: false, reason: '当前会话步骤列表中不存在该工具调用' };
  }

  const tools = await loadConversationTraceTools(observabilityDir, conversation.id);
  // 工具抛错时 trace span 只写 input_preview 与 error、不写 output_preview；此处统一映射成与 result_summary 同形的 JSON 串。
  const comparableOutput = (tool: FlowToolLike): string | undefined => {
    if (typeof tool.output_preview === 'string' && tool.output_preview.length > 0) return tool.output_preview;
    if (typeof tool.error === 'string' && tool.error.length > 0) return JSON.stringify({ name: 'Error', message: tool.error });
    return undefined;
  };
  const inputMatches = tools.filter((tool) =>
    tool.name === step.tool
    && summaryMatchesFull(step.arguments_summary, tool.input_preview));
  const outputCandidates = inputMatches.filter((tool) => comparableOutput(tool) !== undefined);
  // 入参相同但结果因 redact 差异（如 "[REDACTED]" vs null）不完全相等时，退回按入参匹配，不让脱敏差异误杀完整落盘。
  const resultMatches = outputCandidates.filter((tool) =>
    summaryMatchesFull(step.result_summary, comparableOutput(tool)));
  const candidates = resultMatches.length ? resultMatches : outputCandidates;

  let chosen: FlowToolLike | undefined;
  if (candidates.length === 1) {
    chosen = candidates[0];
  } else if (candidates.length > 1) {
    const targetMs = Date.parse(step.created_at);
    chosen = [...candidates].sort((a, b) => {
      const ta = a.started_at ? Math.abs(Date.parse(a.started_at) - targetMs) : Number.MAX_SAFE_INTEGER;
      const tb = b.started_at ? Math.abs(Date.parse(b.started_at) - targetMs) : Number.MAX_SAFE_INTEGER;
      return (Number.isFinite(ta) ? ta : Number.MAX_SAFE_INTEGER) - (Number.isFinite(tb) ? tb : Number.MAX_SAFE_INTEGER);
    })[0];
  }

  if (!chosen) {
    return {
      found_step: true,
      step_id: stepId,
      available: false,
      tool: step.tool,
      fallback_arguments: step.arguments_summary ?? null,
      fallback_result: step.result_summary ?? null,
      reason: inputMatches.length > 0
        ? '该次工具调用被中止或无完整输出记录，以下显示会话内摘要'
        : '未保留该次调用的完整工具落盘记录，以下显示会话内摘要',
    };
  }

  const rawOutput = comparableOutput(chosen) ?? '';
  const inputParsed = parseJsonResult(chosen.input_preview);
  const outputParsed = parseJsonResult(rawOutput);
  return {
    found_step: true,
    step_id: stepId,
    available: true,
    tool: step.tool,
    success: typeof chosen.error === 'string' && chosen.error ? false : (chosen.success ?? (step.status === 'completed' ? true : null)),
    duration_ms: chosen.duration_ms ?? step.duration_ms ?? null,
    input: inputParsed.ok ? inputParsed.value : (chosen.input_preview ?? null),
    output: outputParsed.ok ? outputParsed.value : rawOutput,
    input_is_json: inputParsed.ok,
    output_is_json: outputParsed.ok,
    output_truncated: !outputParsed.ok && rawOutput.endsWith('…') && rawOutput.length > 100_000,
    source: 'trace',
  };
}
