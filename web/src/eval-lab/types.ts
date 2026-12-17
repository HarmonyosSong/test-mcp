/** eval-lab API 类型：与 runtime/src/eval-lab/ 路由响应一致。 */

export type DraftSource = { conversation_id: string; message_id?: string; feedback_at: string; review_digest?: string; trace?: string[] };

export type EvalCaseItem = {
  draft_trace?: string[];
  draft_source?: DraftSource;
  id: string;
  question: string;
  expected_scope?: { platform?: string; version?: string; platforms?: string[] };
  gold: {
    verdict?: string;
    root_cause: string;
    key_facts: string[];
    trace?: string[];
    evidence_conflicts?: Array<{ id: string; description: string; observation_a: string; observation_b: string }>;
  };
  evidence_valid_until?: string;
};

export type DatasetFileSummary = { file: string; case_count: number; skipped_count: number };

export type SkippedCase = { id: string; reason: string };

export type EvalRunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export type EvalRunRecord = {
  id: string;
  status: EvalRunStatus;
  dataset: string;
  case_id: string | null;
  repeat: number;
  started_at: string;
  ended_at: string | null;
  pid: number | null;
  report_path: string | null;
  error: string | null;
};

export type CaseAggregate = {
  case_id: string;
  runs: number;
  success: number;
  hallucination: number;
  verdicts: Record<string, number>;
  avg_elapsed_ms: number;
  avg_tokens: number | null;
  token_samples: number;
  failure_categories: Record<AttemptFailureCategory, number>;
};

export type AttemptFailureCategory = 'incomplete' | 'rule' | 'judge_error' | 'judge_fail' | 'success';

export type ReplayDiagnostics = {
  hit_kinds: { log_records: number; aggregate: number; metadata: number; empty: number; incomplete: number; unknown: number };
  miss_kinds: { truncated_entry: number; unrecorded_query: number; unrecorded_tool: number };
};

export type RunAggregate = {
  total_cases: number;
  total_runs: number;
  success_rate: number;
  hallucination_rate: number | null;
  judged_runs: number;
  verdict_dist: Record<string, number>;
  scope_mismatch: number;
  failure_categories: Record<AttemptFailureCategory, number>;
  badcase_regression: { cases: number; runs: number; success: number; success_rate: number | null };
  located_review?: { total: number; assessed: number; flagged: number; rate: number | null };
  evidence_conflict_retention?: { labeled: number; assessed: number; preserved: number; rate: number | null };
  log_fixture_coverage?: ReplayDiagnostics & {
    runs: number;
    hits: number;
    misses: number;
    unclassified_runs: number;
    runs_with_misses: number;
    runs_with_logs: number;
    runs_without_calls: number;
  };
  cases: CaseAggregate[];
};

export type EvalRunDetail = EvalRunRecord & { log_tail: string[] };

/** 逐遍明细（GET /runs/:id 的 attempts），失败分类与 runtime 聚合口径一致。 */
export type RunAttempt = {
  case_id: string;
  success: boolean;
  failure_category: AttemptFailureCategory;
  verdict: string | null;
  judge_status: string;
  located_review?: 'flagged' | 'passed' | 'unassessed' | null;
  /** 规则门失败原因（rule 类有值）。 */
  rule_failures: string[];
  /** judge 成功/失败理由（judge_status=ok 时有值）。 */
  judge_reason: string | null;
  /** judge 调用失败详情（judge_status=judge_error 时有值）。 */
  judge_error: string | null;
  /** judge 判出的幻觉断言。 */
  unsupported_claims: Array<{ claim: string; why: string }>;
  evidence_conflicts: Array<{ conflict_id: string; preserved: boolean; reason: string }>;
  log_fixtures?: {
    hits: number;
    misses: number;
    entries: number;
    diagnostics: ReplayDiagnostics | null;
  } | null;
  steps: Array<{ tool: string; ok: boolean }>;
  elapsed_ms: number;
};

/** badcase 清单条目（GET /badcases）：归档「失败/模糊」的会话，供导入为题目草稿。 */
export type BadcaseItem = {
  suggested_case_id?: string;
  failure_reason?: import('../types').FailureReason;
  has_reviewed_cause?: boolean;
  message_id?: string;
  conversation_id: string;
  title: string;
  question: string;
  verdict: 'failed' | 'vague';
  feedback_at: string;
  feedback_by: string | null;
  updated_at: string;
};

/** fixture 摘要（GET /cases/:id/log-fixtures）：fixtures 为 null 表示该题未捕获过 fixture。 */
export type FixtureSummary = {
  full_count: number;
  truncated_count: number;
  dropped_count: number;
  captured_at: string;
};

/** 捕获结果（POST /cases/:id/capture-log-fixtures）：entries 为 fixture 原始条目，页面只消费计数。 */
export type FixtureCaptureResult = {
  entries: unknown[];
  full_count: number;
  truncated_count: number;
  dropped_count: number;
};
