import { investigationHint } from "../../investigation-plan.js";
import { asksServerOutcome } from "../../request-evidence.js";
import { assessInvestigationScope } from "../../investigation-scope.js";
import { assessSourceNavigation, NavigationObservationTracker } from "../../source-navigation-plan.js";
import { evidencedPlatformsOf } from "../../source-binding.js";
import { isRelevantObservation } from "../../investigation.js";
import { appVersions, versionAdvice } from "../../../capabilities/version-evidence.js";
import type { DiagnosisCapability } from "../capability.js";
import type { TurnDeps } from "../deps.js";

/**
 * 动态调查提示与调查范围评估：每步重新计算 investigationScope 与导航建议，
 * 只输出固定模板和计数到 system 消息，不把工具正文或模型笔记升级为指令。
 */
export class InvestigationPlanCapability implements DiagnosisCapability {
  readonly id = "investigation-plan";
  readonly navigationTracker = new NavigationObservationTracker();
  private readonly enabled: boolean;

  constructor(options: { enabled: boolean }) {
    this.enabled = options.enabled;
  }

  systemSections(ctx: TurnDeps): string[] {
    if (ctx.codeBackbone) return [];
    const guard = ctx.guard;
    const input = ctx.input;
    const covered = ctx.platforms.length > 1 && guard.stats.attempts
      ? evidencedPlatformsOf(ctx.registry.entries.values(), input.conversation, guard.emptySearches, input.sourceHolder)
      : undefined;
    ctx.investigationScopeAssessment = assessInvestigationScope(
      ctx.currentQuestion, ctx.scopeEvidence(), ctx.investigationScopeAssessment,
    );
    const navigationPlan = this.enabled
      ? assessSourceNavigation(ctx.currentQuestion, ctx.investigationScopeAssessment)
      : undefined;
    const hint = investigationHint({
      scope: ctx.investigationScopeAssessment,
      navigation: navigationPlan,
      request: ctx.targetRequests.length
        ? {
            targets: ctx.targetRequests,
            matched: ctx.matchedRequests(),
            ambiguousAttempt: ctx.unresolvedAttempt(),
            serverOutcome: asksServerOutcome(ctx.currentQuestion),
          }
        : undefined,
      progress: ctx.progress,
      missing: covered ? ctx.platforms.filter((platform) => !covered.has(platform)) : [],
      logIncomplete: ctx.coverage.logIncomplete,
      stalled: guard.stalled,
      observed: [...ctx.observedIds].some((id) => isRelevantObservation(ctx.registry.get(id)!, input.conversation)),
      callsLeft: ctx.toolCallLimit - guard.stats.attempts,
      failuresLeft: ctx.maxToolFailures - guard.stats.failures,
      millisecondsLeft: input.softDeadlineAt == null ? undefined : input.softDeadlineAt - Date.now(),
    });
    if (navigationPlan?.suggested && hint.includes(navigationPlan.hint)) {
      this.navigationTracker.markSuggested();
    }
    const sections = hint ? [hint] : [];
    const versionPair = ctx.platforms.length < 2 && appVersions(ctx.currentQuestion).conflict;
    if (versionPair) sections.push(versionAdvice(versionPair));
    return sections;
  }

  onModelToolCall(_ctx: TurnDeps, call: { id: string; name: string; args: Record<string, unknown> }): void {
    this.navigationTracker.markNavigationCall(call.name);
  }

  onToolResult(ctx: TurnDeps, result: {
    id: string; name: string; args: Record<string, unknown>; value: unknown; kind: "result" | "error";
  }): void {
    if (result.kind === "error") {
      if (result.name === "search_code_symbols" || result.name === "get_code_outline" || result.name === "trace_code_path") {
        this.navigationTracker.onNavigationResult(result.name, ctx.modelToolArgs.get(result.id) ?? result.args, { error: true });
      }
      return;
    }
    if (result.name === "search_code_symbols" || result.name === "get_code_outline" || result.name === "trace_code_path") {
      this.navigationTracker.onNavigationResult(result.name, result.args, result.value);
    } else if (result.name === "search_project_text") {
      this.navigationTracker.onTextSearch(result.name, result.args);
    } else if (result.name === "read_project_file") {
      this.navigationTracker.onRead(result.name, result.args, result.value);
    }
  }
}
