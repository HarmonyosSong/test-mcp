import type { InvestigationScopeAssessment } from './investigation-scope.js';
import {
  assessSourceNavigation,
  type SourceNavigationQuestionKind,
} from './source-navigation-plan.js';

/**
 * 在成功的 search_project_text 响应旁附加受限 AST 关系候选。
 *
 * 候选只用于静态导航，不是源码观测；只有同一绑定快照的 read_project_file
 * 读取页才能支撑终稿结论。普通单文件/局部字段问题不触发。
 */

export type SearchCandidateFallbackReason =
  | 'none'
  | 'not_eligible'
  | 'empty_result'
  | 'no_parseable_symbol'
  | 'parse_error_or_unsupported'
  | 'navigation_unavailable'
  | 'search_failed'
  | 'relation_unavailable'
  | 'dynamic_dispatch_uncertain'
  | 'navigation_limited'
  | 'candidate_budget_exhausted'
  | 'candidate_disabled';

export type AstRelationCandidate = {
  kind: 'declaration' | 'caller' | 'callee';
  direction: 'self' | 'inbound' | 'outbound';
  qn: string;
  queried_qn?: string;
  location: string;
  call_site?: string;
  parse_coverage: 'parsed' | 'partial';
  uncertainty: 'static_navigation_candidate' | 'dynamic_dispatch_candidate' | 'lexical_candidate';
  requires_readback: true;
};

export type AstRelationCandidateBlock = {
  notice: string;
  snapshot_scope: 'same_bound_snapshot';
  candidates: AstRelationCandidate[];
  truncated: boolean;
};

export type SearchCandidateDecision = {
  eligible: boolean;
  kinds: SourceNavigationQuestionKind[];
  direction: 'inbound' | 'outbound' | null;
};

/** 路由层命中的页面上下文；用于让中文业务问题也能基于已定位页面触发 AST 候选。 */
export type RouteNavigationContext = {
  componentName?: string;
  pageName?: string;
  pageRoute?: string;
  pageSource?: string | null;
  allowedFiles?: readonly string[];
};

type ExecutableTool = {
  execute?: (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
};

export type SearchNavigationTools = {
  search_code_symbols?: ExecutableTool;
  get_code_outline?: ExecutableTool;
  trace_code_path?: ExecutableTool;
};

export type SearchCandidateOutcome = {
  decision: SearchCandidateDecision;
  attached: boolean;
  fallbackReason: SearchCandidateFallbackReason;
  block?: AstRelationCandidateBlock;
  chars: number;
  tokenEstimate: number;
};

const MAX_CANDIDATES = 3;
const MAX_BLOCK_CHARS = 1600;
const MAX_OUTLINE_FILES = 2;
const NAVIGATION_TIMEOUT_MS = 12_000;

const INBOUND_CUE =
  /调用方|调用者|谁调用|被谁调用|被哪些|哪些(?:类|位置|地方|文件).{0,12}调用|所有.{0,24}调用(?:位置|行|所在行|处)|调用(?:所在)?行|调用点|调用位置|callers?|call\s*sites?|inbound|是否被.{0,8}调用|被.{0,12}调用/;
const OUTBOUND_CUE =
  /调用链|调用路径|调用了?什么|调用了?哪|调用的|调用到|追踪|下一跳|跨文件|多跳|来自哪个类|静态导入|导入来源|callees?|outbound|下游/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 问题范围与问题类型同时满足时才评估候选；方向只选一个主方向以控制成本。 */
export function decideSearchNavigationCandidate(
  question: string,
  scope: InvestigationScopeAssessment,
  routeContext?: RouteNavigationContext,
): SearchCandidateDecision {
  const plan = assessSourceNavigation(question, scope);
  // 路由已命中页面（有 pageSource 或 pageName）时，中文业务问题也允许基于页面走 AST 导航。
  const routeAnchored = Boolean(routeContext && (routeContext.pageSource || routeContext.pageName));
  if (!routeAnchored && (!plan.suggested || scope.scope === 'server_contract' || scope.scope === 'ordinary')) {
    return { eligible: false, kinds: [], direction: null };
  }
  const inbound = INBOUND_CUE.test(question);
  const outbound = OUTBOUND_CUE.test(question);
  // 静态导入/“来自哪个类”通常从被调用符号反查调用方绑定。
  const staticImport = /静态导入|导入来源|来自哪个类/.test(question);
  const direction: 'inbound' | 'outbound' = staticImport
    ? 'inbound'
    : inbound && !outbound
      ? 'inbound'
      : outbound && !inbound
        ? 'outbound'
        : plan.kinds.some(kind => kind === 'caller_callee_enumeration' || kind === 'call_site_vs_implementation')
          ? 'inbound'
          : 'outbound';
  // 页面锚定的中文问题通常没有显式导航关键词，按方向补一个合法的 kind。
  const kinds: SourceNavigationQuestionKind[] = plan.kinds.length
    ? plan.kinds
    : [direction === 'inbound' ? 'caller_callee_enumeration' : 'cross_file_call_chain'];
  return { eligible: true, kinds, direction };
}

function looksLikeError(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.error === true || value.isError === true) return true;
  const status = typeof value.status === 'string' ? value.status : '';
  return ['unavailable', 'disabled', 'failed', 'error', 'unbound'].includes(status);
}

function unwrapNavigation(value: unknown): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  if (isRecord(value.navigation)) return value.navigation;
  if (isRecord(value.result)) return unwrapNavigation(value.result);
  return value;
}

function searchPage(response: unknown): { matches: Array<Record<string, unknown>>; page: Record<string, unknown> } | null {
  if (!isRecord(response) || looksLikeError(response)) return null;
  const page = isRecord(response.result) ? response.result : response;
  if (!isRecord(page) || !Array.isArray(page.matches)) return null;
  return { matches: page.matches.filter(isRecord), page };
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function parseLines(value: unknown): { start: number; end: number } | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d+)(?:\s*[-–—]\s*(\d+))?$/.exec(text);
  if (!match) return null;
  const start = Number(match[1]);
  const end = Number(match[2] ?? match[1]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
  return { start, end };
}

function locationText(path: string, start: number, end?: number): string {
  return end !== undefined && end !== start ? `${path}:${start}-${end}` : `${path}:${start}`;
}

type ParsedSymbol = {
  qn: string;
  name: string;
  path: string;
  start: number;
  end: number;
};

function parseSymbolRows(
  navigation: Record<string, unknown>,
  fallbackPath: string | undefined,
  requestedPath?: string,
): { symbols: ParsedSymbol[]; parseFailure: boolean; limited: boolean; hasRows: boolean } {
  const cols = Array.isArray(navigation.cols) ? navigation.cols.map(String) : [];
  const rows = Array.isArray(navigation.rows) ? navigation.rows : [];
  const fileIndex = cols.indexOf('file');
  const nameIndex = cols.indexOf('name');
  const qnIndex = cols.indexOf('qn');
  const linesIndex = cols.indexOf('lines');
  const filePath = typeof navigation.file_path === 'string'
    ? navigation.file_path
    : requestedPath ?? fallbackPath;
  const symbols: ParsedSymbol[] = [];
  for (const row of rows) {
    if (!Array.isArray(row)) continue;
    const qn = qnIndex >= 0 && typeof row[qnIndex] === 'string' ? row[qnIndex] as string : '';
    const name = nameIndex >= 0 && typeof row[nameIndex] === 'string' ? row[nameIndex] as string : '';
    const path = fileIndex >= 0 && typeof row[fileIndex] === 'string'
      ? row[fileIndex] as string : filePath;
    const lines = linesIndex >= 0 ? parseLines(row[linesIndex]) : null;
    if (!qn || !path || !lines) continue;
    symbols.push({ qn, name: name || qn.split('.').pop() || qn, path: normalizePath(path), ...lines });
  }
  const scan = isRecord(navigation.scan) ? navigation.scan : {};
  const parseFailure = Number(scan.parse_errors) > 0 || Number(navigation.parse_errors) > 0;
  const limited = scan.limited === true || navigation.limited === true
    || navigation.adapter_truncated === true || Number(navigation.reason === 'output_budget' ? 1 : 0) > 0;
  return { symbols, parseFailure, limited, hasRows: rows.length > 0 };
}

function querySymbolToken(query: string): string | null {
  const cleaned = query.trim().replace(/^[`"']|[`"']$/g, '');
  if (!cleaned) return null;
  const parts = cleaned.split('.').map(part => part.trim()).filter(Boolean);
  const last = parts.at(-1) ?? cleaned;
  const lastMatch = /[A-Za-z_$][\w$]{2,}/.exec(last);
  if (lastMatch) return lastMatch[0];
  const all = [...cleaned.matchAll(/[A-Za-z_$][\w$]{2,}/g)]
    .map(match => match[0])
    .filter(token => !/^(?:class|function|func|const|let|var|return|import|public|private|static|void|new|self|this|def|where|method)$/i.test(token));
  return all.sort((left, right) => right.length - left.length)[0] ?? null;
}

async function callTool(
  tool: ExecutableTool | undefined,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!tool?.execute) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('navigation_candidate_timeout')), NAVIGATION_TIMEOUT_MS);
    timer.unref?.();
  });
  try {
    return await Promise.race([
      tool.execute(args, { abortSignal: signal }),
      timeout,
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function targetArg(target: unknown): Record<string, unknown> {
  return typeof target === 'string' && target.length > 0 ? { target } : {};
}

function isWithin(symbol: ParsedSymbol, line: number): boolean {
  return symbol.start <= line && line <= symbol.end;
}

async function resolveSymbol(input: {
  decision: SearchCandidateDecision;
  query: string;
  matches: Array<Record<string, unknown>>;
  tools: SearchNavigationTools;
  target?: unknown;
  signal?: AbortSignal;
}): Promise<{
  symbol?: ParsedSymbol;
  parseFailure: boolean;
  limited: boolean;
  sawRows: boolean;
  usedTool: boolean;
}> {
  const { tools, target, signal, query, decision } = input;
  const hitPaths = [...new Set(input.matches
    .map(match => typeof match.path === 'string' ? normalizePath(match.path) : '')
    .filter(Boolean))].slice(0, MAX_OUTLINE_FILES);
  const token = querySymbolToken(query);
  let parseFailure = false;
  let limited = false;
  let sawRows = false;
  let usedTool = false;

  if (token && tools.search_code_symbols?.execute) {
    usedTool = true;
    const raw = await callTool(tools.search_code_symbols, {
      query: token, limit: 5, ...targetArg(target),
    }, signal);
    if (!looksLikeError(raw)) {
      const navigation = unwrapNavigation(raw);
      if (navigation) {
        const parsed = parseSymbolRows(navigation, undefined);
        parseFailure ||= parsed.parseFailure;
        limited ||= parsed.limited;
        sawRows ||= parsed.hasRows;
        const wanted = token.toLocaleLowerCase();
        const normalize = (value: string) => value.replace(/^[+-]/, '').replace(/@line\d+$/i, '').toLocaleLowerCase();
        const exact = parsed.symbols.filter(symbol =>
          normalize(symbol.name) === wanted || normalize(symbol.qn.split('.').pop() ?? '') === wanted);
        const inHitPath = exact.find(symbol => hitPaths.some(path =>
          path === symbol.path || path.endsWith('/' + symbol.path) || symbol.path.endsWith('/' + path)));
        const chosen = inHitPath ?? exact[0];
        if (chosen) return { symbol: chosen, parseFailure, limited, sawRows, usedTool };
      }
    }
  }

  if (tools.get_code_outline?.execute) {
    for (const path of hitPaths) {
      usedTool = true;
      const raw = await callTool(tools.get_code_outline, {
        relative_path: path, limit: 100, ...targetArg(target),
      }, signal);
      if (looksLikeError(raw)) continue;
      const navigation = unwrapNavigation(raw);
      if (!navigation) continue;
      const parsed = parseSymbolRows(navigation, path, path);
      parseFailure ||= parsed.parseFailure;
      limited ||= parsed.limited;
      sawRows ||= parsed.hasRows;
      const hitLines = input.matches
        .filter(match => typeof match.path === 'string'
          && normalizePath(match.path) === path
          && Number.isSafeInteger(match.line))
        .map(match => Number(match.line));
      const enclosing = parsed.symbols
        .filter(symbol => hitLines.some(line => isWithin(symbol, line)))
        .sort((left, right) => (left.end - left.start) - (right.end - right.start))[0];
      if (enclosing) return { symbol: enclosing, parseFailure, limited, sawRows, usedTool };
    }
  }
  return { parseFailure, limited, sawRows, usedTool };
}

type TraceRow = {
  kind: 'caller' | 'callee';
  direction: 'inbound' | 'outbound';
  qn: string;
  location: string;
  callSite: string;
  uncertainty: AstRelationCandidate['uncertainty'];
};

function traceRows(navigation: Record<string, unknown>, direction: 'inbound' | 'outbound'): unknown[] {
  const rows: unknown[] = [];
  if (direction === 'inbound' && Array.isArray(navigation.locations)) rows.push(...navigation.locations);
  if (direction === 'outbound' && Array.isArray(navigation.callees)) rows.push(...navigation.callees);
  for (const key of ['import_navigation', 'receiver_navigation', 'method_navigation']) {
    const section = navigation[key];
    if (isRecord(section) && Array.isArray(section.locations)) rows.push(...section.locations);
  }
  return rows;
}

function parseTraceNavigation(
  navigation: Record<string, unknown>,
  direction: 'inbound' | 'outbound',
  queriedQn: string,
  defaultCoverage: 'parsed' | 'partial',
): { rows: TraceRow[]; parseFailure: boolean; limited: boolean } {
  const scan = isRecord(navigation.scan) ? navigation.scan : {};
  const parseFailure = Number(scan.parse_errors) > 0 || Number(navigation.parse_errors) > 0;
  const limited = scan.limited === true || navigation.limited === true
    || navigation.adapter_truncated === true
    || ['caller_page', 'callee_page', 'method_page'].some(key =>
      isRecord(navigation[key]) && navigation[key].scan_incomplete === true);
  const coverage = parseFailure || limited ? 'partial' : defaultCoverage;
  const rows: TraceRow[] = [];
  for (const raw of traceRows(navigation, direction)) {
    if (!isRecord(raw)) continue;
    const qn = typeof raw.qualified_name === 'string' ? raw.qualified_name
      : typeof raw.qn === 'string' ? raw.qn
        : '';
    const path = typeof raw.path === 'string' ? normalizePath(raw.path)
      : typeof raw.caller_path === 'string' ? normalizePath(raw.caller_path)
        : '';
    const callLine = Number(raw.call_line);
    if (!qn || !path || !Number.isSafeInteger(callLine) || callLine < 1) continue;
    const start = Number.isSafeInteger(raw.start_line) ? Number(raw.start_line) : callLine;
    const end = Number.isSafeInteger(raw.end_line) && Number(raw.end_line) >= start ? Number(raw.end_line) : start;
    const callPath = typeof raw.caller_path === 'string' ? normalizePath(raw.caller_path) : path;
    const dispatch = typeof raw.dispatch === 'string' ? raw.dispatch : '';
    const resolution = typeof raw.resolution === 'string' ? raw.resolution : '';
    const uncertainty: AstRelationCandidate['uncertainty'] =
      /virtual|dynamic|candidate/i.test(dispatch) || raw.supertype_resolution === 'unknown'
        ? 'dynamic_dispatch_candidate'
        : /candidate|ambiguous|unknown/i.test(resolution)
          ? 'lexical_candidate'
          : 'static_navigation_candidate';
    rows.push({
      kind: direction === 'inbound' ? 'caller' : 'callee',
      direction,
      qn,
      location: locationText(path, start, end),
      callSite: locationText(callPath, callLine),
      uncertainty,
    });
    void coverage;
    void queriedQn;
  }
  return { rows, parseFailure, limited };
}

function responseWithCandidates(response: unknown, block: AstRelationCandidateBlock): unknown {
  if (!isRecord(response)) return response;
  if (isRecord(response.result)) {
    return { ...response, result: { ...response.result, ast_relation_candidates: block } };
  }
  return { ...response, ast_relation_candidates: block };
}

export async function enrichSearchProjectTextResult(input: {
  decision: SearchCandidateDecision;
  query: string;
  response: unknown;
  tools: SearchNavigationTools;
  searchArgs: Record<string, unknown>;
  abortSignal?: AbortSignal;
  routeContext?: RouteNavigationContext;
}): Promise<{ response: unknown; outcome: SearchCandidateOutcome }> {
  const { decision, query, response, tools, searchArgs, abortSignal, routeContext } = input;
  const scopePaths = routeScopePaths(routeContext);
  const outcome = (
    attached: boolean,
    fallbackReason: SearchCandidateFallbackReason,
    block?: AstRelationCandidateBlock,
    chars = 0,
  ): SearchCandidateOutcome => ({
    decision,
    attached,
    fallbackReason,
    ...(block ? { block } : {}),
    chars,
    tokenEstimate: chars > 0 ? Math.ceil(chars / 4) : 0,
  });

  if (!decision.eligible) return { response, outcome: outcome(false, 'not_eligible') };
  const parsedPage = searchPage(response);
  if (!parsedPage) return { response, outcome: outcome(false, 'search_failed') };
  if (!parsedPage.matches.length) return { response, outcome: outcome(false, 'empty_result') };

  // 路由命中时优先只在允许文件内定位符号；过滤后为空则回退原始 matches，保持原有回退逻辑。
  let matches = parsedPage.matches;
  if (scopePaths.length) {
    const scoped = matches.filter(match =>
      typeof match.path === 'string' && isPathInRouteScope(normalizePath(match.path), scopePaths));
    if (scoped.length) matches = scoped;
  }

  const hasSymbolTool = Boolean(tools.search_code_symbols?.execute || tools.get_code_outline?.execute);
  if (!hasSymbolTool || !tools.trace_code_path?.execute) {
    return { response, outcome: outcome(false, 'navigation_unavailable') };
  }

  const target = searchArgs.target;
  const resolved = await resolveSymbol({
    decision, query: query || String(searchArgs.query ?? ''), matches,
    tools, target, signal: abortSignal,
  });
  if (!resolved.symbol) {
    const reason: SearchCandidateFallbackReason = !resolved.usedTool
      ? 'navigation_unavailable'
      : resolved.parseFailure && !resolved.sawRows
        ? 'parse_error_or_unsupported'
        : 'no_parseable_symbol';
    return { response, outcome: outcome(false, reason) };
  }

  const symbol = resolved.symbol;
  if (!isPathInRouteScope(symbol.path, scopePaths)) {
    return { response, outcome: outcome(false, 'no_parseable_symbol') };
  }
  const direction = decision.direction ?? 'inbound';
  const symbolCoverage: 'parsed' | 'partial' = resolved.parseFailure || resolved.limited ? 'partial' : 'parsed';
  const declaration: AstRelationCandidate = {
    kind: 'declaration',
    direction: 'self',
    qn: symbol.qn,
    location: locationText(symbol.path, symbol.start, symbol.end),
    parse_coverage: symbolCoverage,
    uncertainty: 'static_navigation_candidate',
    requires_readback: true,
  };

  const traceRaw = await callTool(tools.trace_code_path, {
    function_name: symbol.qn,
    direction,
    depth: decision.kinds.includes('multi_hop_call_relation') ? 2 : 1,
    limit: 3,
    ...targetArg(target),
  }, abortSignal);
  if (looksLikeError(traceRaw)) {
    const block: AstRelationCandidateBlock = {
      notice: 'Static AST navigation candidates from the same bound snapshot; not evidence. Read the matched source with read_project_file before using any candidate in an answer.',
      snapshot_scope: 'same_bound_snapshot',
      candidates: [declaration],
      truncated: false,
    };
    const chars = JSON.stringify(block).length;
    return { response: responseWithCandidates(response, block), outcome: outcome(true, 'relation_unavailable', block, chars) };
  }
  const traceNav = unwrapNavigation(traceRaw);
  if (!traceNav) {
    const reason: SearchCandidateFallbackReason = 'relation_unavailable';
    return { response, outcome: outcome(false, reason) };
  }
  const trace = parseTraceNavigation(traceNav, direction, symbol.qn, symbolCoverage);
  const traceCoverage: 'parsed' | 'partial' = trace.parseFailure || trace.limited ? 'partial' : symbolCoverage;

  const candidates: AstRelationCandidate[] = [declaration];
  const seen = new Set<string>([`declaration|${declaration.qn}|${declaration.location}`]);
  let ambiguous = false;
  // 路由范围外的候选仅是线索，直接过滤，避免把导航引到无关文件。
  const traceRowsInScope = trace.rows.filter(row =>
    candidateInRouteScope({ location: row.location, call_site: row.callSite }, scopePaths));
  for (const row of traceRowsInScope) {
    const key = `${row.kind}|${row.qn}|${row.location}|${row.callSite}`;
    if (seen.has(key)) continue;
    seen.add(key);
    if (row.uncertainty !== 'static_navigation_candidate') ambiguous = true;
    const candidate: AstRelationCandidate = {
      kind: row.kind,
      direction: row.direction,
      qn: row.qn,
      queried_qn: symbol.qn,
      location: row.location,
      call_site: row.callSite,
      parse_coverage: traceCoverage,
      uncertainty: row.uncertainty,
      requires_readback: true,
    };
    if (candidates.length < MAX_CANDIDATES) candidates.push(candidate);
    else break;
  }

  const available = candidates.length;
  let truncated = available < traceRowsInScope.length + 1;
  let block: AstRelationCandidateBlock = {
    notice: 'Static AST navigation candidates from the same bound snapshot; not evidence. Read the matched source with read_project_file before using any candidate in an answer.',
    snapshot_scope: 'same_bound_snapshot',
    candidates,
    truncated,
  };
  while (JSON.stringify(block).length > MAX_BLOCK_CHARS && block.candidates.length > 1) {
    block = { ...block, candidates: block.candidates.slice(0, -1), truncated: true };
    truncated = true;
  }
  const chars = JSON.stringify(block).length;
  const fallbackReason: SearchCandidateFallbackReason =
    trace.parseFailure
      ? 'parse_error_or_unsupported'
      : ambiguous
        ? 'dynamic_dispatch_uncertain'
        : trace.limited
          ? 'navigation_limited'
          : 'none';
  return {
    response: responseWithCandidates(response, block),
    outcome: outcome(true, fallbackReason, block, chars),
  };
}

function addToken(target: Set<string>, value: string): void {
  const raw = value.trim().replace(/@line\d+$/i, '');
  if (!raw) return;
  const cleaned = raw.replace(/^[+-]/, '');
  const leaf = (cleaned.includes('.') ? cleaned.split('.').pop() ?? cleaned : cleaned).replace(/^[+-]/, '');
  for (const token of [cleaned, leaf]) {
    if (token.length >= 3 && token.length <= 160) target.add(token);
  }
}

function addPathStem(target: Set<string>, path: string): void {
  const stem = (path.replaceAll('\\', '/').split('/').pop() ?? '').replace(/\.[^.]+$/, '');
  if (stem.length >= 3) target.add(stem);
}

type TargetRange = { path: string; start: number; end: number };

function parseLocation(value: string): TargetRange | null {
  const match = /^(.*):(\d+)(?:-(\d+))?$/.exec(value.trim());
  if (!match) return null;
  const path = normalizePath(match[1]!);
  const start = Number(match[2]);
  const end = Number(match[3] ?? match[2]);
  if (!path || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) return null;
  return { path, start, end };
}

function pathsMatch(left: string, right: string): boolean {
  const a = normalizePath(left);
  const b = normalizePath(right);
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}

/** 路由允许文件集合；allowedFiles 非空时才参与过滤，并把 pageSource 并入允许范围。 */
function routeScopePaths(routeContext?: RouteNavigationContext): string[] {
  if (!routeContext?.allowedFiles?.length) return [];
  const paths = routeContext.allowedFiles
    .filter((path): path is string => typeof path === 'string' && path.trim().length > 0)
    .map(normalizePath);
  if (routeContext.pageSource) paths.push(normalizePath(routeContext.pageSource));
  return paths;
}

function isPathInRouteScope(path: string, scopePaths: readonly string[]): boolean {
  if (!scopePaths.length) return true;
  return scopePaths.some(allowed => pathsMatch(path, allowed));
}

function candidateInRouteScope(
  candidate: Pick<AstRelationCandidate, 'location' | 'call_site'>,
  scopePaths: readonly string[],
): boolean {
  if (!scopePaths.length) return true;
  const paths = [
    parseLocation(candidate.location)?.path,
    candidate.call_site ? parseLocation(candidate.call_site)?.path : undefined,
  ].filter((path): path is string => Boolean(path));
  if (!paths.length) return true;
  return paths.every(path => isPathInRouteScope(path, scopePaths));
}

function rangesOverlap(left: TargetRange, right: TargetRange): boolean {
  return pathsMatch(left.path, right.path) && left.start <= right.end && right.start <= left.end;
}

function candidateMeta(block: AstRelationCandidateBlock): {
  paths: Set<string>; tokens: Set<string>; targets: TargetRange[];
} {
  const paths = new Set<string>();
  const tokens = new Set<string>();
  const targets: TargetRange[] = [];
  for (const candidate of block.candidates) {
    addToken(tokens, candidate.qn);
    if (candidate.queried_qn) addToken(tokens, candidate.queried_qn);
    const location = parseLocation(candidate.location);
    const callSite = candidate.call_site ? parseLocation(candidate.call_site) : null;
    for (const parsed of [location, callSite]) {
      if (!parsed) continue;
      paths.add(parsed.path);
      addPathStem(tokens, parsed.path);
    }
    // 回读页必须命中声明起始行或调用点行，不能仅与长范围任意重叠。
    const anchors = [location, callSite].filter((value): value is TargetRange => value !== null);
    for (const anchor of anchors) {
      targets.push({ path: anchor.path, start: anchor.start, end: anchor.start });
    }
  }
  return { paths, tokens, targets };
}

export type SearchCandidateObservationState = {
  eligible: boolean;
  attached: boolean;
  followedByRead: boolean;
  fallbackReason: string;
  chars: number;
  tokenEstimate: number;
  paths: string[];
  tokens: string[];
};

export class SearchNavigationCandidateTracker {
  private eligible = false;
  private attached = false;
  private followedByRead = false;
  private searchSeen = false;
  private readonly fallbackReasons = new Set<string>();
  private readonly paths = new Set<string>();
  private readonly tokens = new Set<string>();
  private targets: TargetRange[] = [];
  private readonly readIds = new Set<string>();
  private chars = 0;
  private tokenEstimate = 0;
  private enrichedResponses = 0;

  enrichmentCount(): number {
    return this.enrichedResponses;
  }

  record(outcome: SearchCandidateOutcome): void {
    this.searchSeen = true;
    if (outcome.decision.eligible) this.eligible = true;
    if (outcome.attached && outcome.block) {
      this.attached = true;
      this.enrichedResponses += 1;
      this.chars += outcome.chars;
      this.tokenEstimate += outcome.tokenEstimate;
      const meta = candidateMeta(outcome.block);
      for (const path of meta.paths) this.paths.add(path);
      for (const token of meta.tokens) this.tokens.add(token);
      this.targets.push(...meta.targets);
    }
    if (outcome.decision.eligible && outcome.fallbackReason !== 'none') {
      this.fallbackReasons.add(outcome.fallbackReason);
    }
  }

  onRead(tool: string, args: Record<string, unknown>, result: unknown): void {
    if (tool !== 'read_project_file' || !this.attached || !this.targets.length) return;
    const outer = isRecord(result) ? result : {};
    const payload = isRecord(outer.result) ? outer.result : {};
    const refs = Array.isArray(outer.evidence_refs) ? outer.evidence_refs : [];
    const pages: Array<{ id?: string; range: TargetRange }> = [];
    for (const ref of refs) {
      if (!isRecord(ref) || typeof ref.location !== 'string') continue;
      const parsed = parseLocation(ref.location);
      if (!parsed) continue;
      const context = isRecord(ref.observation_context) ? ref.observation_context : {};
      const deliveredEnd = Number(context.delivered_end_line);
      const fallbackEnd = Number(payload.end_line);
      const end = Number.isSafeInteger(deliveredEnd) && deliveredEnd >= parsed.start
        ? deliveredEnd
        : Number.isSafeInteger(fallbackEnd) && fallbackEnd >= parsed.start
          ? fallbackEnd
          : parsed.end;
      pages.push({
        ...(typeof ref.id === 'string' ? { id: ref.id } : {}),
        range: { path: parsed.path, start: parsed.start, end },
      });
    }
    if (!pages.length && typeof args.relative_path === 'string') {
      const start = Number(payload.start_line ?? args.start_line ?? 1);
      const end = Number(payload.end_line ?? args.end_line ?? start);
      if (Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start) {
        pages.push({ range: { path: normalizePath(args.relative_path), start, end } });
      }
    }
    for (const page of pages) {
      if (!this.targets.some(target => rangesOverlap(target, page.range))) continue;
      this.followedByRead = true;
      if (page.id) this.readIds.add(page.id);
    }
  }

  state(): SearchCandidateObservationState {
    const reason = this.fallbackReasons.size
      ? [...this.fallbackReasons].sort().join(',')
      : !this.eligible && this.searchSeen
        ? 'not_eligible'
        : 'none';
    return {
      eligible: this.eligible,
      attached: this.attached,
      followedByRead: this.followedByRead,
      fallbackReason: reason,
      chars: this.chars,
      tokenEstimate: this.tokenEstimate,
      paths: [...this.paths],
      tokens: [...this.tokens],
    };
  }

  claimUsed(text: string, citedIds: ReadonlySet<string>): boolean {
    if (!this.attached || !this.followedByRead) return false;
    if (![...citedIds].some(id => this.readIds.has(id))) return false;
    return [...this.tokens].some(token => {
      const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(text)
        || text.includes(token);
    });
  }
}
