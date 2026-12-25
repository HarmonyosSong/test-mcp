import type { InvestigationScopeAssessment } from './investigation-scope.js';

/**
 * 调查规划阶段的源码导航问题识别与可选建议。
 *
 * 纯函数/局部观测器，不强制调用导航，也不替代 read_project_file 证据：
 * 导航只负责定位，读取页才是终稿证据来源。
 */

export type SourceNavigationQuestionKind =
  | 'cross_file_call_chain'
  | 'caller_callee_enumeration'
  | 'multi_hop_call_relation'
  | 'overload_or_dynamic_dispatch'
  | 'call_site_vs_implementation';

export type SourceNavigationPlan = {
  suggested: boolean;
  kinds: SourceNavigationQuestionKind[];
  hint: string;
};

const NAVIGATION_TOOLS = new Set([
  'search_code_symbols',
  'get_code_outline',
  'trace_code_path',
]);

const KIND_LABEL: Record<SourceNavigationQuestionKind, string> = {
  cross_file_call_chain: '跨文件调用链',
  caller_callee_enumeration: '调用方/被调用方枚举',
  multi_hop_call_relation: '多跳调用关系',
  overload_or_dynamic_dispatch: '重载或动态派发候选',
  call_site_vs_implementation: '调用点与实现位置的区分',
};

const CROSS_FILE_CALL_CHAIN =
  /跨文件|静态导入|导入来源|实际来自哪个类|来自哪个类|跨\s*(?:文件|模块|类).{0,16}(?:调用|链路|追踪)|调用链|调用路径|调用关系链|call\s*(?:chain|path)|cross[- ]file|(?:沿着|顺着).{0,24}(?:调用|方法).{0,16}(?:追踪|继续)|追踪到下一跳|调用到.{0,8}(?:下一跳|跨文件)/i;
const CALLER_CALLEE_ENUMERATION =
  /(?:哪些|所有|全部|列出|枚举|找出|查找|统计|确认|核实).{0,24}(?:调用(?:方|者|点|位置|所在行|处)?|callers?|callees?|call\s*sites?|入口)|(?:调用方|调用者|callers?|call\s*sites?).{0,16}(?:有哪些|是谁|列表|枚举|在哪)|谁(?:调用|调了|使用|触发)(?:了)?|被谁调用|哪里(?:调用|调了)|在哪(?:里)?调用|调用(?:了)?(?:谁|哪些)|(?:是否|有没有).{0,10}(?:被.{0,8})?调用|被.{0,12}调用|下游(?:调用|有哪些)|inbound|outbound/i;
const MULTI_HOP_CALL_RELATION =
  /多跳|两跳|二跳|三跳|\d+\s*跳|下一跳|经过.{0,10}(?:几|多|两|二|三|\d+)\s*(?:层|跳|步)|跨.{0,8}(?:层|跳|文件).{0,10}调用|逐层|逐级|中间方法|间接调用|上游.{0,10}(?:调用|入口)|multi[- ]?hop|transitive|indirect\s+call/i;
const OVERLOAD_OR_DYNAMIC_DISPATCH =
  /重载|overload(?:ed|s)?|动态派发|动态分派|动态绑定|派发确定性|多态|虚函数|虚方法|虚调用|virtual\s*(?:dispatch|method|call)|dispatch\s*candidates?|override|实现类|哪个实现|具体实现类|接口.{0,16}(?:有哪些|哪个|哪个类).{0,8}实现|抽象方法.{0,16}(?:实现|候选)|回调.{0,16}(?:注册|绑定|派发)|非\s*final.{0,12}(?:类|方法|调用)/i;
const CALL_SITE_VS_IMPLEMENTATION =
  /调用点.{0,24}(?:实现|定义|声明)|(?:实现|定义|声明)位置.{0,24}调用点|区分.{0,24}(?:调用点|调用位置).{0,24}(?:实现|定义|声明)|调用处.{0,16}(?:和|与|还是).{0,16}(?:实现|定义)|在哪(?:里)?调用.{0,24}在哪(?:里)?(?:实现|定义)|调用点与实现|调用位置与实现|call\s*site.{0,24}(?:implementation|definition)|(?:declaration|definition).{0,24}call\s*site/i;

function noNavigationPlan(): SourceNavigationPlan {
  return { suggested: false, kinds: [], hint: '' };
}

function navigationHint(kinds: SourceNavigationQuestionKind[]): string {
  const labels = kinds.map(kind => KIND_LABEL[kind]).join('、');
  return `可选导航建议（非强制）：本题涉及${labels}。如认为有帮助，可先用 search_code_symbols 或 get_code_outline 定位符号，再把返回的完整 qn 传给 trace_code_path 做 inbound/outbound 查询；也可以直接 search_project_text 搜索并用 read_project_file 阅读源码。导航只用于定位线索，使用导航时其结果必须用 read_project_file 回读源码并引用读取页后才能作为答案依据。导航结果为空、解析失败或重载/动态派发候选不明确时，保留文本检索回退，不要据导航空结果判断代码不存在。`;
}

/**
 * 根据问题类型识别导航相关需求。仅给出非强制可选建议；
 * 服务端契约和普通信息查询不会收到源码导航建议。
 */
export function assessSourceNavigation(
  question: string,
  scope?: InvestigationScopeAssessment,
): SourceNavigationPlan {
  const text = question.trim();
  if (!text) return noNavigationPlan();
  if (scope && (scope.scope === 'server_contract' || scope.scope === 'ordinary')) {
    return noNavigationPlan();
  }
  const kinds: SourceNavigationQuestionKind[] = [];
  if (CROSS_FILE_CALL_CHAIN.test(text)) kinds.push('cross_file_call_chain');
  if (CALLER_CALLEE_ENUMERATION.test(text)) kinds.push('caller_callee_enumeration');
  if (MULTI_HOP_CALL_RELATION.test(text)) kinds.push('multi_hop_call_relation');
  if (OVERLOAD_OR_DYNAMIC_DISPATCH.test(text)) kinds.push('overload_or_dynamic_dispatch');
  if (CALL_SITE_VS_IMPLEMENTATION.test(text)) kinds.push('call_site_vs_implementation');
  if (!kinds.length) return noNavigationPlan();
  return { suggested: true, kinds, hint: navigationHint(kinds) };
}

export type NavigationResultSummary = {
  nonempty: boolean;
  paths: string[];
  tokens: string[];
  parseFailure: boolean;
  ambiguous: boolean;
  limited: boolean;
  fallbackRecommended: boolean;
};

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown): UnknownRecord {
  return isRecord(value) ? value : {};
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function addPath(target: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const cleaned = normalizePath(value.trim());
  if (!cleaned || cleaned.length > 600) return;
  if (cleaned.split('/').some(part => part === '..' || part === '.')) return;
  if (!cleaned.includes('/') && !/\.[A-Za-z0-9]{1,8}$/.test(cleaned)) return;
  target.add(cleaned);
}

function addToken(target: Set<string>, value: unknown): void {
  if (typeof value !== 'string') return;
  const cleaned = value.trim().replace(/@line\d+$/i, '');
  if (!cleaned) return;
  const leaf = cleaned.includes('.') ? cleaned.split('.').pop() ?? cleaned : cleaned;
  for (const candidate of [cleaned, leaf]) {
    if (candidate.length < 3 || candidate.length > 160) continue;
    if (/^(?:true|false|null|undefined|navigation)$/i.test(candidate)) continue;
    target.add(candidate);
  }
}

function addPathStem(target: Set<string>, path: unknown): void {
  if (typeof path !== 'string') return;
  const name = path.replaceAll('\\', '/').split('/').pop() ?? '';
  const stem = name.replace(/\.[^.]+$/, '');
  if (stem.length >= 3) target.add(stem);
}

function looksLikeError(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.error === true || value.isError === true) return true;
  const status = typeof value.status === 'string' ? value.status : '';
  return ['unavailable', 'disabled', 'failed', 'error', 'unbound'].includes(status);
}

function unwrapNavigation(result: unknown): UnknownRecord | null {
  if (!isRecord(result)) return null;
  if (isRecord(result.navigation)) return result.navigation;
  if (isRecord(result.result)) return unwrapNavigation(result.result);
  if ('rows' in result || 'locations' in result || 'callees' in result) return result;
  return result;
}

function rowValues(record: UnknownRecord, key: 'rows' | 'locations' | 'callees'): unknown[] {
  const value = record[key];
  return Array.isArray(value) ? value : [];
}

function collectNavigationIndex(
  value: unknown,
  paths: Set<string>,
  tokens: Set<string>,
  depth = 0,
): { count: number; parseFailure: boolean; ambiguous: boolean; limited: boolean } {
  if (depth > 8 || value === null || value === undefined) {
    return { count: 0, parseFailure: false, ambiguous: false, limited: false };
  }
  if (Array.isArray(value)) {
    const merged = { count: 0, parseFailure: false, ambiguous: false, limited: false };
    for (const item of value) {
      const next = collectNavigationIndex(item, paths, tokens, depth + 1);
      merged.count += next.count;
      merged.parseFailure ||= next.parseFailure;
      merged.ambiguous ||= next.ambiguous;
      merged.limited ||= next.limited;
    }
    return merged;
  }
  if (!isRecord(value)) return { count: 0, parseFailure: false, ambiguous: false, limited: false };

  let count = 0;
  let parseFailure = false;
  let ambiguous = false;
  let limited = false;

  const parseErrors = value.parse_errors;
  if (typeof parseErrors === 'number' && parseErrors > 0) parseFailure = true;
  if (value.adapter_truncated === true || value.has_more === true || value.has_more_in_file === true
    || value.limited === true || value.scan_incomplete === true || value.reason === 'output_budget'
    || (typeof value.omitted_on_page === 'number' && value.omitted_on_page > 0)
    || (typeof value.limited_by === 'string' && value.limited_by.length > 0)) limited = true;
  const scan = asRecord(value.scan);
  if (typeof scan.parse_errors === 'number' && scan.parse_errors > 0) parseFailure = true;
  if (scan.limited === true) limited = true;
  const resolution = typeof value.resolution === 'string' ? value.resolution : '';
  const dispatch = typeof value.dispatch === 'string' ? value.dispatch : '';
  if (['lexical_candidate', 'js_to_ts_candidate', 'ambiguous', 'unknown'].includes(resolution)
    || /candidate|virtual|dynamic/i.test(dispatch)
    || value.ambiguous === true
    || value.supertype_resolution === 'unknown'
    || (Array.isArray(value.candidates) && value.candidates.length > 1)) {
    ambiguous = true;
  }
  if (Array.isArray(value.unresolved) && value.unresolved.length > 0) ambiguous = true;

  for (const key of ['path', 'file_path', 'caller_path', 'derived_path', 'source_path', 'dest_path', 'relative_path', 'file']) {
    if (typeof value[key] === 'string') {
      addPath(paths, value[key]);
      addPathStem(tokens, value[key]);
    }
  }
  for (const key of ['name', 'method', 'function', 'qualified_name', 'qn', 'callee', 'target', 'symbol']) {
    if (typeof value[key] === 'string') addToken(tokens, value[key]);
  }
  for (const key of ['rows', 'locations', 'callees'] as const) {
    const rows = rowValues(value, key);
    count += rows.length;
    const columns = Array.isArray(value.cols) ? value.cols.map(String) : [];
    for (const row of rows) {
      if (Array.isArray(row)) {
        for (const [index, column] of columns.entries()) {
          const cell = row[index];
          if (column === 'file' || column === 'path') {
            addPath(paths, cell);
            addPathStem(tokens, cell);
          } else if (column === 'name' || column === 'qn') addToken(tokens, cell);
        }
      } else if (isRecord(row)) {
        for (const [childKey, child] of Object.entries(row)) {
          if (['path', 'file_path', 'caller_path', 'derived_path', 'source_path', 'dest_path', 'relative_path'].includes(childKey)) {
            addPath(paths, child);
            addPathStem(tokens, child);
          } else if (['name', 'method', 'function', 'qualified_name', 'qn', 'callee', 'target'].includes(childKey)) {
            addToken(tokens, child);
          }
        }
        const rowResolution = typeof row.resolution === 'string' ? row.resolution : '';
        const rowDispatch = typeof row.dispatch === 'string' ? row.dispatch : '';
        if (['lexical_candidate', 'js_to_ts_candidate', 'ambiguous', 'unknown'].includes(rowResolution)
          || /candidate|virtual|dynamic/i.test(rowDispatch)
          || row.ambiguous === true
          || row.supertype_resolution === 'unknown') {
          ambiguous = true;
        }
      }
    }
  }

  for (const key of ['navigation', 'groups', 'import_navigation', 'receiver_navigation', 'method_navigation', 'callers', 'callees', 'semantic', 'unresolved']) {
    if (!(key in value)) continue;
    const child = value[key];
    if (key === 'callees' && Array.isArray(child)) continue;
    if (key === 'unresolved' && Array.isArray(child)) continue;
    const next = collectNavigationIndex(child, paths, tokens, depth + 1);
    count += next.count;
    parseFailure ||= next.parseFailure;
    ambiguous ||= next.ambiguous;
    limited ||= next.limited;
  }
  // Some tools return nested objects under one of a few extra navigation sections.
  for (const key of ['navigation', 'scan']) {
    if (!isRecord(value[key])) continue;
    const next = collectNavigationIndex(value[key], paths, tokens, depth + 1);
    count += next.count;
    parseFailure ||= next.parseFailure;
    ambiguous ||= next.ambiguous;
    limited ||= next.limited;
  }
  return { count, parseFailure, ambiguous, limited };
}

/** 解析一次导航工具结果；空结果、解析失败、歧义和截断都提示保留文本回退。 */
export function inspectNavigationResult(
  tool: string,
  result: unknown,
  args: Record<string, unknown> = {},
): NavigationResultSummary {
  const navigation = unwrapNavigation(result);
  if (!navigation || looksLikeError(result) || looksLikeError(navigation)) {
    return {
      nonempty: false,
      paths: [],
      tokens: [],
      parseFailure: false,
      ambiguous: false,
      limited: false,
      fallbackRecommended: true,
    };
  }
  const paths = new Set<string>();
  const tokens = new Set<string>();
  if (tool === 'get_code_outline' && typeof args.relative_path === 'string') {
    addPath(paths, args.relative_path);
    addPathStem(tokens, args.relative_path);
  }
  const collected = collectNavigationIndex(navigation, paths, tokens);
  const nonempty = collected.count > 0;
  return {
    nonempty,
    paths: [...paths].slice(0, 80),
    tokens: [...tokens].slice(0, 120),
    parseFailure: collected.parseFailure,
    ambiguous: collected.ambiguous,
    limited: collected.limited,
    fallbackRecommended: !nonempty || collected.parseFailure || collected.ambiguous || collected.limited,
  };
}

function pathMatches(left: string, right: string): boolean {
  const a = normalizePath(left);
  const b = normalizePath(right);
  return a === b || a.endsWith('/' + b) || b.endsWith('/' + a);
}

function readFilePaths(args: Record<string, unknown>, result: unknown): string[] {
  const paths = new Set<string>();
  if (typeof args.relative_path === 'string') addPath(paths, args.relative_path);
  const outer = asRecord(result);
  const payload = asRecord(outer.result);
  addPath(paths, payload.path);
  if (Array.isArray(payload.additional_pages)) {
    for (const page of payload.additional_pages) addPath(paths, asRecord(page).path);
  }
  const refs = Array.isArray(outer.evidence_refs) ? outer.evidence_refs : [];
  for (const ref of refs) {
    const location = asRecord(ref).location;
    if (typeof location === 'string') addPath(paths, location.replace(/:\d+$/, ''));
  }
  return [...paths];
}

function readEvidenceIdsForPaths(result: unknown, navPaths: readonly string[]): string[] {
  const refs = Array.isArray(asRecord(result).evidence_refs) ? (asRecord(result).evidence_refs as unknown[]) : [];
  const ids: string[] = [];
  for (const ref of refs) {
    if (!isRecord(ref) || typeof ref.id !== 'string' || typeof ref.location !== 'string') continue;
    const path = ref.location.replace(/:\d+$/, '');
    if (navPaths.some(navPath => pathMatches(path, navPath))) ids.push(ref.id);
  }
  return ids;
}

export type NavigationObservationState = {
  suggested: boolean;
  called: boolean;
  resultNonempty: boolean;
  followedByRead: boolean;
  fallbackToText: boolean;
  paths: string[];
  tokens: string[];
};

/**
 * 单轮导航观测器。只记录模型实际调用产生的证据，不把导航结果登记为源码观测。
 * - followedByRead：非空导航结果之后，存在 read_project_file 读取同一导航路径；
 * - claimUsed：终稿引用该回读页的 ev-ID，并提到导航结果中的符号/路径。
 */
export class NavigationObservationTracker {
  private suggested = false;
  private called = false;
  private resultNonempty = false;
  private followedByRead = false;
  private fallbackToText = false;
  private fallbackArmed = false;
  private readonly navPaths = new Set<string>();
  private readonly navTokens = new Set<string>();
  private readonly navReadIds = new Set<string>();

  markSuggested(): void {
    this.suggested = true;
  }

  markNavigationCall(tool: string): void {
    if (NAVIGATION_TOOLS.has(tool)) this.called = true;
  }

  onNavigationResult(tool: string, args: Record<string, unknown>, result: unknown): void {
    if (!NAVIGATION_TOOLS.has(tool)) return;
    this.called = true;
    const summary = inspectNavigationResult(tool, result, args);
    if (summary.nonempty) {
      this.resultNonempty = true;
      for (const path of summary.paths) this.navPaths.add(path);
      for (const token of summary.tokens) this.navTokens.add(token);
    }
    if (summary.fallbackRecommended) this.fallbackArmed = true;
  }

  onTextSearch(tool: string, _args: Record<string, unknown>): void {
    if (tool !== 'search_project_text') return;
    if (this.suggested && (!this.resultNonempty || this.fallbackArmed)) {
      this.fallbackToText = true;
    }
  }

  onRead(tool: string, args: Record<string, unknown>, result: unknown): void {
    if (tool !== 'read_project_file' || !this.resultNonempty || !this.navPaths.size) return;
    const paths = readFilePaths(args, result);
    const matched = paths.filter(path => [...this.navPaths].some(navPath => pathMatches(path, navPath)));
    if (!matched.length) return;
    this.followedByRead = true;
    for (const id of readEvidenceIdsForPaths(result, matched)) this.navReadIds.add(id);
  }

  state(): NavigationObservationState {
    return {
      suggested: this.suggested,
      called: this.called,
      resultNonempty: this.resultNonempty,
      followedByRead: this.followedByRead,
      fallbackToText: this.fallbackToText,
      paths: [...this.navPaths],
      tokens: [...this.navTokens],
    };
  }

  claimUsed(text: string, citedIds: ReadonlySet<string>): boolean {
    if (!this.resultNonempty || !this.followedByRead) return false;
    if (![...citedIds].some(id => this.navReadIds.has(id))) return false;
    return [...this.navTokens].some(token => mentionsToken(text, token));
  }
}

function mentionsToken(text: string, token: string): boolean {
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])`).test(text);
}
