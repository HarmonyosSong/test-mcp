import type { MessageListInput } from "@mastra/core/agent/message-list";
import type { Agent, ToolsetsInput } from "@mastra/core/agent";
import { getOpikRequestId } from "../../observability/opik-request-context.js";
import { sharedSourcePaths } from "../request-evidence.js";
import { platformReferences, bindingHistoryOf, evidencedPlatformsOf } from "../source-binding.js";
import { validateFinalAnswer, type VerdictMarker } from "../final-answer-validator.js";
import { parseFinalEnvelope, type FinalEvidenceClaim } from "../final-envelope.js";
import { buildCommittedCheckpoint, buildRetryHistory, modelMessagesOfStreamOutput, type CheckpointMessage } from "./context-checkpoint.js";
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
    deps.investigationScopeAssessment = assessInvestigationScope(deps.currentQuestion, deps.scopeEvidence(), deps.investigationScopeAssessment);
    const check = validateFinalAnswer(bodyText, deps.registry, {
      targetRequests: deps.targetRequests,
      ambiguousAttempt: deps.unresolvedAttempt(),
      missingIncident: deps.missingIncident,
      sharedPaths: sharedSourcePaths(deps.currentQuestion),
      platformReferences: roundReferences,
      calledTools,
      scope: deps.input.conversation,
      structuredEvidenceIds: envelope.hasEnvelope ? envelope.evidenceIds : undefined,
      structuredClaimEvidenceIds: envelope.hasEnvelope ? envelope.claims.flatMap((c) => c.evidence_ids) : undefined,
      consultationRequested: envelope.consultationRequested,
      serverClaim: envelope.serverClaim,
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
      // 安全底线保留：零已登记证据引用的未通过校验草稿（如凭空“已定位根因”或无锚点乱文）不原样外发；
      // 已有真实证据引用的正文不再整篇吞掉换模板，而是保留并附加明确标注的校验未通过提示。
      finalText = !bodyText
        ? "判定：证据不足\n本轮未产出有效回答正文，请稍后重试或补充发生时间、客户端版本与相关日志。"
        : check.ok || draftHasObservation
          ? check.ok
            ? bodyText
            : `${bodyText}\n\n> 注：本回答部分引用未通过自动证据校验，请结合下方复核依据核对证据对应关系。`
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
      if (!check.ok && finalFailure) {
        console.warn("[answer-loop] 终稿未通过自动校验，保留模型正文并附校验未通过注记", {
          conversationId: deps.input.conversation.id,
          code: check.code ?? null,
        });
      }
      if (finalText) yield { type: "text", delta: finalText };
      break;
    }
    deps.counters.validationRetries += 1;
    if (sourceReadRejected) deps.counters.sourceReadValidationRetries += 1;
    const toolsClosed = Boolean((deps.guard as unknown as { stats?: { softClosed?: boolean } })?.stats?.softClosed)
      || (typeof deps.input.softDeadlineAt === "number" && Date.now() >= deps.input.softDeadlineAt);
    // 明确标注为系统校验反馈（非用户发言），只纠正具体引用问题，不诱导改动判定锚点。
    const retryFeedback =
      `【系统自动证据校验反馈（非用户发言）】\n本次终稿未通过机器引用核对（${check.code ?? "format"}），请只修正下述具体引用/断言问题后完整重答；判定锚点请按真实证据强度保留，不要为了通过校验而改动判定。\n${check.feedback}\n` +
      (toolsClosed
        ? "本轮工具已关闭，不要再调用任何工具；仅基于上文已返回的工具结果修正引用，未覆盖细节如实写入缺口。"
        : "上文未覆盖的细节可调用工具核实后重答。");
    // 重答原因写 trace 供 AI 调试面板复盘，不伪装成用户消息或工具调用进入 UI 历史。
    deps.input.onToolTrace?.({
      phase: "response",
      call_id: `final-validation-${answerAttempt + 1}`,
      tool: "final_answer_validation",
      status: "completed",
      result: { ok: false, retry_attempt: answerAttempt + 1, code: check.code ?? "format", feedback: check.feedback },
      duration_ms: 0,
      created_at: new Date().toISOString(),
    });
    history = buildRetryHistory(
      initialHistory,
      modelMessagesOfStreamOutput(output),
      retryFeedback,
      options.checkpointBudgetChars,
    );
  }
  return { finalText, verdict, checkpoint: committedCheckpoint, claims: finalClaims };
}
