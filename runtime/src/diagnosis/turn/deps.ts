import { extractCurrentQuestion } from "../../channels/yach/history.js";
import { activeTopic } from "../active-topic.js";
import {
  ambiguousAttempts,
  asksForOneAttempt,
  matchesRequest,
  requestTargets,
} from "../request-evidence.js";
import { asksAboutMissingIncident } from "../incident-evidence.js";
import { isRelevantObservation, type Progress } from "../investigation.js";
import { assessInvestigationScope, type InvestigationScopeAssessment } from "../investigation-scope.js";
import { ObservationRegistry } from "../observations.js";
import { RoundGuard } from "../round-guard.js";
import { inheritPlatformScope, mentionedPlatforms, sourceRouteOf, type Platform } from "../source-binding.js";
import type { DiagnosisRunInput } from "./types.js";
import type { OntologyModuleContext } from "./ontology.js";
import type { ResultCoverage } from "../result-coverage.js";
import type { ToolEvent } from "../../domain/schemas.js";

export interface TurnCounters {
  attempted: number;
  failed: number;
  modelRequests: number;
  excludedClaims: number;
  progressUpdates: number;
  validationRetries: number;
  sourceReadValidationTriggers: number;
  sourceReadValidationRetries: number;
  sourceReadValidationRecovered: number;
  sourceReadValidationFallbacks: number;
  serverClaimWithoutRemoteEvidence: number;
  serverConsultRecovered: number;
  serverConsultFallbacks: number;
  serverClaimDowngraded: number;
  resolvedSourceCitations: number;
}

export interface TurnDepsInit {
  input: DiagnosisRunInput;
  runStartedAt: number;
  maxToolFailures: number;
  toolCallLimit: number;
  coverage: ResultCoverage;
}

/**
 * 对应 Compass AgentRunDeps：本轮运行共享的可信状态与计数器。
 * Capability、工具与执行器都通过它交换状态，不再依赖巨型函数闭包。
 */
export class TurnDeps {
  readonly input: DiagnosisRunInput;
  readonly runStartedAt: number;
  readonly coverage: ResultCoverage;
  readonly maxToolFailures: number;
  readonly toolCallLimit: number;

  readonly topic: ReturnType<typeof activeTopic>;
  readonly registry: ObservationRegistry;
  readonly currentQuestion: string;
  readonly questions: string[];
  readonly content: string;
  readonly targetRequests: ReturnType<typeof requestTargets>;
  readonly missingIncident: boolean;
  readonly platforms: Platform[];
  readonly bindingQuestion: string;
  readonly incidentReported: boolean;

  readonly observedIds = new Set<string>();
  firstEvidenceMs: number | undefined;
  progress: Progress | undefined;
  readonly counters: TurnCounters = {
    attempted: 0,
    failed: 0,
    modelRequests: 0,
    excludedClaims: 0,
    progressUpdates: 0,
    validationRetries: 0,
    sourceReadValidationTriggers: 0,
    sourceReadValidationRetries: 0,
    sourceReadValidationRecovered: 0,
    sourceReadValidationFallbacks: 0,
    serverClaimWithoutRemoteEvidence: 0,
    serverConsultRecovered: 0,
    serverConsultFallbacks: 0,
    serverClaimDowngraded: 0,
    resolvedSourceCitations: 0,
  };

  readonly steps = new Map<string, ToolEvent>();
  readonly toolStartedAt = new Map<string, number>();
  readonly modelToolArgs = new Map<string, Record<string, unknown>>();
  readonly logQueries: string[] = [];
  searchBothWithCloud = false;

  investigationScopeAssessment: InvestigationScopeAssessment;
  readonly loadedSkills = new Set<string>();
  ontology: OntologyModuleContext | null = null;
  readonly shortRefs = new Map<string, string>();
  private readonly evToShort = new Map<string, string>();

  handleFor(evId: string): string {
    const existing = this.evToShort.get(evId);
    if (existing) return existing;
    const handle = `E${this.shortRefs.size + 1}`;
    this.shortRefs.set(handle, evId);
    this.evToShort.set(evId, handle);
    return handle;
  }

  expandHandles(text: string): string {
    if (!this.shortRefs.size || !/\bE\d+\b/.test(text)) return text;
    return text.replace(/\bE(\d{1,4})\b/g, (match) => this.shortRefs.get(match) ?? match);
  }
  guard!: RoundGuard;

  constructor(init: TurnDepsInit) {
    const { input } = init;
    this.input = input;
    this.runStartedAt = init.runStartedAt;
    this.coverage = init.coverage;
    this.maxToolFailures = init.maxToolFailures;
    this.toolCallLimit = init.toolCallLimit;

    this.topic = activeTopic(input.conversation.messages, input.content);
    this.currentQuestion = extractCurrentQuestion(input.content);
    this.questions = this.topic.userTexts.map(extractCurrentQuestion);
    this.content = this.topic.boundaryId ? this.currentQuestion : input.content;
    this.targetRequests = requestTargets(this.questions);
    this.missingIncident = asksAboutMissingIncident(this.questions);
    this.bindingQuestion = inheritPlatformScope(this.currentQuestion, this.questions);
    this.platforms = [...mentionedPlatforms(this.bindingQuestion)];
    this.incidentReported = this.topic.userTexts.some((text) =>
      /白屏|黑屏|崩溃|闪退|卡顿|卡住|报错|故障|打不开|无法登录/.test(extractCurrentQuestion(text)));
    this.registry = ObservationRegistry.restore(input.conversation.evidence_state, {
      targetRequests: this.targetRequests,
      onFixtureObservation: input.onFixtureObservation,
      topicId: this.topic.boundaryId,
      inputTexts: this.topic.userTexts,
      resolveSource: (target) => sourceRouteOf(input.conversation, target, input.sourceHolder),
    });
    this.investigationScopeAssessment = assessInvestigationScope(this.currentQuestion, {
      user_input: this.topic.userTexts.length > 0,
    });
  }

  attachGuard(guard: RoundGuard): this {
    this.guard = guard;
    return this;
  }

  updateProgress(): void {
    this.input.onProgress?.(this.progress, [...this.coverage.gaps]);
  }

  requestMatches() {
    return this.targetRequests.map((target) => [...this.registry.entries.values()].filter((entry) =>
      matchesRequest(entry, target) && isRelevantObservation(entry, this.input.conversation)));
  }

  matchedRequests(): number {
    return this.requestMatches().filter((entries) => entries.length).length;
  }

  unresolvedAttempt() {
    return asksForOneAttempt(this.currentQuestion) &&
      ambiguousAttempts(this.targetRequests, this.registry.entries.values());
  }

  serverConsultToolCalled(): boolean {
    return [...this.steps.values()].some((event) =>
      event.tool === "consult_compass" || event.tool === "request_compass_followup");
  }

  scopeEvidence() {
    const entries = this.relevantEntries();
    return {
      source: entries.some((entry) => entry.kind === "source" && entry.source === "mcp:read_project_file"),
      logs: entries.some((entry) => entry.kind === "log"),
      compass: entries.some((entry) => entry.kind === "external"
        && (entry.source === "compass:consult_compass" || entry.source === "compass:compass_followup")
        && entry.observation_context?.truncated !== true),
      user_input: this.topic.userTexts.length > 0,
    };
  }

  relevantEntries() {
    return [...this.registry.entries.values()].filter((entry) =>
      isRelevantObservation(entry, this.input.conversation));
  }
}
