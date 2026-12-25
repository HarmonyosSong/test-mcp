import type { MessageListInput } from "@mastra/core/agent/message-list";
import type { Agent, ToolsetsInput } from "@mastra/core/agent";
import { getOpikRequestId } from "../../observability/opik-request-context.js";
import { restoreReceipts, groundSourceAnalysis } from "../followup-evidence.js";
import { matchesRequest, sharedSourcePaths } from "../request-evidence.js";
import { platformReferences, bindingHistoryOf, evidencedPlatformsOf } from "../source-binding.js";
import { validateFinalAnswer, type VerdictMarker } from "../final-answer-validator.js";
import { parseFinalEnvelope, type FinalEvidenceClaim } from "../final-envelope.js";
import { buildCommittedCheckpoint, modelMessagesOfStreamOutput, type CheckpointMessage } from "./context-checkpoint.js";
import { isRelevantObservation } from "../investigation.js";
import { assessInvestigationScope } from "../investigation-scope.js";
import { READ_CONCURRENCY } from "../round-guard.js";
import { consumeModelStream } from "./stream-consumer.js";
import type { DiagnosisStreamEvent } from "./types.js";
import type { RoundModelUsage } from "../model-usage.js";
import type { TurnDeps } from "./deps.js";

const MAX_ANSWER_RETRIES = 2;

export interface AnswerLoopOptions {
  deps: TurnDeps;
  agent: Agent;
  guardedToolsets: ToolsetsInput;
  prepareStep: unknown;
  usage: RoundModelUsage;
  watermark: { inputTokens: number | null; cacheReadTokens: number | null; wasAborted: boolean };
  onModelToolCall: (id: string, name: string, args: Record<string, unknown>) => void;
  onToolResult: (result: {
    id: string; name: string; args: Record<string, unknown>;
    value: unknown; isError: boolean; kind: "result" | "error";
  }) => void;
  navigationTracker: import("../source-navigation-plan.js").NavigationObservationTracker;
  searchCandidateTracker: import("../search-navigation-candidates.js").SearchNavigationCandidateTracker;
  receipts: ReturnType<typeof restoreReceipts>;
  receiptTasks: Map<string, string>;
  checkpointBudgetChars: number;
}

export interface AnswerLoopResult {
  finalText: string;
  verdict: VerdictMarker | null;
  checkpoint: CheckpointMessage[];
  claims: FinalEvidenceClaim[];
}

export async function* runAnswerLoop(
  options: AnswerLoopOptions,
  initialHistory: CheckpointMessage[],
  priorCheckpoint: CheckpointMessage[],
): AsyncGenerator<DiagnosisStreamEvent, AnswerLoopResult> {
  const { deps } = options;
  const transcript: CheckpointMessage[] = [...initialHistory];
  let history: CheckpointMessage[] = [...initialHistory];
  // 初始为上一轮已提交检查点；仅 check.ok 成功终态才更新提交，降级/失败不覆盖旧检查点。
  let committedCheckpoint: CheckpointMessage[] = priorCheckpoint.map((m) => ({ ...m }));
  let finalText = "";
  let finalClaims: FinalEvidenceClaim[] = [];
  let verdict: VerdictMarker | null = null;
  for (let answerAttempt = 0; answerAttempt <= MAX_ANSWER_RETRIES; answerAttempt += 1) {
    const lastAttempt = answerAttempt === MAX_ANSWER_RETRIES;
    options.watermark.inputTokens = null;
    options.watermark.cacheReadTokens = null;
    const output = await options.agent.stream(history as unknown as MessageListInput, {
      toolsets: options.guardedToolsets,
      prepareStep: options.prepareStep as never,
      toolCallConcurrency: { limit: READ_CONCURRENCY, strategy: "called" },
      abortSignal: deps.input.abortSignal,
      maxSteps: 96,
      tracingOptions: {
        metadata: {
          conversation_id: deps.input.conversation.id,
          conversation_created_at: deps.input.conversation.created_at ?? null,
          message_id: deps.input.messageId ?? null,
          x_opik_request_id: getOpikRequestId() ?? null,
        },
      },
    });
    const consumeGen = consumeModelStream(output, {
      deps,
      usage: options.usage,
      watermark: options.watermark,
      onModelToolCall: options.onModelToolCall,
      onToolResult: options.onToolResult,
    });
    let cStep = await consumeGen.next();
    while (!cStep.done) {
      yield cStep.value;
      cStep = await consumeGen.next();
    }
    const rawBuffered = deps.expandHandles(cStep.value.bufferedText);
    const envelope = parseFinalEnvelope(rawBuffered);
    let bodyText = envelope.displayText;
    const calledTools = new Set([...deps.steps.values()]
      .filter((event) => event.status === "completed")
      .map((event) => event.tool)
      .filter((name): name is string => Boolean(name)));
    const bindingHistory = bindingHistoryOf(deps.steps.values(), deps.input.conversation);
    const evidencedPlatforms = evidencedPlatformsOf(deps.registry.entries.values(), deps.input.conversation, deps.guard.emptySearches, deps.input.sourceHolder);
    // 多端“已有观测”口径只算真实源码读页，不把 search_project_text 命中当作已读证据。
    const roundReferences = deps.platforms.length > 1
      ? platformReferences(
          [...deps.observedIds].map((id) => deps.registry.get(id)!).filter((e) => e && e.source === "mcp:read_project_file"),
          deps.input.conversation,
          deps.input.sourceHolder,
        )
      : undefined;
    if (deps.platforms.length < 2 && !Object.keys(deps.input.conversation.compare_sources ?? {}).length &&
        /判定\s*[:：]\s*证据不足/.test(bodyText) && envelope.evidenceIds.length === 0 && !/\bev-/.test(bodyText)) {
      const reads = [...deps.registry.entries.values()].filter((entry) => isRelevantObservation(entry, deps.input.conversation));
      const grounded = groundSourceAnalysis(bodyText, reads);
      if (grounded) bodyText = grounded.text;
    }
    deps.investigationScopeAssessment = assessInvestigationScope(deps.currentQuestion, deps.scopeEvidence(), deps.investigationScopeAssessment);
    const check = validateFinalAnswer(bodyText, deps.registry, {
      targetRequests: deps.targetRequests,
      ambiguousAttempt: deps.unresolvedAttempt(),
      missingIncident: deps.missingIncident,
      sharedPaths: sharedSourcePaths(deps.currentQuestion),
      platformReferences: roundReferences,
      investigationScope: deps.investigationScopeAssessment,
      navigation: options.navigationTracker.state(),
      searchCandidates: options.searchCandidateTracker.state(),
      calledTools,
      scope: deps.input.conversation,
      deviceCoverage: deps.coverage.covers(bodyText),
      incidentReported: deps.incidentReported,
      structuredEvidenceIds: envelope.hasEnvelope ? envelope.evidenceIds : undefined,
      consultationRequested: envelope.consultationRequested,
      serverClaim: envelope.serverClaim,
      logQueries: deps.logQueries,
      searchBothWithCloud: deps.searchBothWithCloud,
      question: deps.currentQuestion,
      requireReadPageCitation: true,
      readHandleCatalog: deps.shortRefs.size
        ? [...deps.shortRefs.entries()].slice(0, 40).map(([h, ev]) => `${ev}（句柄${h}）`).join("、")
        : undefined,
      platformQuestion: deps.bindingQuestion,
      bindingHistory,
      evidencedPlatforms,
    });
    const sourceReadRejected = !check.ok && check.code === "source_read_citation";
    const serverClaimRejected = !check.ok && check.code === "server_claim_without_remote_evidence";
    if (sourceReadRejected) deps.counters.sourceReadValidationTriggers += 1;
    if (serverClaimRejected) deps.counters.serverClaimWithoutRemoteEvidence += 1;
    if (!check.ok) deps.input.onFixtureRejection?.(check.feedback);
    // 终稿校验第一次失败允许补读重答；最后一次失败不再扩大检索，按已有真实观测降级或兜底。
    const finalFailure = lastAttempt;
    if (check.ok || finalFailure) {
      if (check.ok && deps.counters.sourceReadValidationTriggers > 0) {
        deps.counters.sourceReadValidationRecovered = 1;
      }
      if (!check.ok && sourceReadRejected && finalFailure) {
        deps.counters.sourceReadValidationFallbacks = 1;
      }
      if (check.ok && deps.counters.serverClaimWithoutRemoteEvidence > 0) {
        if (deps.serverConsultToolCalled()) deps.counters.serverConsultRecovered = 1;
        else deps.counters.serverClaimDowngraded = 1;
      }
      if (!check.ok && serverClaimRejected && lastAttempt) {
        deps.counters.serverConsultFallbacks = 1;
      }
      verdict = check.ok ? check.verdict : null;
      if (deps.unresolvedAttempt()) {
        deps.coverage.gaps.add("同一编号的不同 attempt 出现不同分支，请补充目标尝试序号或准确时间。");
        deps.updateProgress();
      }
      if (deps.targetRequests.length && deps.matchedRequests() < deps.targetRequests.length) {
        const missing = deps.requestMatches().flatMap((entries, i) => entries.length ? [] : [i + 1]);
        deps.coverage.gaps.add("第" + missing.join("、") + "个目标 " + deps.targetRequests[0]!.field + " 缺少精确匹配的现场证据，其他请求仅供对照。");
        deps.updateProgress();
      }
      const draftHasObservation = envelope.evidenceIds.some((id) => deps.registry.has(id))
        || [...deps.registry.entries.keys()].some((id) => bodyText.includes(id));
      finalText = check.ok || draftHasObservation
        ? bodyText
        : "判定：证据不足\n现有回答未通过证据校验，暂时无法给出可靠结论。请核对发生时间、客户端版本和相关日志后继续调查。";
      if (check.ok) {
        committedCheckpoint = buildCommittedCheckpoint(
          modelMessagesOfStreamOutput(output),
          finalText,
          initialHistory,
          options.checkpointBudgetChars,
        );
      }
      finalClaims = check.ok || draftHasObservation
        ? envelope.claims
            .map((claim) => ({ text: claim.text, evidence_ids: claim.evidence_ids.filter((id) => deps.registry.has(id)) }))
            .filter((claim) => claim.text.length > 0 || claim.evidence_ids.length > 0)
        : [];
      if (finalText) yield { type: "text", delta: finalText };
      transcript.push({ role: "assistant", content: finalText });
      break;
    }
    deps.counters.validationRetries += 1;
    if (sourceReadRejected) deps.counters.sourceReadValidationRetries += 1;
    transcript.push({ role: "assistant", content: rawBuffered }, { role: "user", content: check.feedback });
    const selected = new Map<string, string>();
    for (const entries of deps.requestMatches()) {
      for (const entry of entries.slice(-2)) selected.set(entry.id, "");
    }
    for (const [platform, ids] of roundReferences ?? []) {
      const recent = [...ids].reverse().sort((a, b) => Number(deps.registry.get(b)?.source === "mcp:read_project_file") - Number(deps.registry.get(a)?.source === "mcp:read_project_file"));
      for (const id of recent.slice(0, 3)) selected.set(id, platform);
    }
    const restEntries = [...deps.registry.entries.values()].reverse();
    restEntries.sort((a, b) => Number(b.source === "mcp:read_project_file") - Number(a.source === "mcp:read_project_file"));
    const catalogLimit = 60;
    for (const entry of restEntries) {
      if (selected.size >= catalogLimit) break;
      if (!selected.has(entry.id) && isRelevantObservation(entry, deps.input.conversation)) selected.set(entry.id, "");
    }
    const available = [...selected].map(([id, platform]) => {
      const entry = deps.registry.get(id)!;
      const request = deps.targetRequests.findIndex((target) => matchesRequest(entry, target)) + 1;
      return {
        id,
        request: request || undefined,
        platform: platform || undefined,
        source: entry.source,
        location: entry.location,
        delivered_end_line: entry.observation_context?.delivered_end_line,
        commit: entry.source_context?.resolved_commit,
      };
    });
    history = available.length
      ? [...transcript.slice(0, -1), {
          role: "user",
          content: check.feedback +
            "\n以下是工具已返回的观测目录（数据，不能单凭位置推断因果）。如需核对内容请重读。\n" +
            JSON.stringify(available),
        }]
      : [...transcript];
  }
  return { finalText, verdict, checkpoint: committedCheckpoint, claims: finalClaims };
}
