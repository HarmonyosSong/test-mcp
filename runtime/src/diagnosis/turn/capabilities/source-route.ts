import {
  SourceRouteTracker,
  SourceScopeRouteRuntime,
  wrapListToolWithRoute,
  wrapOutlineToolWithRoute,
  wrapReadToolWithRoute,
  wrapSearchToolWithRoute,
  wrapSymbolSearchToolWithRoute,
  wrapTraceToolWithRoute,
  type SourceRouteModuleHint,
  type SourceRouteTableComponent,
} from "../../source-scope-router.js";
import type { DiagnosisCapability, ToolLike } from "../capability.js";
import type { TurnDeps } from "../deps.js";
import {
  buildOntologyModuleContext,
  formatOntologyGuide,
  formatOntologyProgress,
  type OntologyModuleContext,
} from "../ontology.js";

type RawToolMap = Record<string, ToolLike>;

type SourceRoutePromptContext = {
  componentName?: string;
  moduleId?: string;
  moduleName?: string;
  pageName?: string;
  pageRoute?: string;
  pageSource?: string | null;
  routeConfidence?: string;
  manifestSource?: string;
  fallbackReason?: string;
  allowedFiles?: readonly string[];
  primaryFiles?: readonly string[];
  dependencyFiles?: readonly string[];
  sharedFiles?: readonly string[];
  routeScope?: {
    dependencyHops?: number;
    dependencyEdgeCounts?: Record<string, number>;
    externalOrUnknown?: readonly unknown[];
  };
};

function routeComponentNames(files: readonly string[]): string[] {
  const names = new Set<string>();
  for (const file of files) {
    const parts = file.replaceAll("\\", "/").replace(/^\.\//, "").split("/").filter(Boolean);
    if (!parts.length) continue;
    const first = parts[0]!.toLowerCase();
    if ((first === "pods" || first === "pod" || first === "components") && parts.length > 2) {
      names.add(parts[1]!);
    } else if (parts.length > 1) {
      names.add(parts[0]!);
    }
  }
  return [...names];
}

export function sourceRouteScopePrompt(
  context: SourceRoutePromptContext | null | undefined,
  fallback: { componentName: string; scopePath: string; pageRoute: string; moduleName?: string },
): string | null {
  const allowedFiles = (context?.allowedFiles ?? [])
    .filter((path): path is string => typeof path === "string" && path.trim().length > 0)
    .map((path) => path.trim());
  const componentName = context?.componentName || fallback.componentName || "未知组件";
  const moduleName = context?.moduleName || fallback.moduleName || "";
  const filesPart = allowedFiles.length ? allowedFiles.slice(0, 12).join("、") : "（无）";
  const dependencyFiles = (context?.dependencyFiles ?? []).filter((path): path is string => typeof path === "string" && path.trim().length > 0);
  const sharedFiles = (context?.sharedFiles ?? []).filter((path): path is string => typeof path === "string" && path.trim().length > 0);
  const edgeCounts = Object.entries(context?.routeScope?.dependencyEdgeCounts ?? {})
    .map(([type, count]) => `${type}:${count}`).join("、");
  const scopeMeta = [
    context?.routeConfidence ? `路由置信度 ${context.routeConfidence}` : "",
    context?.manifestSource ? `页面/模块来源 ${context.manifestSource}` : "",
    `primary ${context?.primaryFiles?.length ?? 0} 个`,
    `dependency ${dependencyFiles.length} 个（${context?.routeScope?.dependencyHops ?? 0} 跳${edgeCounts ? `，边 ${edgeCounts}` : ""}）`,
    `shared ${sharedFiles.length} 个`,
    `unknown ${context?.routeScope?.externalOrUnknown?.length ?? 0} 个（未自动纳入）`,
  ].filter(Boolean).join("；");
  const evidenceRule = "证据纪律：关键调用、分支、返回值、赋值或路由注册结论旁必须标明来源文件和行号（如 Foo.ets:58），并引用覆盖该行的 read_project_file 读取页 ev-ID；search_project_text 命中只用于定位，不能作为实现/调用点/分支证据。若引用的行尚未被读取页覆盖，先 read_project_file 读取对应行（含上下文）后再作答。检索时直接使用默认/宽泛 file_glob（如 **/*），系统会把 allowedFiles 传到后端收窄范围；只有确实需要改变范围时才显式传窄 file_glob（系统会保留并记录 explicit_scope_preserved）。";
  if (moduleName) {
    const componentNames = routeComponentNames(allowedFiles);
    const componentsPart = componentNames.length ? componentNames.join("、") : componentName;
    return `【模块路由范围】模块 ${moduleName}；组件 ${componentsPart}；范围：${scopeMeta}；允许文件：${filesPart}。${dependencyFiles.length ? `依赖文件：${dependencyFiles.slice(0, 12).join("、")}。` : ""}${sharedFiles.length ? `共享文件：${sharedFiles.slice(0, 8).join("、")}。` : ""}范围外读取会被记录为 out_of_scope_read；若证据确实需要，可回退读取并说明原因。${evidenceRule}`;
  }
  const pageName = context?.pageName
    || (fallback.scopePath ? fallback.scopePath.split("/").filter(Boolean).pop() : "")
    || "当前页面";
  const pageRoute = context?.pageRoute || fallback.pageRoute || "";
  const routeSuffix = pageRoute ? `（${pageRoute}）` : "";
  return `【页面路由范围】组件 ${componentName} / 页面 ${pageName}${routeSuffix}；范围：${scopeMeta}；允许检索与优先读取的文件：${filesPart}。${dependencyFiles.length ? `依赖文件：${dependencyFiles.slice(0, 12).join("、")}。` : ""}${sharedFiles.length ? `共享文件：${sharedFiles.slice(0, 8).join("、")}。` : ""}范围外读取会被记录为 out_of_scope_read；若证据确实需要，可回退读取并说明原因。${evidenceRule}`;
}

const ROUTE_WRAPPERS: Record<string, (tool: ToolLike, runtime: SourceScopeRouteRuntime) => ToolLike> = {
  list_project_files: wrapListToolWithRoute,
  read_project_file: wrapReadToolWithRoute,
  search_project_text: wrapSearchToolWithRoute,
  search_code_symbols: wrapSymbolSearchToolWithRoute,
  get_code_outline: wrapOutlineToolWithRoute,
  trace_code_path: wrapTraceToolWithRoute,
};

export interface SourceRouteCapabilityOptions {
  enabled: boolean;
  question: string;
  rawRepositoryTools?: RawToolMap;
  routeTable?: readonly SourceRouteTableComponent[];
  routeModules?: readonly SourceRouteModuleHint[];
  signal?: AbortSignal;
}

/**
 * Ontology / 页面模块路由 Capability：
 * - 负责路由初始化、范围提示注入与源码工具包装；
 * - 路由包装位于 RoundGuard 外层（与既有行为一致）；
 * - 内部自动调用的 raw 工具不包装，避免递归。
 */
export class SourceRouteCapability implements DiagnosisCapability {
  readonly id = "source-scope-route";
  readonly tracker: SourceRouteTracker;
  readonly runtime: SourceScopeRouteRuntime;
  private readonly enabled: boolean;
  private readonly routeModules: readonly SourceRouteModuleHint[];
  private readonly rawRepositoryTools?: RawToolMap;

  constructor(options: SourceRouteCapabilityOptions) {
    this.enabled = options.enabled;
    this.routeModules = options.routeModules ?? [];
    this.rawRepositoryTools = options.rawRepositoryTools;
    this.tracker = new SourceRouteTracker(options.enabled);
    this.runtime = new SourceScopeRouteRuntime({
      question: options.question,
      enabled: options.enabled,
      rawTools: options.rawRepositoryTools,
      tracker: this.tracker,
      routeTable: options.routeTable,
      routeModules: options.routeModules,
      signal: options.signal,
    });
  }

  async init(): Promise<void> {
    if (!this.enabled) return;
    try {
      await this.runtime.prepare();
    } catch {
      // 路由仅作范围提示，失败时回退到现有工具行为。
    }
  }

  wrapTool(ctx: TurnDeps, server: string, name: string, tool: ToolLike): ToolLike {
    // Ontology 合并快照三端都在主槽 incident：模型直读/直搜传 target=android/ios/compare 会被路由到
    // 未绑定子槽报 unbound。这里统一剥离 target 走主槽，物理端归属由 file_platform（扩展名）记录。
    if (ctx.ontology && server === "repository" && tool.execute
      && (name === "read_project_file" || name === "search_project_text" || name === "list_project_files")) {
      const inner = tool.execute.bind(tool) as (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
      const normalized: ToolLike = {
        ...tool,
        execute: async (args: Record<string, unknown>, context: unknown) => {
          const { target: _target, ...rest } = args ?? {};
          return inner(rest, context);
        },
      };
      const wrapper = this.enabled ? ROUTE_WRAPPERS[name] : undefined;
      return wrapper ? wrapper(normalized, this.runtime) : normalized;
    }
    if (!this.enabled || server !== "repository") return tool;
    const wrapper = ROUTE_WRAPPERS[name];
    return wrapper ? wrapper(tool, this.runtime) : tool;
  }

  wrapCandidateRawTools(): RawToolMap | undefined {
    if (!this.rawRepositoryTools) return undefined;
    const copy: RawToolMap = { ...this.rawRepositoryTools };
    if (!this.enabled) return copy;
    for (const name of ["search_code_symbols", "get_code_outline", "trace_code_path"] as const) {
      if (copy[name]) copy[name] = ROUTE_WRAPPERS[name]!(copy[name], this.runtime);
    }
    return copy;
  }

  routeScopeSystemPrompt(): string | null {
    if (!this.enabled) return null;
    const routeState = this.tracker.state();
    if (!routeState.hit) return null;
    const routeContext = this.runtime.navigationContext();
    const allowedFiles = routeContext?.allowedFiles ?? [];
    if (routeState.scopeKind !== "page" && allowedFiles.length === 0) return null;
    return sourceRouteScopePrompt(routeContext, {
      componentName: routeState.componentName,
      scopePath: routeState.scopePath,
      pageRoute: routeState.pageRoute,
      moduleName: routeState.moduleName,
    });
  }

  buildOntologyForRun(): OntologyModuleContext | null {
    if (!this.enabled) return null;
    const routeState = this.tracker.state();
    if (!routeState.hit || routeState.scopeKind !== "module") return null;
    const moduleHint = this.routeModules.find((m) =>
      (routeState.moduleId && m.id === routeState.moduleId) || m.name === routeState.moduleName);
    if (!moduleHint) return null;
    const allowedFiles = this.runtime.navigationContext()?.allowedFiles ?? [];
    return buildOntologyModuleContext(moduleHint, allowedFiles);
  }

  systemSections(ctx: TurnDeps): string[] {
    if (ctx.ontology) {
      return [formatOntologyGuide(ctx.ontology), formatOntologyProgress(ctx.ontology, ctx)];
    }
    const note = this.routeScopeSystemPrompt();
    return note ? [note] : [];
  }
}
