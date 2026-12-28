/**
 * Ontology 模块路由（纯函数）：只负责判断问题命中哪个模块 YAML（routeModules），
 * 不再建立非模块白名单，也不再对搜索/读取/图工具做 allowed_files 收窄或结果过滤。
 *
 * 模型源码取证统一走 Ontology（ontology_map 查 AST 方法菜单 + ontology_read 按符号读源码）；
 * 非模块问题由 ontology_map 按 query/paths 在全量文件索引上定位页面并返回 AST 菜单。
 */

export type SourceRouteFallbackReason =
  | 'none'
  | 'route_disabled'
  | 'not_applicable'
  | 'list_files_unavailable'
  | 'no_files'
  | 'no_structural_match'
  | 'multiple_modules'
  | 'module_unavailable'
  | 'module_ambiguous'
  | 'no_reduction'
  | 'no_page_candidates'
  | 'no_page_match'
  | 'page_ambiguous'
  | 'page_no_reduction';

export type SourceRouteConfidence = 'high' | 'medium' | 'low';

export type SourceRouteDecision = {
  ontologyAvailable: boolean;
  applicable: boolean;
  hit: boolean;
  applied: boolean;
  scopeKind: 'module' | null;
  scopePath: string | null;
  componentPath: string | null;
  componentName: string | null;
  componentDescription: string;
  moduleId: string | null;
  moduleName: string | null;
  moduleDescription: string;
  pageName: string | null;
  pageRoute: null;
  pageFallbackReason: string;
  fileGlob: string | null;
  seedFiles: string[];
  scopeFiles: string[];
  primaryFiles: string[];
  dependencyFiles: string[];
  sharedFiles: string[];
  externalOrUnknown: unknown[];
  dependencyHops: number;
  dependencyEdgeCounts: Record<string, number>;
  allowedFiles: string[];
  routeConfidence: SourceRouteConfidence;
  manifestSource: 'module_manifest' | 'none';
  totalFiles: number;
  candidateFiles: number;
  reductionRatio: number;
  reason: SourceRouteFallbackReason;
};

export type SourceRouteTablePage = {
  name?: string;
  kind?: string;
  route?: string;
  source?: string;
  apps?: readonly string[];
  aliases?: readonly string[];
};

export type SourceRouteTableComponent = {
  name: string;
  platform?: string;
  business?: string;
  pages?: readonly SourceRouteTablePage[];
};

export type SourceRouteModuleComponentRef = {
  name?: string;
  component?: string;
  source?: string;
  route?: string;
  role?: string;
  summary?: string;
};

export type SourceRouteModulePlatformHint = {
  components?: readonly string[];
  pages?: readonly SourceRouteModuleComponentRef[];
  aliases?: readonly string[];
  summary?: string;
  known_gaps?: readonly string[];
};

export type SourceRouteModuleHint = {
  id?: string;
  name: string;
  aliases?: readonly string[];
  business?: string;
  platforms?: Record<string, SourceRouteModulePlatformHint>;
  components?: readonly string[];
  pages?: readonly SourceRouteModuleComponentRef[];
};

export type SourceScopeRouteState = {
  enabled: boolean;
  ontologyAvailable: boolean;
  applicable: boolean;
  hit: boolean;
  applied: boolean;
  scopeKind: string;
  scopePath: string;
  componentPath: string;
  componentName: string;
  componentDescription: string;
  moduleId: string;
  moduleName: string;
  moduleDescription: string;
  pageRoute: string;
  pageFallbackReason: string;
  routeConfidence: string;
  manifestSource: string;
  candidateFiles: number;
  finalFiles: number;
  primaryFiles: number;
  sharedFiles: number;
  unknownDependencies: number;
  dependencyHops: number;
  dependencyEdgeCounts: string;
  totalFiles: number;
  reductionRatio: number;
  fallbackReason: string;
  hiddenCalls: number;
  hiddenDurationMs: number;
  dependencyFiles: number;
  searchCalls: number;
  narrowedSearches: number;
  searchResultsFilteredCalls: number;
  searchResultsFilteredRows: number;
  allowedFilesPassedCalls: number;
  allowedFilesPassedByTool: string;
  explicitScopePreservedCalls: number;
  traceCalls: number;
  traceNonempty: number;
  traceKeptRows: number;
  traceRemovedRows: number;
  traceFallbackReasons: string[];
  readCalls: number;
  outOfScopeReads: number;
  outOfScopeReadReasons: string;
  listCalls: number;
  listFilteredCalls: number;
  listScopedCalls: number;
  symbolSearchCalls: number;
  outOfScopeSymbolSearches: number;
  symbolSearchScopedCalls: number;
  outlineCalls: number;
  outOfScopeOutlines: number;
};

const GENERIC_TOKENS = new Set([
  'class', 'method', 'function', 'func', 'public', 'private', 'static', 'return',
  'import', 'const', 'let', 'var', 'void', 'new', 'self', 'this', 'true', 'false',
  'null', 'nil', 'default', 'case', 'switch', 'else', 'for', 'while', 'where',
  'file', 'line', 'code', 'source', 'snapshot', 'repo', 'repository', 'android',
  'ios', 'java', 'swift', 'kotlin', 'objc', 'objective', 'current', 'read',
]);

const COMPONENT_CONTAINER_ROOTS = new Set(['pods', 'pod', 'components']);

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function componentRoot(path: string): string | null {
  const parts = normalizePath(path).split('/').filter(Boolean);
  if (!parts.length || parts.length === 1) return null;
  const first = parts[0]!.toLowerCase();
  if (COMPONENT_CONTAINER_ROOTS.has(first) && parts.length > 2) return `${parts[0]}/${parts[1]}`;
  return parts[0]!;
}

function stripSourceLine(source: string): string {
  return normalizePath(source.replace(/:\d+(?:-\d+)?$/, ''));
}

function pageSourceMatches(file: string, source: string): boolean {
  const f = normalizePath(file).toLowerCase();
  const s = stripSourceLine(source).toLowerCase();
  if (!f || !s) return false;
  return f === s || f.endsWith(`/${s}`) || s.endsWith(`/${f}`);
}

function commonDirectory(files: readonly string[]): string {
  const parts = files.map(file => normalizePath(file).split('/').slice(0, -1));
  if (!parts.length) return '';
  const first = parts[0] ?? [];
  let end = first.length;
  for (const part of parts.slice(1)) {
    let i = 0;
    while (i < end && i < part.length && first[i] === part[i]) i += 1;
    end = i;
  }
  return first.slice(0, end).join('/');
}

function queryTokens(question: string): string[] {
  const tokens = new Set<string>();
  for (const match of question.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g)) {
    const token = match[0];
    if (token.length < 3 || token.length > 120) continue;
    if (GENERIC_TOKENS.has(token.toLowerCase())) continue;
    tokens.add(token);
  }
  return [...tokens];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 别名匹配：中文/混合别名用子串匹配；纯 ASCII 别名要求前缀词边界（前面不能紧跟字母/数字/下划线），
 * 避免 ChangeCourse 命中 ExchangeCourse、order 命中 border、mine 命中 determine。
 */
function aliasMatches(question: string, questionLower: string, alias: string): boolean {
  if (/^[A-Za-z0-9_]+$/.test(alias)) {
    return new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(alias)}`, 'i').test(question);
  }
  return questionLower.includes(alias.toLowerCase());
}

type ModuleMatch = {
  module: SourceRouteModuleHint | null;
  reason?: 'module_ambiguous';
};

export function matchSourceRouteModule(
  question: string,
  routeModules: readonly SourceRouteModuleHint[] = [],
): ModuleMatch {
  const questionLower = question.toLowerCase();
  const hits: Array<{ module: SourceRouteModuleHint; score: number }> = [];
  for (const module of routeModules) {
    if (!module?.name) continue;
    const aliases = new Set<string>();
    const addAlias = (value: unknown) => {
      if (typeof value !== 'string') return;
      const trimmed = value.trim();
      if (trimmed.length >= 2) aliases.add(trimmed);
    };
    addAlias(module.name);
    for (const alias of module.aliases ?? []) addAlias(alias);
    for (const platform of Object.values(module.platforms ?? {})) {
      for (const alias of platform?.aliases ?? []) addAlias(alias);
    }
    let bestScore = 0;
    for (const alias of aliases) {
      if (aliasMatches(question, questionLower, alias)) {
        bestScore = Math.max(bestScore, alias.length);
      }
    }
    if (bestScore > 0) hits.push({ module, score: bestScore });
  }
  if (!hits.length) return { module: null };
  hits.sort((left, right) =>
    right.score - left.score
    || (left.module.id ?? left.module.name).localeCompare(right.module.id ?? right.module.name));
  if (hits.length > 1 && hits[0]!.score === hits[1]!.score) {
    const left = hits[0]!.module.id ?? hits[0]!.module.name;
    const right = hits[1]!.module.id ?? hits[1]!.module.name;
    if (left !== right) return { module: null, reason: 'module_ambiguous' };
  }
  return { module: hits[0]!.module };
}

function buildModuleRouteDecision(
  module: SourceRouteModuleHint,
  normalizedFiles: readonly string[],
  tokens: readonly string[],
): SourceRouteDecision | null {
  const wanted = new Set<string>();
  const addComponentName = (value: unknown) => {
    if (typeof value !== 'string') return;
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return;
    wanted.add(trimmed);
    if (trimmed.includes('/')) {
      const last = trimmed.split('/').filter(Boolean).pop();
      if (last) wanted.add(last);
    }
  };
  for (const component of module.components ?? []) addComponentName(component);
  for (const page of module.pages ?? []) addComponentName(page?.component);
  for (const platform of Object.values(module.platforms ?? {})) {
    for (const component of platform?.components ?? []) addComponentName(component);
    for (const page of platform?.pages ?? []) addComponentName(page?.component);
  }

  const pageSources: string[] = [];
  for (const page of module.pages ?? []) {
    if (typeof page?.source === 'string' && page.source.trim()) pageSources.push(page.source);
  }
  for (const platform of Object.values(module.platforms ?? {})) {
    for (const page of platform?.pages ?? []) {
      if (typeof page?.source === 'string' && page.source.trim()) pageSources.push(page.source);
    }
  }

  const selectedRoots = new Set<string>();
  const byRoot = new Map<string, string[]>();
  for (const file of normalizedFiles) {
    const root = componentRoot(file);
    if (!root) continue;
    const lower = root.toLowerCase();
    const base = lower.split('/').pop() ?? lower;
    if (wanted.has(lower) || wanted.has(base)) {
      selectedRoots.add(root);
    }
    const list = byRoot.get(root) ?? [];
    list.push(file);
    byRoot.set(root, list);
  }
  for (const file of normalizedFiles) {
    if (pageSources.some(source => pageSourceMatches(file, source))) {
      const root = componentRoot(file);
      if (root) selectedRoots.add(root);
    }
  }

  const sortedRoots = [...selectedRoots].sort((a, b) => a.localeCompare(b));
  const scopeFiles = [...new Set(sortedRoots.flatMap(root => byRoot.get(root) ?? []))].sort();
  if (!scopeFiles.length) return null;

  const singleComponentPath = sortedRoots.length === 1 ? sortedRoots[0]! : null;
  const commonDir = commonDirectory(scopeFiles);
  const scopePath = singleComponentPath || commonDir || module.id?.trim() || module.name;
  const fileGlob = singleComponentPath
    ? `${singleComponentPath}/**/*`
    : commonDir
      ? `${commonDir}/**/*`
      : null;
  const platformSummaries = Object.values(module.platforms ?? {})
    .map(platform => platform?.summary?.trim())
    .filter((summary): summary is string => Boolean(summary));
  const description = module.business?.trim() || platformSummaries.join('；') || module.name;
  const seedFiles = scopeFiles
    .map(path => {
      const stem = (path.split('/').pop() ?? '').replace(/\.[^.]+$/, '').toLowerCase();
      let score = 0;
      for (const token of tokens) {
        if (stem === token.toLowerCase()) score += 100;
        else if (stem.includes(token.toLowerCase())) score += 50;
      }
      return { path, score };
    })
    .filter(item => item.score > 0)
    .sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    .slice(0, 12)
    .map(item => item.path);
  const totalFiles = normalizedFiles.length;
  const candidateFiles = scopeFiles.length;

  return {
    ontologyAvailable: true,
    applicable: true,
    hit: true,
    applied: candidateFiles < totalFiles,
    scopeKind: 'module',
    scopePath,
    componentPath: singleComponentPath,
    componentName: module.name,
    componentDescription: description,
    moduleId: module.id?.trim() || null,
    moduleName: module.name,
    moduleDescription: description,
    pageName: module.name,
    pageRoute: null,
    pageFallbackReason: 'none',
    fileGlob,
    seedFiles: seedFiles.length ? seedFiles : scopeFiles.slice(0, 12),
    scopeFiles,
    primaryFiles: scopeFiles.slice(),
    dependencyFiles: [],
    sharedFiles: [],
    externalOrUnknown: [],
    dependencyHops: 0,
    dependencyEdgeCounts: {},
    allowedFiles: scopeFiles.slice(),
    routeConfidence: 'medium',
    manifestSource: 'module_manifest',
    totalFiles,
    candidateFiles,
    reductionRatio: totalFiles ? Math.max(0, 1 - candidateFiles / totalFiles) : 0,
    reason: 'none',
  };
}

/**
 * 纯函数路由评估：只产出模块 Ontology 决策（scopeKind='module'）；非模块一律 hit=false，
 * 由 ontology_map(query/paths) 在全量文件索引上做页面/方法菜单定位，不做非模块白名单收窄。
 */
export function buildSourceScopeRoute(
  question: string,
  files: readonly string[],
  _routeTable?: readonly SourceRouteTableComponent[],
  routeModules?: readonly SourceRouteModuleHint[],
): SourceRouteDecision {
  const normalizedFiles = [...new Set(files.map(normalizePath).filter(Boolean))].sort();
  const tokens = queryTokens(question);
  const moduleMatch = matchSourceRouteModule(question, routeModules ?? []);
  const base: SourceRouteDecision = {
    ontologyAvailable: true,
    applicable: tokens.length > 0 || Boolean(moduleMatch.module || moduleMatch.reason),
    hit: false,
    applied: false,
    scopeKind: null,
    scopePath: null,
    componentPath: null,
    componentName: null,
    componentDescription: '',
    moduleId: null,
    moduleName: null,
    moduleDescription: '',
    pageName: null,
    pageRoute: null,
    pageFallbackReason: 'none',
    fileGlob: null,
    seedFiles: [],
    scopeFiles: [],
    primaryFiles: [],
    dependencyFiles: [],
    sharedFiles: [],
    externalOrUnknown: [],
    dependencyHops: 0,
    dependencyEdgeCounts: {},
    allowedFiles: [],
    routeConfidence: 'low',
    manifestSource: 'none',
    totalFiles: normalizedFiles.length,
    candidateFiles: 0,
    reductionRatio: 0,
    reason: 'not_applicable',
  };
  if (!normalizedFiles.length) return { ...base, applicable: false, reason: 'no_files' };
  if (moduleMatch.module) {
    const md = buildModuleRouteDecision(moduleMatch.module, normalizedFiles, tokens);
    if (md) return md;
    return { ...base, applicable: true, reason: 'module_unavailable' };
  }
  if (moduleMatch.reason) {
    return { ...base, applicable: true, reason: 'module_ambiguous' };
  }
  return base;
}

/**
 * 路由遥测状态：保留既有 tool_usage.source_route_* 字段结构；
 * 白名单过滤/收窄相关计数恒为 0（新架构不再对工具做白名单过滤）。
 */
export class SourceRouteTracker {
  private decision: SourceRouteDecision | null = null;
  private hiddenCalls = 0;
  private hiddenDurationMs = 0;
  private readonly fallbackReasons = new Set<string>();

  constructor(private readonly enabled = false) {
    if (!enabled) this.fallbackReasons.add('route_disabled');
  }

  setDecision(decision: SourceRouteDecision): void {
    this.decision = decision;
    if (decision.reason !== 'none') this.fallbackReasons.add(decision.reason);
    else this.fallbackReasons.delete('route_disabled');
  }

  recordHiddenCall(durationMs: number): void {
    this.hiddenCalls += 1;
    this.hiddenDurationMs += Math.max(0, Math.round(durationMs));
  }

  state(): SourceScopeRouteState {
    const d = this.decision;
    const reason = d?.reason && d.reason !== 'none'
      ? d.reason
      : this.fallbackReasons.size
        ? [...this.fallbackReasons].sort().join(',')
        : 'none';
    return {
      enabled: this.enabled,
      ontologyAvailable: d?.ontologyAvailable ?? false,
      applicable: d?.applicable ?? false,
      hit: d?.hit ?? false,
      applied: d?.applied ?? false,
      scopeKind: d?.scopeKind ?? '',
      scopePath: d?.scopePath ?? '',
      componentPath: d?.componentPath ?? '',
      componentName: d?.componentName ?? '',
      componentDescription: d?.componentDescription ?? '',
      moduleId: d?.moduleId ?? '',
      moduleName: d?.moduleName ?? '',
      moduleDescription: d?.moduleDescription ?? '',
      pageRoute: d?.pageRoute ?? '',
      pageFallbackReason: d?.pageFallbackReason ?? 'none',
      routeConfidence: d?.routeConfidence ?? 'low',
      manifestSource: d?.manifestSource ?? 'none',
      candidateFiles: d?.candidateFiles ?? 0,
      finalFiles: d?.scopeFiles.length ?? 0,
      primaryFiles: d?.primaryFiles?.length ?? 0,
      sharedFiles: d?.sharedFiles?.length ?? 0,
      unknownDependencies: d?.externalOrUnknown?.length ?? 0,
      dependencyHops: d?.dependencyHops ?? 0,
      dependencyEdgeCounts: Object.entries(d?.dependencyEdgeCounts ?? {})
        .map(([type, count]) => `${type}:${count}`).join(','),
      totalFiles: d?.totalFiles ?? 0,
      reductionRatio: d?.reductionRatio ?? 0,
      fallbackReason: reason,
      hiddenCalls: this.hiddenCalls,
      hiddenDurationMs: this.hiddenDurationMs,
      dependencyFiles: d?.dependencyFiles.length ?? 0,
      searchCalls: 0,
      narrowedSearches: 0,
      searchResultsFilteredCalls: 0,
      searchResultsFilteredRows: 0,
      allowedFilesPassedCalls: 0,
      allowedFilesPassedByTool: '',
      explicitScopePreservedCalls: 0,
      traceCalls: 0,
      traceNonempty: 0,
      traceKeptRows: 0,
      traceRemovedRows: 0,
      traceFallbackReasons: [],
      readCalls: 0,
      outOfScopeReads: 0,
      outOfScopeReadReasons: '',
      listCalls: 0,
      listFilteredCalls: 0,
      listScopedCalls: 0,
      symbolSearchCalls: 0,
      outOfScopeSymbolSearches: 0,
      symbolSearchScopedCalls: 0,
      outlineCalls: 0,
      outOfScopeOutlines: 0,
    };
  }
}
