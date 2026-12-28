import { SourceRouteTracker, buildSourceScopeRoute, matchSourceRouteModule, type SourceRouteDecision, type SourceRouteModuleHint, type SourceRouteTableComponent } from "../../source-scope-router.js";
import type { DiagnosisCapability, ToolLike } from "../capability.js";
import type { TurnDeps } from "../deps.js";
import {
  buildOntologyModuleContext,
  extractStringListPayload,
  formatOntologyCodeGuide,
  formatOntologyGuide,
  formatOntologyUnboundGuide,
  type OntologyModuleContext,
} from "../ontology.js";

type RawToolMap = Record<string, { execute?: (args: Record<string, unknown>, context?: unknown) => Promise<unknown> }>;

export interface SourceRouteCapabilityOptions {
  question: string;
  rawRepositoryTools?: RawToolMap;
  routeTable?: readonly SourceRouteTableComponent[];
  routeModules?: readonly SourceRouteModuleHint[];
  signal?: AbortSignal;
}

/**
 * Ontology 源码主干装配：
 * - 轮首通过内部 snapshot_file_index 拉取全量排序文本文件索引（只存内存，不进模型上下文）；
 * - 命中模块时按全量索引构建 curated Ontology 页面上下文（页面 relativePath 后续由 ensureContextReady 对齐全量索引）；
 * - 绝不对模型 search_project_text / read_project_file 注入 allowed_files 或过滤结果；
 * - 仅在模块合并快照模式下剥离读/搜工具的 target，避免模型误传 android/ios 落到未绑定子槽。
 */
export class SourceRouteCapability implements DiagnosisCapability {
  readonly id = "source-scope-route";
  readonly tracker: SourceRouteTracker;
  private readonly question: string;
  private readonly rawRepositoryTools?: RawToolMap;
  private readonly routeTable?: readonly SourceRouteTableComponent[];
  private readonly routeModules: readonly SourceRouteModuleHint[];
  private readonly signal?: AbortSignal;

  private files: string[] = [];
  private filesPromise: Promise<string[]> | null = null;
  private ontologyMap: OntologyModuleContext | null = null;
  private decision: SourceRouteDecision | null = null;

  constructor(options: SourceRouteCapabilityOptions) {
    this.question = options.question;
    this.rawRepositoryTools = options.rawRepositoryTools;
    this.routeTable = options.routeTable;
    this.routeModules = options.routeModules ?? [];
    this.signal = options.signal;
    this.tracker = new SourceRouteTracker(true);
  }

  isEnabled(): boolean {
    return true;
  }

  async init(): Promise<void> {
    try {
      await this.ensureFileUniverse();
    } catch {
      // 源码快照未绑定时文件索引可能暂不可得，ontology_map/read 支持轮内绑定后懒加载。
    }
    const decision = buildSourceScopeRoute(this.question, this.files, this.routeTable, this.routeModules);
    this.decision = decision;
    this.tracker.setDecision(decision);
    const moduleHint = this.routeModules.find((m) =>
      (decision.moduleId && m.id === decision.moduleId)
      || (decision.moduleName && m.name === decision.moduleName))
      ?? (decision.scopeKind !== "module" ? matchSourceRouteModule(this.question, this.routeModules).module : undefined);
    if (moduleHint) {
      this.ontologyMap = buildOntologyModuleContext(moduleHint, this.files);
    }
  }

  /** 全量排序文本相对路径；未取到非空列表时不长期缓存，便于轮内 prepare_source 绑定后再取。 */
  async ensureFileUniverse(): Promise<string[]> {
    if (this.files.length) return this.files;
    if (this.filesPromise) return this.filesPromise;
    this.filesPromise = (async () => {
      const started = Date.now();
      try {
        const indexTool = this.rawRepositoryTools?.snapshot_file_index;
        let found: string[] | null = null;
        if (indexTool?.execute) {
          try {
            const raw = await indexTool.execute({ pattern: "**/*", max_files: 50_000 }, { abortSignal: this.signal });
            found = extractStringListPayload(raw, "files");
          } catch {
            found = null;
          }
        }
        if (!found) {
          const listTool = this.rawRepositoryTools?.list_project_files;
          if (listTool?.execute) {
            try {
              const raw = await listTool.execute({ pattern: "**/*", limit: 500 }, { abortSignal: this.signal });
              found = extractStringListPayload(raw, "files");
            } catch {
              found = null;
            }
          }
        }
        if (found?.length) {
          this.files = [...new Set(found)].sort();
        }
        return this.files;
      } finally {
        this.tracker.recordHiddenCall(Date.now() - started);
      }
    })().finally(() => {
      this.filesPromise = null;
    });
    return this.filesPromise;
  }

  buildOntologyForRun(): OntologyModuleContext | null {
    return this.ontologyMap;
  }

  navigationContext(): {
    componentName?: string;
    pageName?: string;
    pageRoute?: string;
    pageSource?: string | null;
    allowedFiles?: readonly string[];
  } | null {
    const d = this.decision;
    if (!d || !d.hit) return null;
    return {
      componentName: d.componentName ?? undefined,
      pageName: d.pageName ?? undefined,
    };
  }

  /** 真实运行时按 sourceHolder 主槽绑定状态判断；未传 holder 的直接 stream 单测沿用原模块态约定。 */
  private isWorkspaceBound(ctx: TurnDeps): boolean {
    const holder = ctx.input.sourceHolder as { bound?: (slot?: string) => boolean } | undefined;
    if (!holder || typeof holder.bound !== "function") return Boolean(ctx.ontology);
    return Boolean(holder.bound("incident"));
  }

  private shouldFallbackUnboundTarget(ctx: TurnDeps, target: unknown): boolean {
    if (target == null) return false;
    const holder = ctx.input.sourceHolder as {
      resolveSlot?: (t: unknown) => { slot: string } | { unbound: unknown };
    } | undefined;
    if (typeof holder?.resolveSlot !== "function") return false;
    try {
      return "unbound" in holder.resolveSlot(target);
    } catch {
      return false;
    }
  }

  wrapTool(ctx: TurnDeps, server: string, name: string, tool: ToolLike): ToolLike {
    const wrapBase = this.isWorkspaceBound(ctx) && server === "repository" && Boolean(tool.execute)
      && (name === "read_project_file" || name === "search_project_text" || name === "list_project_files");
    if (!wrapBase) return tool;
    const stripAll = Boolean(ctx.ontology);
    if (!stripAll) {
      const holder = ctx.input.sourceHolder as { resolveSlot?: unknown } | undefined;
      if (!ctx.codeBackbone || typeof holder?.resolveSlot !== "function") return tool;
    }
    const inner = tool.execute!.bind(tool) as (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
    return {
      ...tool,
      execute: async (args: Record<string, unknown>, context: unknown) => {
        if (!stripAll && !this.shouldFallbackUnboundTarget(ctx, args?.target)) return inner(args ?? {}, context);
        const { target: _target, ...rest } = args ?? {};
        return inner(rest, context);
      },
    };
  }

  systemSections(ctx: TurnDeps): string[] {
    if (ctx.ontology) {
      return [this.isWorkspaceBound(ctx) ? formatOntologyGuide(ctx.ontology) : formatOntologyUnboundGuide(ctx.ontology)];
    }
    return ctx.codeBackbone ? [formatOntologyCodeGuide()] : [];
  }
}
