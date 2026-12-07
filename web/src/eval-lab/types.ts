/** eval-lab API 类型：与 runtime/src/eval-lab/ 路由响应一致。 */

export type EvalCaseItem = {
  id: string;
  question: string;
  expected_scope?: { platform?: string; version?: string; platforms?: string[] };
  gold: { verdict?: string; root_cause: string; key_facts: string[]; trace?: string[] };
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
  avg_tokens: number;
};

export type RunAggregate = {
  total_cases: number;
  total_runs: number;
  success_rate: number;
  hallucination_rate: number;
  verdict_dist: Record<string, number>;
  scope_mismatch: number;
  cases: CaseAggregate[];
};

export type EvalRunDetail = EvalRunRecord & { log_tail: string[] };

/** 逐遍失败归因分类（与 runtime/src/eval-lab/report.ts 口径一致）。 */
export type AttemptFailureCategory = 'incomplete' | 'rule' | 'judge_error' | 'judge_fail' | 'success';

/** 逐遍明细（GET /runs/:id 的 attempts）：步骤序列供「存为 gold.trace」，归因字段供逐遍复核。 */
export type RunAttempt = {
  case_id: string;
  success: boolean;
  failure_category: AttemptFailureCategory;
  verdict: string | null;
  judge_status: string;
  /** 规则门失败原因（rule 类有值）。 */
  rule_failures: string[];
  /** judge 成功/失败理由（judge_status=ok 时有值）。 */
  judge_reason: string | null;
  /** judge 调用失败详情（judge_status=judge_error 时有值）。 */
  judge_error: string | null;
  /** judge 判出的幻觉断言。 */
  unsupported_claims: Array<{ claim: string; why: string }>;
  steps: Array<{ tool: string; ok: boolean }>;
  elapsed_ms: number;
};

/** badcase 清单条目（GET /badcases）：归档「失败/模糊」的会话，供导入为题目草稿。 */
export type BadcaseItem = {
  conversation_id: string;
  title: string;
  question: string;
  verdict: 'failed' | 'vague';
  feedback_at: string;
  feedback_by: string | null;
  updated_at: string;
};
