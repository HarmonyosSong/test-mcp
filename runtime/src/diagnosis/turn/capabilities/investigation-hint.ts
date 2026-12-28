import { investigationHint } from "../../investigation-plan.js";
import { asksServerOutcome } from "../../request-evidence.js";
import { assessInvestigationScope } from "../../investigation-scope.js";
import { evidencedPlatformsOf } from "../../source-binding.js";
import { isRelevantObservation } from "../../investigation.js";
import { appVersions, versionAdvice } from "../../../capabilities/version-evidence.js";
import type { DiagnosisCapability } from "../capability.js";
import type { TurnDeps } from "../deps.js";

/**
 * 非源码主干会话（纯日志/知识排查）的动态调查提示与范围评估：
 * 只输出固定模板和计数到 system 消息，不把工具正文或模型笔记升级为指令；
 * 源码 Ontology 主干（codeBackbone）下不注入。
 */
export class InvestigationHintCapability implements DiagnosisCapability {
  readonly id = "investigation-hint";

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
    const hint = investigationHint({
      scope: ctx.investigationScopeAssessment,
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
    const sections = hint ? [hint] : [];
    const versionPair = ctx.platforms.length < 2 && appVersions(ctx.currentQuestion).conflict;
    if (versionPair) sections.push(versionAdvice(versionPair));
    return sections;
  }
}
