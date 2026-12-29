export interface RootCauseCandidate {
  title: string;
  explanation: string;
  confidence: number;
  evidence_ids: string[];
}

export interface ReportEvidence {
  id: string;
  kind: 'user' | 'log' | 'source' | 'config' | 'tool';
  source: string;
  location?: string | null;
  excerpt: string;
  supports: string;
}

export interface ToolEvent {
  id: string;
  tool: string;
  status: string;
  summary: string;
  arguments_summary?: string | null;
  result_summary?: string | null;
  duration_ms?: number | null;
  created_at: string;
}

export type ChatStep = ToolEvent;

export type ChatMessageStatus = 'streaming' | 'completed' | 'failed';

export type Responsibility = 'client' | 'server' | 'shared' | 'unknown';

export interface RemoteConclusion {
  consultation_id: string;
  task_id: string | null;
  context_id: string | null;
  agent_id: string | null;
  agent_version: string | null;
  state: string | null;
  text: string;
  truncated: boolean;
  scope: string[];
  limitations: string[];
  request_digest: string;
  received_at: string;
}

export interface JointAssessment {
  relation: 'corroborated' | 'conflicting' | 'unverified';
  text: string;
  verified_claims: Array<{ claim: string; evidence_ids: string[] }>;
  unverified_claims: string[];
  next_actions: string[];
}

export interface DiagnosticReport {
  verdict: 'located' | 'probable' | 'insufficient_evidence' | 'tool_error' | 'info_lookup';
  severity: 'critical' | 'high' | 'medium' | 'low' | 'unknown';
  summary: string;
  issue_category: string;
  task_type?: 'rule' | 'implementation' | 'incident' | 'unknown';
  confidence: number;
  likely_location?: string | null;
  root_cause_candidates: RootCauseCandidate[];
  evidence: ReportEvidence[];
  ruled_out: string[];
  missing_information: string[];
  checks_performed: string[];
  limitations: string[];
  responsibility?: Responsibility;
  remote_conclusion?: RemoteConclusion | null;
  external_findings?: RemoteConclusion[];
  joint_assessment?: JointAssessment | null;
}

export type FailureReason = 'unknown' | 'scope' | 'missing_evidence' | 'reasoning' | 'tool' | 'communication';
export type ResolutionState = 'unknown' | 'open' | 'resolved';

export interface Investigation {
  platforms?: Array<{ platform: string; version: string | null; build: string | null; evidence_ids: string[] }>;
  question_id: string;
  scope: { platform: string | null; version: string | null; build: string | null };
  verdict: DiagnosticReport['verdict'] | null;
  validation: 'pending' | 'accepted' | 'degraded' | 'interrupted';
  evidence: Array<{
    id: string;
    kind: string;
    source: string;
    location: string | null;
    repository_id?: string;
    commit?: string;
    end_line?: number;
    cited: boolean;
  }>;
  claims?: Array<{ text: string; evidence_ids: string[] }>;
  gaps: string[];
  facts: string[];
  fact_evidence?: string[][];
  hypotheses: Array<{ text: string; evidence_ids?: string[]; status: 'pending' | 'supported' | 'rejected' }>;
  next_checks: string[];
  scope_changed: boolean;
}

export type CaseReview = {
  outcome: 'confirmed' | 'uncertain' | 'rejected';
  root_cause: string;
  evidence_ids: string[];
  diagnosis?: 'correct' | 'incorrect' | 'unrated';
};

export interface ChatImageAttachment {
  id: string;
  kind: 'image' | 'video_frame';
  filename: string;
  media_type: 'image/png' | 'image/jpeg' | 'image/webp';
  size: number;
  width: number;
  height: number;
  url: string;
  video?: {
    group_id: string;
    filename: string;
    duration_ms: number;
    timestamp_ms: number;
    index: number;
    total: number;
  };
}

export interface AttachmentConfig {
  enabled: boolean;
  mediaTypes: string[];
  maxFiles: number;
  maxFileBytes: number;
  video?: {
    enabled: boolean;
    mediaTypes: string[];
    maxBytes: number;
    maxFrames: number;
  };
}

export interface ChatMessage {
  attachments?: ChatImageAttachment[];
  followup_evidence?: {
    question_id: string;
    scope: Investigation['scope'];
    gaps: string[];
    entries: Array<{
      id: string; kind: 'external' | 'source'; source: string; location: string | null;
      source_context?: { repository_id: string; resolved_commit: string };
      observation_context?: { delivered_end_line?: number };
    }>;
  };
  investigation?: Investigation | null;
  evidence_claims?: Array<{ text: string; evidence_ids: string[] }>;
  id: string;
  role: 'user' | 'assistant';
  content: string;
  steps: ChatStep[];
  status: ChatMessageStatus;
  error?: string | null;
  report?: DiagnosticReport | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
  /** 窗口水位快照：本轮最后一次模型请求的实报输入 tokens（非吞吐累计）。 */
  context_tokens?: number | null;
  /** 水位快照同次请求的缓存命中 tokens。 */
  context_cache_read_tokens?: number | null;
  /** 问题归档：支持老师在知音楼点「问题分析正确/模糊/失败」后的回写；null/缺省=未归档。 */
  analysis_feedback?: {
    resolution_state?: ResolutionState;
    failure_reason?: FailureReason;
    actual_cause?: string;
    resolution?: string;
    verdict: 'correct' | 'vague' | 'failed';
    by_work_code: string | null;
    by_name: string | null;
    at: string;
  } | null;
  created_at: string;
}

// waiting_confirmation 随人工审批流退役；历史数据由服务端启动修复为 failed。
export type RunState =
  | 'idle'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

export type ConsultationStatus =
  | 'pending'
  | 'approved'
  | 'rejected'
  | 'sent'
  | 'completed'
  | 'failed'
  | 'cancel_requested'
  | 'unknown'
  | 'expired';

export interface ExternalConsultation {
  id: string;
  conversation_id?: string;
  message_id?: string;
  run_id?: string;
  status: ConsultationStatus;
  reason: string;
  outbound_text: string;
  outbound_digest: string;
  redaction_version?: string;
  attachment_items?: string[];
  expires_at: string;
  task_id?: string | null;
  context_id?: string | null;
  created_at: string;
  updated_at: string;
}

/** 对照端源码快照绑定条目（与 runtime CompareSourceBindingSchema 同构）。 */
export interface CompareSourceBinding {
  platform: 'harmony' | 'android' | 'ios';
  product_line?: 'xueersi' | 'xuejiayun' | null;
  form_factor?: 'phone' | 'pad' | 'universal' | null;
  version?: string | null;
  build?: string | null;
  workspace_path: string;
  repository_id: string;
  repository_name: string;
  requested_ref: string;
  resolved_commit: string;
  source_repositories?: Array<{
    repository_id: string;
    repository_name: string;
    requested_ref: string;
    resolved_commit: string;
    role: 'shell' | 'component' | 'config';
    mount_path: string;
  }>;
  source_completeness?: 'complete' | 'partial' | 'unknown' | null;
  source_limitations?: string[];
  bound_at?: string;
}

export interface ChatConversation {
  id: string;
  title: string;
  repository_name?: string | null;
  requested_ref?: string | null;
  resolved_commit?: string | null;
  source_repositories?: Array<{
    repository_id: string;
    repository_name: string;
    requested_ref: string;
    resolved_commit: string;
    role: 'shell' | 'component' | 'config';
    mount_path: string;
  }>;
  source_completeness?: 'complete' | 'partial' | 'unknown' | null;
  source_limitations?: string[];
  /** 多平台对照槽绑定（跨端对比）：按平台索引，各端各绑一次互不顶掉。 */
  compare_sources?: Partial<Record<'harmony' | 'android' | 'ios', CompareSourceBinding>> | null;
  platform?: 'harmony' | 'android' | 'ios' | null;
  product_line?: 'xueersi' | 'xuejiayun' | null;
  form_factor?: 'phone' | 'pad' | 'universal' | null;
  version?: string | null;
  build?: string | null;
  model_override?: string | null;
  run_state?: RunState;
  consultations?: ExternalConsultation[];
  external_findings?: RemoteConclusion[];
  messages: ChatMessage[];
  created_at: string;
  updated_at: string;
}

export interface ChatConversationSummary {
  id: string;
  title: string;
  repository_name?: string | null;
  /** 渠道：web=工作台创建；yach_im=知音楼接入（同步展示便于排查 IM 侧问题）。 */
  channel?: 'web' | 'yach_im';
  /** 非空表示评测会话，侧栏展示「评测」角标。 */
  eval_bug_id?: string | null;
  message_count: number;
  updated_at: string;
}

export interface CreateConversationInput {
  title?: string;
}

/** 调试面板：一轮诊断的 AI trace 摘要（manifest 行），或一条会话时间线事件。 */
export interface AiTraceSummary {
  ts: string;
  trace_id: string;
  message_id: string | null;
  /** trace = 模型轮；event = 编排事实（协查发起/回执/分析轮跳过等）。旧服务端缺省视为 trace。 */
  entry_type?: 'trace' | 'event';
  /** event 条目的事件种类（compass_followup_sent 等）。 */
  event_kind?: string;
  /** event 条目的一行标题。 */
  title?: string;
  summary?: {
    duration_ms?: number | null;
    steps?: number;
    tool_calls?: number;
  };
}

export interface AiTraceTool {
  name: string;
  kind: 'tool' | 'mcp_tool';
  duration_ms: number | null;
  /** schema v2 起落盘的执行窗口（ISO 时间串）；旧 trace 可能缺失。 */
  started_at?: string | null;
  ended_at?: string | null;
  success: boolean | null;
  input_preview?: string;
  output_preview?: string;
  error?: string;
}

export interface AiTraceStepUsage {
  inputTokens?: number;
  outputTokens?: number;
  inputDetails?: { cacheRead?: number; text?: number };
  outputDetails?: { reasoning?: number; text?: number };
}

export interface AiTraceStep {
  step_index: number;
  duration_ms: number | null;
  /** schema v2 起落盘的模型调用窗口（ISO 时间串）；旧 trace 可能缺失。 */
  started_at?: string | null;
  ended_at?: string | null;
  model_text?: string;
  /** 推理（thinking）文本：模型产出 reasoning 时才有；非推理模型缺省。 */
  thinking_text?: string;
  finish_reason?: string;
  time_to_first_token_ms?: number | null;
  usage?: AiTraceStepUsage;
  tools: AiTraceTool[];
}

/** 调试面板：一轮诊断的完整 AI trace。 */
export interface AiTraceDetail {
  conversation_id: string;
  message_id: string | null;
  trace_id: string;
  captured_at: string;
  /** schema v2 起落盘的本轮开始时间（ISO 时间串）；旧 trace 可能缺失。 */
  started_at?: string | null;
  model: string | null;
  user_input?: string;
  final_answer?: string;
  steps: AiTraceStep[];
  orphan_tools?: AiTraceTool[];
}

/** 调试面板：一条会话时间线事件的详情（协查发起/回执、分析轮跳过等编排事实）。 */
export interface AiTimelineEventDetail {
  entry_type: 'event';
  conversation_id: string;
  trace_id: string;
  captured_at: string;
  event_id: string;
  kind: string;
  at: string;
  title: string;
  detail?: string;
  data?: Record<string, unknown>;
}

/** ai-traces/:id 的返回：模型轮 trace 或时间线事件。 */
export type AiTraceOrEventDetail =
  | (AiTraceDetail & { entry_type?: 'trace' })
  | AiTimelineEventDetail;

export function isTimelineEventDetail(detail: AiTraceOrEventDetail): detail is AiTimelineEventDetail {
  return (detail as AiTimelineEventDetail).entry_type === 'event';
}

export interface HealthResponse {
  status: string;
  mode: string;
  model: string | null;
  provider: string | null;
}

export interface SkillMeta {
  name: string;
  description: string;
  version: string;
  stage: string;
}

export interface MetaResponse {
  mode: string;
  model: string | null;
  skills: SkillMeta[];
  mcp_tools: string[];
  constraints: string[];
  context_windows: Record<string, number>;
  model_prices: Record<string, { input: number; output: number }>;
}

export interface ModelProviderPreset {
  id: string;
  name: string;
  base_url: string;
  default_model: string;
  suggested_models: string[];
  requires_api_key: boolean;
  api_key_env?: string | null;
  note: string;
}

export interface ModelStatus {
  mode: 'demo' | 'model';
  configured: boolean;
  provider?: string | null;
  provider_name?: string | null;
  model_name?: string | null;
  base_url?: string | null;
  api_key_configured: boolean;
  source?: string | null;
  compatibility_mode: 'standard' | 'relaxed';
}

export interface ModelConfigInput {
  provider: string;
  model_name: string;
  base_url?: string;
  api_key?: string;
  no_api_key: boolean;
  compatibility_mode: 'standard' | 'relaxed';
}

export interface ModelConnectionResult {
  ok: boolean;
  provider: string;
  model_name: string;
  latency_ms: number;
  response_preview: string;
}

export type ConnectionState = 'checking' | 'connected' | 'demo';

export interface EvidenceCodeResponse {
  evidence_id: string;
  available: boolean;
  kind: 'read' | 'search' | 'other';
  source: 'trace' | 'snapshot' | 'excerpt' | null;
  path: string | null;
  repository_path?: string | null;
  platform?: string | null;
  repository_id?: string | null;
  commit?: string | null;
  start_line: number;
  end_line: number;
  delivered_start_line?: number;
  delivered_end_line?: number;
  lines: string[];
  offset: number;
  next_offset?: number | null;
  has_more_before?: boolean;
  has_more_after?: boolean;
  related_ev_ids?: string[];
  note?: string | null;
  reason?: string | null;
  highlight_line?: number | null;
}

export interface ToolStepResultResponse {
  found_step: boolean;
  step_id: string;
  available: boolean;
  tool?: string;
  success?: boolean | null;
  duration_ms?: number | null;
  input?: unknown;
  output?: unknown;
  input_is_json?: boolean;
  output_is_json?: boolean;
  output_truncated?: boolean;
  source?: 'trace';
  fallback_arguments?: string | null;
  fallback_result?: string | null;
  reason?: string | null;
}
