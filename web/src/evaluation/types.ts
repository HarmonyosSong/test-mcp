export interface ZeusOnlineBugRow {
  id: number | string;
  title?: string | null;
  status?: string | null;
  moduleName?: string | null;
  assignedUser?: string | null;
  resolution?: string | null;
  reason?: string | null;
  solutionDesc?: string | null;
  steps?: string | null;
  type?: string | null;
  feedbackCount?: number | null;
  openedDate?: number | null;
  [key: string]: unknown;
}

export interface SourceListItem {
  bug_id: string;
  imported: boolean;
  title: string;
  status: string | null;
  module_name: string | null;
  assigned_user: string | null;
  resolution: string | null;
  reason: string | null;
  solution_desc: string | null;
  steps: string | null;
  bug_type: string | null;
  feedback_count: number | null;
  opened_at: string | null;
  zeus_detail_url: string;
  source_row: ZeusOnlineBugRow;
}

export interface SourceListResponse {
  product_id: number;
  start_date: string;
  end_date: string;
  items: SourceListItem[];
}

export interface EvalCaseLatestRun {
  id: string;
  run_no: number;
  eval_status: string;
  eval_result: string | null;
  eval_score: number | null;
  finished_at: string | null;
  created_at: string;
}

export interface EvalCaseItem {
  bug_id: string;
  product_id: number;
  title: string;
  status: string | null;
  module_name: string | null;
  assigned_user: string | null;
  resolution: string | null;
  reason: string | null;
  solution_desc: string | null;
  steps: string | null;
  bug_type: string | null;
  feedback_count: number | null;
  opened_at: string | null;
  imported_at: string;
  imported_by: string | null;
  imported_by_name?: string | null;
  updated_at: string;
  /** 编辑后的问题描述；未编辑时评测回退 steps。 */
  clean_description: string | null;
  /** 编辑后的问题原因；未编辑时评测回退 reason。 */
  clean_reason: string | null;
  cleaned_at: string | null;
  /** 手动录入样本，与宙斯无关。 */
  manual?: boolean;
  zeus_detail_url: string;
  latest_run: EvalCaseLatestRun | null;
}

export type ManualEvalCaseInput = {
  title: string;
  module_name?: string;
  description: string;
  reason: string;
};

export interface EvalCasesResponse {
  items: EvalCaseItem[];
}

export interface EvalRunRecord {
  id: string;
  bug_id: string;
  run_no: number;
  conversation_id?: string | null;
  /** 本轮喂给 Agent 的用户问题。 */
  agent_input?: string | null;
  eval_status: string;
  eval_result: string | null;
  eval_score: number | null;
  eval_summary: string | null;
  eval_error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
}

export interface EvalRunsResponse {
  bug_id: string;
  items: EvalRunRecord[];
}

export interface StartEvalRunResponse {
  run_id: string;
  conversation_id: string;
  eval_status: string;
  run_no: number;
  agent_input?: string | null;
}

export type EvalRunSseEvent =
  | { type: 'started'; run: EvalRunRecord }
  | { type: 'progress'; run: EvalRunRecord; detail?: string }
  | { type: 'completed'; run: EvalRunRecord }
  | { type: 'failed'; run: EvalRunRecord };
