/**
 * 实验性源码范围路由：一个 Pod/组件只建立一个组件 route，二级路由只管理真正的 Page。
 *
 * 约束：
 * - 组件 route 来自冻结快照的通用目录/文件结构，并生成用于自然语言匹配的结构描述；
 * - 页面子路由只接受 Page 文件或 pages 页面目录，不把 ViewController/Activity/Controller 当页面；
 * - 只使用文件/目录结构，不读取题目答案、评分或期望调用点；
 * - route_only 不产生任何函数调用边、调用方列表或调用链；
 * - 路由不确定、无结构命中或无法缩减范围时保留原始文本搜索；
 * - 路由不改变仓库授权或可读路径，只作为搜索/导航的候选范围提示。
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

export type SourceRouteDependencyEdge = {
  from: string;
  to: string;
  hop: number;
  /** 边的来源类型：显式 import/include、ObjC 头文件同名实现、内容标识符引用。 */
  type: 'import' | 'include' | 'objc_header_impl' | 'identifier';
  /** 边的具体依据（导入路径、标识符或头文件关系）。 */
  source: string;
};

export type SourceRouteUnknownDependency = {
  from: string;
  spec: string;
  kind: 'dynamic' | 'external' | 'unresolved' | 'out_of_scope';
  reason: string;
};

export type SourceRouteConfidence = 'high' | 'medium' | 'low';

export type SourceRouteDecision = {
  /** ontology 路由引擎是否可用（已在快照文件上完成路由评估）。 */
  ontologyAvailable: boolean;
  applicable: boolean;
  hit: boolean;
  /** 路由在静态范围上是否确实缩小了候选文件；不等同于工具已按范围执行。 */
  applied: boolean;
  scopeKind: 'component' | 'page' | 'module' | null;
  scopePath: string | null;
  componentPath: string | null;
  componentName: string | null;
  componentDescription: string;
  moduleId: string | null;
  moduleName: string | null;
  moduleDescription: string;
  pageName: string | null;
  pageRoute: string | null;
  pageFallbackReason: string;
  fileGlob: string | null;
  seedFiles: string[];
  /** 页面/模块/组件命中的主文件本身。 */
  scopeFiles: string[];
  primaryFiles: string[];
  /** 基于 scopeFiles 展开最多 3 跳得到的同组件依赖文件（只含新增依赖）。 */
  dependencyFiles: string[];
  /** 被页面/依赖显式引用且具有公共属性的文件。 */
  sharedFiles: string[];
  /** 无法安全归属的依赖，仅记录，不自动纳入 allowedFiles。 */
  externalOrUnknown: SourceRouteUnknownDependency[];
  dependencyEdges: SourceRouteDependencyEdge[];
  dependencyHops: number;
  dependencyEdgeCounts: Record<string, number>;
  /** 只读/导航允许范围：scopeFiles + dependencyFiles（含 shared）。 */
  allowedFiles: string[];
  routeConfidence: SourceRouteConfidence;
  manifestSource: 'route_table' | 'structural' | 'module_manifest' | 'none';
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

type ExecutableTool = {
  execute?: (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
  [key: string]: unknown;
};

const GENERIC_TOKENS = new Set([
  'class', 'method', 'function', 'func', 'public', 'private', 'static', 'return',
  'import', 'const', 'let', 'var', 'void', 'new', 'self', 'this', 'true', 'false',
  'null', 'nil', 'default', 'case', 'switch', 'else', 'for', 'while', 'where',
  'file', 'line', 'code', 'source', 'snapshot', 'repo', 'repository', 'android',
  'ios', 'java', 'swift', 'kotlin', 'objc', 'objective', 'current', 'read',
]);

// 只把 Pods/<pod> 与 components/<component> 作为容器目录识别，其余首段即组件/Pod 根。
const COMPONENT_CONTAINER_ROOTS = new Set(['pods', 'pod', 'components']);

const ROUTE_TIMEOUT_MS = 12_000;

// 依赖闭包上限：最多 2 跳，避免把组件内无关文件全部纳入。
const MAX_DEPENDENCY_HOPS = 3;
const MAX_DEPENDENCY_FILES = 16;
const MAX_DEPENDENCY_READS_PER_HOP = 24;

// 过于通用的文件名 stem 不参与内容标识符匹配，避免页面正文中的常见词拉入无关文件。
const TRIVIAL_STEMS = new Set(['index', 'main', 'app']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizePath(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//, '').replace(/\/+$/, '');
}

function pathInScope(path: string, scopePath: string): boolean {
  const normalized = normalizePath(path);
  const scope = normalizePath(scopePath);
  return normalized === scope || normalized.startsWith(`${scope}/`);
}

function queryTokens(question: string): string[] {
  const tokens = new Set<string>();
  for (const match of question.matchAll(/[A-Za-z_$][A-Za-z0-9_$]{2,}/g)) {
    const token = match[0];
    if (token.length < 3 || token.length > 120) continue;
    if (GENERIC_TOKENS.has(token.toLowerCase())) continue;
    tokens.add(token);
    for (const part of token.split(/[_$]+/)) {
      if (part.length >= 3 && !GENERIC_TOKENS.has(part.toLowerCase())) tokens.add(part);
    }
  }
  return [...tokens];
}

function componentRoot(path: string): string | null {
  const parts = normalizePath(path).split('/').filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1) return '';
  if (COMPONENT_CONTAINER_ROOTS.has(parts[0]!.toLowerCase()) && parts.length > 2) {
    return `${parts[0]}/${parts[1]}`;
  }
  return parts[0]!;
}

function fileStem(path: string): string {
  const name = normalizePath(path).split('/').pop() ?? '';
  return name.replace(/\.[^.]+$/, '');
}

type ComponentRoute = {
  path: string;
  name: string;
  description: string;
  matchText: string;
  files: string[];
  tablePages: readonly SourceRouteTablePage[];
};

function describeComponent(path: string, files: readonly string[]): string {
  const name = normalizePath(path).split('/').pop() ?? path;
  const terms = [...new Set(files.map(fileStem).filter(stem => stem.length >= 3))]
    .slice(0, 12)
    .join('、');
  return terms ? `${name}：${terms}` : name;
}

function componentRoutes(
  files: readonly string[],
  routeTable: readonly SourceRouteTableComponent[] = [],
): ComponentRoute[] {
  const hints = new Map<string, SourceRouteTableComponent>();
  for (const entry of routeTable) {
    if (!entry?.name) continue;
    hints.set(entry.name.toLowerCase(), entry);
  }
  const byRoot = new Map<string, string[]>();
  for (const path of files) {
    const root = componentRoot(path);
    if (!root) continue;
    const list = byRoot.get(root) ?? [];
    list.push(path);
    byRoot.set(root, list);
  }
  return [...byRoot.entries()]
    .map(([path, componentFiles]) => {
      const name = normalizePath(path).split('/').pop() ?? path;
      const structural = describeComponent(path, componentFiles);
      const hint = hints.get(name.toLowerCase());
      const business = hint?.business?.trim();
      return {
        path,
        name,
        description: business || structural,
        matchText: business ? `${business} ${structural}` : structural,
        files: componentFiles,
        tablePages: hint?.pages ?? [],
      };
    })
    .sort((left, right) => left.path.localeCompare(right.path));
}

function scoreFile(path: string, tokens: readonly string[]): number {
  const stem = fileStem(path).toLowerCase();
  const normalized = normalizePath(path).toLowerCase();
  const segments = normalized.split('/');
  let score = 0;
  for (const token of tokens) {
    const wanted = token.toLowerCase();
    if (stem === wanted) score += 100;
    else if (stem.includes(wanted)) score += 50;
    else if (segments.includes(wanted)) score += 30;
    else if (normalized.includes(wanted)) score += 10;
  }
  return score;
}

/** 自然语言/标识符匹配组件 route 的用途描述；描述来自组件路径与文件结构。 */
function scoreComponent(route: ComponentRoute, tokens: readonly string[], question = ''): number {
  const name = route.name.toLowerCase();
  const path = route.path.toLowerCase();
  const description = route.matchText.toLowerCase();
  let score = 0;
  const questionLower = question.toLowerCase();
  const aliases = new Set<string>();
  for (const page of route.tablePages) {
    for (const alias of page.aliases ?? []) {
      if (alias) aliases.add(alias.toLowerCase());
    }
  }
  for (const alias of aliases) {
    if (questionLower.includes(alias)) score += 200;
  }
  for (const token of tokens) {
    const wanted = token.toLowerCase();
    if (name === wanted) score += 120;
    else if (name.includes(wanted)) score += 60;
    else if (description.includes(wanted)) score += 30;
    else if (path.split('/').includes(wanted)) score += 25;
    else if (route.files.some(file => scoreFile(file, [token]) > 0)) score += 20;
  }
  return score;
}

// 二级路由只管理页面 Page：Page 文件或 pages 页面目录，不把 ViewController/Activity/Controller 当页面。
const PAGE_FILE_RE = /(?:^|[A-Z])Page$/;
const PAGE_DIR_RE = /(?:^|\/)(?:pages?)(?:\/|$)/i;

type PageGroup = {
  route: string;
  path: string;
  files: string[];
  tableRoute?: boolean;
  name?: string;
  aliases?: readonly string[];
};

function stripSourceLine(source: string): string {
  return normalizePath(source.replace(/:\d+(?:-\d+)?$/, ''));
}

function pageSourceMatches(file: string, source: string): boolean {
  const normalizedFile = normalizePath(file).toLowerCase();
  const normalizedSource = stripSourceLine(source).toLowerCase();
  if (!normalizedFile || !normalizedSource) return false;
  if (normalizedFile === normalizedSource) return true;
  if (normalizedFile.endsWith(`/${normalizedSource}`)) return true;
  if (normalizedSource.endsWith(`/${normalizedFile}`)) return true;
  return false;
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

function pageGroupsInComponent(
  componentFiles: readonly string[],
  tablePages: readonly SourceRouteTablePage[] = [],
): PageGroup[] {
  const pageDirectories = new Set<string>();
  for (const path of componentFiles) {
    const stem = fileStem(path);
    const dir = normalizePath(path).split('/').slice(0, -1).join('/');
    if (!dir) continue;
    if (PAGE_FILE_RE.test(stem) || PAGE_DIR_RE.test(dir)) pageDirectories.add(dir);
  }
  const groups: PageGroup[] = [...pageDirectories]
    .map(path => ({ route: path, path, files: componentFiles.filter(file => pathInScope(file, path)) }))
    .filter(group => group.files.length > 0);
  const seen = new Set(groups.map(group => `${group.path}|${group.route}`));
  for (const page of tablePages) {
    const source = typeof page.source === 'string' ? stripSourceLine(page.source) : '';
    if (!source) continue;
    const matches = componentFiles.filter(file => pageSourceMatches(file, source));
    if (!matches.length) continue;
    const path = matches.length === 1 ? matches[0]! : commonDirectory(matches);
    const route = (typeof page.route === 'string' && page.route.trim()) || source;
    const key = `${path}|${route}`;
    if (seen.has(key)) continue;
    seen.add(key);
    groups.push({
      route,
      path,
      files: matches,
      tableRoute: true,
      name: typeof page.name === 'string' ? page.name : undefined,
      aliases: page.aliases,
    });
  }
  return groups.sort((left, right) => left.route.localeCompare(right.route));
}

function pageGroupScore(group: PageGroup, tokens: readonly string[], question = ''): number {
  let score = 0;
  const questionLower = question.toLowerCase();
  for (const alias of group.aliases ?? []) {
    if (alias && questionLower.includes(alias.toLowerCase())) score += 200;
  }
  for (const token of tokens) {
    const wanted = token.toLowerCase();
    for (const path of group.files) {
      const stem = fileStem(path).toLowerCase();
      if (stem === wanted) score += 100;
      else if (stem.includes(wanted)) score += 50;
    }
    if (group.route.toLowerCase().split('/').includes(wanted)) score += 20;
    if (group.name?.toLowerCase().includes(wanted)) score += 40;
    if (group.path.toLowerCase().split('/').includes(wanted)) score += 20;
  }
  return score;
}

type ModuleMatch = {
  module: SourceRouteModuleHint | null;
  reason?: Extract<SourceRouteFallbackReason, 'module_ambiguous'>;
};

/** 模块/能力 alias 匹配：name、顶层 aliases、各端 aliases；最长命中优先。 */
function matchSourceRouteModule(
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
      // 单字符 alias 过泛，容易误命中任意中文问题。
      if (trimmed.length >= 2) aliases.add(trimmed);
    };
    addAlias(module.name);
    for (const alias of module.aliases ?? []) addAlias(alias);
    for (const platform of Object.values(module.platforms ?? {})) {
      for (const alias of platform?.aliases ?? []) addAlias(alias);
    }
    let bestScore = 0;
    for (const alias of aliases) {
      if (questionLower.includes(alias.toLowerCase())) {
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

/** 模块命中：纳入快照中真实存在的模块组件全部文件；不缩成单个页面。 */
function buildModuleRouteDecision(
  module: SourceRouteModuleHint,
  routes: readonly ComponentRoute[],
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
  // 页面 source 指向的快照文件也可反推所属组件，避免仅有页面 ref 时漏选组件。
  const pageSources: string[] = [];
  for (const page of module.pages ?? []) {
    if (typeof page?.source === 'string' && page.source.trim()) pageSources.push(page.source);
  }
  for (const platform of Object.values(module.platforms ?? {})) {
    for (const page of platform?.pages ?? []) {
      if (typeof page?.source === 'string' && page.source.trim()) pageSources.push(page.source);
    }
  }
  for (const source of pageSources) {
    for (const file of normalizedFiles) {
      if (!pageSourceMatches(file, source)) continue;
      const root = componentRoot(file);
      if (!root) continue;
      addComponentName(root);
      addComponentName(root.split('/').filter(Boolean).pop() ?? root);
    }
  }
  const selected = routes.filter(route =>
    wanted.has(route.name.toLowerCase()) || wanted.has(route.path.toLowerCase()));
  if (!selected.length) return null;
  const scopeFiles = [...new Set(selected.flatMap(route => route.files))].sort();
  if (!scopeFiles.length) return null;
  const singleComponentPath = selected.length === 1 ? selected[0]!.path : null;
  const commonDir = commonDirectory(scopeFiles);
  const scopePath = singleComponentPath
    || commonDir
    || module.id?.trim()
    || module.name;
  const fileGlob = singleComponentPath
    ? `${singleComponentPath}/**/*`
    : commonDir
      ? `${commonDir}/**/*`
      : null;
  const platformSummaries = Object.values(module.platforms ?? {})
    .map(platform => platform?.summary?.trim())
    .filter((summary): summary is string => Boolean(summary));
  const description = module.business?.trim()
    || platformSummaries.join('；')
    || module.name;
  const seedFiles = scopeFiles
    .map(path => ({ path, score: scoreFile(path, tokens) }))
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, 12)
    .map(item => item.path);
  const candidateFiles = scopeFiles.length;
  const reductionRatio = normalizedFiles.length
    ? Math.max(0, 1 - candidateFiles / normalizedFiles.length)
    : 0;
  const applied = candidateFiles > 0 && candidateFiles < normalizedFiles.length;
  return {
    ontologyAvailable: true,
    applicable: true,
    hit: true,
    applied,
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
    dependencyEdges: [],
    dependencyHops: 0,
    dependencyEdgeCounts: {},
    allowedFiles: scopeFiles.slice(),
    routeConfidence: 'medium',
    manifestSource: 'module_manifest',
    totalFiles: normalizedFiles.length,
    candidateFiles,
    reductionRatio,
    reason: applied ? 'none' : 'no_reduction',
  };
}

/** 纯函数：模块路由优先；否则一个 Pod/组件一个 route，有真正 Page 时才建立二级页面路由。 */
export function buildSourceScopeRoute(
  question: string,
  files: readonly string[],
  routeTable?: readonly SourceRouteTableComponent[],
  routeModules?: readonly SourceRouteModuleHint[],
): SourceRouteDecision {
  const normalizedFiles = [...new Set(files.map(normalizePath).filter(Boolean))].sort();
  const tokens = queryTokens(question);
  const questionLower = question.toLowerCase();
  const hasAliasHit = (routeTable ?? []).some(entry =>
    (entry.pages ?? []).some(page =>
      (page.aliases ?? []).some(alias => alias && questionLower.includes(alias.toLowerCase()))));
  const moduleMatch = matchSourceRouteModule(question, routeModules);
  const moduleMatched = Boolean(moduleMatch.module);
  const moduleAttempted = moduleMatched || Boolean(moduleMatch.reason);
  const base: SourceRouteDecision = {
    ontologyAvailable: true,
    applicable: tokens.length > 0 || hasAliasHit || moduleAttempted,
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
    dependencyEdges: [],
    dependencyHops: 0,
    dependencyEdgeCounts: {},
    allowedFiles: [],
    routeConfidence: 'low',
    manifestSource: 'none',
    totalFiles: normalizedFiles.length,
    candidateFiles: 0,
    reductionRatio: 0,
    reason: tokens.length || moduleAttempted ? 'no_structural_match' : 'not_applicable',
  };
  if (!normalizedFiles.length) return { ...base, applicable: false, reason: 'no_files' };
  if (!tokens.length && !hasAliasHit && !moduleAttempted) return base;

  const routes = componentRoutes(normalizedFiles, routeTable);
  let moduleFallbackReason: SourceRouteFallbackReason | null = null;
  if (moduleMatch.module) {
    const moduleDecision = buildModuleRouteDecision(moduleMatch.module, routes, normalizedFiles, tokens);
    if (moduleDecision) return moduleDecision;
    moduleFallbackReason = 'module_unavailable';
  } else if (moduleMatch.reason) {
    moduleFallbackReason = moduleMatch.reason;
  }
  const scoredRoutes = routes
    .map(route => ({ route, score: scoreComponent(route, tokens, question) }))
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || left.route.path.localeCompare(right.route.path));
  if (!scoredRoutes.length) {
    return moduleFallbackReason ? { ...base, reason: moduleFallbackReason } : base;
  }
  if (scoredRoutes.length > 1 && scoredRoutes[0]!.score === scoredRoutes[1]!.score) {
    return {
      ...base,
      hit: true,
      seedFiles: scoredRoutes[0]!.route.files.slice(0, 12),
      reason: moduleFallbackReason ?? 'multiple_modules',
    };
  }
  const component = scoredRoutes[0]!.route;
  const componentFiles = component.files;
  const seedFiles = componentFiles
    .map(path => ({ path, score: scoreFile(path, tokens) }))
    .filter(item => item.score > 0)
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, 12)
    .map(item => item.path);
  const groups = pageGroupsInComponent(componentFiles, component.tablePages);
  let chosenKind: 'component' | 'page' = 'component';
  let chosenPath = component.path;
  let chosenFiles = componentFiles;
  let pageRoute: string | null = null;
  let pageName: string | null = null;
  let pageFallbackReason = 'none';
  let chosenTableRoute = false;
  if (!groups.length) {
    pageFallbackReason = component.tablePages.length ? 'page_source_unavailable' : 'no_page_candidates';
  } else {
    const scoredGroups = groups
      .map(group => ({ group, score: pageGroupScore(group, tokens, question) }))
      .filter(item => item.score > 0)
      .sort((left, right) => right.score - left.score
        || Number(Boolean(right.group.tableRoute)) - Number(Boolean(left.group.tableRoute))
        || left.group.route.localeCompare(right.group.route));
    if (!scoredGroups.length) {
      pageFallbackReason = 'no_page_match';
    } else if (scoredGroups.length > 1 && scoredGroups[0]!.score === scoredGroups[1]!.score
      && !(scoredGroups[0]!.group.tableRoute && !scoredGroups[1]!.group.tableRoute)) {
      pageFallbackReason = 'page_ambiguous';
    } else if (scoredGroups[0]!.group.files.length >= componentFiles.length) {
      pageFallbackReason = 'page_no_reduction';
    } else {
      chosenKind = 'page';
      chosenPath = scoredGroups[0]!.group.path;
      chosenFiles = scoredGroups[0]!.group.files;
      pageRoute = scoredGroups[0]!.group.route;
      pageName = scoredGroups[0]!.group.name ?? null;
      chosenTableRoute = Boolean(scoredGroups[0]!.group.tableRoute);
    }
  }
  const candidateFiles = chosenFiles.length;
  const reductionRatio = normalizedFiles.length
    ? Math.max(0, 1 - candidateFiles / normalizedFiles.length)
    : 0;
  const applied = candidateFiles > 0 && candidateFiles < normalizedFiles.length;
  return {
    ontologyAvailable: true,
    applicable: true,
    hit: true,
    applied,
    scopeKind: chosenKind,
    scopePath: chosenPath,
    componentPath: component.path,
    componentName: component.name,
    componentDescription: component.description,
    moduleId: null,
    moduleName: null,
    moduleDescription: '',
    pageName,
    pageRoute,
    pageFallbackReason,
    fileGlob: chosenKind === 'page' && chosenFiles.length === 1 ? chosenFiles[0]! : `${chosenPath}/**/*`,
    seedFiles: seedFiles.length ? seedFiles : componentFiles.slice(0, 3),
    scopeFiles: chosenFiles,
    primaryFiles: chosenFiles.slice(),
    dependencyFiles: [],
    sharedFiles: [],
    externalOrUnknown: [],
    dependencyEdges: [],
    dependencyHops: 0,
    dependencyEdgeCounts: {},
    allowedFiles: chosenFiles.slice(),
    routeConfidence: chosenKind === 'page' ? (chosenTableRoute ? 'high' : 'medium') : 'medium',
    manifestSource: chosenKind === 'page' && chosenTableRoute ? 'route_table' : 'structural',
    totalFiles: normalizedFiles.length,
    candidateFiles,
    reductionRatio,
    reason: moduleFallbackReason ?? (applied ? 'none' : 'no_reduction'),
  };
}

function extractStringArray(value: unknown, depth = 0): string[] | null {
  if (depth > 4) return null;
  if (Array.isArray(value)) {
    if (value.every(item => typeof item === 'string')) return value as string[];
    return null;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try {
      return extractStringArray(JSON.parse(trimmed), depth + 1);
    } catch {
      return null;
    }
  }
  if (isRecord(value)) {
    for (const key of ['result', 'structuredContent', 'content', 'files']) {
      if (key in value) {
        const found = extractStringArray(value[key], depth + 1);
        if (found) return found;
      }
    }
  }
  return null;
}

async function callHidden(
  tool: ExecutableTool | undefined,
  args: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!tool?.execute) return undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('source_route_timeout')), ROUTE_TIMEOUT_MS);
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

function rowPath(row: Record<string, unknown>): string | null {
  for (const key of ['path', 'caller_path', 'callee_path', 'file', 'relative_path']) {
    if (typeof row[key] === 'string' && row[key]) return normalizePath(row[key] as string);
  }
  return null;
}

function isErrorShape(value: unknown): boolean {
  if (!isRecord(value)) return false;
  if (value.error === true || value.isError === true) return true;
  const status = typeof value.status === 'string' ? value.status : '';
  return ['unavailable', 'disabled', 'failed', 'error', 'unbound'].includes(status);
}

// 从 read_project_file 的不同返回包装中提取正文；失败或不可用时返回 null。
function extractReadContent(value: unknown, depth = 0): string | null {
  if (depth > 5) return null;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const nested = extractReadContent(JSON.parse(trimmed) as unknown, depth + 1);
        if (nested !== null) return nested;
      } catch {
        // 普通文本，不是 JSON。
      }
    }
    return value;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item) && typeof item.text === 'string') {
        parts.push(item.text);
      } else {
        const nested = extractReadContent(item, depth + 1);
        if (nested !== null) parts.push(nested);
      }
    }
    const joined = parts.join('\n').trim();
    if (!joined) return null;
    if (joined.startsWith('{') || joined.startsWith('[')) {
      try {
        const nested = extractReadContent(JSON.parse(joined) as unknown, depth + 1);
        if (nested !== null) return nested;
      } catch {
        // 保留原始拼接文本。
      }
    }
    return joined;
  }
  if (!isRecord(value)) return null;
  if (isErrorShape(value)) return null;
  if ('result' in value) {
    const nested = extractReadContent(value.result, depth + 1);
    if (nested !== null) return nested;
  }
  if (typeof value.content === 'string' && value.content.trim()) return value.content;
  if (typeof value.text === 'string' && value.text.trim()) {
    const nested = extractReadContent(value.text, depth + 1);
    if (nested !== null) return nested;
  }
  if (Array.isArray(value.content)) {
    const nested = extractReadContent(value.content, depth + 1);
    if (nested !== null) return nested;
  }
  return null;
}

// read_project_file 的 content 带 "行号: " 前缀，抽取 import 前先去掉。
function stripReadLineNumbers(content: string): string {
  return content.split('\n').map(line => line.replace(/^\s*\d+:\s?/, '')).join('\n');
}

function dirnameOf(path: string): string {
  const parts = normalizePath(path).split('/');
  parts.pop();
  return parts.join('/');
}

function resolveRelativePath(baseDir: string, relative: string): string {
  const stack: string[] = [];
  for (const segment of `${baseDir}/${normalizePath(relative)}`.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      stack.pop();
      continue;
    }
    stack.push(segment);
  }
  return stack.join('/');
}

type ExtractedImportSpec = {
  spec: string;
  type: 'import' | 'include';
  dynamic: boolean;
};

function extractImportSpecs(file: string, content: string): ExtractedImportSpec[] {
  const text = stripReadLineNumbers(content);
  const ext = file.toLowerCase().split('.').pop() ?? '';
  const specs: ExtractedImportSpec[] = [];
  const seen = new Set<string>();
  const add = (value: string | undefined, type: 'import' | 'include', dynamic = false) => {
    const trimmed = (value ?? '').trim().replace(/^['"]|['"]$/g, '');
    if (!trimmed || trimmed.length > 240) return;
    const key = `${type}|${dynamic ? 'dynamic' : 'static'}|${trimmed}`;
    if (seen.has(key)) return;
    seen.add(key);
    specs.push({ spec: trimmed, type, dynamic });
  };
  const genericPatterns: Array<{ pattern: RegExp; type: 'import' | 'include' }> = [
    // ETS/TS/JS: import ... from 'x' / export ... from 'x' / 副作用 import（仅静态导入）。
    { pattern: /\b(?:import|export)\b[^'"\n]*?\bfrom\s*['"]([^'"]+)['"]/g, type: 'import' },
    { pattern: /(?<!#)\bimport\s+['"]([^'"]+)['"]/g, type: 'import' },
    // ObjC/C: #import "x.h" / #import <M/x.h> / #include
    { pattern: /^\s*#(?:import|include)\s*["<]([^">]+)[">]/gm, type: 'include' },
  ];
  for (const { pattern, type } of genericPatterns) {
    for (const match of text.matchAll(pattern)) add(match[1], type);
  }
  // 动态 import/require 不自动纳入依赖闭包，只记录为未知依赖。
  for (const pattern of [
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of text.matchAll(pattern)) add(match[1], 'import', true);
  }
  if (ext === 'swift') {
    for (const match of text.matchAll(/^\s*(?:@testable\s+|@_exported\s+)?import\s+([A-Za-z_][\w.]*)/gm)) add(match[1], 'import');
  }
  if (ext === 'java' || ext === 'kt' || ext === 'kts') {
    for (const match of text.matchAll(/^\s*import\s+(?:static\s+)?([A-Za-z_][\w.]*?)(?:\.\*)?\s*;?\s*$/gm)) add(match[1], 'import');
  }
  return specs;
}

function contentIdentifiers(content: string): Set<string> {
  const tokens = new Set<string>();
  // 去掉字符串字面量与注释，避免动态 import/require、字符串路由/反射把文件名误当类型引用。
  const code = stripReadLineNumbers(content)
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
    .replace(/'(?:\\.|[^'\\\n])*'/g, ' ')
    .replace(/"(?:\\.|[^"\\\n])*"/g, ' ')
    .replace(/`(?:\\.|[^`\\])*`/g, ' ');
  for (const match of code.matchAll(/[A-Za-z_$][A-Za-z0-9_$]*/g)) {
    const token = match[0];
    if (token.length >= 3 && token.length <= 120) tokens.add(token);
  }
  return tokens;
}

type ComponentFileIndex = {
  files: string[];
  byLowerBase: Map<string, string[]>;
  byLowerStem: Map<string, string[]>;
  byStem: Map<string, string[]>;
};

function buildComponentFileIndex(files: readonly string[]): ComponentFileIndex {
  const index: ComponentFileIndex = {
    files: [...files],
    byLowerBase: new Map(),
    byLowerStem: new Map(),
    byStem: new Map(),
  };
  for (const file of files) {
    const normalized = normalizePath(file);
    const base = normalized.split('/').pop() ?? '';
    const stem = base.replace(/\.[^.]+$/, '');
    const push = (map: Map<string, string[]>, key: string) => {
      const list = map.get(key) ?? [];
      list.push(normalized);
      map.set(key, list);
    };
    push(index.byLowerBase, base.toLowerCase());
    push(index.byLowerStem, stem.toLowerCase());
    push(index.byStem, stem);
  }
  return index;
}

function preferSameDirectory(matches: readonly string[], importerDirLower: string): string[] {
  const sameDir = matches.filter(file => dirnameOf(file).toLowerCase() === importerDirLower);
  if (sameDir.length) return sameDir;
  // .h/.m、.kt 等同名实现/声明最多 4 个时全部纳入；更多同名文件视为歧义不扩展。
  return matches.length <= 4 ? [...matches] : [];
}

function matchImportSpec(spec: string, importer: string, index: ComponentFileIndex): string[] {
  const normalizedSpec = normalizePath(spec.trim()).replace(/^['"]|['"]$/g, '');
  if (!normalizedSpec) return [];
  const importerDir = dirnameOf(importer);
  const importerDirLower = importerDir.toLowerCase();
  if (normalizedSpec.startsWith('.')) {
    const resolved = resolveRelativePath(importerDir, normalizedSpec).toLowerCase();
    const direct = index.files.filter(file => file.toLowerCase() === resolved);
    if (direct.length) return direct;
    const stripped = resolved.replace(/\.[^./]+$/, '');
    return index.files.filter(file => {
      const lower = file.toLowerCase();
      const withoutExt = lower.replace(/\.[^./]+$/, '');
      return withoutExt === stripped || withoutExt.endsWith(`/${stripped}`);
    });
  }
  const lowerSpec = normalizedSpec.toLowerCase();
  if (lowerSpec.includes('/')) {
    const suffixMatches = index.files.filter(file =>
      file.toLowerCase() === lowerSpec || file.toLowerCase().endsWith(`/${lowerSpec}`));
    if (suffixMatches.length) return suffixMatches;
    const base = lowerSpec.split('/').pop() ?? '';
    const baseMatches = index.byLowerBase.get(base) ?? [];
    if (baseMatches.length) return preferSameDirectory(baseMatches, importerDirLower);
    const lastDot = normalizedSpec.split('.').pop() ?? '';
    const stemMatches = index.byLowerStem.get(lastDot.toLowerCase()) ?? [];
    return stemMatches.length ? preferSameDirectory(stemMatches, importerDirLower) : [];
  }
  const baseMatches = index.byLowerBase.get(lowerSpec) ?? [];
  if (baseMatches.length) return preferSameDirectory(baseMatches, importerDirLower);
  // key: Foo.swift / Java: com.a.Foo
  const lastSegment = normalizedSpec.split('.').pop() ?? normalizedSpec;
  const stemMatches = index.byLowerStem.get(lastSegment.toLowerCase()) ?? [];
  if (stemMatches.length) return preferSameDirectory(stemMatches, importerDirLower);
  return [];
}

function matchIdentifierDeps(
  tokens: ReadonlySet<string>,
  importer: string,
  index: ComponentFileIndex,
): Array<{ path: string; token: string }> {
  const importerDirLower = dirnameOf(importer).toLowerCase();
  const found: Array<{ path: string; token: string }> = [];
  for (const token of tokens) {
    if (token.length < 3) continue;
    const lower = token.toLowerCase();
    if (GENERIC_TOKENS.has(lower) || TRIVIAL_STEMS.has(lower)) continue;
    const matches = index.byStem.get(token);
    if (!matches?.length) continue;
    for (const path of preferSameDirectory(matches, importerDirLower)) found.push({ path, token });
  }
  return found;
}

type DependencyExpansion = {
  targets: Array<{ path: string; type: SourceRouteDependencyEdge['type']; source: string }>;
  unknown: Array<{ spec: string; kind: SourceRouteUnknownDependency['kind']; reason: string }>;
};

function dependencyCandidatesFromContent(
  file: string,
  content: string,
  index: ComponentFileIndex,
): DependencyExpansion {
  const found = new Map<string, { type: SourceRouteDependencyEdge['type']; source: string }>();
  const unknown: DependencyExpansion['unknown'] = [];
  const addWithHeaderImpl = (
    target: string,
    type: SourceRouteDependencyEdge['type'],
    source: string,
  ) => {
    if (target === file) return;
    if (!found.has(target)) found.set(target, { type, source });
    if (!target.toLowerCase().endsWith('.h')) return;
    const dir = dirnameOf(target).toLowerCase();
    const stem = (target.split('/').pop() ?? '').replace(/\.[^.]+$/, '').toLowerCase();
    for (const candidate of index.files) {
      if (dirnameOf(candidate).toLowerCase() !== dir) continue;
      const candidateBase = (candidate.split('/').pop() ?? '').toLowerCase();
      if (candidateBase === `${stem}.m` || candidateBase === `${stem}.mm`) {
        if (candidate !== file && !found.has(candidate)) {
          found.set(candidate, { type: 'objc_header_impl', source: `${target} -> ${candidate}` });
        }
      }
    }
  };
  for (const extracted of extractImportSpecs(file, content)) {
    if (extracted.dynamic) {
      unknown.push({
        spec: extracted.spec,
        kind: 'dynamic',
        reason: 'dynamic_import_or_require_not_expanded',
      });
      continue;
    }
    const targets = matchImportSpec(extracted.spec, file, index);
    if (!targets.length) {
      unknown.push({
        spec: extracted.spec,
        kind: extracted.spec.startsWith('.') ? 'unresolved' : 'external',
        reason: extracted.spec.startsWith('.') ? 'relative_import_not_found_in_component' : 'not_resolved_in_snapshot',
      });
      continue;
    }
    for (const target of targets) addWithHeaderImpl(target, extracted.type, extracted.spec);
  }
  for (const { path: target, token } of matchIdentifierDeps(contentIdentifiers(content), file, index)) {
    addWithHeaderImpl(target, 'identifier', token);
  }
  // 保持组件文件顺序，保证依赖列表稳定。
  const targets = index.files
    .filter(candidate => found.has(candidate))
    .map(candidate => ({ path: candidate, ...found.get(candidate)! }));
  return { targets, unknown };
}

/** 公共基础类/工具类或从多个文件被引用的依赖，单独归为 shared_files。 */
function classifySharedFiles(
  dependencyFiles: readonly string[],
  edges: readonly SourceRouteDependencyEdge[],
): string[] {
  const sharedPattern = /(?:^|\/)(?:common|shared|base|utils?|helpers?|managers?|widgets?|components?)(?:\/|[A-Z_])|[A-Za-z](?:Common|Shared|Base|Util|Helper|Manager|Widget)s?(?:\.[^.]+)?$/i;
  const sourcesByTarget = new Map<string, Set<string>>();
  for (const edge of edges) {
    const set = sourcesByTarget.get(edge.to) ?? new Set<string>();
    set.add(edge.from);
    sourcesByTarget.set(edge.to, set);
  }
  return dependencyFiles.filter(file =>
    sharedPattern.test(file) || (sourcesByTarget.get(file)?.size ?? 0) > 1);
}

function readTargetPath(args: Record<string, unknown>): string {
  for (const key of ['relative_path', 'path', 'file_path']) {
    if (typeof args[key] === 'string' && (args[key] as string).trim()) return args[key] as string;
  }
  return '';
}

function filterStringRows(
  rows: unknown,
  allowed: (path: string) => boolean,
): { value: string[]; changed: boolean } | null {
  if (!Array.isArray(rows) || !rows.every(item => typeof item === 'string')) return null;
  const original = rows as string[];
  const filtered = original.filter(path => allowed(path));
  return { value: filtered, changed: filtered.length !== original.length };
}

// 仅处理可安全识别的结构（string[] / {result: string[]} / {files: string[]} / {result: {files: string[]}}）。
function filterListResultValue(
  result: unknown,
  allowed: (path: string) => boolean,
): { value: unknown; changed: boolean } {
  const top = filterStringRows(result, allowed);
  if (top) return { value: top.value, changed: top.changed };
  if (isRecord(result)) {
    if ('result' in result) {
      const nested = filterStringRows(result.result, allowed);
      if (nested) return { value: { ...result, result: nested.value }, changed: nested.changed };
      if (isRecord(result.result) && 'files' in result.result) {
        const nestedFiles = filterStringRows(result.result.files, allowed);
        if (nestedFiles) {
          return {
            value: { ...result, result: { ...result.result, files: nestedFiles.value } },
            changed: nestedFiles.changed,
          };
        }
      }
    }
    if ('files' in result) {
      const files = filterStringRows(result.files, allowed);
      if (files) return { value: { ...result, files: files.value }, changed: files.changed };
    }
  }
  return { value: result, changed: false };
}

function symbolPatternInScope(
  pattern: string,
  decision: SourceRouteDecision,
  allowed: (path: string) => boolean,
): boolean {
  const normalized = normalizePath(pattern.trim());
  if (!normalized) return false;
  if (!/[*?[\]{}]/.test(normalized)) return allowed(normalized);
  // glob 按前缀基路径判断，避免把通配符当字面路径。
  const base = normalized.split(/[*?[\]{}]/)[0]!.replace(/\/+$/, '');
  if (!base) return false;
  if (decision.scopeKind === 'module') {
    const allowedFiles = decision.allowedFiles ?? [];
    if (allowedFiles.length) {
      return allowedFiles.some(file => {
        const normalizedFile = normalizePath(file);
        return normalizedFile === base || pathInScope(normalizedFile, base) || pathInScope(base, normalizedFile);
      });
    }
  }
  if (decision.componentPath && (base === normalizePath(decision.componentPath)
    || pathInScope(base, decision.componentPath))) return true;
  if (decision.scopePath && (base === normalizePath(decision.scopePath)
    || pathInScope(base, decision.scopePath))) return true;
  return (decision.allowedFiles ?? []).some(file => pathInScope(normalizePath(file), base));
}

function pathAllowedByDecision(decision: SourceRouteDecision | null, path: string): boolean {
  if (!decision || !decision.hit) return false;
  const moduleScope = decision.scopeKind === 'module';
  if (!decision.componentPath && !moduleScope) return false;
  const normalized = normalizePath(path);
  if (!normalized) return false;
  const allowed = decision.allowedFiles ?? [];
  if (moduleScope) {
    // 模块范围以 allowedFiles 为准：公共目录 scopePath 不能把同目录的无关组件放进来。
    if (allowed.length) return allowed.some(file => normalizePath(file) === normalized);
    if (decision.scopePath && pathInScope(normalized, decision.scopePath)) return true;
    return decision.componentPath ? pathInScope(normalized, decision.componentPath) : false;
  }
  if (allowed.length) {
    if (allowed.some(file => normalizePath(file) === normalized)) return true;
    if (decision.scopePath && pathInScope(normalized, decision.scopePath)) return true;
    return false;
  }
  // 没有 allowedFiles 时退回到 scope/component 前缀判定。
  if (decision.scopePath && pathInScope(normalized, decision.scopePath)) return true;
  return decision.componentPath ? pathInScope(normalized, decision.componentPath) : false;
}

function filterTraceRecord(
  value: unknown,
  scopePath: string,
  fallbackThreshold = true,
  allowedFiles: readonly string[] = [],
  strictAllowedFiles = false,
): { value: unknown; total: number; kept: number } {
  if (!isRecord(value)) return { value, total: 0, kept: 0 };
  let total = 0;
  let kept = 0;
  const allowed = allowedFiles.map(normalizePath);
  const rowAllowed = (path: string): boolean => {
    if (!strictAllowedFiles && pathInScope(path, scopePath)) return true;
    if (!allowed.length) return true;
    const normalized = normalizePath(path);
    return allowed.some(file => file === normalized);
  };
  const clone: Record<string, unknown> = { ...value };
  for (const key of ['locations', 'callees']) {
    const rows = value[key];
    if (!Array.isArray(rows)) continue;
    const filtered: unknown[] = [];
    for (const row of rows) {
      total += 1;
      if (!isRecord(row)) {
        filtered.push(row);
        kept += 1;
        continue;
      }
      const path = rowPath(row);
      if (!path || rowAllowed(path)) {
        filtered.push(row);
        kept += 1;
      }
    }
    clone[key] = filtered;
  }
  for (const key of ['navigation', 'result', 'import_navigation', 'receiver_navigation', 'method_navigation', 'caller_page', 'callee_page', 'method_page']) {
    if (!(key in value)) continue;
    const child = filterTraceRecord(value[key], scopePath, fallbackThreshold, allowed, strictAllowedFiles);
    total += child.total;
    kept += child.kept;
    clone[key] = child.value;
  }
  void fallbackThreshold;
  return { value: clone, total, kept };
}

export class SourceRouteTracker {
  private enabled = false;
  private decision: SourceRouteDecision | null = null;
  private hiddenCalls = 0;
  private hiddenDurationMs = 0;
  private searchCalls = 0;
  private narrowedSearches = 0;
  private searchResultsFilteredCalls = 0;
  private searchResultsFilteredRows = 0;
  private explicitScopePreservedCalls = 0;
  private traceCalls = 0;
  private traceNonempty = 0;
  private traceApplied = 0;
  private traceKeptRows = 0;
  private traceRemovedRows = 0;
  private readCalls = 0;
  private outOfScopeReads = 0;
  private listCalls = 0;
  private listFilteredCalls = 0;
  private listScopedCalls = 0;
  private symbolSearchCalls = 0;
  private outOfScopeSymbolSearches = 0;
  private symbolSearchScopedCalls = 0;
  private outlineCalls = 0;
  private outOfScopeOutlines = 0;
  private allowedFilesPassedCalls = 0;
  private readonly allowedFilesPassedByTool = new Map<string, number>();
  private readonly outOfScopeReadReasons = new Map<string, number>();
  private readonly traceFallbackReasons = new Set<string>();
  private readonly fallbackReasons = new Set<string>();

  constructor(enabled = false) {
    this.enabled = enabled;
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

  recordList(filtered: boolean, scoped = false): void {
    this.listCalls += 1;
    if (filtered) this.listFilteredCalls += 1;
    if (scoped) this.listScopedCalls += 1;
  }

  recordRead(outOfScope: boolean, reason = 'none'): void {
    this.readCalls += 1;
    if (outOfScope) {
      this.outOfScopeReads += 1;
      const key = reason || 'outside_allowed_files';
      this.outOfScopeReadReasons.set(key, (this.outOfScopeReadReasons.get(key) ?? 0) + 1);
    }
  }

  recordSymbolSearch(outOfScope: boolean, scoped = false): void {
    this.symbolSearchCalls += 1;
    if (outOfScope) this.outOfScopeSymbolSearches += 1;
    if (scoped) this.symbolSearchScopedCalls += 1;
  }

  recordOutline(outOfScope: boolean, reason = 'none'): void {
    this.outlineCalls += 1;
    if (outOfScope) {
      this.outOfScopeOutlines += 1;
      const key = reason || 'outside_allowed_files';
      this.outOfScopeReadReasons.set(key, (this.outOfScopeReadReasons.get(key) ?? 0) + 1);
    }
  }

  recordAllowedFilesPassed(tool: string): void {
    this.allowedFilesPassedCalls += 1;
    this.allowedFilesPassedByTool.set(tool, (this.allowedFilesPassedByTool.get(tool) ?? 0) + 1);
  }

  recordSearch(applied: boolean, fallbackReason = 'none'): void {
    this.searchCalls += 1;
    if (applied) this.narrowedSearches += 1;
    if (!applied && fallbackReason !== 'none') {
      this.fallbackReasons.add(fallbackReason);
      if (fallbackReason === 'explicit_scope_preserved') this.explicitScopePreservedCalls += 1;
    }
  }

  recordExplicitScopePreserved(): void {
    this.explicitScopePreservedCalls += 1;
    this.fallbackReasons.add('explicit_scope_preserved');
  }

  recordSearchResultsFiltered(removedRows: number): void {
    if (removedRows <= 0) return;
    this.searchResultsFilteredCalls += 1;
    this.searchResultsFilteredRows += removedRows;
  }

  recordTrace(originalRows: number, keptRows: number, fallbackReason: string): void {
    this.traceCalls += 1;
    const removedRows = Math.max(0, originalRows - keptRows);
    if (keptRows > 0) {
      this.traceNonempty += 1;
      this.traceKeptRows += keptRows;
    }
    if (removedRows > 0) {
      this.traceApplied += 1;
      this.traceRemovedRows += removedRows;
    }
    if (fallbackReason !== 'none') this.traceFallbackReasons.add(fallbackReason);
  }

  state(): SourceScopeRouteState {
    const decision = this.decision;
    const reason = decision?.reason && decision.reason !== 'none'
      ? decision.reason
      : this.fallbackReasons.size
        ? [...this.fallbackReasons].sort().join(',')
        : 'none';
    const applied = this.allowedFilesPassedCalls > 0 || this.narrowedSearches > 0
      || this.traceApplied > 0 || this.searchResultsFilteredCalls > 0 || this.listScopedCalls > 0
      || this.symbolSearchScopedCalls > 0;
    return {
      enabled: this.enabled,
      ontologyAvailable: decision?.ontologyAvailable ?? false,
      applicable: decision?.applicable ?? false,
      hit: decision?.hit ?? false,
      applied,
      scopeKind: decision?.scopeKind ?? '',
      scopePath: decision?.scopePath ?? '',
      componentPath: decision?.componentPath ?? '',
      componentName: decision?.componentName ?? '',
      componentDescription: decision?.componentDescription ?? '',
      moduleId: decision?.moduleId ?? '',
      moduleName: decision?.moduleName ?? '',
      moduleDescription: decision?.moduleDescription ?? '',
      pageRoute: decision?.pageRoute ?? '',
      pageFallbackReason: decision?.pageFallbackReason ?? 'none',
      routeConfidence: decision?.routeConfidence ?? 'low',
      manifestSource: decision?.manifestSource ?? 'none',
      candidateFiles: decision?.candidateFiles ?? 0,
      finalFiles: decision?.scopeFiles.length ?? 0,
      primaryFiles: decision?.primaryFiles?.length ?? 0,
      sharedFiles: decision?.sharedFiles?.length ?? 0,
      unknownDependencies: decision?.externalOrUnknown?.length ?? 0,
      dependencyHops: decision?.dependencyHops ?? 0,
      dependencyEdgeCounts: Object.entries(decision?.dependencyEdgeCounts ?? {})
        .map(([type, count]) => `${type}:${count}`).join(','),
      totalFiles: decision?.totalFiles ?? 0,
      reductionRatio: decision?.reductionRatio ?? 0,
      fallbackReason: reason,
      hiddenCalls: this.hiddenCalls,
      hiddenDurationMs: this.hiddenDurationMs,
      dependencyFiles: decision?.dependencyFiles.length ?? 0,
      searchCalls: this.searchCalls,
      narrowedSearches: this.narrowedSearches,
      searchResultsFilteredCalls: this.searchResultsFilteredCalls,
      searchResultsFilteredRows: this.searchResultsFilteredRows,
      allowedFilesPassedCalls: this.allowedFilesPassedCalls,
      allowedFilesPassedByTool: [...this.allowedFilesPassedByTool.entries()]
        .map(([tool, count]) => `${tool}:${count}`).join(','),
      explicitScopePreservedCalls: this.explicitScopePreservedCalls,
      traceCalls: this.traceCalls,
      traceNonempty: this.traceNonempty,
      traceKeptRows: this.traceKeptRows,
      traceRemovedRows: this.traceRemovedRows,
      traceFallbackReasons: [...this.traceFallbackReasons],
      readCalls: this.readCalls,
      outOfScopeReads: this.outOfScopeReads,
      outOfScopeReadReasons: [...this.outOfScopeReadReasons.entries()]
        .map(([key, count]) => `${key}:${count}`).join(','),
      listCalls: this.listCalls,
      listFilteredCalls: this.listFilteredCalls,
      listScopedCalls: this.listScopedCalls,
      symbolSearchCalls: this.symbolSearchCalls,
      outOfScopeSymbolSearches: this.outOfScopeSymbolSearches,
      symbolSearchScopedCalls: this.symbolSearchScopedCalls,
      outlineCalls: this.outlineCalls,
      outOfScopeOutlines: this.outOfScopeOutlines,
    };
  }
}

export class SourceScopeRouteRuntime {
  private decisionPromise: Promise<SourceRouteDecision> | null = null;
  private decision: SourceRouteDecision | null = null;

  constructor(private readonly options: {
    question: string;
    enabled: boolean;
    rawTools?: Record<string, ExecutableTool>;
    tracker: SourceRouteTracker;
    routeTable?: readonly SourceRouteTableComponent[];
    routeModules?: readonly SourceRouteModuleHint[];
    signal?: AbortSignal;
  }) {}

  isEnabled(): boolean {
    return this.options.enabled;
  }

  /** 公开预热路由：Agent 可在模型开始前调用，确保 decision 已缓存。 */
  async prepare(): Promise<SourceRouteDecision> {
    return this.ensureDecision();
  }

  /** 供 AST 候选/提示使用的路由上下文；未准备或未命中时返回 null。 */
  navigationContext(): {
    componentName: string;
    moduleId?: string;
    moduleName?: string;
    pageName?: string;
    pageRoute?: string;
    pageSource?: string | null;
    routeConfidence?: string;
    manifestSource?: string;
    fallbackReason?: string;
    allowedFiles: string[];
    dependencyFiles: string[];
    sharedFiles?: string[];
    primaryFiles?: string[];
    routeScope?: SourceRouteDecision;
  } | null {
    const decision = this.decision;
    if (!decision || !decision.hit) return null;
    const moduleScope = decision.scopeKind === 'module';
    if (!decision.componentPath && !moduleScope) return null;
    return {
      componentName: decision.componentName ?? '',
      ...(moduleScope && decision.moduleId ? { moduleId: decision.moduleId } : {}),
      ...(moduleScope && decision.moduleName ? { moduleName: decision.moduleName } : {}),
      ...(decision.pageName ? { pageName: decision.pageName } : {}),
      ...(decision.pageRoute ? { pageRoute: decision.pageRoute } : {}),
      pageSource: decision.scopeKind === 'page' ? decision.scopePath : null,
      routeConfidence: decision.routeConfidence,
      manifestSource: decision.manifestSource,
      fallbackReason: decision.reason,
      allowedFiles: [...decision.allowedFiles],
      dependencyFiles: [...decision.dependencyFiles],
      sharedFiles: [...decision.sharedFiles],
      primaryFiles: [...decision.primaryFiles],
      routeScope: decision,
    };
  }

  /** 当前决策本身（未准备时为 null），用于工具返回结构化范围信息。 */
  currentDecision(): SourceRouteDecision | null {
    return this.decision;
  }

  /** 路由是否在静态范围上确实缩小了文件集合；仅命中不视为应用。 */
  decisionReducesScope(decision: SourceRouteDecision | null = this.decision): boolean {
    if (!decision || !decision.hit) return false;
    const allowed = decision.allowedFiles ?? [];
    if (!allowed.length) return false;
    return allowed.length < decision.totalFiles;
  }

  /** 路径是否落在当前路由的允许文件/页面范围内（未命中返回 false）。 */
  isAllowedPath(path: string): boolean {
    return pathAllowedByDecision(this.decision, path);
  }

  recordList(filtered: boolean, scoped = false): void {
    this.options.tracker.recordList(filtered, scoped);
  }

  recordAllowedFilesPassed(tool: string): void {
    this.options.tracker.recordAllowedFilesPassed(tool);
  }

  recordExplicitScopePreserved(): void {
    this.options.tracker.recordExplicitScopePreserved();
  }

  recordSearchResultsFiltered(removedRows: number): void {
    this.options.tracker.recordSearchResultsFiltered(removedRows);
  }

  recordRead(outOfScope: boolean, reason = 'none'): void {
    this.options.tracker.recordRead(outOfScope, reason);
  }

  recordSymbolSearch(outOfScope: boolean, scoped = false): void {
    this.options.tracker.recordSymbolSearch(outOfScope, scoped);
  }

  recordOutline(outOfScope: boolean, reason = 'none'): void {
    this.options.tracker.recordOutline(outOfScope, reason);
  }

  private async expandDependencies(
    decision: SourceRouteDecision,
    files: readonly string[],
  ): Promise<SourceRouteDecision> {
    const scopeFiles = decision.scopeFiles.map(normalizePath);
    const moduleScope = decision.scopeKind === 'module';
    const basePatched: SourceRouteDecision = {
      ...decision,
      ontologyAvailable: true,
      primaryFiles: scopeFiles.slice(),
      scopeFiles,
    };
    if (!decision.hit || (!decision.componentPath && !moduleScope) || !scopeFiles.length) {
      return { ...basePatched, dependencyFiles: [], sharedFiles: [], allowedFiles: scopeFiles };
    }
    const normalizedFiles = [...new Set(files.map(normalizePath).filter(Boolean))].sort();
    // 模块范围可能跨多个组件：按 scopeFiles 的组件根分别限定依赖展开，避免越界。
    const componentRoots = moduleScope
      ? [...new Set(scopeFiles.map(componentRoot).filter((root): root is string => Boolean(root)))]
      : [decision.componentPath!];
    if (!componentRoots.length) {
      return { ...basePatched, dependencyFiles: [], sharedFiles: [], allowedFiles: scopeFiles };
    }
    const componentFiles = normalizedFiles.filter(file =>
      componentRoots.some(root => pathInScope(file, root)));
    const scopeSet = new Set(scopeFiles);
    const componentCovered = !componentFiles.length || componentFiles.every(file => scopeSet.has(file));
    const readTool = this.options.rawTools?.read_project_file;
    // 组件范围本身已覆盖全部同组件文件，或其他工具未绑定：没有可新增依赖。
    if (componentCovered || !readTool?.execute) {
      return { ...basePatched, dependencyFiles: [], sharedFiles: [], allowedFiles: scopeFiles };
    }
    const index = buildComponentFileIndex(componentFiles);
    const allowed = new Set(scopeFiles);
    const dependencies: string[] = [];
    const edges: SourceRouteDependencyEdge[] = [];
    const externalOrUnknown: SourceRouteUnknownDependency[] = [];
    const unknownSeen = new Set<string>();
    let dependencyHops = 0;
    let frontier = [...scopeFiles];
    for (let hop = 0; hop < MAX_DEPENDENCY_HOPS && frontier.length
      && dependencies.length < MAX_DEPENDENCY_FILES; hop += 1) {
      const nextFrontier: string[] = [];
      for (const file of frontier.slice(0, MAX_DEPENDENCY_READS_PER_HOP)) {
        if (dependencies.length >= MAX_DEPENDENCY_FILES) break;
        const started = Date.now();
        const raw = await callHidden(readTool, {
          relative_path: file,
          start_line: 1,
          end_line: 400,
          max_chars: 12_000,
        }, this.options.signal);
        this.options.tracker.recordHiddenCall(Date.now() - started);
        const content = extractReadContent(raw);
        if (!content) continue;
        const expansion = dependencyCandidatesFromContent(file, content, index);
        for (const unknownEntry of expansion.unknown) {
          const key = `${file}|${unknownEntry.kind}|${unknownEntry.spec}`;
          if (unknownSeen.has(key) || externalOrUnknown.length >= 120) continue;
          unknownSeen.add(key);
          externalOrUnknown.push({ from: file, ...unknownEntry });
        }
        for (const candidate of expansion.targets) {
          if (candidate.path !== file && !componentFiles.includes(candidate.path)) {
            const key = `${file}|out_of_scope|${candidate.path}`;
            if (!unknownSeen.has(key) && externalOrUnknown.length < 120) {
              unknownSeen.add(key);
              externalOrUnknown.push({
                from: file,
                spec: candidate.path,
                kind: 'out_of_scope',
                reason: 'dependency_outside_component',
              });
            }
            continue;
          }
          edges.push({
            from: file,
            to: candidate.path,
            hop: hop + 1,
            type: candidate.type,
            source: candidate.source,
          });
          if (allowed.has(candidate.path)) continue;
          allowed.add(candidate.path);
          dependencies.push(candidate.path);
          nextFrontier.push(candidate.path);
          dependencyHops = Math.max(dependencyHops, hop + 1);
          if (dependencies.length >= MAX_DEPENDENCY_FILES) break;
        }
      }
      frontier = nextFrontier;
    }
    const dependencyFiles = [...dependencies].sort();
    const edgeCounts: Record<string, number> = {};
    for (const edge of edges) edgeCounts[edge.type] = (edgeCounts[edge.type] ?? 0) + 1;
    const sharedFiles = classifySharedFiles(dependencyFiles, edges);
    // 页面主文件被单文件 glob 命中时，依赖展开后改用目录级 glob；精确范围由 allowedFiles 约束。
    const fileGlob = decision.fileGlob && decision.dependencyFiles.length === 0 && dependencyFiles.length > 0
      ? `${dirnameOf(decision.scopePath ?? decision.componentPath!)}/**/*`
      : decision.fileGlob;
    return {
      ...basePatched,
      fileGlob,
      dependencyFiles,
      sharedFiles,
      externalOrUnknown,
      dependencyEdges: edges,
      dependencyHops,
      dependencyEdgeCounts: edgeCounts,
      allowedFiles: [...scopeFiles, ...dependencyFiles],
    };
  }

  private async ensureDecision(): Promise<SourceRouteDecision> {
    if (!this.options.enabled) {
      return {
        ontologyAvailable: false,
        applicable: false, hit: false, applied: false, scopeKind: null, scopePath: null,
        componentPath: null, componentName: null, componentDescription: '',
        moduleId: null, moduleName: null, moduleDescription: '',
        pageName: null, pageRoute: null, pageFallbackReason: 'route_disabled',
        fileGlob: null, seedFiles: [], scopeFiles: [], primaryFiles: [], dependencyFiles: [],
        sharedFiles: [], externalOrUnknown: [], dependencyEdges: [], dependencyHops: 0,
        dependencyEdgeCounts: {}, allowedFiles: [], routeConfidence: 'low', manifestSource: 'none',
        totalFiles: 0, candidateFiles: 0, reductionRatio: 0, reason: 'route_disabled',
      };
    }
    if (this.decision) return this.decision;
    if (this.decisionPromise) return this.decisionPromise;
    this.decisionPromise = (async () => {
      const listTool = this.options.rawTools?.list_project_files;
      if (!listTool?.execute) {
        const unavailable: SourceRouteDecision = {
          ontologyAvailable: false,
          applicable: true, hit: false, applied: false, scopeKind: null, scopePath: null,
          componentPath: null, componentName: null, componentDescription: '',
          moduleId: null, moduleName: null, moduleDescription: '',
          pageName: null, pageRoute: null, pageFallbackReason: 'none',
          fileGlob: null, seedFiles: [], scopeFiles: [], primaryFiles: [], dependencyFiles: [],
          sharedFiles: [], externalOrUnknown: [], dependencyEdges: [], dependencyHops: 0,
          dependencyEdgeCounts: {}, allowedFiles: [], routeConfidence: 'low', manifestSource: 'none',
          totalFiles: 0, candidateFiles: 0, reductionRatio: 0, reason: 'list_files_unavailable',
        };
        this.options.tracker.setDecision(unavailable);
        this.decision = unavailable;
        return unavailable;
      }
      const started = Date.now();
      const raw = await callHidden(listTool, { pattern: '**/*', limit: 500 }, this.options.signal);
      this.options.tracker.recordHiddenCall(Date.now() - started);
      const files = extractStringArray(raw);
      if (!files) {
        const unavailable: SourceRouteDecision = {
          ontologyAvailable: false,
          applicable: true, hit: false, applied: false, scopeKind: null, scopePath: null,
          componentPath: null, componentName: null, componentDescription: '',
          moduleId: null, moduleName: null, moduleDescription: '',
          pageName: null, pageRoute: null, pageFallbackReason: 'none',
          fileGlob: null, seedFiles: [], scopeFiles: [], primaryFiles: [], dependencyFiles: [],
          sharedFiles: [], externalOrUnknown: [], dependencyEdges: [], dependencyHops: 0,
          dependencyEdgeCounts: {}, allowedFiles: [], routeConfidence: 'low', manifestSource: 'none',
          totalFiles: 0, candidateFiles: 0, reductionRatio: 0, reason: 'list_files_unavailable',
        };
        this.options.tracker.setDecision(unavailable);
        this.decision = unavailable;
        return unavailable;
      }
      const baseDecision = buildSourceScopeRoute(
        this.options.question,
        files,
        this.options.routeTable,
        this.options.routeModules,
      );
      const decision = await this.expandDependencies(baseDecision, files);
      this.options.tracker.setDecision(decision);
      this.decision = decision;
      return decision;
    })();
    return this.decisionPromise;
  }

  /** 在 route 启用且确实缩小范围时，把通用 file_glob 换成范围 glob，并下传 allowed_files 后端约束。 */
  async routeSearchArgs(args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!this.options.enabled) return args;
    const decision = await this.ensureDecision();
    const requested = typeof args.file_glob === 'string' ? args.file_glob.trim() : '';
    const broad = !requested || requested === '**/*' || requested === '*' || requested.toLowerCase() === 'null';
    if (!this.decisionReducesScope(decision)) {
      this.options.tracker.recordSearch(false);
      return args;
    }
    if (!broad) {
      this.options.tracker.recordSearch(false, 'explicit_scope_preserved');
      return args;
    }
    this.options.tracker.recordSearch(true);
    this.options.tracker.recordAllowedFilesPassed('search_project_text');
    return {
      ...args,
      file_glob: decision.fileGlob ?? '**/*',
      allowed_files: [...decision.allowedFiles],
    };
  }

  /** route_ast 中把调用关系返回行限制在路由范围内；空结果保留原始回退。 */
  async filterTraceResult(result: unknown): Promise<unknown> {
    if (!this.options.enabled) return result;
    const decision = await this.ensureDecision();
    if (!this.decisionReducesScope(decision) || !decision.scopePath) {
      this.options.tracker.recordTrace(0, 0, 'route_not_applied');
      return attachSourceScope(result, decision, { trace_filtered: false });
    }
    const filtered = filterTraceRecord(
      result,
      decision.scopePath,
      true,
      decision.allowedFiles ?? [],
      decision.scopeKind === 'module',
    );
    if (filtered.total > 0 && filtered.kept === 0) {
      this.options.tracker.recordTrace(filtered.total, 0, 'route_empty');
      return attachSourceScope(result, decision, {
        trace_filtered: false,
        trace_rows_total: filtered.total,
        trace_rows_kept: filtered.kept,
      });
    }
    if (filtered.total > 0 && filtered.kept === filtered.total) {
      this.options.tracker.recordTrace(filtered.total, filtered.kept, 'no_rows_removed');
      return attachSourceScope(result, decision, {
        trace_filtered: false,
        trace_rows_total: filtered.total,
        trace_rows_kept: filtered.kept,
      });
    }
    this.options.tracker.recordTrace(
      filtered.total,
      filtered.kept,
      filtered.total === 0 ? 'no_trace_rows' : 'none',
    );
    return attachSourceScope(filtered.value, decision, {
      trace_filtered: filtered.total > 0 && filtered.kept !== filtered.total,
      trace_rows_total: filtered.total,
      trace_rows_kept: filtered.kept,
    });
  }
}

function capFiles(files: readonly string[], limit = 20): string[] {
  return files.slice(0, limit);
}

/** 统一范围元数据：每个工具返回都带同一 ontology route context 的结构化摘要。 */
function attachSourceScope(
  result: unknown,
  decision: SourceRouteDecision | null,
  extra: Record<string, unknown> = {},
): unknown {
  if (!decision || !decision.hit) return result;
  const info = {
    ontology_available: decision.ontologyAvailable,
    scope_kind: decision.scopeKind,
    scope_path: decision.scopePath,
    scope_files: capFiles(decision.allowedFiles),
    scope_file_count: decision.allowedFiles.length,
    scope_files_truncated: decision.allowedFiles.length > 20,
    primary_files: capFiles(decision.primaryFiles),
    dependency_files: capFiles(decision.dependencyFiles),
    dependency_file_count: decision.dependencyFiles.length,
    shared_files: capFiles(decision.sharedFiles),
    shared_file_count: decision.sharedFiles.length,
    external_or_unknown_count: decision.externalOrUnknown.length,
    dependency_hops: decision.dependencyHops,
    dependency_edge_counts: decision.dependencyEdgeCounts,
    route_confidence: decision.routeConfidence,
    manifest_source: decision.manifestSource,
    fallback_reason: decision.reason,
    ...extra,
  };
  if (isRecord(result)) return { ...result, source_scope: info };
  if (Array.isArray(result)) return { files: result, source_scope: info };
  return { result, source_scope: info };
}

/** 搜索返回防御性后置过滤：后端已按 allowed_files 收窄时通常移除 0 行。 */
function filterSearchResultValue(
  value: unknown,
  allowed: (path: string) => boolean,
  depth = 0,
): { value: unknown; removed: number } {
  if (depth > 5 || !isRecord(value)) return { value, removed: 0 };
  let removed = 0;
  const clone: Record<string, unknown> = { ...value };
  for (const key of ['matches', 'hits']) {
    const rows = value[key];
    if (!Array.isArray(rows)) continue;
    const kept: unknown[] = [];
    for (const row of rows) {
      if (!isRecord(row)) {
        kept.push(row);
        continue;
      }
      const path = rowPath(row);
      if (!path || allowed(path)) kept.push(row);
      else removed += 1;
    }
    if (removed > 0) clone[key] = kept;
  }
  for (const key of ['result', 'data']) {
    if (!(key in value)) continue;
    const child = filterSearchResultValue(value[key], allowed, depth + 1);
    if (child.removed > 0) {
      clone[key] = child.value;
      removed += child.removed;
    }
  }
  if (removed > 0 && Array.isArray(value.evidence_refs)) {
    clone.evidence_refs = value.evidence_refs.filter(ref => {
      if (!isRecord(ref) || typeof ref.location !== 'string') return true;
      return allowed(ref.location.replace(/:\d+(?:-\d+)?$/, ''));
    });
  }
  return { value: clone, removed };
}

/** 符号搜索返回防御性后置过滤，仅处理行对象/带 file 列的行数组。 */
function filterSymbolResultValue(
  value: unknown,
  allowed: (path: string) => boolean,
  depth = 0,
): { value: unknown; removed: number } {
  if (depth > 5 || !isRecord(value)) return { value, removed: 0 };
  let removed = 0;
  const clone: Record<string, unknown> = { ...value };
  const cols = Array.isArray(value.cols) ? value.cols : null;
  const fileCol = cols ? cols.findIndex(col => col === 'file' || col === 'path' || col === 'relative_path') : -1;
  for (const key of ['rows', 'matches', 'symbols', 'results']) {
    const rows = value[key];
    if (!Array.isArray(rows)) continue;
    const kept: unknown[] = [];
    for (const row of rows) {
      let path = '';
      if (isRecord(row)) path = rowPath(row) ?? '';
      else if (Array.isArray(row) && fileCol >= 0 && typeof row[fileCol] === 'string') path = row[fileCol] as string;
      if (!path) {
        kept.push(row);
        continue;
      }
      if (allowed(path)) kept.push(row);
      else removed += 1;
    }
    if (removed > 0) clone[key] = kept;
  }
  for (const key of ['result', 'navigation', 'data']) {
    if (!(key in value)) continue;
    const child = filterSymbolResultValue(value[key], allowed, depth + 1);
    if (child.removed > 0) {
      clone[key] = child.value;
      removed += child.removed;
    }
  }
  return { value: clone, removed };
}

export function wrapSearchToolWithRoute<T extends ExecutableTool>(
  original: T,
  runtime: SourceScopeRouteRuntime,
): T {
  if (!original.execute) return original;
  return {
    ...original,
    execute: async (args: Record<string, unknown>, context: unknown) => {
      if (!runtime.isEnabled()) return original.execute!(args, context);
      const routed = await runtime.routeSearchArgs(args);
      const result = await original.execute!(routed, context);
      const decision = runtime.currentDecision();
      let output = result;
      if (routed.allowed_files && runtime.decisionReducesScope(decision)) {
        const filtered = filterSearchResultValue(result, path => runtime.isAllowedPath(path));
        if (filtered.removed > 0) {
          runtime.recordSearchResultsFiltered(filtered.removed);
          output = filtered.value;
        }
      }
      return attachSourceScope(output, decision, {
        scope_applied_to_tool: Boolean(routed.allowed_files),
        explicit_scope_preserved: !routed.allowed_files && typeof args.file_glob === 'string'
          && !['', '*', '**/*', 'null'].includes(args.file_glob.trim().toLowerCase()),
      });
    },
  };
}

export function wrapTraceToolWithRoute<T extends ExecutableTool>(
  original: T,
  runtime: SourceScopeRouteRuntime,
): T {
  if (!original.execute) return original;
  return {
    ...original,
    execute: async (args: Record<string, unknown>, context: unknown) => {
      const result = await original.execute!(args, context);
      return runtime.filterTraceResult(result);
    },
  };
}

/** list_project_files：宽泛 pattern 收窄到组件范围并下传 allowed_files，显式范围保留。 */
export function wrapListToolWithRoute<T extends ExecutableTool>(
  original: T,
  runtime: SourceScopeRouteRuntime,
): T {
  if (!original.execute) return original;
  return {
    ...original,
    execute: async (args: Record<string, unknown>, context: unknown) => {
      if (!runtime.isEnabled()) return original.execute!(args, context);
      const decision = await runtime.prepare();
      const requested = typeof args.pattern === 'string' ? args.pattern.trim() : '';
      const broad = !requested || requested === '*' || requested === '**/*' || requested.toLowerCase() === 'null';
      const reduces = runtime.decisionReducesScope(decision);
      let routed = args;
      let narrowed = false;
      let scoped = false;
      if (broad && reduces) {
        routed = { ...args, allowed_files: [...decision.allowedFiles] };
        if (decision.componentPath) {
          routed = { ...routed, pattern: `${decision.componentPath}/**/*` };
          narrowed = true;
        }
        scoped = true;
        runtime.recordAllowedFilesPassed('list_project_files');
      } else if (!broad) {
        runtime.recordExplicitScopePreserved();
      }
      const result = await original.execute!(routed, context);
      let output = result;
      let changed = false;
      if (scoped) {
        const filtered = filterListResultValue(result, path => runtime.isAllowedPath(path));
        output = filtered.value;
        changed = filtered.changed;
      }
      runtime.recordList(narrowed || changed, scoped);
      return attachSourceScope(output, decision, {
        scope_applied_to_tool: scoped,
        explicit_scope_preserved: !broad,
      });
    },
  };
}

/** read_project_file：范围外读取放行，但记录 out_of_scope_read 与原因。 */
export function wrapReadToolWithRoute<T extends ExecutableTool>(
  original: T,
  runtime: SourceScopeRouteRuntime,
): T {
  if (!original.execute) return original;
  return {
    ...original,
    execute: async (args: Record<string, unknown>, context: unknown) => {
      if (!runtime.isEnabled()) return original.execute!(args, context);
      const decision = await runtime.prepare();
      const path = readTargetPath(args);
      const active = Boolean(decision.hit && (decision.componentPath || decision.scopeKind === 'module'));
      const scoped = Boolean(active && path);
      const outOfScope = scoped && !runtime.isAllowedPath(path);
      const reason = outOfScope ? 'outside_allowed_files' : active && !path ? 'missing_path' : 'none';
      runtime.recordRead(outOfScope, reason);
      const result = await original.execute!(args, context);
      return attachSourceScope(result, decision, {
        scope_applied_to_tool: false,
        out_of_scope_read: outOfScope,
        out_of_scope_reason: reason,
      });
    },
  };
}

/** search_code_symbols：无显式 file_pattern 时注入 allowed_files 范围；显式范围保留并观测越界。 */
export function wrapSymbolSearchToolWithRoute<T extends ExecutableTool>(
  original: T,
  runtime: SourceScopeRouteRuntime,
): T {
  if (!original.execute) return original;
  return {
    ...original,
    execute: async (args: Record<string, unknown>, context: unknown) => {
      if (!runtime.isEnabled()) return original.execute!(args, context);
      const decision = await runtime.prepare();
      const active = Boolean(decision.hit && (decision.componentPath || decision.scopeKind === 'module'));
      const explicit = typeof args.file_pattern === 'string' ? args.file_pattern.trim() : '';
      const explicitlyNarrow = explicit && explicit !== '**/*' && explicit !== '*' && explicit.toLowerCase() !== 'null';
      let routed = args;
      let outOfScope = false;
      let scoped = false;
      if (explicitlyNarrow) {
        runtime.recordExplicitScopePreserved();
        if (active && !symbolPatternInScope(explicit, decision, path => runtime.isAllowedPath(path))) {
          outOfScope = true;
        }
      } else if (active && runtime.decisionReducesScope(decision)) {
        routed = { ...args, allowed_files: [...decision.allowedFiles] };
        const narrowed = decision.scopeKind === 'module'
          ? decision.fileGlob
          : `${decision.componentPath}/**/*`;
        if (narrowed) routed = { ...routed, file_pattern: narrowed };
        scoped = true;
        runtime.recordAllowedFilesPassed('search_code_symbols');
      }
      const result = await original.execute!(routed, context);
      let output = result;
      if (scoped) {
        const filtered = filterSymbolResultValue(result, path => runtime.isAllowedPath(path));
        if (filtered.removed > 0) output = filtered.value;
      }
      runtime.recordSymbolSearch(outOfScope, scoped);
      return attachSourceScope(output, decision, {
        scope_applied_to_tool: scoped,
        explicit_scope_preserved: Boolean(explicitlyNarrow),
        out_of_scope_symbol_search: outOfScope,
      });
    },
  };
}

/** get_code_outline：范围外大纲放行并记录原因，返回结构化范围元数据。 */
export function wrapOutlineToolWithRoute<T extends ExecutableTool>(
  original: T,
  runtime: SourceScopeRouteRuntime,
): T {
  if (!original.execute) return original;
  return {
    ...original,
    execute: async (args: Record<string, unknown>, context: unknown) => {
      if (!runtime.isEnabled()) return original.execute!(args, context);
      const decision = await runtime.prepare();
      const path = readTargetPath(args);
      const active = Boolean(decision.hit && (decision.componentPath || decision.scopeKind === 'module'));
      const scoped = Boolean(active && path);
      const outOfScope = scoped && !runtime.isAllowedPath(path);
      const reason = outOfScope ? 'outside_allowed_files' : active && !path ? 'missing_path' : 'none';
      runtime.recordOutline(outOfScope, reason);
      const result = await original.execute!(args, context);
      return attachSourceScope(result, decision, {
        scope_applied_to_tool: false,
        out_of_scope_read: outOfScope,
        out_of_scope_reason: reason,
      });
    },
  };
}
