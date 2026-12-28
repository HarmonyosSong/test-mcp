import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SourceRouteModuleHint } from "../source-scope-router.js";
import type { ToolTraceEntry } from "./types.js";
import type { TurnDeps } from "./deps.js";
import type { ToolLike } from "./capability.js";
import type { OntologyPlatformHandle, OntologySlotResolver } from "./ontology-slots.js";

const PLATFORM_LABELS: Record<string, string> = { harmony: "鸿蒙", android: "安卓", ios: "iOS" };
const CLIENT_PLATFORMS = new Set(["harmony", "android", "ios"]);

export function ontologyUnboundPlatformHint(platform: string): string {
  const label = PLATFORM_LABELS[platform] ?? platform;
  return `${label}（${platform}）端源码快照尚未绑定。跨端对照请先调用 prepare_source({ platform: "${platform}" }) 绑定该端对照快照（不顶掉事故端主绑定），绑定后用 target="${platform}"（读/搜工具）或 platform="${platform}"（Ontology 工具）查阅；未绑定前不要用其他端代码代替该端实现下结论。`;
}

function extPlatform(path: string | undefined): string | undefined {
  if (!path) return undefined;
  if (/\.(kt|java)$/i.test(path)) return "android";
  if (/\.(m|mm|swift)$/i.test(path)) return "ios";
  if (/\.ets$/i.test(path)) return "harmony";
  return undefined;
}

export const ONTOLOGY_GUIDE_PREFIX = "【模块 Ontology + AST 工作模式】";
const PLATFORM_ORDER = ["harmony", "android", "ios"];

export interface MenuSymbol {
  name: string;
  owner: string;
  kind: string;
  start_line: number;
  end_line: number;
  lines: number;
}

export interface RouteUrlItem {
  url: string;
  line: number;
}

export interface OntologyPage {
  platform: string;
  name: string;
  relativePath: string;
  /** 原始 YAML source 去行号后的路径（用于按最新全量文件索引重新解析 relativePath）。 */
  sourcePath?: string;
  anchorLine: number;
  role: string;
  route: string;
  summary: string;
  symbols?: MenuSymbol[];
  fields?: MenuSymbol[];
  routeUrls?: RouteUrlItem[];
  outlineDegraded?: boolean;
}

export interface PageRouteEdge {
  from_page: string;
  to_page: string;
  platform: string;
  via_url: string;
  line: number;
}

export interface OntologyModuleContext {
  moduleId: string;
  moduleName: string;
  pages: OntologyPage[];
  knownGaps: string[];
  perPlatform: Record<string, number>;
  /** AST URL 字面量与 Ontology route 自动匹配出的已验证页面跳转关系。 */
  pageLinks: PageRouteEdge[];
  astMenuReady: boolean;
}

interface FileMenu {
  symbols: MenuSymbol[];
  fields: MenuSymbol[];
  routeUrls: RouteUrlItem[];
  outlineDegraded: boolean;
}

export type CallSymbolMenuFn = (args: { relative_paths: string[] }) => Promise<unknown>;

/** 本轮共享的 AST 菜单缓存：ontology_map 和 ontology_read 复用，避免重复解析同一文件。 */
export class AstMenuCache {
  private readonly byPath = new Map<string, Promise<FileMenu>>();
  private readonly callMenu: CallSymbolMenuFn;

  constructor(callMenu: CallSymbolMenuFn) {
    this.callMenu = callMenu;
  }

  async get(relativePath: string): Promise<FileMenu> {
    let promise = this.byPath.get(relativePath);
    if (!promise) {
      promise = this.fetchBatch([relativePath]).then((map) =>
        map.get(relativePath) ?? { symbols: [], fields: [], routeUrls: [], outlineDegraded: true });
      this.byPath.set(relativePath, promise);
    }
    return promise;
  }

  async prefetch(paths: string[]): Promise<void> {
    const missing = [...new Set(paths)].filter((p) => !this.byPath.has(p));
    const batches: string[][] = [];
    for (let i = 0; i < missing.length; i += 50) batches.push(missing.slice(i, i + 50));
    await Promise.all(batches.map(async (batch) => {
      const result = await this.fetchBatch(batch);
      for (const path of batch) {
        this.byPath.set(path, Promise.resolve(result.get(path) ?? { symbols: [], fields: [], routeUrls: [], outlineDegraded: true }));
      }
    }));
  }

  private async fetchBatch(paths: string[]): Promise<Map<string, FileMenu>> {
    const out = new Map<string, FileMenu>();
    try {
      const raw = await this.callMenu({ relative_paths: paths });
      const list = findFilesArray(raw, 0) ?? [];
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const rel = typeof row.relative_path === "string" ? row.relative_path : "";
        if (!rel) continue;
        out.set(rel, {
          symbols: Array.isArray(row.symbols) ? row.symbols as MenuSymbol[] : [],
          fields: Array.isArray(row.fields) ? row.fields as MenuSymbol[] : [],
          routeUrls: Array.isArray(row.route_urls) ? row.route_urls as RouteUrlItem[] : [],
          outlineDegraded: row.outline_degraded === true,
        });
      }
    } catch {
      // 解析接口异常时返回降级空菜单，调用方按行号窗口回退。
    }
    return out;
  }
}

export function matchWorkspacePath(sourcePath: string, workspaceFiles: readonly string[]): string {
  const clean = sourcePath.replace(/^\.\//, "").replace(/^\/+/, "");
  if (!clean) return clean;
  if (workspaceFiles.includes(clean)) return clean;
  const suffixMatches = workspaceFiles.filter((file) =>
    file.endsWith("/" + clean) || clean.endsWith("/" + file));
  if (suffixMatches.length === 1) return suffixMatches[0]!;
  if (suffixMatches.length > 1) {
    return [...suffixMatches].sort((a, b) => a.length - b.length)[0]!;
  }
  return clean;
}

function normalizeRoute(value: string): string {
  return value.split("?")[0]!.split("#")[0]!.trim().toLowerCase().replace(/\/+$/, "");
}

/** 将 AST 从源码里提取的 URL 字面量与路由表 curated pages 的 route 配对，生成同端页面流转边。 */
export function computePageRouteLinks(pages: readonly OntologyPage[]): PageRouteEdge[] {
  const routeIndex = new Map<string, OntologyPage[]>();
  for (const p of pages) {
    if (!p.route) continue;
    const key = `${p.platform}::${normalizeRoute(p.route)}`;
    const list = routeIndex.get(key) ?? [];
    list.push(p);
    routeIndex.set(key, list);
  }
  const seen = new Set<string>();
  const edges: PageRouteEdge[] = [];
  for (const from of pages) {
    for (const u of from.routeUrls ?? []) {
      const key = `${from.platform}::${normalizeRoute(u.url)}`;
      for (const to of routeIndex.get(key) ?? []) {
        if (to.name === from.name) continue;
        const dedup = `${from.platform}:${from.name}->${to.name}:${u.url}`;
        if (seen.has(dedup)) continue;
        seen.add(dedup);
        edges.push({
          from_page: from.name, to_page: to.name, platform: from.platform,
          via_url: u.url, line: u.line,
        });
      }
    }
  }
  return edges.sort((a, b) => a.platform.localeCompare(b.platform) || a.from_page.localeCompare(b.from_page));
}

/** 构建模块 AST 菜单与流转图（在模型开始前预取一次，后续工具共享缓存）。 */
function findFilesArray(value: unknown, depth: number): unknown[] | null {
  if (depth > 6 || value === null || value === undefined) return null;
  if (typeof value === "string") {
    try { return findFilesArray(JSON.parse(value), depth + 1); } catch { return null; }
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (item && typeof item === "object" && "text" in item && typeof (item as { text?: unknown }).text === "string") {
        const found = findFilesArray((item as { text: string }).text, depth + 1);
        if (found) return found;
      }
    }
    return null;
  }
  if (typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (Array.isArray(rec.files)) return rec.files;
  for (const key of ["result", "structuredContent", "data", "content"]) {
    if (key in rec) {
      const found = findFilesArray(rec[key], depth + 1);
      if (found) return found;
    }
  }
  return null;
}

/** 从内部元数据工具返回里提取字符串数组（兼容 {files}, {result:{files}}, JSON 字符串与 MCP content 文本包装）。 */
export function extractStringListPayload(value: unknown, key = "files", depth = 0): string[] | null {
  if (depth > 6 || value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    return value.every((item) => typeof item === "string") ? value as string[] : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    try { return extractStringListPayload(JSON.parse(trimmed), key, depth + 1); } catch { return null; }
  }
  if (typeof value !== "object") return null;
  const rec = value as Record<string, unknown>;
  if (key in rec) {
    const direct = extractStringListPayload(rec[key], key, depth + 1);
    if (direct) return direct;
  }
  for (const nested of ["result", "structuredContent", "data", "content", "text"]) {
    if (nested in rec) {
      const found = extractStringListPayload(rec[nested], key, depth + 1);
      if (found) return found;
    }
  }
  return null;
}

export function platformForSourcePath(relativePath: string): string {
  if (/\.(kt|java)$/i.test(relativePath)) return "android";
  if (/\.(m|mm|swift)$/i.test(relativePath)) return "ios";
  return "harmony";
}

function fileStemOf(relativePath: string): string {
  return (relativePath.split("/").pop() ?? relativePath).replace(/\.[^.]+$/, "");
}

const CODE_FILE_RE = /\.(ets|kt|java|m|mm|swift|ts)$/i;
const NON_MENU_STEMS = new Set(["buildprofile", "hvigorfile", "index", "oh-package"]);

function isMenuCandidateFile(relativePath: string): boolean {
  if (!CODE_FILE_RE.test(relativePath) || /\.d\.ts$/i.test(relativePath)) return false;
  const stem = fileStemOf(relativePath).toLowerCase();
  if (NON_MENU_STEMS.has(stem)) return false;
  const parts = relativePath.split("/").map((p) => p.toLowerCase());
  return !parts.some((p) => p === "test" || p === "tests" || p === "oh_modules" || p === "node_modules");
}

export function matchWorkspacePathsByName(nameOrPath: string, workspaceFiles: readonly string[]): string[] {
  const q = nameOrPath.trim().replace(/^.*\//, "").replace(/\.(ets|kt|java|m|mm|swift|ts)$/i, "").toLowerCase();
  if (!q) return [];
  const candidates = workspaceFiles.filter(isMenuCandidateFile);
  const exactStem = candidates.filter((f) => fileStemOf(f).toLowerCase() === q).sort((a, b) => a.length - b.length);
  if (exactStem.length) return exactStem.slice(0, 2);
  const bySuffix = workspaceFiles.filter((f) => f.toLowerCase().endsWith(`/${nameOrPath.trim().toLowerCase()}`)).sort((a, b) => a.length - b.length);
  if (bySuffix.length) return bySuffix.slice(0, 2);
  const partial = candidates.filter((f) => fileStemOf(f).toLowerCase().includes(q)).sort((a, b) => a.length - b.length);
  return partial.slice(0, 2);
}

export async function enrichOntologyWithAstMenu(
  map: OntologyModuleContext,
  cache: AstMenuCache,
  workspaceFiles?: readonly string[],
): Promise<void> {
  if (workspaceFiles?.length) {
    for (const page of map.pages) {
      page.relativePath = matchWorkspacePath(page.sourcePath ?? page.relativePath, workspaceFiles);
    }
  }
  const paths = map.pages.map((p) => p.relativePath).filter(Boolean);
  await cache.prefetch(paths);
  await Promise.all(map.pages.map(async (page) => {
    const menu = await cache.get(page.relativePath);
    page.symbols = menu.symbols;
    page.fields = menu.fields;
    page.routeUrls = menu.routeUrls;
    page.outlineDegraded = menu.outlineDegraded;
  }));
  map.pageLinks = computePageRouteLinks(map.pages);
  map.astMenuReady = true;
}

/** 只按指定平台的快照索引与 AST 菜单富化该平台页面，绝不拿主端文件索引改写对照端路径。 */
export async function enrichOntologyPlatformPages(
  map: OntologyModuleContext,
  platform: string,
  cache: AstMenuCache,
  workspaceFiles?: readonly string[],
): Promise<void> {
  const pages = map.pages.filter((p) => p.platform === platform);
  if (!pages.length) return;
  if (workspaceFiles?.length) {
    for (const page of pages) {
      page.relativePath = matchWorkspacePath(page.sourcePath ?? page.relativePath, workspaceFiles);
    }
  }
  const paths = [...new Set(pages.map((p) => p.relativePath).filter(Boolean))];
  await cache.prefetch(paths);
  await Promise.all(pages.map(async (page) => {
    const menu = await cache.get(page.relativePath);
    page.symbols = menu.symbols;
    page.fields = menu.fields;
    page.routeUrls = menu.routeUrls;
    page.outlineDegraded = menu.outlineDegraded;
  }));
  map.pageLinks = computePageRouteLinks(map.pages);
}

export function buildOntologyModuleContext(
  hint: SourceRouteModuleHint,
  workspaceFiles: readonly string[] = [],
): OntologyModuleContext {
  const pages: OntologyPage[] = [];
  const perPlatform: Record<string, number> = {};
  const gapsBuckets: string[][] = [];

  const collect = (platform: string, list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const raw of list) {
      if (!raw || typeof raw !== "object") continue;
      const item = raw as Record<string, unknown>;
      const source = typeof item.source === "string" ? item.source.trim() : "";
      const name = typeof item.name === "string" && item.name.trim()
        ? item.name.trim() : (source.split(":")[0]?.split("/").pop() || "未命名页面");
      const lastColon = source.lastIndexOf(":");
      const rawPath = lastColon > 0 ? source.slice(0, lastColon) : source;
      const lineNum = lastColon > 0 ? Number(source.slice(lastColon + 1)) : NaN;
      const anchorLine = Number.isInteger(lineNum) && lineNum >= 1 ? lineNum : 1;
      if (!rawPath) continue;
      perPlatform[platform] = (perPlatform[platform] ?? 0) + 1;
      pages.push({
        platform,
        name,
        relativePath: matchWorkspacePath(rawPath, workspaceFiles),
        sourcePath: rawPath,
        anchorLine,
        role: typeof item.role === "string" && item.role.trim() ? item.role.trim() : "page",
        route: typeof item.route === "string" ? item.route : "",
        summary: typeof item.summary === "string" ? item.summary.trim().slice(0, 400) : "",
      });
    }
  };

  const platforms = hint.platforms ?? {};
  const ordered = [
    ...PLATFORM_ORDER.filter((key) => key in platforms),
    ...Object.keys(platforms).filter((key) => !PLATFORM_ORDER.includes(key)).sort(),
  ];
  for (const platform of ordered) {
    collect(platform, platforms[platform]?.pages);
    const gaps = platforms[platform]?.known_gaps;
    const bucket: string[] = [];
    if (Array.isArray(gaps)) {
      for (const gap of gaps) if (typeof gap === "string" && gap.trim()) bucket.push(`${platform}: ${gap.trim()}`);
    }
    if (bucket.length) gapsBuckets.push(bucket);
  }
  if (!ordered.length) collect("default", hint.pages);
  // 多端轮转取样（上限 12 条）：避免前两端的备注占满配额导致最后一端整条丢失。
  const knownGaps: string[] = [];
  for (let round = 0; knownGaps.length < 12; round += 1) {
    let added = false;
    for (const bucket of gapsBuckets) {
      if (bucket[round] && knownGaps.length < 12) {
        knownGaps.push(bucket[round]);
        added = true;
      }
    }
    if (!added) break;
  }
  return {
    moduleId: hint.id ?? hint.name,
    moduleName: hint.name,
    pages,
    knownGaps,
    perPlatform,
    pageLinks: [],
    astMenuReady: false,
  };
}

export interface PageReadEvidence {
  ev_id: string;
  start_line: number;
  end_line: number;
}

export function pageReadEvidence(
  deps: Pick<TurnDeps, "observedIds" | "registry">,
  page: OntologyPage,
): PageReadEvidence[] {
  const out: PageReadEvidence[] = [];
  const target = page.relativePath.replace(/^\.\//, "");
  for (const id of deps.observedIds) {
    const entry = deps.registry.get(id);
    if (!entry || entry.source !== "mcp:read_project_file" || !entry.location) continue;
    const locMatch = entry.location.match(/^(.*):(\d+)$/);
    if (!locMatch) continue;
    const readPath = locMatch[1]!.replace(/^\.\//, "");
    if (!(readPath === target || readPath.endsWith("/" + target) || target.endsWith("/" + readPath))) continue;
    const start = Number(locMatch[2]);
    const delivered = entry.observation_context?.delivered_end_line;
    out.push({
      ev_id: entry.id, start_line: start,
      end_line: typeof delivered === "number" && delivered >= start ? delivered : start,
    });
  }
  return out.sort((a, b) => a.start_line - b.start_line);
}

export function formatOntologyGuide(ctx: OntologyModuleContext): string {
  const counts = Object.entries(ctx.perPlatform).map(([p, n]) => `${p} ${n}`).join("，");
  return `${ONTOLOGY_GUIDE_PREFIX}已命中模块「${ctx.moduleName}」（${ctx.moduleId}），curated 页面 ${ctx.pages.length} 个（${counts}）。
源码取证主路径（固定顺序）：
1. 先调 ontology_map() 获取本模块各页一句话职责、AST 核心方法菜单（精确起止行）与 AST 核实过的页面跳转图；按关键词找方法所在页可传 ontology_map 的 query 参数。
2. 再用 ontology_read 按精确方法名读源码：items: [{ page: "页面名", symbols: ["方法名"] }]（或 relative_path + symbols），一次可传多页多方法；也可传 pages 快速读取整页核心方法。返回的每个方法都附精确行区间与读页证据句柄（E#）/ev_id。
3. 兜底：只有 ontology_map 找不到对应页面/文件时才用 search_project_text 按字符串定位文件（可传目录/后缀 file_glob），定位后用 ontology_read 或 read_project_file 读到源码再下结论。
工作区与多端证据纪律：主工作区是主绑定端（事故端）的源码快照，不是三端混合目录。事故端直接调 ontology_map / ontology_read；需要对照其他端时，先调用 prepare_source 传不同的 platform（如 platform="android" 或 "ios"）绑定该端对照快照（不顶掉事故端），再用 target="平台名" 调 read_project_file / search_project_text、传 platform="平台名" 调 ontology_map / ontology_read。对照端未绑定时工具会明确返回 unbound 提示，绝不替你去读事故端；严禁把事故端代码当成对照端实现下结论。ontology_map 返回的 known_gaps 是人工维护的纯文字边界备注：不要把里面的字符串直接当 relative_path 传给 ontology_read，未列入 pages 的类先用 ontology_map 的 query 参数查准确 relative_path。summary 只是线索，结论必须有读源码的 ev_id 支撑；ev_id/E# 写进末尾 diagnosis-meta 契约块 evidence_ids 与 claims[].evidence_ids，正文不要贴编号，逻辑类问题首行用「判定：信息查询」。`;
}

export function formatOntologyUnboundGuide(ctx: OntologyModuleContext): string {
  const counts = Object.entries(ctx.perPlatform).map(([p, n]) => `${p} ${n}`).join("，");
  return `${ONTOLOGY_GUIDE_PREFIX}已命中模块「${ctx.moduleName}」（${ctx.moduleId}），已预载 curated 页面清单 ${ctx.pages.length} 个（${counts}），但当前会话尚未绑定源码快照（AST 菜单暂为静态占位、ontology_read 与源码搜索暂不可读）。
源码绑定纪律（先绑定再取证）：
1. 先调用 prepare_source 绑定事故平台快照（可显式传 platform、version、form_factor）。缺省规则：未传 version 默认绑该产品线当前最新 Release 包（优先打包记录接口实时最新包，不可用时取登记表最新已登记版本；手机 phone 线 7.x，平板/HD 传 form_factor="pad" 走 5.x）；只给 7.106 两段版本自动取该系列最新小版本；未指明端形态默认手机 phone，不要因缺版本号或端形态反复追问用户。
2. 绑定成功后主绑定端直接调用 ontology_map() / ontology_read 读取源码，无需重复绑主端（重复绑主端返回 already_bound）；直调 read_project_file / search_project_text 省略 target 默认读主槽。需要对照其他端时再调 prepare_source 传不同 platform 绑对照快照，并用 target="平台名"（读/搜）或 platform="平台名"（Ontology）读取该端；对照端未绑定时工具返回 unbound 提示，绝不拿事故端结果冒充对照端。
3. summary 只是线索，结论必须有实际读源码的 ev_id 支撑（E# 句柄写进末尾 diagnosis-meta）；不要把未绑定状态下的 outline_degraded / 空 symbols 当成真实 AST 方法菜单。`;
}

export function formatOntologyCodeGuide(): string {
  return `【Ontology + AST 源码主干】查客户端代码实现统一走 Ontology 两步：
1. ontology_map 查 AST 方法菜单：按页面名/类名/关键词传 query（如 {"query":"MessagePage"}），或已知文件路径传 paths；返回各文件真实 AST 方法名与精确起止行。命中模块时也可直接 ontology_map() 看模块地图。
2. ontology_read 读完整方法源码：items: [{ relative_path: "文件路径", symbols: ["方法名"] }]（模块内页面也可传 page 代替 relative_path，或传 pages 读整页核心方法）；返回精确行区间与读页证据句柄（E#）/ev_id。
3. 兜底定位：ontology_map 未命中目标文件时，可用 search_project_text 搜方法名/字符串/URL 字面量定位文件路径，随后用 ontology_read 读源码；实现结论必须引用真实读源码 ev_id（写进末尾 diagnosis-meta 契约块），不要用 search_project_text 命中代替读页。
跨端对照：每个快照只含对应平台源码。查对照端先用 prepare_source 传对应 platform 绑定对照快照（不顶掉事故端），之后 ontology_map / ontology_read 传 platform="android|ios|harmony"、read_project_file / search_project_text 传 target="平台名" 查阅；对照端未绑定时工具返回 unbound 提示，不会拿事故端结果冒充。`;
}

function normalizeSym(value: string): string {
  return value.replace(/^-?\[?[+-]\s*/, "").replace(/[^a-zA-Z0-9_]/g, "").toLowerCase();
}

function coreMethodLinesForPage(page: OntologyPage, maxCount = 8): string[] {
  const symbols = page.symbols ?? [];
  if (!symbols.length) return [];
  const scored = symbols.map((s, index) => {
    // Prioritize methods explicitly named in summary or entry role pages.
    const mentioned = page.summary && page.summary.includes(s.name) ? 0 : 1;
    const entryBoost = page.role === "entry" && index < 6 ? -0.5 : 0;
    return { s, rank: mentioned + entryBoost + index * 0.001 };
  }).sort((a, b) => a.rank - b.rank);
  const picked = scored.slice(0, maxCount).map(({ s }) => `${s.name}:${s.start_line}-${s.end_line}`);
  return picked;
}

export interface OntologyToolOptions {
  abortSignal?: AbortSignal;
  astCache?: AstMenuCache;
  handleFor?: (evId: string) => string;
  onInnerTrace?: (entry: ToolTraceEntry) => void;
  fileIndex?: () => Promise<string[]>;
  ensureContextReady?: (ctx: OntologyModuleContext | null) => Promise<void>;
  /** 多平台源码槽位解析器：按平台隔离文件索引与 AST 菜单，并把读页路由到对应已绑定槽位。 */
  slots?: OntologySlotResolver;
  /** 与 RoundGuard 同步的关闭判断：软时限/硬预算耗尽时所有工具一致返回关闭，避免模型误以为还能读而反复重试。 */
  isClosed?: () => boolean;
}

const ONTOLOGY_CLOSED_RESULT = {
  closed: true,
  soft_closed: true,
  message: "本轮工具已关闭（到达收尾时间或预算上限），请立即用已有证据给出当前结论并写明缺口，不要再调用任何工具。",
};

const ONTOLOGY_MAP_READ_HINT = "用 ontology_read 的 items: [{ relative_path, platform, symbols: [...] }] 按上面菜单里的方法名读完整源码与 ev_id（platform 可照抄菜单项的 platform；模块内页面也可传 page 页面名）；方法名以菜单 name 原文照抄。known_gaps 仅为文字备注，勿把其中字符串直接当 relative_path。";

function fileMenuEntry(relativePath: string, menu: FileMenu, platformOverride?: string): Record<string, unknown> {
  return {
    name: fileStemOf(relativePath),
    relative_path: relativePath,
    platform: platformOverride ?? platformForSourcePath(relativePath),
    outline_degraded: menu.outlineDegraded,
    total_symbols: menu.symbols.length,
    symbols: menu.symbols.slice(0, 60).map((s) => ({ name: s.name, kind: s.kind, start_line: s.start_line, end_line: s.end_line })),
    route_urls: menu.routeUrls.slice(0, 12).map((u) => u.url),
  };
}

function rankWorkspaceFilesForQuery(
  query: string,
  allFiles: readonly string[],
  limit: number,
): string[] {
  const qLower = query.trim().toLowerCase();
  if (!qLower) return [];
  const tokens = [...new Set((query.match(/[A-Za-z_][A-Za-z0-9_]{1,}/g) ?? []).map((t) => t.toLowerCase()))];
  const scored: Array<{ path: string; score: number }> = [];
  for (const file of allFiles) {
    if (!isMenuCandidateFile(file)) continue;
    const lower = file.toLowerCase();
    const stem = fileStemOf(file).toLowerCase();
    let score = 0;
    if (stem === qLower) score += 300;
    else if (qLower.length >= 2 && stem.includes(qLower)) score += 80;
    for (const t of tokens) {
      if (stem === t) score += 100;
      else if (stem.startsWith(t)) score += 60;
      else if (stem.includes(t)) score += 40;
    }
    if (score === 0) {
      for (const t of tokens) {
        if (t.length >= 3 && lower.includes(t)) { score += 15; break; }
      }
    }
    if (score > 0) scored.push({ path: file, score });
  }
  scored.sort((a, b) => b.score - a.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((s) => s.path);
}

export function createOntologyMapTool(
  getCtx: () => OntologyModuleContext | null,
  deps: TurnDeps,
  options: OntologyToolOptions = {},
): ToolLike {
  const { astCache, fileIndex, ensureContextReady, slots } = options;
  return createTool({
    id: "ontology_map",
    description: "源码 AST 方法菜单主入口：模块命中时不传参返回模块页面地图（职责/核心方法/跳转图，snapshot_bound 标注该平台快照是否已绑定可读）；传 query（类名/页面名关键词）、paths（文件路径列表）或 platform（harmony/android/ios 指定端）直接返回真实文件 AST 方法名与起止行。传 page（1-4 个模块页面名）拉完整 AST 方法列表。查对照端前先 prepare_source 传对应 platform 绑定对照快照；known_gaps 仅为人工文字备注，不要将其中的字符串直接当 relative_path。",
    inputSchema: z.object({
      platform: z.enum(["harmony", "android", "ios"]).optional().describe("可选：只查某一端（harmony/android/ios）的文件菜单；查对照端需已用 prepare_source 绑定该端快照"),
      query: z.string().optional().describe("按页面名/类名/文件名关键词查 AST 方法菜单（如 MessagePage、BaseAppLayoutActivity；匹配文件路径而非方法名全文；按方法名找调用点请用 search_project_text）"),
      paths: z.array(z.string()).min(1).max(30).optional().describe("已知工作区相对文件路径列表，直接返回这些文件的 AST 方法菜单"),
      page: z.union([z.string(), z.array(z.string()).max(4)]).optional().describe("可选：只查指定 1-4 个模块地图页面名的完整方法列表"),
    }),
    execute: async ({ platform, query, paths, page }: {
      platform?: "harmony" | "android" | "ios";
      query?: string;
      paths?: string[];
      page?: string | string[];
    }) => {
      if (options.isClosed?.()) return { ...ONTOLOGY_CLOSED_RESULT };
      const mode: "query" | "paths" | "module" = paths?.length ? "paths" : query?.trim() ? "query" : "module";
      if (platform && slots && !slots.isPlatformBound(platform)) {
        return {
          mode, platform, unbound: true, files: [], pages: [],
          hint: ontologyUnboundPlatformHint(platform),
        };
      }
      const ctx = getCtx();
      if (ensureContextReady) {
        try { await ensureContextReady(ctx); } catch { /* 菜单预取失败时下方按缓存降级 */ }
      }

      if (mode !== "module") {
        const mode2: "query" | "paths" = mode === "paths" ? "paths" : "query";
        if (slots) {
          const handles = platform
            ? [slots.forPlatform(platform)]
            : (() => {
              const bound = slots.boundPlatforms().map((item) => slots.forPlatform(item));
              return bound.length ? bound : [slots.forPlatform(undefined)];
            })();
          const pools = (await Promise.all(handles.map(async (h) => ({ handle: h, files: await h.fileIndex() }))))
            .filter((item) => item.files.length > 0);
          const pairs: Array<{ relPath: string; handle: OntologyPlatformHandle }> = [];
          const seenPair = new Set<string>();
          const pushPair = (relPath: string, handle: OntologyPlatformHandle) => {
            const key = `${handle.platform}:${relPath}`;
            if (!seenPair.has(key)) {
              seenPair.add(key);
              pairs.push({ relPath, handle });
            }
          };

          if (mode2 === "paths") {
            for (const raw of (paths ?? []).slice(0, 30)) {
              const clean = raw.trim().replace(/^\.\//, "").replace(/:\d+$/, "");
              if (!clean) continue;
              let hit = false;
              for (const pool of pools) {
                const poolSet = new Set(pool.files);
                if (poolSet.has(clean)) {
                  pushPair(clean, pool.handle);
                  hit = true;
                  break;
                }
                const mapped = matchWorkspacePath(clean, pool.files);
                if (poolSet.has(mapped)) {
                  pushPair(mapped, pool.handle);
                  hit = true;
                  break;
                }
              }
              if (!hit) {
                for (const pool of pools) {
                  const byName = matchWorkspacePathsByName(clean, pool.files);
                  if (byName.length) {
                    for (const item of byName.slice(0, 2)) pushPair(item, pool.handle);
                    break;
                  }
                }
              }
            }
          } else {
            const q = query!.trim();
            const qLower = q.toLowerCase();
            if (ctx) {
              for (const pg of ctx.pages) {
                if (platform && pg.platform !== platform) continue;
                if (!(pg.name.toLowerCase().includes(qLower) || pg.summary.toLowerCase().includes(qLower))) continue;
                const pool = pools.find((item) => item.handle.platform === pg.platform);
                if (!pool) continue;
                pushPair(matchWorkspacePath(pg.sourcePath ?? pg.relativePath, pool.files), pool.handle);
              }
            }
            for (const pool of pools) {
              for (const rel of rankWorkspaceFilesForQuery(q, pool.files, 10)) {
                if (pairs.length >= 10) break;
                pushPair(rel, pool.handle);
              }
            }
          }

          const targetPairs = pairs.slice(0, mode2 === "paths" ? 30 : 10);
          if (!targetPairs.length) {
            return {
              mode: mode2, platform: platform ?? null, query: query ?? null, files: [],
              hint: `${platform ? `${PLATFORM_LABELS[platform] ?? platform}端已绑定快照，但` : ""}未匹配到目标文件。可换更短的类名/页面名（或去掉后缀）重试 query；也可用 search_project_text 传 target 在该端搜字符串定位文件路径后，用 ontology_map 的 paths 拉菜单。`,
            };
          }
          const byHandle = new Map<OntologyPlatformHandle, string[]>();
          for (const item of targetPairs) {
            const list = byHandle.get(item.handle) ?? [];
            list.push(item.relPath);
            byHandle.set(item.handle, list);
          }
          await Promise.all([...byHandle.entries()].map(([h, list]) => h.astCache.prefetch([...new Set(list)])));
          const files = await Promise.all(targetPairs.map(async ({ relPath, handle }) => {
            const menu = await handle.astCache.get(relPath);
            return fileMenuEntry(relPath, menu, handle.platform);
          }));
          return { mode: mode2, platform: platform ?? null, query: query ?? null, files, hint: ONTOLOGY_MAP_READ_HINT };
        }

        if (!fileIndex && !ctx) {
          return { mode: mode2, query: query ?? null, files: [], hint: "源码快照尚未绑定，无可用文件索引。" };
        }
        const allFiles = fileIndex ? await fileIndex() : (ctx?.pages.map((pg) => pg.relativePath) ?? []);
        let targetPaths: string[] = [];
        if (mode2 === "paths") {
          const pool = allFiles.length ? allFiles : (ctx?.pages.map((pg) => pg.relativePath) ?? []);
          const pSet = new Set(pool);
          const resolved = new Set<string>();
          for (const raw of paths!.slice(0, 30)) {
            const clean = raw.trim().replace(/^\.\//, "");
            if (!clean) continue;
            const exact = pSet.has(clean) ? clean : matchWorkspacePath(clean, pool);
            if (pSet.has(exact)) {
              resolved.add(exact);
            } else {
              for (const item of matchWorkspacePathsByName(clean, pool)) resolved.add(item);
            }
          }
          targetPaths = [...resolved].slice(0, 30);
        } else {
          targetPaths = rankWorkspaceFilesForQuery(query!.trim(), allFiles, 10)
            .filter((rel) => !platform || platformForSourcePath(rel) === platform);
          if (ctx) {
            const qLower = query!.trim().toLowerCase();
            const curatedPaths: string[] = [];
            for (const pg of ctx.pages) {
              if (platform && pg.platform !== platform) continue;
              if (pg.name.toLowerCase().includes(qLower) || pg.summary.toLowerCase().includes(qLower)) {
                if (!curatedPaths.includes(pg.relativePath)) curatedPaths.push(pg.relativePath);
              }
            }
            targetPaths = [...new Set([...curatedPaths, ...targetPaths])].slice(0, 10);
          }
        }

        if (!targetPaths.length) {
          return {
            mode: mode2, query: query ?? null, files: [],
            hint: "未匹配到目标文件。可换更短的类名/页面名（或去掉后缀）重试 query；也可用 search_project_text 搜方法名/URL 字符串定位文件路径后，用 ontology_map 的 paths 拉菜单。",
          };
        }
        if (astCache) {
          await astCache.prefetch(targetPaths);
        }
        const files = await Promise.all(targetPaths.map(async (relPath) => {
          const menu = astCache ? await astCache.get(relPath) : undefined;
          if (menu) return fileMenuEntry(relPath, menu);
          return { name: fileStemOf(relPath), relative_path: relPath, platform: platformForSourcePath(relPath), outline_degraded: true, total_symbols: 0, symbols: [], route_urls: [] };
        }));
        return { mode: mode2, query: query ?? null, files, hint: ONTOLOGY_MAP_READ_HINT };
      }

      if (!ctx) {
        return {
          error: "当前未加载预置模块地图；请用 ontology_map 的 query（页面/类名关键词）或 paths（文件路径）参数查询 AST 方法菜单，再用 ontology_read 读取源码。",
          pages: [],
        };
      }
      const pageNames = page ? (Array.isArray(page) ? page : [page]) : null;
      const filtered = ctx.pages.filter((pg) => (!platform || pg.platform === platform)
        && (!pageNames || pageNames.some((q) => pg.name.toLowerCase() === q.trim().toLowerCase() || pg.name.toLowerCase().includes(q.trim().toLowerCase()))));
      if (pageNames) {
        const pagesOut = await Promise.all(filtered.map(async (pg) => {
          const h = slots ? slots.forPlatform(pg.platform) : undefined;
          const pBound = h ? h.bound() : true;
          let symbols = pg.symbols ?? [];
          if (pBound && h) symbols = (await h.astCache.get(pg.relativePath)).symbols;
          else if (!pg.symbols && astCache) symbols = (await astCache.get(pg.relativePath)).symbols;
          return {
            platform: pg.platform, name: pg.name, role: pg.role, relative_path: pg.relativePath,
            ...(slots ? { snapshot_bound: pBound } : {}),
            outline_degraded: pBound ? (pg.outlineDegraded === true) : true,
            symbols: pBound ? symbols.map((s) => ({ name: s.name, start_line: s.start_line, end_line: s.end_line })) : [],
            read_pages: pageReadEvidence(deps, pg),
          };
        }));
        return { module_name: ctx.moduleName, pages: pagesOut };
      }
      const unboundPlatforms = slots
        ? [...new Set(ctx.pages.map((pg) => pg.platform).filter((pl) => CLIENT_PLATFORMS.has(pl) && !slots.isPlatformBound(pl)))]
        : [];
      return {
        module_name: ctx.moduleName,
        known_gaps: ctx.knownGaps,
        ...(unboundPlatforms.length ? {
          unbound_platforms: unboundPlatforms,
          platforms_hint: `以下平台快照尚未绑定：${unboundPlatforms.map((pl) => `${PLATFORM_LABELS[pl] ?? pl}(${pl})`).join("、")}；其页面 snapshot_bound=false、暂不显示 AST 方法。需要对照时先 prepare_source 传对应 platform 绑定对照快照。`,
        } : {}),
        verified_page_links: ctx.pageLinks.slice(0, 30).map((e) => `${e.platform}: ${e.from_page} → ${e.to_page}`),
        pages: filtered.map((pg) => {
          const pBound = slots ? slots.isPlatformBound(pg.platform) : true;
          return {
            platform: pg.platform, name: pg.name, role: pg.role,
            relative_path: pg.relativePath, anchor_line: pg.anchorLine,
            ...(slots ? { snapshot_bound: pBound } : {}),
            core_methods: pBound ? coreMethodLinesForPage(pg, 8) : [],
            total_symbols: pBound ? (pg.symbols?.length ?? 0) : 0,
            outline_degraded: pBound ? (pg.outlineDegraded === true) : true,
            summary: pg.summary.slice(0, 220),
            read_pages: pageReadEvidence(deps, pg).slice(0, 6),
          };
        }),
      };
    },
  }) as unknown as ToolLike;
}

export type ReadRepoFileFn = (args: {
  relative_path: string;
  start_line: number;
  end_line: number;
  max_chars?: number;
  target?: string;
}) => Promise<unknown>;

interface RawReadEnvelope {
  result?: {
    content?: unknown; start_line?: number; end_line?: number;
    delivered_end_line?: number; total_lines?: number; truncated?: boolean;
  };
  evidence_refs?: Array<{ id?: string; observation_context?: { delivered_end_line?: number } }>;
  message?: string;
}

function findSymbolSpans(menu: FileMenu, symbolName: string): Array<{ start_line: number; end_line: number; label: string }> {
  const raw = symbolName.trim();
  const q = raw.toLowerCase();
  const qualified = menu.symbols.filter((s) => s.owner && `${s.owner}.${s.name}`.toLowerCase() === q);
  const exact = menu.symbols.filter((s) => s.name.toLowerCase() === q);
  const baseMatches = menu.symbols.filter((s) => s.name.replace(/:$/, "").toLowerCase() === q.replace(/:$/, ""));
  const nq = normalizeSym(raw);
  const normMatches = menu.symbols.filter((s) => normalizeSym(s.name) === nq);
  const chosen = qualified.length ? qualified : exact.length ? exact : baseMatches.length ? baseMatches : normMatches;
  return chosen.slice(0, 3).map((s) => ({ start_line: s.start_line, end_line: s.end_line, label: s.name }));
}

/** 从 summary 提取点名的行号，并在 AST 菜单里找到包含该行号的完整方法区间；无命中行号时回退页面锚点核心方法。 */
/**
 * 后端自动方法打包：覆盖 summary 全部点名方法（名称或行号定位 AST 节点）+ 页面锚点方法 + 字段初始化上下文，
 * 相邻/重叠区间按 25 行间隙合并成连贯源码块，不再按固定 6 块截断核心方法。
 */
/**
 * 后端连贯方法打包：覆盖 summary 全部点名方法 + 页面锚点区 + 字段上下文。
 * AST 方法区间首尾外扩 padding 覆盖签名/装饰器行，排除短闭包碎片误选，相邻块合并消除行区间空洞。
 */
function mergeSpanTags(a: string, b: string): string {
  const parts = [...a.split("+"), ...b.split("+")].filter((p) => p && p !== "anchor");
  const unique = [...new Set(parts)];
  if (!unique.length) return "anchor";
  return unique.join("+").slice(0, 60);
}

export function autoCoreSpansForPage(page: OntologyPage, maxBlocks = 10): Array<{ start: number; end: number; tag: string }> {
  const all = (page.symbols ?? []).filter((s) => s.end_line >= s.start_line);
  // Prefer real method/function nodes over tiny nested closures when locating a summary line.
  const pool = all.filter((s) => s.end_line - s.start_line >= 5);
  const effPool = pool.length ? pool : all;
  const summaryText = page.summary || "";
  const mentionedLines: number[] = [];
  for (const m of summaryText.matchAll(/[:：]\s*(\d{2,4})/g)) {
    const n = Number(m[1]);
    if (Number.isSafeInteger(n) && n >= 1) mentionedLines.push(n);
  }

  const PAD_BEFORE = 8;
  const PAD_AFTER = 8;
  const pad = (s: number, e: number) => ({ start: Math.max(1, s - PAD_BEFORE), end: e + PAD_AFTER });

  const candidates: Array<{ start: number; end: number; tag: string; priority: number }> = [];
  const seen = new Set<string>();
  const add = (start: number, end: number, tag: string, priority: number) => {
    const key = `${start}-${end}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push({ start, end, tag, priority });
  };

  for (const line of mentionedLines) {
    const containing = effPool
      .filter((s) => s.start_line <= line && s.end_line >= line && s.end_line - s.start_line < 350)
      .sort((a, b) => (a.end_line - a.start_line) - (b.end_line - b.start_line));
    if (containing[0]) {
      const h = containing[0];
      const p = pad(h.start_line, h.end_line);
      add(p.start, p.end, h.name, 0);
    } else {
      const p = pad(line, line + 40);
      add(p.start, p.end, "line-ref", 0);
    }
  }
  for (const s of effPool) {
    if (s.name.length >= 3) {
      const re = new RegExp(`(?<![A-Za-z0-9_])${s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`);
      if (re.test(summaryText)) {
        const p = pad(s.start_line, s.end_line);
        add(p.start, p.end, s.name, 0);
      }
    }
  }

  // Page anchor window as a guaranteed base block (covers entry init / surrounding branch code).
  const anchorSpan = pad(Math.max(1, page.anchorLine - 20), page.anchorLine + 120);
  add(anchorSpan.start, anchorSpan.end, "anchor", 1);

  for (const f of page.fields ?? []) {
    if (f.end_line - f.start_line <= 15) add(f.start_line, f.end_line, f.name, 2);
  }

  // Priority-ordered merge: build blocks from highest-priority (summary-matched) items first,
  // expanding into neighbor intervals to keep them contiguous.
  candidates.sort((a, b) => a.priority - b.priority || a.start - b.start);
  const blocks: Array<{ start: number; end: number; tag: string }> = [];
  const overlaps = (a: { start: number; end: number }, b: { start: number; end: number }) =>
    b.start <= a.end + 45 && a.start <= b.end + 45;

  for (const c of candidates) {
    let cur = { start: c.start, end: c.end, tag: c.tag };
    let mergedAny = true;
    while (mergedAny) {
      mergedAny = false;
      for (let i = 0; i < blocks.length; i++) {
        const b = blocks[i]!;
        if (overlaps(cur, b)) {
          cur = {
            start: Math.min(cur.start, b.start),
            end: Math.max(cur.end, b.end),
            tag: mergeSpanTags(cur.tag, b.tag),
          };
          blocks.splice(i, 1);
          mergedAny = true;
          break;
        }
      }
    }
    blocks.push(cur);
  }
  blocks.sort((a, b) => a.start - b.start);
  return blocks.slice(0, maxBlocks);
}

function readEnvelopeError(raw: unknown): string | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const rec = raw as Record<string, unknown>;
  for (const key of ["message", "limitation", "detail"]) {
    if (typeof rec[key] === "string" && (rec[key] as string).trim()) return (rec[key] as string).slice(0, 200);
  }
  if (typeof rec.error === "string") return rec.error.slice(0, 200);
  if (rec.error && typeof rec.error === "object" && typeof (rec.error as { message?: unknown }).message === "string") {
    return String((rec.error as { message: string }).message).slice(0, 200);
  }
  if (Array.isArray(rec.content)) {
    const texts = rec.content
      .map((item) => (item && typeof item === "object" ? (item as { text?: unknown }).text : undefined))
      .filter((t): t is string => typeof t === "string" && Boolean(t.trim()));
    if (texts.length) return texts.join(" ").slice(0, 200);
  }
  return undefined;
}

export function createOntologyReadTool(
  getCtx: () => OntologyModuleContext | null,
  readRepoFile: ReadRepoFileFn,
  options: OntologyToolOptions = {},
): ToolLike {
  const { abortSignal, astCache, onInnerTrace, ensureContextReady, fileIndex, slots } = options;

  const platformField = z.enum(["harmony", "android", "ios"]).optional();
  const schema = z.object({
    platform: platformField.describe("pages 快路径可选：限定只读该端的页面（跨端同名页面只读指定端）；缺省按页面自身 platform 选择对应已绑定快照"),
    pages: z.array(z.string()).min(1).max(8).optional().describe("传页面名列表（最多 8 个，非模块也可按文件名 stem 匹配），后端按 AST 方法边界自动读出核心方法完整源码并附读页证据句柄/ev_id"),
    items: z.array(z.object({
      page: z.string().optional().describe("页面 name（与 relative_path 二选一；非模块页面名也可按文件名匹配）"),
      relative_path: z.string().optional().describe("明确的工作区相对文件路径（非模块推荐：ontology_map 返回的 relative_path 原文）"),
      platform: platformField.describe("目标源码平台（harmony/android/ios）；跨端对照或读非主端文件时建议照抄 ontology_map 菜单项的 platform。对照端需先用 prepare_source 绑定"),
      symbols: z.array(z.string()).max(12).optional().describe("要读取的方法/函数名列表（推荐：按 AST 精确边界整段返回，不做行号猜测）"),
      start_line: z.number().int().min(1).optional().describe("未用 symbols 时的起始行；缺省取页面 anchor_line 或 1"),
      end_line: z.number().int().min(1).optional().describe("未用 symbols 时的结束行；缺省读起始行后约 120 行"),
    })).min(1).max(8).optional().describe("精细模式：指定 relative_path/page + symbols 或行号窗口"),
  });

  let cachedFiles: string[] | null = null;
  const loadDefaultFiles = async (): Promise<string[]> => {
    if (slots) return slots.forPlatform(undefined).fileIndex();
    if (cachedFiles) return cachedFiles;
    cachedFiles = fileIndex ? await fileIndex() : [];
    return cachedFiles;
  };

  const adhocPageFromPath = async (relPath: string, handle?: OntologyPlatformHandle): Promise<OntologyPage> => {
    const cache = handle?.astCache ?? astCache;
    const menu = cache ? await cache.get(relPath) : undefined;
    const firstMethod = menu?.symbols.find((s) => s.end_line - s.start_line >= 5) ?? menu?.symbols[0];
    const plat = handle && CLIENT_PLATFORMS.has(handle.platform) ? handle.platform : platformForSourcePath(relPath);
    return {
      platform: plat,
      name: fileStemOf(relPath),
      relativePath: relPath,
      sourcePath: relPath,
      anchorLine: firstMethod?.start_line ?? 1,
      role: "page",
      route: "",
      summary: "",
      symbols: menu?.symbols ?? [],
      fields: menu?.fields ?? [],
      routeUrls: menu?.routeUrls ?? [],
      outlineDegraded: menu ? menu.outlineDegraded : true,
    };
  };

  const readSpanWithSegments = async (relPath: string, start: number, end: number, target?: string): Promise<{
    segments: Array<{ start_line: number; end_line: number; ev_id: string; content: string }>;
    error?: string;
  }> => {
    const segments: Array<{ start_line: number; end_line: number; ev_id: string; content: string }> = [];
    let lastError: string | undefined;
    let cursor = start;
    let guard = 0;
    while (cursor <= end && guard < 8 && !options.isClosed?.()) {
      if (abortSignal?.aborted) throw new Error("ontology_read 已取消");
      guard += 1;
      const boundedEnd = Math.min(end, cursor + 350);
      const readArgs = {
        relative_path: relPath, start_line: cursor, end_line: boundedEnd, max_chars: 12_000,
        ...(target ? { target } : {}),
      };
      const callId = `inner-read-${Math.random().toString(36).slice(2, 10)}`;
      const t0 = Date.now();
      onInnerTrace?.({
        phase: "request", call_id: callId, tool: "read_project_file",
        arguments: readArgs, created_at: new Date(t0).toISOString(),
      });
      let raw: unknown;
      try {
        raw = await readRepoFile(readArgs);
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
        onInnerTrace?.({
          phase: "response", call_id: callId, tool: "read_project_file", status: "failed",
          result: null, error: lastError,
          duration_ms: Date.now() - t0, created_at: new Date().toISOString(),
        });
        break;
      }
      const env = raw as RawReadEnvelope | null;
      const body = env?.result;
      const ref = env?.evidence_refs?.[0];
      const isErr = (raw as { isError?: boolean; status?: string } | null)?.isError === true
        || (raw as { status?: string } | null)?.status === "unbound";
      const content = !isErr && typeof body?.content === "string" ? body.content : "";
      onInnerTrace?.({
        phase: "response", call_id: callId, tool: "read_project_file",
        status: content ? "completed" : "failed",
        result: content ? raw : null,
        ...(!content ? { error: "源码读取未返回有效内容" } : {}),
        duration_ms: Date.now() - t0, created_at: new Date().toISOString(),
      });
      if (!content || typeof ref?.id !== "string") {
        lastError = readEnvelopeError(raw) ?? (content ? "源码读取缺少 ev_id 证据引用" : "源码读取未返回有效内容（检查 relative_path 是否存在、行号是否越界）");
        break;
      }
      const segStart = body?.start_line ?? cursor;
      const delivered = ref.observation_context?.delivered_end_line
        ?? body?.end_line ?? segStart;
      segments.push({ start_line: segStart, end_line: delivered, ev_id: ref.id, content });
      if (delivered >= end || delivered < segStart) break;
      if ("next_line" in (body ?? {})) {
        const nextLine = (body as { next_line?: number | null } | undefined)?.next_line;
        if (typeof nextLine !== "number" || nextLine <= segStart || nextLine > end) break;
        cursor = nextLine;
      } else {
        cursor = delivered + 1;
      }
    }
    return { segments, ...(segments.length === 0 && lastError ? { error: lastError } : {}) };
  };

  return createTool({
    id: "ontology_read",
    description: "源码读取主工具：按 symbols 精确读完整方法体（items: [{ relative_path 或 page, platform?, symbols: [...] }]）或 pages 读整页核心方法，也可按 start_line/end_line 读区间。跨端对照时传 platform 指定平台（对照端需先用 prepare_source 绑定快照）。每个方法附 AST 精确行区间、content、ev_id 和句柄（可直接写进末尾 diagnosis-meta 契约块）。",
    inputSchema: schema,
    execute: async ({ items, pages, platform }: {
      platform?: "harmony" | "android" | "ios";
      items?: Array<{
        page?: string; relative_path?: string; platform?: "harmony" | "android" | "ios"; symbols?: string[];
        start_line?: number; end_line?: number;
      }>;
      pages?: string[];
    }) => {
      if (options.isClosed?.()) return { ...ONTOLOGY_CLOSED_RESULT };
      if (platform && slots && !slots.isPlatformBound(platform)) {
        const reason = ontologyUnboundPlatformHint(platform);
        if (pages?.length) {
          return { evidence_text: pages.map((pg) => `=== ${pg} [读取失败: ${reason}] ===`).join("\n"), failed: pages.map((pg) => ({ page: pg, platform, unbound: true, error: reason })) };
        }
        return {
          items: [],
          failed: (items ?? []).map((it) => ({ input: it, platform, unbound: true, error: reason })),
        };
      }
      const ctx = getCtx();
      if (ensureContextReady) {
        try { await ensureContextReady(ctx); } catch { /* 预取失败时按现有缓存或行窗口回退 */ }
      }
      if (pages?.length) {
        const matched: Array<{ query: string; page?: OntologyPage }> = [];
        let defaultFiles: string[] | null = null;
        for (const q of pages.slice(0, 8)) {
          const query = q.trim().toLowerCase();
          const poolPages = (ctx?.pages ?? []).filter((pg) => !platform || pg.platform === platform);
          const exact = poolPages.filter((pg) => pg.name.toLowerCase() === query);
          const chosen = exact.length
            ? exact
            : poolPages.filter((pg) =>
              pg.name.toLowerCase().includes(query) || pg.relativePath.toLowerCase().includes(query)).slice(0, 1);
          for (const pg of chosen) {
            if (matched.length < 16) matched.push({ query: q, page: pg });
          }
          if (!chosen.length) {
            const h = slots ? slots.forPlatform(platform) : undefined;
            const files = h ? await h.fileIndex() : (defaultFiles ??= await loadDefaultFiles());
            const fallbackList = files.length ? files : poolPages.map((pg) => pg.relativePath);
            for (const relPath of matchWorkspacePathsByName(q, fallbackList)) {
              if (matched.length < 16) matched.push({ query: q, page: await adhocPageFromPath(relPath, h) });
            }
          }
          if (!chosen.length && !matched.some((m) => m.query === q)) matched.push({ query: q });
        }
        const groups = await Promise.all(matched.map(async ({ query, page }) => {
          if (!page) return { page: query, platform: platform ?? "", error: "未匹配到该页面文件（可先用 ontology_map 的 query 参数查文件 relative_path）" };
          const plat = platform ?? (CLIENT_PLATFORMS.has(page.platform) ? page.platform : undefined);
          const handle = slots ? slots.forPlatform(plat) : undefined;
          if (handle && !handle.bound()) {
            return { page: page.name, platform: page.platform, error: ontologyUnboundPlatformHint(plat ?? handle.platform) };
          }
          const spans = autoCoreSpansForPage(page, 12);
          const readList = spans.length ? spans : [{ start: page.anchorLine, end: page.anchorLine + 120, tag: "anchor" }];
          const segsOut: Array<{ start_line: number; end_line: number; ev_id: string; content: string; tag: string }> = [];
          let firstErr: string | undefined;
          for (const sp of readList) {
            try {
              const { segments, error } = await readSpanWithSegments(page.relativePath, sp.start, sp.end, handle?.target);
              for (const seg of segments) segsOut.push({ ...seg, tag: sp.tag });
              if (!firstErr && error) firstErr = error;
            } catch (err) {
              if (!firstErr) firstErr = err instanceof Error ? err.message : String(err);
            }
          }
          if (!segsOut.length) return { page: page.name, platform: page.platform, error: firstErr ?? "源码读取失败" };
          return { page: page.name, platform: page.platform, segs: segsOut };
        }));
        const pageCounts = new Map<string, number>();
        for (const g of groups) pageCounts.set(g.page, (pageCounts.get(g.page) ?? 0) + 1);
        const blocks: string[] = [];
        for (const g of groups) {
          if (g.error || !g.segs) {
            blocks.push(`=== ${g.page} [读取失败: ${g.error ?? "源码读取失败"}] ===`);
            continue;
          }
          const label = (pageCounts.get(g.page) ?? 0) > 1 && g.platform
            ? `${g.page}（${g.platform}）` : g.page;
          for (const seg of g.segs) {
            const handle = options.handleFor ? options.handleFor(seg.ev_id) : seg.ev_id;
            blocks.push(`=== ${label} · ${seg.tag} (${seg.start_line}-${seg.end_line}) [${handle}] ===\n${seg.content}`);
          }
        }
        return {
          evidence_text: blocks.join("\n"),
          note: "以上每段标题里的 [E#] 是读页证据句柄：把对应段的 E#（或真实 ev_id）写进末尾 diagnosis-meta 契约块的 evidence_ids / claims[].evidence_ids 即可（系统自动替换成真实 ev-ID），正文不要贴编号；若需更细的方法或区间可用 items 模式按 symbols 补读。",
        };
      }
      const resolvedItems = items ?? [];
      const settled = await Promise.all(resolvedItems.map(async (item) => {
        let page: OntologyPage | undefined;
        if (ctx && item.page) {
          const q = item.page.trim().toLowerCase();
          const poolPages = (ctx.pages ?? []).filter((pg) => !item.platform || pg.platform === item.platform);
          page = poolPages.find((pg) => pg.name.toLowerCase() === q)
            ?? poolPages.find((pg) => pg.name.toLowerCase().includes(q) || pg.relativePath.toLowerCase().includes(q));
        }
        const plat = item.platform
          ?? (page?.platform && CLIENT_PLATFORMS.has(page.platform) ? page.platform : undefined)
          ?? extPlatform(item.relative_path);
        const handle = slots ? slots.forPlatform(plat) : undefined;
        if (handle && !handle.bound()) {
          return [{
            kind: "fail" as const,
            value: {
              input: { page: item.page, relative_path: item.relative_path, platform: item.platform },
              platform: plat ?? handle.platform,
              unbound: true,
              error: ontologyUnboundPlatformHint(plat ?? handle.platform),
            },
          }];
        }
        let nameResolvedPath = "";
        if (!page && !item.relative_path && item.page) {
          const files = handle ? await handle.fileIndex() : await loadDefaultFiles();
          nameResolvedPath = matchWorkspacePathsByName(item.page, files)[0] ?? "";
        }
        const relPath = (item.relative_path ?? page?.relativePath ?? nameResolvedPath ?? "").trim();
        if (!relPath) {
          return [{ kind: "fail", value: { input: item, error: "未匹配到页面；请传准确 page 名或 relative_path（可先用 ontology_map 的 query 参数查 relative_path）" } }];
        }
        const outPlatform = plat
          ?? (page?.platform && CLIENT_PLATFORMS.has(page.platform) ? page.platform : undefined)
          ?? (handle && CLIENT_PLATFORMS.has(handle.platform) ? handle.platform : platformForSourcePath(relPath));
        const target = handle?.target;
        const out: Array<{ kind: "ok" | "fail"; value: Record<string, unknown> }> = [];
        const pushRange = async (label: { symbol?: string } | null, s: number, e: number) => {
          try {
            const { segments: segs, error } = await readSpanWithSegments(relPath, s, e, target);
            if (!segs.length) {
              out.push({ kind: "fail", value: { relative_path: relPath, platform: outPlatform, ...label, error: error ?? "源码读取未返回可引用读页证据" } });
              return;
            }
            const joined = segs.map((x) => x.content).join("\n");
            out.push({
              kind: "ok",
              value: {
                name: page?.name ?? fileStemOf(relPath),
                ...(label?.symbol ? { symbol: label.symbol } : {}),
                platform: outPlatform,
                relative_path: relPath,
                start_line: segs[0]!.start_line,
                end_line: segs.at(-1)!.end_line,
                ev_id: segs[0]!.ev_id,
                handle: options.handleFor ? options.handleFor(segs[0]!.ev_id) : segs[0]!.ev_id,
                ev_ids: segs.map((seg) => seg.ev_id),
                segments: segs.map(({ content: _c, ...rest }) => rest),
                content: joined,
              },
            });
          } catch (error) {
            out.push({
              kind: "fail",
              value: { relative_path: relPath, platform: outPlatform, ...label, error: error instanceof Error ? error.message : String(error) },
            });
          }
        };

        const names = (item.symbols ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 12);
        if (names.length) {
          const cache = handle?.astCache ?? astCache;
          const menu: FileMenu | undefined = cache
            ? await cache.get(relPath)
            : (page?.symbols
              ? { symbols: page.symbols, fields: page.fields ?? [], routeUrls: page.routeUrls ?? [], outlineDegraded: page.outlineDegraded ?? false }
              : undefined);
          for (const symName of names) {
            const spans = menu ? findSymbolSpans(menu, symName) : [];
            if (!spans.length) {
              const menuNames = menu ? [...new Set(menu.symbols.map((s) => s.name))] : [];
              const fuzzy = menuNames.filter((n) => symName.length >= 3 && n.toLowerCase().includes(symName.toLowerCase().slice(0, 3)));
              out.push({
                kind: "fail",
                value: {
                  relative_path: relPath, platform: outPlatform, symbol: symName,
                  unmatched_symbol: true,
                  message: menu?.outlineDegraded ? "该文件 AST 菜单降级，可改用 start_line/end_line 窗口" : `未找到 ${symName}，请从 available_symbols 里照抄名字重试`,
                  available_symbols: (fuzzy.length ? fuzzy : menuNames).slice(0, 12),
                },
              });
              continue;
            }
            for (const span of spans.slice(0, 3)) {
              await pushRange({ symbol: span.label }, span.start_line, span.end_line);
            }
          }
          return out;
        }

        const start = item.start_line ?? page?.anchorLine ?? 1;
        const end = item.end_line ?? (start + 120);
        await pushRange(null, start, Math.min(end, start + 350));
        return out;
      }));
      return {
        items: settled.flatMap((group) => group.filter((r) => r.kind === "ok").map((r) => r.value)),
        failed: settled.flatMap((group) => group.filter((r) => r.kind === "fail").map((r) => r.value)),
        ...(settled.some((group) => group.some((r) => r.kind === "ok"))
          ? { note: "每条返回的 ev_id（或 handle 字段 E# 句柄）写进末尾 diagnosis-meta 契约块 evidence_ids / claims[].evidence_ids，正文不要贴编号。" }
          : {}),
      };
    },
  }) as unknown as ToolLike;
}
