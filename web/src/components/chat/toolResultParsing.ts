export interface CodeLine {
  lineNo: number;
  text: string;
}

export interface CodeBlockItem {
  title: string;
  subtitle: string;
  path: string;
  startLine: number;
  endLine: number;
  lines: CodeLine[];
  evIds: string[];
  language: string;
  platform?: string;
}

export interface SearchHitItem {
  path: string;
  line: number;
  excerpt: string;
  evId?: string;
}

export interface SearchResultModel {
  hits: SearchHitItem[];
  scannedFiles?: number;
  warnings: string[];
}

export interface LogGroupModel {
  title: string;
  commonLines: string[];
  columns: string[];
  rows: string[][];
  rowObjects?: Array<Record<string, unknown>>;
}

export interface LogTableModel {
  groups: LogGroupModel[];
  warnings: string[];
  totalRows: number;
}

export interface MetricCardItem {
  label: string;
  value: string;
}

export interface MetricBarItem {
  label: string;
  value: number;
}

export interface MetricsModel {
  cards: MetricCardItem[];
  bars: MetricBarItem[];
}

export interface KeyValueItem {
  key: string;
  value: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseJsonSafe(text: string): unknown {
  return JSON.parse(text);
}

export function tryParseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false };
  }
}

export function languageForPath(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith('.ets') || lower.endsWith('.ts')) return 'typescript';
  if (lower.endsWith('.kt') || lower.endsWith('.kts')) return 'kotlin';
  if (lower.endsWith('.java')) return 'java';
  if (lower.endsWith('.m') || lower.endsWith('.h')) return 'objectivec';
  if (lower.endsWith('.mm')) return 'cpp';
  if (lower.endsWith('.swift')) return 'swift';
  if (lower.endsWith('.xml')) return 'xml';
  if (lower.endsWith('.json') || lower.endsWith('.json5')) return 'json';
  if (lower.endsWith('.py')) return 'python';
  return 'plaintext';
}

export function parseNumberedLines(content: string, startLine: number): CodeLine[] {
  if (!content) return [];
  const out: CodeLine[] = [];
  content.split('\n').forEach((row, index) => {
    const match = row.match(/^(\d+): ?([\s\S]*)$/);
    if (match) {
      out.push({ lineNo: Number(match[1]), text: match[2] ?? '' });
    } else {
      out.push({ lineNo: startLine + index, text: row });
    }
  });
  return out;
}

export function unwrapToolOutput(output: unknown): unknown {
  if (!isRecord(output)) return output;
  if (isRecord(output.structuredContent)) return output.structuredContent;
  if (Array.isArray(output.content) && output.content.length === 1) {
    const part = output.content[0];
    if (isRecord(part) && part.type === 'text' && typeof part.text === 'string') {
      const t = part.text.trim();
      if (t.startsWith('{') || t.startsWith('[')) {
        const parsed = tryParseJson(t);
        if (parsed.ok) return parsed.value;
      }
      return part.text;
    }
  }
  if ('result' in output && ('evidence_refs' in output || 'status' in output || Object.keys(output).length <= 4)) {
    if (output.result !== undefined) return output.result;
  }
  return output;
}

function evidenceRefsOf(output: unknown): Array<Record<string, unknown>> {
  if (!isRecord(output) || !Array.isArray(output.evidence_refs)) return [];
  return output.evidence_refs.filter(isRecord);
}

export function extractCodeBlocks(tool: string, rawOutput: unknown): CodeBlockItem[] {
  const output = unwrapToolOutput(rawOutput);
  const refs = evidenceRefsOf(rawOutput);
  const out: CodeBlockItem[] = [];

  if (tool === 'ontology_read' && isRecord(output) && Array.isArray(output.items)) {
    for (const item of output.items) {
      if (!isRecord(item) || typeof item.content !== 'string') continue;
      const path = String(item.relative_path ?? '');
      const startLine = typeof item.start_line === 'number' ? item.start_line : 1;
      const endLine = typeof item.end_line === 'number' ? item.end_line : startLine;
      const lines = parseNumberedLines(item.content, startLine);
      const evIds = Array.isArray(item.ev_ids)
        ? item.ev_ids.filter((x): x is string => typeof x === 'string')
        : (typeof item.ev_id === 'string' ? [item.ev_id] : []);
      const titleBase = typeof item.symbol === 'string' && item.symbol
        ? item.symbol
        : (typeof item.name === 'string' && item.name ? item.name : (path.split('/').at(-1) || path));
      out.push({
        title: titleBase,
        subtitle: `${path} : ${startLine}-${endLine}`,
        path,
        startLine,
        endLine,
        lines,
        evIds,
        language: languageForPath(path),
        platform: typeof item.platform === 'string' ? item.platform : undefined,
      });
    }
    return out;
  }

  if (tool === 'read_project_file' && isRecord(output) && typeof output.content === 'string') {
    const pages = [output, ...(Array.isArray(output.additional_pages) ? output.additional_pages : [])]
      .filter(isRecord);
    pages.forEach((page, index) => {
      if (typeof page.content !== 'string') return;
      const path = String(page.path ?? '');
      const startLine = typeof page.start_line === 'number' ? page.start_line : 1;
      const endLine = typeof page.end_line === 'number' ? page.end_line : startLine;
      const ref = refs.find((r) => r.location === `${path}:${startLine}`) ?? refs[index];
      const evId = typeof ref?.id === 'string' ? ref.id : undefined;
      out.push({
        title: path.split('/').at(-1) || path,
        subtitle: `${path} : ${startLine}-${endLine}`,
        path,
        startLine,
        endLine,
        lines: parseNumberedLines(page.content, startLine),
        evIds: evId ? [evId] : [],
        language: languageForPath(path),
      });
    });
  }
  return out;
}

export function extractSearchResult(tool: string, rawOutput: unknown): SearchResultModel | null {
  if (tool !== 'search_project_text') return null;
  const output = unwrapToolOutput(rawOutput);
  if (!isRecord(output) || !Array.isArray(output.matches)) return null;
  const refs = evidenceRefsOf(rawOutput);
  const hits: SearchHitItem[] = [];
  for (const item of output.matches) {
    if (!isRecord(item) || typeof item.path !== 'string') continue;
    const line = typeof item.line === 'number' ? item.line : 1;
    const loc = `${item.path}:${line}`;
    const ref = refs.find((r) => r.location === loc) ?? refs[hits.length];
    hits.push({
      path: item.path,
      line,
      excerpt: typeof item.excerpt === 'string' ? item.excerpt : String(item.excerpt ?? ''),
      evId: typeof ref?.id === 'string' ? ref.id : undefined,
    });
  }
  const warnings: string[] = [];
  if (output.truncated === true) warnings.push('命中结果达到上限，可能还有未展示的匹配项');
  if (output.scan_limit_reached === true) warnings.push('已达到单次扫描窗口上限，尚未扫描全部文件（空命中不代表全仓不存在）');
  if (output.next_cursor) warnings.push('存在下一页游标 next_cursor，可续查更多结果');
  return {
    hits,
    scannedFiles: typeof output.scanned_files === 'number' ? output.scanned_files : undefined,
    warnings,
  };
}

function cellText(value: unknown): string {
  if (value === null) return 'null';
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function splitMarkdownRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.replace(/\\\|/g, '|').trim());
}

function isSeparatorRow(cells: string[]): boolean {
  return cells.length > 0 && cells.every((cell) => /^:?-{2,}:?$/.test(cell.trim()));
}

function isMarkdownTableLine(line: string): boolean {
  const t = line.trim();
  return t.startsWith('|') && t.endsWith('|') && t.length >= 2;
}

const LOG_WARN_RE = /(截断|非全量|不完整|超出.*上限|达到.*上限|部分.*失败|超时|未覆盖|失败通道|truncated|partial_failure)/i;

function collectWarningsFromText(text: string): string[] {
  return text.split('\n')
    .map((line) => line.trim().replace(/^[-*>]\s*/, ''))
    .filter((line) => LOG_WARN_RE.test(line) && line.length < 240 && !isMarkdownTableLine(line))
    .slice(0, 8);
}

function parseMarkdownLogProjection(text: string): LogTableModel | null {
  const groups: LogGroupModel[] = [];
  const warnings = collectWarningsFromText(text);
  let current: { title: string; commonLines: string[]; header: string[] | null; rows: string[][] } | null = null;
  let sawTable = false;

  const flush = () => {
    if (!current) return;
    if (current.header && current.rows.length) {
      groups.push({
        title: current.title,
        commonLines: current.commonLines,
        columns: current.header,
        rows: current.rows,
      });
    }
  };

  for (const rawLine of text.split('\n')) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    const heading = line.match(/^##\s+(.+)$/);
    if (heading) {
      flush();
      const rawTitle = heading[1]!.trim();
      const sepIdx = rawTitle.indexOf('；');
      const title = (sepIdx > 0 ? rawTitle.slice(0, sepIdx) : rawTitle).trim();
      const commonLines = sepIdx > 0 ? [rawTitle.slice(sepIdx + 1).trim()].filter(Boolean) : [];
      current = { title, commonLines, header: null, rows: [] };
      continue;
    }
    if (isMarkdownTableLine(line)) {
      sawTable = true;
      if (!current) current = { title: '日志记录', commonLines: [], header: null, rows: [] };
      const cells = splitMarkdownRow(line);
      if (isSeparatorRow(cells)) continue;
      if (!current.header) current.header = cells;
      else {
        const row = cells.slice(0, current.header.length);
        while (row.length < current.header.length) row.push('');
        current.rows.push(row);
      }
      continue;
    }
    if (current && line.startsWith('公共')) {
      current.commonLines.push(line);
    } else if (current && !line.startsWith('#') && !line.startsWith('evidence_refs:')) {
      if (current.header && !LOG_WARN_RE.test(line) && !line.startsWith('>')) {
        current.commonLines.push(line.length > 160 ? `${line.slice(0, 160)}…` : line);
      }
    }
  }
  flush();
  if (!sawTable || !groups.length) return null;
  const totalRows = groups.reduce((sum, g) => sum + g.rows.length, 0);
  return { groups, warnings: [...new Set(warnings)], totalRows };
}

const PRIORITY_LOG_COLS = [
  'ts', 'time', 'timestamp', '@timestamp', 'level', 'severity',
  'service', 'topic', 'msg', 'message', 'desc', 'eventname', 'eventid', 'traceId', 'customtraceid', 'clickid',
];

function buildGroupFromObjects(title: string, objects: Array<Record<string, unknown>>): LogGroupModel {
  const keyCounts = new Map<string, number>();
  for (const obj of objects) {
    for (const [k, v] of Object.entries(obj)) {
      if (v === null || typeof v !== 'object') keyCounts.set(k, (keyCounts.get(k) ?? 0) + 1);
    }
  }
  const keys = [...keyCounts.keys()].sort((a, b) => {
    const ia = PRIORITY_LOG_COLS.indexOf(a);
    const ib = PRIORITY_LOG_COLS.indexOf(b);
    const ra = ia >= 0 ? ia : 100;
    const rb = ib >= 0 ? ib : 100;
    if (ra !== rb) return ra - rb;
    return (keyCounts.get(b) ?? 0) - (keyCounts.get(a) ?? 0);
  });
  const columns = keys.slice(0, 6);
  const rows = objects.map((obj) => columns.map((col) => {
    const text = cellText(obj[col]);
    return text.length > 160 ? `${text.slice(0, 159)}…` : text;
  }));
  return { title, commonLines: [], columns, rows, rowObjects: objects };
}

function collectObjectLogArrays(root: unknown): Array<{ title: string; objects: Array<Record<string, unknown>> }> {
  if (Array.isArray(root)) {
    const objs = root.filter(isRecord);
    return objs.length ? [{ title: '日志记录', objects: objs }] : [];
  }
  const logKeys = new Set(['logs', 'hits', 'rows', 'items', 'records', 'entries', 'results']);
  const byArray = new Map<unknown, { title: string; objects: Array<Record<string, unknown>> }>();
  const scoreTitle = (title: string) => (title === '日志记录' || title === 'logs' || title === 'items' || title === 'results' ? 0 : 1);
  const seen = new Set<object>();

  const labelOf = (rec: Record<string, unknown>): string | undefined => {
    const explicit = rec.service ?? rec.topic ?? rec.service_id ?? rec.name ?? rec.collection;
    if (typeof explicit === 'string' && explicit) return explicit;
    if (typeof explicit === 'number') return String(explicit);
    return undefined;
  };

  const walk = (value: unknown, depth: number, sideHint?: string) => {
    if (depth > 7 || value === null || typeof value !== 'object') return;
    if (seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) {
        if (isRecord(item)) walk(item, depth + 1, sideHint);
      }
      return;
    }
    const rec = value as Record<string, unknown>;
    const ownLabel = labelOf(rec);
    const groupLabel = ownLabel
      ? (sideHint && ownLabel !== sideHint ? `${sideHint} · ${ownLabel}` : ownLabel)
      : sideHint;

    for (const [key, child] of Object.entries(rec)) {
      if (key === 'evidence_refs' || key === 'partial_failures' || key === 'content') continue;
      const childSide = key === 'cloud' || key === 'logcenter' ? key : sideHint;
      if (Array.isArray(child) && logKeys.has(key)) {
        const objs = child.filter(isRecord);
        const hasNestedLogs = objs.some((o) => Array.isArray(o.logs) || Array.isArray(o.hits) || Array.isArray(o.rows));
        const isLeafGroup = child.length === 0
          ? (key === 'logs' || key === 'results') && Boolean(groupLabel)
          : objs.length === child.length && !hasNestedLogs;
        if (isLeafGroup) {
          const candidateTitle = groupLabel
            ?? (key === 'logs' || key === 'items' || key === 'results' ? '日志记录' : key);
          const prev = byArray.get(child);
          if (!prev || scoreTitle(candidateTitle) > scoreTitle(prev.title)) {
            byArray.set(child, { title: candidateTitle, objects: objs });
          }
          continue;
        }
      }
      walk(child, depth + 1, childSide);
    }
  };
  walk(root, 0);
  return [...byArray.values()];
}

const TRUNCATION_PART_LABELS: Array<[string, string]> = [
  ['services_skipped', '跳过 {n} 个服务'],
  ['topics_skipped', '跳过 {n} 个日志主题'],
  ['logs_omitted', '省略 {n} 条日志'],
  ['results_omitted', '省略 {n} 组结果'],
];

function describeTruncation(value: unknown): string | null {
  if (value === true) return '查询结果被截断（非全量日志）';
  if (isRecord(value)) {
    const parts: string[] = [];
    for (const [key, tpl] of TRUNCATION_PART_LABELS) {
      const n = value[key];
      if (typeof n === 'number' && n > 0) parts.push(tpl.replace('{n}', String(n)));
    }
    for (const [k, v] of Object.entries(value)) {
      if (TRUNCATION_PART_LABELS.some(([key]) => key === k)) continue;
      if (typeof v === 'number' && v > 0) parts.push(`${k}=${v}`);
      else if (v === true) parts.push(k);
    }
    return parts.length ? `结果非全量（已截断）：${parts.slice(0, 3).join('、')}` : null;
  }
  return null;
}

function describePartialFailures(pf: unknown): string | null {
  if (Array.isArray(pf) && pf.length) {
    const details: string[] = [];
    for (const item of pf.slice(0, 2)) {
      if (!isRecord(item)) continue;
      const side = typeof item.side === 'string' ? item.side : '';
      const err = isRecord(item.error) ? item.error : null;
      const msg = err && typeof err.message === 'string' ? err.message
        : (typeof item.message === 'string' ? item.message : '');
      const text = [side, msg].filter(Boolean).join(': ');
      if (text) details.push(text.length > 70 ? `${text.slice(0, 69)}…` : text);
    }
    return `部分查询通道失败（${pf.length} 项${details.length ? `：${details.join('；')}` : ''}），当前结果未覆盖全部来源`;
  }
  if (isRecord(pf) && Object.keys(pf).length) {
    return '部分查询通道失败，当前结果未覆盖全部来源';
  }
  return null;
}

function objectLogWarnings(rawOutput: unknown): string[] {
  const warnings: string[] = [];
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number) => {
    if (depth > 6 || value === null || typeof value !== 'object' || seen.has(value)) return;
    seen.add(value);
    if (Array.isArray(value)) {
      value.forEach((item) => visit(item, depth + 1));
      return;
    }
    const rec = value as Record<string, unknown>;
    const truncText = describeTruncation(rec.truncated);
    if (truncText) warnings.push(truncText);
    if (rec.scan_limit_reached === true) warnings.push('达到扫描上限，未覆盖全部数据');
    if (rec.next_cursor) warnings.push('存在未拉取的下一页游标（非全量结果）');
    const pfText = describePartialFailures(rec.partial_failures);
    if (pfText) warnings.push(pfText);
    if (typeof rec.warning === 'string' && LOG_WARN_RE.test(rec.warning)) warnings.push(rec.warning.slice(0, 200));
    for (const [k, v] of Object.entries(rec)) {
      if (k === 'logs' || k === 'hits' || k === 'rows' || k === 'items' || k === 'partial_failures') continue;
      visit(v, depth + 1);
    }
  };
  visit(rawOutput, 0);
  return [...new Set(warnings)].slice(0, 8);
}

export function extractLogTable(tool: string, rawOutput: unknown): LogTableModel | null {
  const output = unwrapToolOutput(rawOutput);
  if (typeof output === 'string') {
    if (!isLogLikeTool(tool) && !output.includes('# 日志检索结果')) return null;
    return parseMarkdownLogProjection(output);
  }
  if (!isLogLikeTool(tool) && !(isRecord(output) && (Array.isArray(output.logs) || Array.isArray(output.results)))) return null;

  const groups = collectObjectLogArrays(output);
  if (!groups.length) return null;
  const titleCounts = new Map<string, number>();
  for (const g of groups) titleCounts.set(g.title, (titleCounts.get(g.title) ?? 0) + 1);
  const seenTitles = new Map<string, number>();
  const models = groups.map((g) => {
    const seen = (seenTitles.get(g.title) ?? 0) + 1;
    seenTitles.set(g.title, seen);
    const label = (titleCounts.get(g.title) ?? 0) > 1 ? `${g.title} #${seen}` : g.title;
    return buildGroupFromObjects(label, g.objects);
  });
  const warnings = objectLogWarnings(rawOutput);
  return {
    groups: models,
    warnings,
    totalRows: models.reduce((sum, g) => sum + g.rows.length, 0),
  };
}

export function isLogLikeTool(tool: string): boolean {
  if (tool === 'parse_hilog') return false;
  if (['query', 'cloud_search', 'search_both_logs', 'dsl_search', 'count', 'cloud_count'].includes(tool)) return true;
  return tool.startsWith('cloud_') || /(?:^|_)(?:logs?|sls|logcenter)(?:_|$)/.test(tool);
}

export function extractMetrics(tool: string, rawOutput: unknown): MetricsModel | null {
  const output = unwrapToolOutput(rawOutput);
  if (!isRecord(output)) return null;
  const cards: MetricCardItem[] = [];
  const numericLabels: Array<[string, string]> = [
    ['count', '命中条数'], ['total', '总数'], ['total_hits', '命中总数'], ['total_count', '总条数'],
    ['doc_count', '文档数'], ['value', '数值'], ['scanned_files', '扫描文件数'], ['matched_files', '命中文件数'],
  ];
  for (const [key, label] of numericLabels) {
    const v = output[key];
    if (typeof v === 'number' && Number.isFinite(v) && cards.length < 4 && !cards.some((c) => c.label === label)) {
      cards.push({ label, value: v.toLocaleString('zh-CN') });
    }
  }

  const bars: MetricBarItem[] = [];
  for (const key of ['buckets', 'histogram', 'series', 'distribution']) {
    const arr = output[key];
    if (!Array.isArray(arr)) continue;
    for (const item of arr.slice(0, 24)) {
      if (!isRecord(item)) continue;
      const value = Number(item.count ?? item.doc_count ?? item.value ?? item.total);
      if (!Number.isFinite(value)) continue;
      const label = String(item.key ?? item.label ?? item.name ?? item.time ?? item.timestamp ?? '');
      if (label) bars.push({ label, value });
    }
    if (bars.length) break;
  }

  if (tool !== 'count' && tool !== 'cloud_count' && !cards.length && !bars.length) return null;
  if (tool === 'count' || tool === 'cloud_count') {
    for (const [key, value] of Object.entries(output)) {
      if (typeof value === 'number' && Number.isFinite(value) && cards.length < 4
          && !['count', 'total', 'total_hits', 'total_count'].includes(key)
          && !cards.some((c) => c.label === key)) {
        cards.push({ label: key, value: value.toLocaleString('zh-CN') });
      }
    }
  }
  return cards.length || bars.length ? { cards, bars } : null;
}

export function extractKeyValues(tool: string, rawOutput: unknown): KeyValueItem[] {
  const output = unwrapToolOutput(rawOutput);
  if (!isRecord(output)) return [];
  const labels: Record<string, string> = {
    status: '状态', platform: '平台', version: '版本', build: '构建号', form_factor: '端形态',
    repository_id: '仓库 ID', repository_name: '仓库', resolved_commit: 'Commit', requested_ref: '请求版本',
    workspace_path: '工作区路径', source_completeness: '源码完整度', verdict: '判定', model: '模型',
    total_lines: '总行数', start_line: '起始行', end_line: '结束行', path: '路径', scanned_files: '扫描文件数',
  };
  const skipKeys = new Set(['evidence_refs', 'result', 'items', 'content', 'input_schema', 'messages', 'files', 'pages']);
  const items: KeyValueItem[] = [];
  for (const [key, value] of Object.entries(output)) {
    if (skipKeys.has(key) || value === undefined) continue;
    const label = labels[key] ?? key;
    let text: string;
    if (value === null) text = '—';
    else if (typeof value === 'string') text = value;
    else if (typeof value === 'number' || typeof value === 'boolean') text = String(value);
    else if (Array.isArray(value)) text = value.every((v) => typeof v === 'string' || typeof v === 'number')
      ? value.join('、') : `共 ${value.length} 项（见原始视图）`;
    else text = `对象（${Object.keys(value as object).length} 个字段，见原始视图）`;
    if (key === 'platform') text = text || '—';
    items.push({ key: label, value: text });
    if (items.length >= 14) break;
  }
  if (Array.isArray(output.source_limitations) && output.source_limitations.length) {
    items.push({ key: '版本限制说明', value: output.source_limitations.map(String).join('；') });
  }
  if (tool === 'prepare_source' && output.compare && isRecord(output.compare)) {
    const cmp = output.compare;
    items.push({
      key: '对照端快照',
      value: `${String(cmp.platform ?? '')} ${String(cmp.version ?? '')}（${String(cmp.status ?? output.status ?? '已绑定')}）`,
    });
  }
  return items;
}

export function prettyJsonText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export interface OntologyMenuSymbol {
  name: string;
  kind?: string;
  startLine: number;
  endLine: number;
}

export interface OntologyMenuPage {
  title: string;
  role?: string;
  summary?: string;
  path: string;
  platform?: string;
  totalSymbols?: number;
  outlineDegraded?: boolean;
  symbols: OntologyMenuSymbol[];
  routeUrls: string[];
  readEvIds: Array<{ id: string; startLine: number; endLine: number }>;
}

export interface OntologyMenuModel {
  moduleName?: string;
  query?: string | null;
  pages: OntologyMenuPage[];
  pageLinks: string[];
  knownGaps: string[];
}

export interface PageCandidateItem {
  name: string;
  platform: string;
  component: string;
  route: string | null;
  source: string | null;
  moduleId: string | null;
  summary: string;
  score: number;
  matchedClues: string[];
}

export interface PageCandidateModel {
  candidates: PageCandidateItem[];
}

export function extractPageCandidates(tool: string, rawOutput: unknown): PageCandidateModel | null {
  if (tool !== 'match_page_candidates') return null;
  const output = unwrapToolOutput(rawOutput);
  if (!isRecord(output) || !Array.isArray(output.candidates)) return null;
  const candidates: PageCandidateItem[] = [];
  for (const item of output.candidates) {
    if (!isRecord(item) || typeof item.name !== 'string') continue;
    candidates.push({
      name: item.name,
      platform: typeof item.platform === 'string' ? item.platform : '',
      component: typeof item.component === 'string' ? item.component : '',
      route: typeof item.route === 'string' ? item.route : null,
      source: typeof item.source === 'string' ? item.source : null,
      moduleId: typeof item.module_id === 'string' ? item.module_id : null,
      summary: typeof item.summary === 'string' ? item.summary : '',
      score: Number(item.score) || 0,
      matchedClues: Array.isArray(item.matched_clues)
        ? item.matched_clues.filter((c): c is string => typeof c === 'string').slice(0, 8)
        : [],
    });
  }
  return { candidates };
}

export function extractUploadedImageId(tool: string, rawOutput: unknown): string | null {
  if (tool !== 'read_uploaded_image') return null;
  const unwrapped = unwrapToolOutput(rawOutput);
  const text = typeof unwrapped === 'string' ? unwrapped : JSON.stringify(unwrapped ?? '');
  const match = text.match(/\[用户图片附件 id=([0-9a-fA-F-]{36})\]/);
  return match ? match[1]!.toLowerCase() : null;
}

export function extractOntologyMenu(tool: string, rawOutput: unknown): OntologyMenuModel | null {
  if (tool !== 'ontology_map') return null;
  const output = unwrapToolOutput(rawOutput);
  if (!isRecord(output)) return null;
  const rawPages = Array.isArray(output.pages) ? output.pages
    : Array.isArray(output.files) ? output.files : null;
  if (!rawPages) return null;

  const pages: OntologyMenuPage[] = [];
  for (const item of rawPages) {
    if (!isRecord(item)) continue;
    const path = typeof item.relative_path === 'string' ? item.relative_path : '';
    const symbols: OntologyMenuSymbol[] = [];
    if (Array.isArray(item.symbols)) {
      for (const s of item.symbols) {
        if (!isRecord(s) || typeof s.name !== 'string') continue;
        const startLine = Number(s.start_line) || 1;
        const endLine = Number(s.end_line) || startLine;
        symbols.push({
          name: s.name,
          kind: typeof s.kind === 'string' ? s.kind : undefined,
          startLine,
          endLine,
        });
      }
    } else if (Array.isArray(item.core_methods)) {
      for (const m of item.core_methods) {
        if (typeof m !== 'string') continue;
        const match = m.match(/^(.*):(\d+)-(\d+)$/);
        if (match) symbols.push({ name: match[1]!, startLine: Number(match[2]), endLine: Number(match[3]) });
      }
    }
    const readEvIds: OntologyMenuPage['readEvIds'] = [];
    if (Array.isArray(item.read_pages)) {
      for (const r of item.read_pages) {
        if (isRecord(r) && typeof r.ev_id === 'string' && r.ev_id) {
          readEvIds.push({
            id: r.ev_id,
            startLine: Number(r.start_line) || 1,
            endLine: Number(r.end_line) || Number(r.start_line) || 1,
          });
        }
      }
    }
    pages.push({
      title: typeof item.name === 'string' && item.name ? item.name : (path.split('/').at(-1) || path || '未命名页面'),
      role: typeof item.role === 'string' ? item.role : undefined,
      summary: typeof item.summary === 'string' ? item.summary : undefined,
      path,
      platform: typeof item.platform === 'string' ? item.platform : undefined,
      totalSymbols: typeof item.total_symbols === 'number' ? item.total_symbols : undefined,
      outlineDegraded: item.outline_degraded === true,
      symbols,
      routeUrls: Array.isArray(item.route_urls) ? item.route_urls.filter((u): u is string => typeof u === 'string') : [],
      readEvIds,
    });
  }

  const pageLinks = Array.isArray(output.verified_page_links)
    ? output.verified_page_links.filter((x): x is string => typeof x === 'string') : [];
  const knownGaps = Array.isArray(output.known_gaps)
    ? output.known_gaps.map((g) => (typeof g === 'string' ? g : JSON.stringify(g))).filter(Boolean) : [];

  return {
    moduleName: typeof output.module_name === 'string' ? output.module_name : undefined,
    query: typeof output.query === 'string' ? output.query : null,
    pages,
    pageLinks,
    knownGaps,
  };
}
