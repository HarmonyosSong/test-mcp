import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import type { SourceRouteModuleHint } from "../source-scope-router.js";
import type { ToolTraceEntry } from "./types.js";
import type { TurnDeps } from "./deps.js";
import type { ToolLike } from "./capability.js";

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
      const raw = await this.callMenu({ relative_paths: paths }) as Record<string, unknown> | null;
      const payload = (raw && Array.isArray(raw.files) ? raw
        : raw?.result && typeof raw.result === "object" && Array.isArray((raw.result as { files?: unknown }).files)
          ? raw.result as Record<string, unknown> : raw) as { files?: unknown } | null;
      const list = Array.isArray(payload?.files) ? payload!.files : [];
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

function matchWorkspacePath(sourcePath: string, workspaceFiles: readonly string[]): string {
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
export async function enrichOntologyWithAstMenu(
  map: OntologyModuleContext,
  cache: AstMenuCache,
): Promise<void> {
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

export function buildOntologyModuleContext(
  hint: SourceRouteModuleHint,
  workspaceFiles: readonly string[] = [],
): OntologyModuleContext {
  const pages: OntologyPage[] = [];
  const perPlatform: Record<string, number> = {};
  const knownGaps: string[] = [];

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
    if (Array.isArray(gaps)) {
      for (const gap of gaps) if (typeof gap === "string" && gap.trim()) knownGaps.push(`${platform}: ${gap.trim()}`);
    }
  }
  if (!ordered.length) collect("default", hint.pages);
  return {
    moduleId: hint.id ?? hint.name,
    moduleName: hint.name,
    pages,
    knownGaps: knownGaps.slice(0, 12),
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
  const menuLines: string[] = [];
  for (const plat of PLATFORM_ORDER) {
    const pages = ctx.pages.filter((p) => p.platform === plat);
    if (!pages.length) continue;
    menuLines.push(`▍${plat}`);
    for (const p of pages) {
      const methods = coreMethodLinesForPage(p, 8).join(", ");
      menuLines.push(`- ${p.name}(${p.role}, 锚点${p.anchorLine})${methods ? `: ${methods}` : `: ${p.relativePath}`}`);
    }
  }
  const linksByPlat: string[] = [];
  for (const plat of PLATFORM_ORDER) {
    const list = ctx.pageLinks.filter((e) => e.platform === plat);
    if (list.length) {
      linksByPlat.push(`${plat}：${list.slice(0, 20).map((e) => `${e.from_page}→${e.to_page}`).join("、")}`);
    }
  }
  const linksText = linksByPlat.length
    ? `\n已用 AST 从源码提取跳转 URL 并核实的页面流转关系：\n${linksByPlat.join("\n")}`
    : "";
  return `${ONTOLOGY_GUIDE_PREFIX}模块「${ctx.moduleName}」（${ctx.moduleId}），curated 页面 ${ctx.pages.length} 个（${counts}）。
1. 工作区是已包含 harmony、android、ios 三端源码的合并快照，所有文件都可直接读取；不要重复调用 prepare_source 去绑定 android/ios（重绑多余且易报错），也不得声称某端未绑定或环境只支持单端。
2. 取证主路径（只报页面名，后端自动按 AST 切方法打包）：
   - 直接调 ontology_read 传 pages: ["页面1", "页面2", ...]（每批 4-8 个页面名、单次最多 8 个，超出请拆成下一批；按平台或模块主线分 2-3 批读完全部核心页面）。后端会自动结合下方线索里的方法行号和 AST 边界，把每页核心方法整段源码读出并返回每段专属读页 ev_id——无需你挑方法名或算行号。
   - 本快照三端源码都在主工作区：直接调用 read_project_file / search_project_text 时**不要传 target**（合并快照不按子槽绑定，传 target=android/ios 的旧说法仅针对非合并快照；在本模块工作区所有端文件都在同一主工作区直接读写，文件扩展名会自动标识物理端）。
   - 若个别页面核心方法不够（返回里有方法标签和行区间），再用 items 精细模式按 symbols 或 start_line/end_line 补读具体区间。下方方法行区间仅作参考，不用你手算。
3. 全面与引用：先覆盖各端 entry/list 和核心请求页面，三端都读到关键方法再下结论；summary 只是线索。最终回答首行写判定锚点（梳理模块/实现逻辑用「判定：信息查询」）；正文用自然语言写结论、不贴 ev- 编号，机制、接口参数、分支与差异所依据的方法 ev_id（或句柄 E#）写进末尾 diagnosis-meta 契约块的 evidence_ids 与 claims[].evidence_ids（多段方法分别带上对应段的 ID）。
▍核心方法速查（括号内为 AST 精确行区间，仅供理解规模；symbols 参数只需传冒号前方法名）
${menuLines.join("\n")}${ctx.knownGaps.length ? `\n已知边界：${ctx.knownGaps.slice(0, 5).join("；")}` : ""}${linksText}`;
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

export function createOntologyMapTool(getCtx: () => OntologyModuleContext | null, deps: TurnDeps): ToolLike {
  return createTool({
    id: "ontology_map",
    description: "获取当前 ontology 模块地图：默认返回紧凑各页核心方法摘要与页面跳转图（短小不截断）；传 page（1-4 个页面名）可拉这几页的完整 AST 方法列表。",
    inputSchema: z.object({
      platform: z.enum(["harmony", "android", "ios"]).optional().describe("可选：只返回某一平台"),
      page: z.union([z.string(), z.array(z.string()).max(4)]).optional().describe("可选：只查指定 1-4 个页面的完整方法列表"),
    }),
    execute: async ({ platform, page }) => {
      const ctx = getCtx();
      if (!ctx) return { error: "当前未命中模块 ontology 地图；请直接用 search_project_text / read_project_file 排查。" };
      const pageNames = page ? (Array.isArray(page) ? page : [page]) : null;
      const filtered = ctx.pages.filter((p) => (!platform || p.platform === platform)
        && (!pageNames || pageNames.some((q) => p.name.toLowerCase() === q.trim().toLowerCase() || p.name.toLowerCase().includes(q.trim().toLowerCase()))));
      if (pageNames) {
        return {
          module_name: ctx.moduleName,
          pages: filtered.map((p) => ({
            platform: p.platform, name: p.name, role: p.role, relative_path: p.relativePath,
            outline_degraded: p.outlineDegraded === true,
            symbols: (p.symbols ?? []).map((s) => ({ name: s.name, start_line: s.start_line, end_line: s.end_line })),
            read_pages: pageReadEvidence(deps, p),
          })),
        };
      }
      return {
        module_name: ctx.moduleName,
        known_gaps: ctx.knownGaps,
        verified_page_links: ctx.pageLinks.slice(0, 30).map((e) => `${e.platform}: ${e.from_page} → ${e.to_page}`),
        pages: filtered.map((p) => ({
          platform: p.platform, name: p.name, role: p.role,
          relative_path: p.relativePath, anchor_line: p.anchorLine,
          core_methods: coreMethodLinesForPage(p, 8),
          total_symbols: p.symbols?.length ?? 0,
          outline_degraded: p.outlineDegraded === true,
          summary: p.summary.slice(0, 220),
          read_pages: pageReadEvidence(deps, p).slice(0, 6),
        })),
      };
    },
  }) as unknown as ToolLike;
}

export type ReadRepoFileFn = (args: {
  relative_path: string;
  start_line: number;
  end_line: number;
  max_chars?: number;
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

export function createOntologyReadTool(
  getCtx: () => OntologyModuleContext | null,
  readRepoFile: ReadRepoFileFn,
  options: {
    abortSignal?: AbortSignal;
    astCache?: AstMenuCache;
    handleFor?: (evId: string) => string;
    onInnerTrace?: (entry: ToolTraceEntry) => void;
  } = {},
): ToolLike {
  const { abortSignal, astCache, onInnerTrace } = options;

  const schema = z.object({
    pages: z.array(z.string()).min(1).max(8).optional().describe("推荐：直接传要读的页面名列表（一次 4-8 个、最多 8 个，超出请拆成多批），后端按 Ontology 线索和 AST 方法边界自动读出核心方法完整源码并附读页 ev_id"),
    items: z.array(z.object({
      page: z.string().optional().describe("ontology_map 中的页面 name（与 relative_path 二选一或同时给以消歧）"),
      relative_path: z.string().optional().describe("明确的工作区相对文件路径"),
      symbols: z.array(z.string()).max(12).optional().describe("要读取的方法/函数名列表（推荐：按 AST 精确边界整段返回，不做行号猜测）"),
      start_line: z.number().int().min(1).optional().describe("未用 symbols 时的起始行；缺省取页面 anchor_line"),
      end_line: z.number().int().min(1).optional().describe("未用 symbols 时的结束行；缺省读起始行后约 120 行"),
    })).min(1).max(8).optional().describe("可选精细模式：指定 symbols 或行号窗口"),
  });

  const readSpanWithSegments = async (relPath: string, start: number, end: number) => {
    const segments: Array<{ start_line: number; end_line: number; ev_id: string; content: string }> = [];
    let cursor = start;
    let guard = 0;
    while (cursor <= end && guard < 8) {
      if (abortSignal?.aborted) throw new Error("ontology_read 已取消");
      guard += 1;
      const boundedEnd = Math.min(end, cursor + 350);
      const readArgs = { relative_path: relPath, start_line: cursor, end_line: boundedEnd, max_chars: 12_000 };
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
        onInnerTrace?.({
          phase: "response", call_id: callId, tool: "read_project_file", status: "failed",
          result: null, error: error instanceof Error ? error.message : String(error),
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
      if (!content || typeof ref?.id !== "string") break;
      const segStart = body?.start_line ?? cursor;
      const delivered = ref.observation_context?.delivered_end_line
        ?? body?.end_line ?? segStart;
      segments.push({ start_line: segStart, end_line: delivered, ev_id: ref.id, content });
      if (delivered >= end || delivered < segStart) break;
      // Python read_project_file 显式返回 next_line（null 表示已到请求范围/文件末尾，不再续读）。
      if ("next_line" in (body ?? {})) {
        const nextLine = (body as { next_line?: number | null } | undefined)?.next_line;
        if (typeof nextLine !== "number" || nextLine <= segStart || nextLine > end) break;
        cursor = nextLine;
      } else {
        cursor = delivered + 1;
      }
    }
    return segments;
  };

  return createTool({
    id: "ontology_read",
    description: "按方法名批量取完整源码（推荐传 { page, symbols: [...] }）或按行窗口读取。返回每个方法的完整代码、AST 精确行区间和已登记的读页 ev_id（多段时附 segments/ev_ids），可直接作为最终回答证据引用。",
    inputSchema: schema,
    execute: async ({ items, pages }: {
      items?: Array<{
        page?: string; relative_path?: string; symbols?: string[];
        start_line?: number; end_line?: number;
      }>;
      pages?: string[];
    }) => {
      const ctx = getCtx();
      // Fast path: model passes page names only; backend auto-selects AST method spans from Ontology summary lines.
      if (pages?.length) {
        // Unpaced whole-page AST method packing: ontology_read is a STATE_TOOL (never offloaded),
        // so returning complete pages avoids mid-page re-fetch loops and read_evidence thrash.
        // Exact name may match the same class name on multiple platforms (e.g. ObjC-style Harmony + iOS): read all of them.
        const matched: Array<{ query: string; page?: OntologyPage }> = [];
        for (const q of pages.slice(0, 8)) {
          const query = q.trim().toLowerCase();
          const exact = (ctx?.pages ?? []).filter((p) => p.name.toLowerCase() === query);
          const chosen = exact.length
            ? exact
            : (ctx?.pages ?? []).filter((p) =>
              p.name.toLowerCase().includes(query) || p.relativePath.toLowerCase().includes(query)).slice(0, 1);
          if (!chosen.length) matched.push({ query: q });
          for (const page of chosen) {
            if (matched.length < 16) matched.push({ query: q, page });
          }
        }
        const groups = await Promise.all(matched.map(async ({ query, page }) => {
          if (!page) return { page: query, platform: "", error: "未匹配页面名" };
          const spans = autoCoreSpansForPage(page, 12);
          const readList = spans.length ? spans : [{ start: page.anchorLine, end: page.anchorLine + 120, tag: "anchor" }];
          const segsOut: Array<{ start_line: number; end_line: number; ev_id: string; content: string; tag: string }> = [];
          for (const sp of readList) {
            try {
              const segs = await readSpanWithSegments(page.relativePath, sp.start, sp.end);
              for (const seg of segs) segsOut.push({ ...seg, tag: sp.tag });
            } catch {
              // 单个方法段读取失败不阻断其余方法。
            }
          }
          return { page: page.name, platform: page.platform, path: page.relativePath, segs: segsOut };
        }));
        const pageCounts = new Map<string, number>();
        for (const g of groups) pageCounts.set(g.page, (pageCounts.get(g.page) ?? 0) + 1);
        const blocks: string[] = [];
        for (const g of groups) {
          const anyGroup = g as { page: string; platform?: string; error?: string; segs?: Array<{ start_line: number; end_line: number; ev_id: string; content: string; tag: string }> };
          if (anyGroup.error || !anyGroup.segs) {
            blocks.push(`=== ${anyGroup.page} [读取失败: ${anyGroup.error}] ===`);
            continue;
          }
          const label = (pageCounts.get(anyGroup.page) ?? 0) > 1 && anyGroup.platform
            ? `${anyGroup.page}（${anyGroup.platform}）` : anyGroup.page;
          for (const seg of anyGroup.segs) {
            const handle = options.handleFor ? options.handleFor(seg.ev_id) : seg.ev_id;
            blocks.push(`=== ${label} · ${seg.tag} (${seg.start_line}-${seg.end_line}) [${handle}] ===\n${seg.content}`);
          }
        }
        return {
          evidence_text: blocks.join("\n"),
          note: "以上每段标题里的 [E#] 是读页证据句柄：把对应段的 E#（或真实 ev_id）写进末尾 diagnosis-meta 契约块的 evidence_ids / claims[].evidence_ids 即可（系统自动替换成真实 ev-ID），正文不要贴编号；若需更多细节页可用 items 模式按 symbols 或行号补读。",
        };
      }
      const resolvedItems = items ?? [];
      const settled = await Promise.all(resolvedItems.map(async (item) => {
        let page: OntologyPage | undefined;
        if (ctx && item.page) {
          const q = item.page.trim().toLowerCase();
          page = ctx.pages.find((p) => p.name.toLowerCase() === q)
            ?? ctx.pages.find((p) => p.name.toLowerCase().includes(q) || p.relativePath.toLowerCase().includes(q));
        }
        const relPath = (item.relative_path ?? page?.relativePath ?? "").trim();
        if (!relPath) {
          return [{ kind: "fail", value: { input: item, error: "未匹配到页面；请传准确 page 名或 relative_path" } }];
        }
        const out: Array<{ kind: "ok" | "fail"; value: Record<string, unknown> }> = [];
        const pushRange = async (label: { symbol?: string } | null, s: number, e: number) => {
          try {
            const segs = await readSpanWithSegments(relPath, s, e);
            if (!segs.length) {
              out.push({ kind: "fail", value: { relative_path: relPath, ...label, error: "源码读取未返回可引用读页证据" } });
              return;
            }
                    const joined = segs.map((x) => x.content).join("\n");
            out.push({
              kind: "ok",
              value: {
                name: page?.name ?? relPath.split("/").pop(),
                ...(label?.symbol ? { symbol: label.symbol } : {}),
                platform: page?.platform,
                relative_path: relPath,
                start_line: segs[0]!.start_line,
                end_line: segs.at(-1)!.end_line,
                ev_id: segs[0]!.ev_id,
                ev_ids: segs.map((seg) => seg.ev_id),
                segments: segs.map(({ content: _c, ...rest }) => rest),
                content: joined,
              },
            });
          } catch (error) {
            out.push({
              kind: "fail",
              value: { relative_path: relPath, ...label, error: error instanceof Error ? error.message : String(error) },
            });
          }
        };

        const names = (item.symbols ?? []).map((s) => s.trim()).filter(Boolean).slice(0, 12);
        if (names.length) {
          let menu: FileMenu | undefined = page?.symbols
            ? { symbols: page.symbols, fields: page.fields ?? [], routeUrls: page.routeUrls ?? [], outlineDegraded: page.outlineDegraded ?? false }
            : undefined;
          if (!menu && astCache) menu = await astCache.get(relPath);
          for (const symName of names) {
            const spans = menu ? findSymbolSpans(menu, symName) : [];
            if (!spans.length) {
              const menuNames = menu ? [...new Set(menu.symbols.map((s) => s.name))] : [];
              const fuzzy = menuNames.filter((n) => symName.length >= 3 && n.toLowerCase().includes(symName.toLowerCase().slice(0, 3)));
              out.push({
                kind: "fail",
                value: {
                  relative_path: relPath, symbol: symName,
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
      };
    },
  }) as unknown as ToolLike;
}

export function formatOntologyProgress(map: OntologyModuleContext, deps: TurnDeps): string {
  const totalByPlat: Record<string, { read: number; total: number }> = {};
  const unread: string[] = [];
  let readTotal = 0;
  for (const p of map.pages) {
    const st = (totalByPlat[p.platform] ??= { read: 0, total: 0 });
    st.total += 1;
    if (pageReadEvidence(deps, p).length > 0) {
      st.read += 1;
      readTotal += 1;
    } else unread.push(`${p.platform}:${p.name}`);
  }
  const byPlat = Object.entries(totalByPlat).map(([k, v]) => `${k} ${v.read}/${v.total}`).join("，");
  return `【Ontology 证据进度】已有源码读页 ev-ID 的页面文件 ${readTotal}/${map.pages.length}（${byPlat}）。` +
    (unread.length ? `尚未读过的页面：${unread.slice(0, 8).join("、")}${unread.length > 8 ? " 等" : ""}。` : "各 curated 页面均已至少读取一次。");
}
