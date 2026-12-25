import {
  decideSearchNavigationCandidate,
  enrichSearchProjectTextResult,
  SearchNavigationCandidateTracker,
} from "../../search-navigation-candidates.js";
import type { DiagnosisCapability, ToolLike } from "../capability.js";
import type { SourceRouteCapability } from "./source-route.js";
import type { TurnDeps } from "../deps.js";

/**
 * 搜索结果 AST 关系候选附带：包装在路由包装外层。
 * 候选只是导航线索，不进入观测注册表；隐藏索引查询不计入模型工具调用。
 */
export class SearchCandidatesCapability implements DiagnosisCapability {
  readonly id = "search-navigation-candidates";
  readonly tracker = new SearchNavigationCandidateTracker();
  sourceAstHiddenCalls = 0;
  sourceAstHiddenDurationMs = 0;

  private readonly deps: TurnDeps;
  private readonly inputOptIn: boolean;
  private readonly signal?: AbortSignal;
  private readonly sourceRoute: SourceRouteCapability;
  private candidateTools: Record<string, ToolLike | undefined> = {};

  constructor(options: {
    deps: TurnDeps;
    enabledByInput: boolean;
    signal?: AbortSignal;
    sourceRoute: SourceRouteCapability;
  }) {
    this.deps = options.deps;
    this.inputOptIn = options.enabledByInput;
    this.signal = options.signal;
    this.sourceRoute = options.sourceRoute;
  }

  initCandidateTools(tools: Record<string, ToolLike | undefined>): void {
    this.candidateTools = tools;
  }

  wrapTool(_ctx: TurnDeps, server: string, name: string, tool: ToolLike): ToolLike {
    if (server !== "repository" || name !== "search_project_text" || !tool.execute) return tool;
    const inner = tool.execute.bind(tool) as (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
    const owner = this;
    return {
      ...tool,
      execute: async (args: Record<string, unknown>, context: unknown) => {
        const response = await inner(args, context);
        const routeContext = owner.sourceRoute.runtime.navigationContext() ?? undefined;
        const decision = decideSearchNavigationCandidate(
          owner.deps.currentQuestion,
          owner.deps.investigationScopeAssessment,
          routeContext,
        );
        const candidateEnabled = owner.inputOptIn && owner.deps.platforms.length < 2;
        if (!candidateEnabled) {
          owner.tracker.record({
            decision, attached: false,
            fallbackReason: decision.eligible ? "candidate_disabled" : "not_eligible",
            chars: 0, tokenEstimate: 0,
          });
          return response;
        }
        if (decision.eligible && owner.tracker.enrichmentCount() >= 3) {
          owner.tracker.record({
            decision, attached: false, fallbackReason: "candidate_budget_exhausted", chars: 0, tokenEstimate: 0,
          });
          return response;
        }
        const contextSignal = typeof context === "object" && context !== null && "abortSignal" in context
          ? (context as { abortSignal?: AbortSignal }).abortSignal
          : undefined;
        const enrichStarted = Date.now();
        const enriched = await enrichSearchProjectTextResult({
          decision,
          query: typeof args.query === "string" ? args.query : "",
          response,
          tools: owner.candidateTools,
          searchArgs: args,
          abortSignal: owner.signal ?? contextSignal,
          routeContext,
        });
        owner.sourceAstHiddenCalls += 1;
        owner.sourceAstHiddenDurationMs += Math.max(0, Date.now() - enrichStarted);
        owner.tracker.record(enriched.outcome);
        return enriched.response;
      },
    };
  }

  onToolResult(_ctx: TurnDeps, result: { name: string; args: Record<string, unknown>; value: unknown; kind: "result" | "error" }): void {
    if (result.kind === "result" && result.name === "read_project_file") {
      this.tracker.onRead(result.name, result.args, result.value);
    }
  }
}
