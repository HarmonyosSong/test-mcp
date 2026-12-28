import { Agent } from "@mastra/core/agent";
import type { ToolsetsInput } from "@mastra/core/agent";
import type { Mastra } from "@mastra/core/mastra";

import type { ModelConfiguration } from "../model/configuration.js";
import type { SkillRegistry } from "./skills.js";
import { RoundGuard } from "./round-guard.js";
import {
  DEFAULT_CONTEXT_EVICTION,
  ToolResultEvictor,
  type SummarizeFn,
} from "./context-eviction.js";
import { ResultCoverage } from "./result-coverage.js";
import { checkProgress } from "./investigation.js";
import { isRelevantObservation } from "./investigation.js";
import { PLAN_PREFIX } from "./investigation-plan.js";
import { restoreReceipts, sameReceiptScope } from "./followup-evidence.js";
import type { TokenUsage } from "./model-usage.js";
import { RoundModelUsage } from "./model-usage.js";

import {
  closePendingToolEvents,
  failureCategory,
  type DiagnosisStreamEvent,
} from "./turn/types.js";
import { TurnDeps } from "./turn/deps.js";
import { composeToolsets, createPrepareStepBridge, type DiagnosisCapability } from "./turn/capability.js";
import { promptFor } from "./turn/prompt.js";
import { initialModelHistory, type CheckpointMessage } from "./turn/context-checkpoint.js";
import { runAnswerLoop } from "./turn/answer-loop.js";
import { buildToolUsage } from "./turn/tool-usage.js";
import { createReadEvidenceTool, createRecordInvestigationTool } from "./turn/tools.js";
import { AstMenuCache, createOntologyMapTool, createOntologyReadTool, enrichOntologyWithAstMenu } from "./turn/ontology.js";
import { SkillsCapability } from "./turn/capabilities/skills.js";
import { FinalResponseBudgetCapability } from "./turn/capabilities/final-response-budget.js";
import { InvestigationPlanCapability } from "./turn/capabilities/investigation-plan.js";
import { SourceRouteCapability } from "./turn/capabilities/source-route.js";
import { SearchCandidatesCapability } from "./turn/capabilities/search-candidates.js";

export type {
  DiagnosisFailureCategory,
  DiagnosisRunInput,
  DiagnosisStreamEvent,
  ToolTraceEntry,
} from "./turn/types.js";
export { closePendingToolEvents } from "./turn/types.js";

const MAX_TOOL_FAILURES = 40;
const MAX_TOOL_CALLS = 120;
const MAX_STEPS = 96;
const DEFAULT_HISTORY_BUDGET_CHARS = 24_000;

/** 源码 Ontology 主干下屏蔽的流程编排型 Skill（避免与 ontology_map/ontology_read 主路径争抢路线）。 */
const FLOW_SKILL_NAMES = new Set([
  "locate-app-issue",
  "investigate-app-evidence",
  "dynamic-source-context",
  "report-app-diagnosis",
  "compare-cross-platform",
]);

/**
 * 学而思 App 诊断 Agent 外观：Mastra 作为底层模型循环内核，
 * 业务横切逻辑通过 TurnDeps + DiagnosisCapability 组合装配。
 */
export class DiagnosisAgent {
  constructor(
    private readonly modelConfiguration: ModelConfiguration,
    private readonly skills: SkillRegistry,
    private readonly mastra?: Mastra,
    private readonly maxToolFailures = MAX_TOOL_FAILURES,
    private readonly historyBudgetChars = DEFAULT_HISTORY_BUDGET_CHARS,
    private readonly contextEviction?: {
      enabled: boolean;
      budgetTokens?: number;
      targetTokens?: number;
      keepRecentResults?: number;
      minEvictChars?: number;
      clampChars?: number;
      offloadDir: string;
      summarize?: SummarizeFn;
    },
    private readonly codeIndexWindowSummary?: string | null,
  ) {
    if (!Number.isInteger(maxToolFailures) || maxToolFailures < 1 || maxToolFailures > MAX_TOOL_FAILURES) {
      throw new Error(`maxToolFailures must be between 1 and ${MAX_TOOL_FAILURES}`);
    }
  }

  /** 观测用 Mastra 实例：协查分析轮等附属模型调用挂同一个 exporter，trace 才会落盘。 */
  get tracingMastra(): Mastra | undefined {
    return this.mastra;
  }

  async *stream(
    input: import("./turn/types.js").DiagnosisRunInput,
  ): AsyncGenerator<DiagnosisStreamEvent> {
    const deps = new TurnDeps({
      input,
      runStartedAt: Date.now(),
      maxToolFailures: this.maxToolFailures,
      toolCallLimit: MAX_TOOL_CALLS,
      coverage: new ResultCoverage(),
    });
    const { registry, topic } = deps;
    const receipts = restoreReceipts(registry, topic.messages, input.conversation, input.conversation.consultations);
    const receiptTasks = new Map(input.conversation.messages.flatMap((message) =>
      message.followup_evidence ? [[message.followup_evidence.consultation_id, message.id] as const] : []));
    const replay = topic.messages.flatMap((message) => {
      if (!message.followup_evidence) return [message];
      if (!sameReceiptScope(message.followup_evidence, input.conversation)) return [];
      const ids = receipts.get(message.id);
      if (!ids) return message.followup_evidence.gaps.length
        ? [{ ...message, content: message.followup_evidence.gaps.join(" ") }]
        : [];
      const references = ids.map((id) => {
        const entry = registry.get(id)!;
        return [id, entry.source, entry.location].filter(Boolean).join(" ");
      });
      const receipt = message.followup_evidence;
      const stale = receipt.entries.some((entry) => entry.kind === "source" && !ids.includes(entry.id));
      const body = stale
        ? input.conversation.external_findings?.find((finding) =>
            finding.consultation_id === receipt.consultation_id && !finding.truncated)?.text
            ?? "源码快照已变更，需重新核实。"
        : message.content;
      return [{ ...message, content: body + "\n本次回执的可用观测（数据）\n" + references.join("\n") }];
    });

    const guard = new RoundGuard({
      onObservation: (id) => {
        const entry = registry.get(id);
        if (!entry || !isRelevantObservation(entry, input.conversation)) return;
        deps.observedIds.add(id);
        deps.firstEvidenceMs ??= Date.now() - deps.runStartedAt;
      },
      onLogFailure: (name, args) => {
        deps.coverage.observe(name, args, { isError: true });
        deps.updateProgress();
      },
      onRawResult: (name, args, value) => {
        deps.coverage.observe(name, args, value);
        if (name === "prepare_source" && (value as { status?: string })?.status === "bound") {
          if (deps.progress && !checkProgress(deps.progress, (id) => registry.get(id), input.conversation)) {
            deps.progress = undefined;
          }
        }
        deps.updateProgress();
      },
      observations: registry,
      softDeadlineAt: input.softDeadlineAt ?? null,
      callLimit: MAX_TOOL_CALLS,
      failureLimit: this.maxToolFailures,
    });
    deps.attachGuard(guard);

    const model = await this.modelConfiguration.languageModel(input.conversation.model_override);
    const usage = new RoundModelUsage();
    const summarizeDefault: SummarizeFn = async ({ system, user, maxOutputTokens }) => {
      const generate = async (limit: number) => (model as unknown as {
        doGenerate(options: {
          prompt: Array<{ role: string; content: unknown }>;
          maxOutputTokens?: number;
        }): Promise<{
          content: Array<{ type: string; text?: string }>;
          usage?: TokenUsage;
          finishReason?: string | { unified: string; raw?: string };
        }>;
      }).doGenerate({
        prompt: [
          { role: "system", content: system },
          { role: "user", content: [{ type: "text", text: user }] },
        ],
        maxOutputTokens: limit,
      });
      for (const limit of [maxOutputTokens, maxOutputTokens * 3]) {
        const response = await usage.summary(() => generate(limit));
        const text = response.content
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("")
          .trim();
        if (text) return text;
        if (limit > maxOutputTokens) {
          const finish = typeof response.finishReason === "string"
            ? response.finishReason
            : response.finishReason?.unified ?? "unknown";
          throw new Error(
            `summary model returned empty content (finish=${finish}, parts=${response.content.map((part) => part.type).join(",")})`,
          );
        }
      }
      throw new Error("summary model returned empty content");
    };

    const evictionConfig = this.contextEviction;
    const evictor = evictionConfig?.enabled
      ? new ToolResultEvictor({
          offloadDir: evictionConfig.offloadDir,
          conversationId: input.conversation.id,
          messageId: input.messageId,
          allowedMessageIds: topic.boundaryId ? new Set([
            ...topic.messages.map((message) => message.id),
            ...(input.messageId ? [input.messageId] : []),
          ]) : undefined,
          budgetTokens: evictionConfig.budgetTokens ?? DEFAULT_CONTEXT_EVICTION.budgetTokens,
          targetTokens: evictionConfig.targetTokens ?? DEFAULT_CONTEXT_EVICTION.targetTokens,
          keepRecentResults: evictionConfig.keepRecentResults ?? DEFAULT_CONTEXT_EVICTION.keepRecentResults,
          minEvictChars: evictionConfig.minEvictChars ?? DEFAULT_CONTEXT_EVICTION.minEvictChars,
          clampChars: evictionConfig.clampChars ?? DEFAULT_CONTEXT_EVICTION.clampChars,
          summarize: evictionConfig.summarize ?? summarizeDefault,
          currentQuestion: deps.content,
        })
      : null;

    const rawRepositoryTools = (input.toolsets as Record<string, unknown> | undefined)?.repository as
      Record<string, { execute?: (args: Record<string, unknown>, context: unknown) => Promise<unknown> }> | undefined;
    const hasSourceTools = Boolean(rawRepositoryTools?.read_project_file?.execute || rawRepositoryTools?.search_project_text?.execute);
    const codeBackbone = input.sourceScopeRouting !== false && hasSourceTools;
    deps.codeBackbone = codeBackbone;

    const availableTools = new Set<string>();
    for (const tools of Object.values(input.toolsets ?? {})) {
      for (const name of Object.keys(tools)) availableTools.add(name);
    }
    const codeNavigationAvailable = availableTools.has("search_code_symbols")
      || availableTools.has("get_code_outline") || availableTools.has("trace_code_path");

    const sourceRoute = new SourceRouteCapability({
      enabled: input.sourceScopeRouting !== false,
      question: deps.currentQuestion,
      rawRepositoryTools,
      routeTable: input.sourceRouteTable,
      routeModules: input.sourceRouteModules,
      signal: input.abortSignal,
    });
    await sourceRoute.init();
    deps.ontology = sourceRoute.buildOntologyForRun();
    const navigationPlanningEnabled = !codeBackbone && !deps.ontology && input.navigationPlanning !== false && codeNavigationAvailable;
    const searchCandidates = new SearchCandidatesCapability({
      deps,
      enabledByInput: !codeBackbone && !deps.ontology && input.searchNavigationCandidates === true,
      signal: input.abortSignal,
      sourceRoute,
    });
    searchCandidates.initCandidateTools({
      search_code_symbols: rawRepositoryTools?.search_code_symbols,
      get_code_outline: rawRepositoryTools?.get_code_outline,
      trace_code_path: rawRepositoryTools?.trace_code_path,
    });
    const planCapability = new InvestigationPlanCapability({ enabled: navigationPlanningEnabled });
    const allowedSkillNames = new Set<string>();
    const skillsCapability = new SkillsCapability({
      skills: this.skills, deps, availableSkillNames: allowedSkillNames,
      reinjectLoadedSkills: input.skillReinjection !== false,
    });
    const finalBudget = new FinalResponseBudgetCapability(MAX_STEPS);

    const capabilities: DiagnosisCapability[] = [
      sourceRoute,
      planCapability,
      searchCandidates,
      skillsCapability,
      finalBudget,
    ];

    const baseGuardedToolsets = Object.fromEntries(
      Object.entries(input.toolsets ?? {}).map(([server, tools]) => [
        server,
        Object.fromEntries(
          Object.entries(tools).map(([name, tool]) => [
            name,
            guard.wrap(tool as { execute?: (...args: any[]) => any }, server, name),
          ]),
        ),
      ]),
    ) as ToolsetsInput;
    const guardedToolsets = composeToolsets(deps, capabilities, baseGuardedToolsets);

    // 模型实际可见的 toolsets：内部 AST 菜单与全量文件索引工具只供 Ontology 后端调用；
    // Ontology 主干下模型面统一收敛为 ontology_map / ontology_read + 纯兜底 search_project_text / read_project_file。
    const modelToolsets = (() => {
      const ontologyActive = codeBackbone || Boolean(deps.ontology);
      const copy: Record<string, Record<string, unknown>> = {};
      for (const [srv, tools] of Object.entries(guardedToolsets as unknown as Record<string, Record<string, unknown>>)) {
        if (ontologyActive && srv === "code_index") continue;
        copy[srv] = { ...tools };
      }
      const repoTools = copy.repository;
      if (repoTools) {
        delete repoTools.get_symbol_menu;
        delete repoTools.snapshot_file_index;
        if (ontologyActive) {
          delete repoTools.search_code_symbols;
          delete repoTools.get_code_outline;
          delete repoTools.trace_code_path;
          delete repoTools.list_project_files;
          delete repoTools.load_business_context;
        }
      }
      const holder = (input.sourceHolder as { bound?: (slot?: string) => boolean } | undefined);
      const workspaceAlreadyBound = Boolean(holder?.bound?.("incident"));
      if (deps.ontology || (ontologyActive && workspaceAlreadyBound)) {
        for (const tools of Object.values(copy)) {
          delete tools.prepare_source;
          delete tools.prepare_h5_source;
        }
      }
      return copy as unknown as ToolsetsInput;
    })();

    const modelVisibleToolNames = new Set<string>(["load_skill"]);
    for (const tools of Object.values(modelToolsets)) {
      for (const name of Object.keys(tools as Record<string, unknown>)) modelVisibleToolNames.add(name);
    }
    for (const name of this.skills.available("chat", modelVisibleToolNames)
      .map((skill) => skill.name)
      .filter((name) => !(codeBackbone && FLOW_SKILL_NAMES.has(name)) && !(deps.ontology && name === "dynamic-source-context"))) {
      allowedSkillNames.add(name);
    }

    const recordInvestigation = createRecordInvestigationTool(deps);
    const loadSkill = skillsCapability.createLoadSkillTool();
    const readEvidence = createReadEvidenceTool(evictor);
    const ontologyTools: Record<string, unknown> = {};
    if (codeBackbone || deps.ontology) {
      const guardedRepo = (guardedToolsets as unknown as Record<string, Record<string, { execute?: (a: unknown, c?: unknown) => Promise<unknown> }>>).repository;
      const astMenuCache = new AstMenuCache(async (args) => {
        const rawMenu = rawRepositoryTools?.get_symbol_menu;
        if (rawMenu?.execute) return rawMenu.execute(args, { abortSignal: input.abortSignal });
        const menuTool = guardedRepo?.get_symbol_menu;
        if (!menuTool?.execute) return { files: [] };
        return menuTool.execute(args, { abortSignal: input.abortSignal });
      });
      let enrichedKey = "";
      const ensureContextReady = async (mapCtx: Parameters<typeof enrichOntologyWithAstMenu>[0] | null) => {
        if (!mapCtx) return;
        const files = await sourceRoute.ensureFileUniverse();
        const key = `${mapCtx.moduleId}|${files.length}|${files[0] ?? ""}`;
        if (mapCtx.astMenuReady && enrichedKey === key) return;
        await enrichOntologyWithAstMenu(mapCtx, astMenuCache, files.length ? files : undefined);
        enrichedKey = key;
      };
      if (deps.ontology) {
        try {
          await ensureContextReady(deps.ontology);
        } catch {
          // AST 菜单预取失败不阻断主流程，调用 ontology_map/read 时会重试或按行号窗口回退。
        }
      }
      ontologyTools.ontology_map = createOntologyMapTool(() => deps.ontology, deps, {
        astCache: astMenuCache,
        fileIndex: () => sourceRoute.ensureFileUniverse(),
        ensureContextReady,
        isClosed: () => guard.remainingCalls <= 0,
      });
      // 注意：ontology_read 内部会调用已包 RoundGuard 的 read_project_file。
      // 外层绝不可再包独占的 guard.wrap，否则 activeExclusive 与内部只读调度互相等待造成死锁。
      ontologyTools.ontology_read = createOntologyReadTool(
        () => deps.ontology,
        async (args) => {
          const readTool = guardedRepo?.read_project_file;
          if (!readTool?.execute) return { isError: true, message: "read_project_file 当前不可用" };
          return readTool.execute(args, { abortSignal: input.abortSignal });
        },
        {
          abortSignal: input.abortSignal, astCache: astMenuCache, handleFor: (evId) => deps.handleFor(evId),
          onInnerTrace: (entry) => input.onToolTrace?.(entry),
          fileIndex: () => sourceRoute.ensureFileUniverse(), ensureContextReady,
          isClosed: () => guard.remainingCalls <= 0,
        },
      );
    }

    const agent = new Agent({
      id: "app-diagnosis",
      name: "Peiyou Troubleshooting",
      description: "学而思 App 问题总入口：故障排查与功能实现说明，本地客户端取证并按需委派全栈协查",
      instructions: promptFor(
        this.skills,
        registry,
        { ...input.conversation, messages: topic.messages },
        modelToolsets,
        readEvidence !== null,
        this.codeIndexWindowSummary,
        deps.ontology !== null,
        allowedSkillNames,
        codeBackbone,
      ),
      model,
      ...(this.mastra ? { mastra: this.mastra } : {}),
      tools: {
        ...(!codeBackbone ? { record_investigation: guard.wrap(recordInvestigation, "agent", "record_investigation") } : {}),
        ...(allowedSkillNames.size ? { load_skill: guard.wrap(loadSkill, "agent", "load_skill") } : {}),
        ...ontologyTools,
        ...(readEvidence ? { read_evidence: guard.wrap(readEvidence, "agent", "read_evidence") } : {}),
      } as never,
      ...(evictor ? { inputProcessors: [evictor] } : {}),
    });

    const priorOffload = evictor && topic.messages.some((message) =>
      message.role === "assistant" && message.status === "completed" && Number(message.tool_usage.evicted_results) > 0);
    const prepareStep = createPrepareStepBridge(deps, capabilities, {
      replacePrefixes: [PLAN_PREFIX],
      extraActiveTools: (_ctx, toolNames) => {
        if (!evictor || !toolNames || !toolNames.includes("read_evidence")) return undefined;
        return toolNames.filter((name) =>
          name !== "read_evidence" || Boolean(priorOffload) || evictor.stats.evicted > 0);
      },
    });

    const onModelToolCall = (id: string, name: string, args: Record<string, unknown>) => {
      for (const capability of capabilities) capability.onModelToolCall?.(deps, { id, name, args });
    };
    const onToolResult = (result: {
      id: string; name: string; args: Record<string, unknown>;
      value: unknown; isError: boolean; kind: "result" | "error";
    }) => {
      for (const capability of capabilities) capability.onToolResult?.(deps, result);
    };

    // 双轨上下文：模型优先从上一轮成功终态提交的压缩检查点恢复，老会话无检查点时回退 UI 历史；
    // UI 完整历史 conversation.messages 始终独立保存与展示，不受检查点压缩影响。
    const priorCheckpoint = (Array.isArray(input.conversation.messages_state)
      ? input.conversation.messages_state.filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && !Array.isArray(m))
      : []) as CheckpointMessage[];
    const initialHistory = initialModelHistory(
      input.conversation.messages_state, replay, deps.content, this.historyBudgetChars,
    );
    const watermark = { inputTokens: null as number | null, cacheReadTokens: null as number | null, wasAborted: false };
    let finalText = "";

    try {
      const ansGen = runAnswerLoop({
        deps,
        agent,
        guardedToolsets: modelToolsets,
        prepareStep,
        usage,
        watermark,
        onModelToolCall,
        onToolResult,
        navigationTracker: planCapability.navigationTracker,
        searchCandidateTracker: searchCandidates.tracker,
        receipts,
        receiptTasks,
        checkpointBudgetChars: this.historyBudgetChars,
      }, initialHistory, priorCheckpoint);
      let aStep = await ansGen.next();
      while (!aStep.done) {
        yield aStep.value;
        aStep = await ansGen.next();
      }
      finalText = aStep.value.finalText;

      yield {
        type: "completed",
        text: finalText,
        evidence_claims: aStep.value.claims,
        report: null,
        verdict: aStep.value.verdict,
        evidence_state: registry.snapshot(),
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        context_tokens: watermark.inputTokens,
        context_cache_read_tokens: watermark.cacheReadTokens,
        tool_usage: buildToolUsage({
          deps,
          navigationTracker: planCapability.navigationTracker,
          searchCandidateTracker: searchCandidates.tracker,
          sourceRouteTracker: sourceRoute.tracker,
          codeNavigationAvailable,
          sourceAstHiddenCalls: searchCandidates.sourceAstHiddenCalls,
          sourceAstHiddenDurationMs: searchCandidates.sourceAstHiddenDurationMs,
          finalText,
          evictor,
          modelRequests: deps.counters.modelRequests,
          usage,
        }),
        messages_state: aStep.value.checkpoint,
      };
    } catch (error) {
      const category = failureCategory(error, Boolean(input.abortSignal?.aborted || watermark.wasAborted));
      for (const event of closePendingToolEvents(deps.steps, deps.toolStartedAt, "工具调用中断，结果未知")) {
        deps.counters.failed += 1;
        input.onToolTrace?.({
          phase: "response", call_id: event.id, tool: event.tool, status: "failed",
          result: null, error: "工具调用中断，结果未知", duration_ms: event.duration_ms, created_at: new Date().toISOString(),
        });
        yield { type: "tool-end", event, evidence_state: registry.snapshot() };
      }
      yield {
        type: "failed",
        failure_category: category,
        error: error instanceof Error ? this.modelConfiguration.redact(error.message) : "诊断运行失败",
        evidence_state: registry.snapshot(),
        input_tokens: usage.inputTokens,
        output_tokens: usage.outputTokens,
        context_tokens: watermark.inputTokens,
        context_cache_read_tokens: watermark.cacheReadTokens,
        tool_usage: {
          ...buildToolUsage({
            deps,
            navigationTracker: planCapability.navigationTracker,
            searchCandidateTracker: searchCandidates.tracker,
            sourceRouteTracker: sourceRoute.tracker,
            codeNavigationAvailable,
            sourceAstHiddenCalls: searchCandidates.sourceAstHiddenCalls,
            sourceAstHiddenDurationMs: searchCandidates.sourceAstHiddenDurationMs,
            finalText,
            evictor,
            modelRequests: deps.counters.modelRequests,
            usage,
          }),
          failure_category: category,
        },
      };
    }
  }
}
