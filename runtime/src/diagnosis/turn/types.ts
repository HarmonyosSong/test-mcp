import type { ToolsetsInput } from "@mastra/core/agent";
import type {
  ChatMessage,
  CompareSourceBinding,
  DiagnosisReport,
  H5SourceBinding,
  SourceRepositoryBinding,
  ToolEvent,
} from "../../domain/schemas.js";
import type {
  SourceRouteModuleHint,
  SourceRouteTableComponent,
} from "../source-scope-router.js";
import type { Progress } from "../investigation.js";
import type { VerdictMarker } from "../final-answer-validator.js";
import type { sourceRouteOf } from "../source-binding.js";

export function truncate(value: unknown, limit = 500): string {
  const text =
    typeof value === "string"
      ? value
      : (JSON.stringify(value, (_key, item) => item, 0) ?? String(value));
  return text.length <= limit ? text : `${text.slice(0, limit - 1)}…`;
}

export function isToolResultError(result: unknown): boolean {
  return (
    typeof result === "object" &&
    result !== null &&
    (("error" in result && (result as { error?: unknown }).error === true) ||
      ("isError" in result && (result as { isError?: unknown }).isError === true))
  );
}

export function closePendingToolEvents(
  steps: Map<string, ToolEvent>,
  startedAt: Map<string, number>,
  summary: string,
  now: number = Date.now(),
): ToolEvent[] {
  const closed: ToolEvent[] = [];
  for (const [id, prior] of steps) {
    if (prior.status !== "running") continue;
    const event: ToolEvent = {
      ...prior,
      status: "failed",
      summary,
      result_summary: "工具结果未知",
      duration_ms: Math.max(0, now - (startedAt.get(id) ?? now)),
    };
    steps.set(id, event);
    startedAt.delete(id);
    closed.push(event);
  }
  return closed;
}

export type DiagnosisFailureCategory =
  | "cancelled"
  | "provider_error"
  | "tool_protocol_error"
  | "runtime_error";

export function failureCategory(error: unknown, cancelled: boolean): DiagnosisFailureCategory {
  if (cancelled) return "cancelled";
  let serialized = "";
  try {
    serialized = JSON.stringify(error) ?? "";
  } catch {
    serialized = "";
  }
  const pending = [error];
  const seen = new Set<unknown>();
  for (let depth = 0; pending.length > 0 && depth < 8; depth += 1) {
    const current = pending.shift();
    if (current === null || current === undefined || seen.has(current)) continue;
    seen.add(current);
    const name = current instanceof Error ? current.name : "";
    const message = current instanceof Error ? current.message : String(current);
    if (/tool call|tool result|工具调用|工具结果|工具错误/.test(message))
      return "tool_protocol_error";
    if (
      /APICallError|LoadAPIKeyError|NoSuchModelError|RetryError/.test(name) ||
      (typeof current === "object" && "statusCode" in current && typeof current.statusCode === "number") ||
      /AI_APICallError|LoadAPIKeyError|NoSuchModelError|"statusCode"\s*:\s*[45]\d\d|HTTP [45]\d\d/i.test(`${message} ${serialized}`)
    ) return "provider_error";
    if (typeof current === "object") {
      if ("cause" in current) pending.push(current.cause);
      if ("error" in current) pending.push(current.error);
    }
  }
  return "runtime_error";
}

export type DiagnosisStreamEvent =
  | { type: "text"; delta: string }
  | { type: "tool-start"; event: ToolEvent }
  | { type: "tool-end"; event: ToolEvent; evidence_state: Record<string, unknown> }
  | {
      type: "completed";
      text: string;
      evidence_claims?: Array<{ text: string; evidence_ids: string[] }>;
      report: DiagnosisReport | null;
      verdict: VerdictMarker | null;
      evidence_state: Record<string, unknown>;
      messages_state: Array<Record<string, unknown>>;
      input_tokens: number | null;
      output_tokens: number | null;
      context_tokens: number | null;
      context_cache_read_tokens: number | null;
      tool_usage: Record<string, number | string>;
    }
  | {
      type: "failed";
      error: string;
      failure_category: DiagnosisFailureCategory;
      evidence_state: Record<string, unknown>;
      input_tokens: number | null;
      output_tokens: number | null;
      context_tokens: number | null;
      context_cache_read_tokens: number | null;
      tool_usage: Record<string, number | string>;
    };

export type ToolTraceEntry =
  | {
    phase: 'request';
    call_id: string;
    tool: string;
    arguments: Record<string, unknown>;
    created_at: string;
  }
  | {
    phase: 'response';
    call_id: string;
    tool: string;
    status: 'completed' | 'failed';
    result: unknown;
    error?: unknown;
    duration_ms: number | null;
    created_at: string;
  };

export interface DiagnosisRunInput {
  caseArchiveDir?: string;
  sourceHolder?: Parameters<typeof sourceRouteOf>[2];
  conversation: {
    id: string;
    created_at?: string | null;
    model_override?: string | null;
    messages: ChatMessage[];
    messages_state?: Array<Record<string, unknown>>;
    evidence_state: unknown;
    workspace_path?: string | null;
    repository_id?: string | null;
    repository_name?: string | null;
    requested_ref?: string | null;
    resolved_commit?: string | null;
    source_repositories?: SourceRepositoryBinding[];
    h5_sources?: H5SourceBinding[];
    source_completeness?: 'complete' | 'partial' | 'unknown' | null;
    source_limitations?: string[];
    compare_sources?: Partial<Record<'harmony' | 'android' | 'ios', CompareSourceBinding>> | null;
    platform?: string | null;
    product_line?: string | null;
    form_factor?: string | null;
    version?: string | null;
    build?: string | null;
    channel?: 'web' | 'yach_im';
    consultations?: ReadonlyArray<{ id?: string; status: string; message_id?: string }>;
    external_findings?: ReadonlyArray<{ consultation_id: string; text: string; truncated: boolean }>;
  };
  content: string;
  navigationPlanning?: boolean;
  searchNavigationCandidates?: boolean;
  /** 源码范围路由 / Ontology：缺省开启；显式传 false 关闭（仅对照实验使用）。 */
  sourceScopeRouting?: boolean;
  sourceRouteTable?: readonly SourceRouteTableComponent[];
  sourceRouteModules?: readonly SourceRouteModuleHint[];
  /** 每步在 system 提示中重注入已加载 Skill 正文；默认开启，传 false 可关闭（用于对照实验）。 */
  skillReinjection?: boolean;
  toolsets?: ToolsetsInput;
  abortSignal?: AbortSignal;
  softDeadlineAt?: number | null;
  /** 可选 Compass 式收尾预算：进入步数预留区后自动关闭函数工具。缺省开启，enabled: false 可关闭。 */
  finalResponseBudget?: {
    enabled: boolean;
    /** 距 maxSteps 剩余多少步时开始收尾（默认 3）。 */
    stepReserve?: number;
  };
  onFixtureObservation?: (id: string, text: string, page?: Record<string, unknown>) => void;
  onFixtureRejection?: (feedback: string) => void;
  onToolTrace?: (entry: ToolTraceEntry) => void;
  onProgress?: (notes: Progress | undefined, gaps: string[]) => void;
  messageId?: string;
}
