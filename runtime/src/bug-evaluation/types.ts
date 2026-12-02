export type EvalRunStatus = 'pending' | 'running' | 'completed' | 'failed';
export type EvalRunResult = 'found' | 'not_found' | 'wrong';

export interface EvalSourceBug {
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
  source_payload: string;
  imported_at: string;
  imported_by: string | null;
  updated_at: string;
}

export interface EvalRunRecord {
  id: string;
  bug_id: string;
  run_no: number;
  conversation_id: string | null;
  /** 本轮喂给 Agent 的用户问题（title + steps 纯文本）。 */
  agent_input: string | null;
  eval_status: EvalRunStatus;
  eval_result: EvalRunResult | null;
  eval_score: number | null;
  eval_summary: string | null;
  eval_error: string | null;
  started_at: string | null;
  finished_at: string | null;
  created_at: string;
  created_by: string | null;
  updated_at: string;
}

/** Zeus 列表行（入库 body / 代理映射）。 */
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
}

export interface EvalCaseListItem extends Omit<EvalSourceBug, 'source_payload'> {
  zeus_detail_url: string;
  latest_run: Pick<
    EvalRunRecord,
    'id' | 'run_no' | 'eval_status' | 'eval_result' | 'eval_score' | 'finished_at' | 'created_at'
  > | null;
}
