import { randomUUID } from 'node:crypto';
import { z } from 'zod';

const isoDateTime = z.iso.datetime({ offset: true });
const nowIsoDateTime = () => new Date().toISOString();
const nullableText = z.string().nullable();
const nullableLocation = z.string()
  .refine((value) => value.trim().toLowerCase() !== 'null', 'use null instead of the string "null"')
  .nullable();
const defaultEvidenceId = () => `ev-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
const defaultToolId = () => `tool-${randomUUID().replaceAll('-', '').slice(0, 8)}`;
const defaultMessageId = () => `msg-${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const defaultConversationId = () => `conv-${randomUUID().replaceAll('-', '').slice(0, 10)}`;

export const ClientPlatformSchema = z.enum(['harmony', 'android', 'ios']);
export const ClientProductLineSchema = z.enum(['xueersi', 'xuejiayun']);
export const ClientFormFactorSchema = z.enum(['phone', 'pad', 'universal']);
export const SourceCompletenessSchema = z.enum(['complete', 'partial', 'unknown']);

export const VerdictSchema = z.enum([
  'located',
  'probable',
  'insufficient_evidence',
  'tool_error',
  'info_lookup',
]);
export const SeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'unknown']);
export const EvidenceKindSchema = z.enum(['user', 'log', 'source', 'config', 'tool']);
export const ChatMessageStatusSchema = z.enum(['streaming', 'completed', 'failed']);
export const ResponsibilitySchema = z.enum(['client', 'server', 'shared', 'unknown']);
export const DiagnosisTaskTypeSchema = z.enum(['rule', 'implementation', 'incident', 'unknown']);
export const RunStateSchema = z.enum([
  'idle',
  'running',
  'waiting_confirmation',
  'completed',
  'failed',
  'cancelled',
]);

export const RemoteConclusionSchema = z.strictObject({
  consultation_id: z.string().min(1),
  task_id: nullableText,
  context_id: nullableText,
  agent_id: nullableText,
  agent_version: nullableText,
  state: nullableText,
  text: z.string(),
  truncated: z.boolean(),
  scope: z.array(z.string()),
  limitations: z.array(z.string()),
  request_digest: z.string().min(1),
  received_at: isoDateTime,
});

export const VerifiedClaimSchema = z.strictObject({
  claim: z.string().min(1),
  evidence_ids: z.array(z.string().min(1)).min(1),
});

export const JointAssessmentSchema = z.strictObject({
  relation: z.enum(['corroborated', 'conflicting', 'unverified']),
  text: z.string(),
  verified_claims: z.array(VerifiedClaimSchema),
  unverified_claims: z.array(z.string()),
  next_actions: z.array(z.string()),
});

export const NextActionSchema = z.strictObject({
  // server 仅用于兼容旧报告；新路由统一使用 external，不预设对端只负责服务端。
  target: z.enum(['client', 'server', 'external', 'user']),
  question: z.string().trim().min(1),
});

// Runtime-owned identity for source observations. Model drafts intentionally do not
// expose this field; it is derived from the conversation's bound snapshot.
export const SourceSnapshotIdentitySchema = z.strictObject({
  repository_id: z.string().trim().min(1).max(300),
  resolved_commit: z.string().trim().min(1).max(128),
});

export const SourceObservationContextSchema = z.strictObject({
  ...SourceSnapshotIdentitySchema.shape,
  path: z.string().trim().min(1).max(2_000),
});

// Runtime-owned bindings for every repository mounted into a conversation's
// immutable source workspace. The shell uses an empty mount_path.
export const SourceRepositoryBindingSchema = z.strictObject({
  repository_id: z.string().trim().min(1).max(300),
  repository_name: z.string().trim().min(1).max(300),
  requested_ref: z.string().trim().min(1).max(500),
  resolved_commit: z.string().trim().min(1).max(128),
  role: z.enum(['shell', 'component', 'config']),
  mount_path: z.string().trim().max(2_000),
  source_subdir: z.string().trim().regex(/^(?!\.\.?$)[A-Za-z0-9_.-]+$/).optional(),
}).superRefine((value, ctx) => {
  const parts = value.mount_path.split('/');
  if (value.mount_path !== '' && (
    value.mount_path.startsWith('/') ||
    value.mount_path.includes('\\') ||
    /^[A-Za-z]:/.test(value.mount_path) ||
    parts.some((part) => !part || part === '.' || part === '..')
  )) {
    ctx.addIssue({ code: 'custom', path: ['mount_path'], message: 'mount_path 必须是安全的相对路径' });
  }
  if (value.role === 'shell' && value.mount_path !== '') {
    ctx.addIssue({ code: 'custom', path: ['mount_path'], message: 'shell 仓库的 mount_path 必须为空' });
  }
  if (value.role !== 'shell' && value.mount_path === '') {
    ctx.addIssue({ code: 'custom', path: ['mount_path'], message: 'component/config 仓库必须提供 mount_path' });
  }
});

/**
 * H5 前端仓挂载（独立槽位，绝不混入 App 的 source_repositories——轮首完整性校验、
 * App 换绑重建、组件解析链都只认 source_repositories 的语义）。
 * 滚动发布仓无 tag 无版本对齐，口径即 branch HEAD 快照。
 */
export const H5SourceBindingSchema = z.strictObject({
  key: z.string().trim().min(1).max(40),
  name: z.string().trim().min(1).max(200),
  repository_id: z.string().trim().min(1).max(300),
  branch: z.string().trim().min(1).max(200),
  resolved_commit: z.string().trim().min(1).max(128),
  committed_date: nullableText.default(null),
  mount_path: z.string().trim().min(1).max(500),
  bound_at: isoDateTime.default(nowIsoDateTime),
});

export const EvidenceSchema = z.strictObject({
  id: z.string().default(defaultEvidenceId),
  kind: EvidenceKindSchema,
  source: z.string(),
  location: nullableText.default(null),
  excerpt: z.string().max(2_000),
  supports: z.string(),
  // 只能由 Runtime 的观测适配器写入（如协查 consultation_id），模型草稿没有该字段。
  observation_context: z.record(z.string(), z.unknown()).optional(),
  // 只能由 Runtime 根据会话绑定的源码快照写入，模型草稿没有该字段。
  source_context: SourceObservationContextSchema.optional(),
}).superRefine((value, ctx) => {
  if (value.source_context && value.kind !== 'source') {
    ctx.addIssue({
      code: 'custom',
      path: ['source_context'],
      message: 'source_context is only valid for source observations',
    });
  }
});

export const EvidenceCitationSchema = z.strictObject({
  id: z.string().min(1),
  excerpt: z.string().min(1).max(2_000),
  supports: z.string().min(1).max(500),
});

export const RootCauseCandidateSchema = z.object({
  title: z.string(),
  explanation: z.string(),
  confidence: z.number().min(0).max(1),
  evidence_ids: z.array(z.string()).default([]),
});

const reportFields = {
  verdict: VerdictSchema,
  severity: SeveritySchema.default('unknown'),
  summary: z.string(),
  issue_category: z.string(),
  task_type: DiagnosisTaskTypeSchema.default('unknown'),
  likely_location: nullableLocation.default(null),
  root_cause_candidates: z.array(RootCauseCandidateSchema).default([]),
  ruled_out: z.array(z.string()).default([]),
  missing_information: z.array(z.string()).default([]),
  checks_performed: z.array(z.string()).default([]),
  limitations: z.array(z.string()).default([]),
  confidence: z.number().min(0).max(1),
  responsibility: ResponsibilitySchema.default('unknown'),
  next_action: NextActionSchema.nullable().default(null),
  joint_assessment: JointAssessmentSchema.nullable().default(null),
};

function validateReportReferences(
  value: { verdict: z.infer<typeof VerdictSchema>; root_cause_candidates: z.infer<typeof RootCauseCandidateSchema>[] },
  evidence: Array<{ id: string; excerpt: string }>,
  ctx: z.RefinementCtx,
  evidenceLabel: string,
) {
  const pairs = new Set<string>();
  evidence.forEach((item, index) => {
    const pair = JSON.stringify([item.id, item.excerpt.trim()]);
    if (pairs.has(pair)) {
      ctx.addIssue({
        code: 'custom',
        path: [evidenceLabel, index],
        message: 'duplicate citation of the same observation and excerpt',
      });
    }
    pairs.add(pair);
  });

  const ids = new Set(evidence.map((item) => item.id));
  value.root_cause_candidates.forEach((candidate, index) => {
    if (candidate.evidence_ids.length === 0 || candidate.evidence_ids.some((id) => !ids.has(id))) {
      ctx.addIssue({
        code: 'custom',
        path: ['root_cause_candidates', index, 'evidence_ids'],
        message: 'every candidate must cite evidence present in the report',
      });
    }
  });

  if (
    (value.verdict === 'located' || value.verdict === 'probable') &&
    value.root_cause_candidates.length === 0
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['root_cause_candidates'],
      message: 'positive diagnoses require every candidate linked to evidence',
    });
  }
}

export const DiagnosisReportSchema = z
  .strictObject({
    ...reportFields,
    evidence: z.array(EvidenceSchema).default([]),
    // 外部结论只能由 Runtime 合并，绝不出现在模型草稿 Schema 中。
    remote_conclusion: RemoteConclusionSchema.nullable().default(null),
    external_findings: z.array(RemoteConclusionSchema).default([]),
  })
  .superRefine((value, ctx) => validateReportReferences(value, value.evidence, ctx, 'evidence'));

export const DiagnosisReportDraftSchema = z
  .strictObject({
    ...reportFields,
    evidence: z.array(EvidenceCitationSchema).default([]),
  })
  .superRefine((value, ctx) => validateReportReferences(value, value.evidence, ctx, 'evidence'));

export const ToolEventSchema = z.object({
  id: z.string().default(defaultToolId),
  tool: z.string(),
  status: z.string(),
  summary: z.string(),
  arguments_summary: z.string().max(500).nullable().default(null),
  result_summary: z.string().max(500).nullable().default(null),
  duration_ms: z.number().int().nullable().default(null),
  created_at: isoDateTime.default(nowIsoDateTime),
});

const ResolutionStateSchema = z.enum(['unknown', 'open', 'resolved']);
export const FailureReasonSchema = z.enum(['unknown', 'scope', 'missing_evidence', 'reasoning', 'tool', 'communication']);

export const InvestigationSchema = z.object({
  question_id: z.string(),
  scope: z.object({ platform: nullableText, version: nullableText, build: nullableText }),
  verdict: VerdictSchema.nullable(),
  validation: z.enum(['pending', 'accepted', 'degraded', 'interrupted']),
  platforms: z.array(z.object({
    platform: z.string(), version: nullableText, build: nullableText, evidence_ids: z.array(z.string()),
  })).optional(),
  evidence: z.array(z.object({
    id: z.string(), kind: z.string(), source: z.string(), location: nullableText, cited: z.boolean(),
    repository_id: z.string().optional(), commit: z.string().optional(), end_line: z.number().int().optional(),
  })),
  claims: z.array(z.object({ text: z.string(), evidence_ids: z.array(z.string()) })).optional(),
  gaps: z.array(z.string()),
  facts: z.array(z.string()),
  fact_evidence: z.array(z.array(z.string())),
  hypotheses: z.array(z.object({
    text: z.string(), status: z.enum(['pending','supported','rejected']), evidence_ids: z.array(z.string()),
  })),
  next_checks: z.array(z.string()),
  scope_changed: z.boolean(),
});
export type Investigation = z.infer<typeof InvestigationSchema>;

// Receipt observations belong to the originating message. A concurrent main
// round owns evidence_state and must not be able to overwrite a late receipt.
export const FollowupEvidenceSchema = z.object({
  question_id: z.string(),
  scope: InvestigationSchema.shape.scope,
  consultation_id: z.string(),
  gaps: z.array(z.string()),
  entries: z.array(z.object({
    id: z.string(), kind: z.enum(['source', 'external']), source: z.string(), location: nullableText,
    observation_context: z.record(z.string(), z.unknown()).optional(),
    source_context: SourceObservationContextSchema.optional(),
  })),
});
export const ResponseIntentSchema = z.enum(['explanation', 'lookup', 'incident', 'unknown']);
export type ResponseIntent = z.infer<typeof ResponseIntentSchema>;
export const ResponseStageSchema = z.enum(['answer', 'preliminary', 'supplement']);
export type ResponseStage = z.infer<typeof ResponseStageSchema>;
export const ResponseContextSchema = z.object({
  intent: ResponseIntentSchema,
  stage: ResponseStageSchema,
  question_message_id: z.string().min(1),
  parent_message_id: z.string().min(1).optional(),
});
export type ResponseContext = z.infer<typeof ResponseContextSchema>;

export const FinalDeliveryStatusSchema = z.enum([
  'investigating', 'waiting_consult', 'ready', 'sending', 'sent',
  'failed', 'unknown', 'cancelled', 'superseded',
]);
export type FinalDeliveryStatus = z.infer<typeof FinalDeliveryStatusSchema>;
export const FinalDeliverySchema = z.object({
  status: FinalDeliveryStatusSchema,
  updated_at: isoDateTime,
  attempt_id: z.string().min(1).optional(),
  error: nullableText.optional(),
});
export type FinalDelivery = z.infer<typeof FinalDeliverySchema>;

export const VideoFrameMetaSchema = z.object({
  group_id: z.string().min(1).max(64),
  filename: z.string().min(1).max(200),
  duration_ms: z.number().int().min(0),
  timestamp_ms: z.number().int().min(0),
  index: z.number().int().min(0),
  total: z.number().int().min(1).max(16),
});
export type VideoFrameMeta = z.infer<typeof VideoFrameMetaSchema>;

export const ChatAttachmentSchema = z.object({
  id: z.string().uuid(),
  kind: z.enum(['image', 'video_frame']).default('image'),
  filename: z.string().min(1).max(200),
  media_type: z.enum(['image/png', 'image/jpeg', 'image/webp']),
  size: z.number().int().positive(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  url: z.string().min(1).max(500),
  video: VideoFrameMetaSchema.optional(),
});
export type ChatAttachment = z.infer<typeof ChatAttachmentSchema>;

export const ChatMessageSchema = z.object({
  response_context: ResponseContextSchema.optional(),
  final_delivery: FinalDeliverySchema.optional(),
  followup_evidence: FollowupEvidenceSchema.optional(),
  investigation: InvestigationSchema.optional(),
  evidence_claims: z.array(z.object({ text: z.string(), evidence_ids: z.array(z.string()) })).optional(),
  id: z.string().default(defaultMessageId),
  role: z.enum(['user', 'assistant']),
  content: z.string().default(''),
  attachments: z.array(ChatAttachmentSchema).max(16).optional(),
  steps: z.array(ToolEventSchema).default([]),
  status: ChatMessageStatusSchema.default('completed'),
  error: nullableText.default(null),
  report: DiagnosisReportSchema.nullable().default(null),
  input_tokens: z.number().int().nullable().default(null),
  output_tokens: z.number().int().nullable().default(null),
  /** 窗口水位快照：本轮最后一次模型请求的实报输入 tokens（非吞吐累计）；旧消息无此数据为 null。 */
  context_tokens: z.number().int().nullable().default(null),
  /** 水位快照同次请求的缓存命中 tokens；旧消息无此数据为 null。 */
  context_cache_read_tokens: z.number().int().nullable().default(null),
  /** 问题归档：支持老师在知音楼点「问题分析正确/失败」链接后的回写结果；null=未归档。
   *  重复点击以最新一次覆盖（允许点错纠正）。 */
  analysis_feedback: z.object({
    resolution_state: ResolutionStateSchema.optional(),
    failure_reason: FailureReasonSchema.optional(),
    actual_cause: z.string().optional(),
    resolution: z.string().optional(),
    verdict: z.enum(['correct', 'vague', 'failed']),
    by_work_code: z.string().nullable().default(null),
    by_name: z.string().nullable().default(null),
    at: isoDateTime,
  }).nullable().default(null),
  tool_usage: z.record(z.string(), z.union([z.number().int(), z.string(), z.null()])).default({}),
  created_at: isoDateTime.default(nowIsoDateTime),
});

const JsonObjectSchema = z.record(z.string(), z.unknown());

export const ExternalConsultationSchema = z.strictObject({
  id: z.string().min(1),
  conversation_id: z.string().min(1),
  message_id: z.string().min(1),
  run_id: z.string().min(1),
  status: z.enum([
    'pending',
    'approved',
    'rejected',
    'sent',
    'completed',
    'failed',
    'cancel_requested',
    'unknown',
    'expired',
  ]),
  reason: z.string(),
  outbound_text: z.string(),
  outbound_digest: z.string().min(1),
  redaction_version: z.string().min(1),
  attachment_items: z.array(z.string()).max(0),
  expires_at: isoDateTime,
  task_id: nullableText,
  context_id: nullableText,
  // 重启补通知持久化去重：发送成功后写入时间戳，真重启（新进程）不再重发。
  restart_notified_at: nullableText.default(null),
  created_at: isoDateTime,
  updated_at: isoDateTime,
});

export const SlotAuditSchema = z.strictObject({
  operation: z.enum(['invoke', 'cancel']),
  slotId: z.string().min(1),
  taskId: nullableText,
  state: nullableText,
  durationMs: z.number().min(0),
  truncated: z.boolean(),
});

/**
 * 对照端源码快照绑定（跨端实现对比）：与事故端字段同一来源（createConversationSource），
 * 但独立存放——事故 scope（platform/version/source_repositories）绝不被对照绑定改写。
 * 换绑不淘汰已登记观测（证据自带 source_context）。
 */
export const CompareSourceBindingSchema = z.object({
  platform: ClientPlatformSchema,
  product_line: ClientProductLineSchema.nullable().default(null),
  form_factor: ClientFormFactorSchema.nullable().default(null),
  version: nullableText.default(null),
  build: nullableText.default(null),
  workspace_path: z.string(),
  repository_id: z.string(),
  repository_name: z.string(),
  requested_ref: z.string(),
  resolved_commit: z.string(),
  source_repositories: z.array(SourceRepositoryBindingSchema).default([]),
  source_completeness: SourceCompletenessSchema.nullable().default(null),
  source_limitations: z.array(z.string()).default([]),
  bound_at: isoDateTime.default(nowIsoDateTime),
});

/**
 * 多平台对照槽位（设计 2026-12-08-multi-platform-source-slots）：按平台索引，
 * 各端各绑一次、互不顶掉。旧单对象 compare_source 由 ConversationRecordSchema
 * 的 preprocess 读时升格为 {[platform]: binding}（写时落新形态，不支持回滚）。
 */
export const CompareSourcesSchema = z.partialRecord(ClientPlatformSchema, CompareSourceBindingSchema);

const ConversationRecordObjectSchema = z.object({
  id: z.string().default(defaultConversationId),
  title: z.string().default('新会话'),
  channel: z.enum(['web', 'yach_im']).optional().default('web'),
  /** 评测会话关联的 Zeus bug_id；非空时侧栏展示「评测」角标。 */
  eval_bug_id: nullableText.optional().default(null),
  owner_subject: nullableText.optional().default(null),
  /** SSO / 知音楼展示名；旧会话缺省 null，统计展示回退工号。 */
  owner_display_name: nullableText.optional().default(null),
  workspace_path: nullableText.optional().default(null),
  repository_id: nullableText.optional().default(null),
  repository_name: nullableText.optional().default(null),
  requested_ref: nullableText.optional().default(null),
  resolved_commit: nullableText.optional().default(null),
  source_repositories: z.array(SourceRepositoryBindingSchema).default([]),
  source_completeness: SourceCompletenessSchema.nullable().optional().default(null),
  source_limitations: z.array(z.string()).default([]),
  /** App WebView 内嵌 H5 仓的按需挂载（独立槽位；App 换绑后自动重组保留）。 */
  h5_sources: z.array(H5SourceBindingSchema).default([]),
  compare_sources: CompareSourcesSchema.nullable().optional().default(null),
  platform: ClientPlatformSchema.nullable().optional().default(null),
  product_line: ClientProductLineSchema.nullable().optional().default(null),
  form_factor: ClientFormFactorSchema.nullable().optional().default(null),
  version: nullableText.optional().default(null),
  build: nullableText.optional().default(null),
  model_override: z.string().max(250).nullable().optional().default(null),
  run_state: RunStateSchema.default('idle'),
  consultations: z.array(ExternalConsultationSchema).default([]),
  external_findings: z.array(RemoteConclusionSchema).default([]),
  slot_audit: z.array(SlotAuditSchema).default([]),
  messages: z.array(ChatMessageSchema).default([]),
  messages_state: z.array(JsonObjectSchema).default([]),
  evidence_state: JsonObjectSchema.default({}),
  created_at: isoDateTime.default(nowIsoDateTime),
  updated_at: isoDateTime.default(nowIsoDateTime),
});

/**
 * 读时迁移（设计 D1/D7）：旧会话的单对象 compare_source 升格为 compare_sources map。
 * 只补缺不覆盖——新 map 已存在时旧字段直接剥离；平台非法的旧对象不升格。
 * 写时落新形态（saveConversation 重算 record_hash），不支持回滚到旧版本。
 */
export const ConversationRecordSchema = z.preprocess((raw) => {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    const legacy = record.compare_source;
    if (record.compare_sources === undefined && legacy && typeof legacy === 'object') {
      const platform = (legacy as { platform?: unknown }).platform;
      if (platform === 'harmony' || platform === 'android' || platform === 'ios') {
        return { ...record, compare_sources: { [platform]: legacy } };
      }
    }
  }
  return raw;
}, ConversationRecordObjectSchema);

export const ConversationSummarySchema = z.object({
  id: z.string(),
  title: z.string(),
  channel: z.enum(['web', 'yach_im']).optional().default('web'),
  eval_bug_id: nullableText.optional().default(null),
  repository_name: nullableText.default(null),
  message_count: z.number().int(),
  updated_at: isoDateTime,
});

// A conversation starts unbound. Platform, product line, version and source
// identity are resolved from the user's messages and correlated observations.
// Keeping this request strict prevents callers from reintroducing manual repo
// or branch binding through the HTTP API.
export const CreateConversationRequestSchema = z.strictObject({
  title: z.string().trim().max(120).nullable().default(null).transform((value) => value || null),
});

export const SendMessageRequestSchema = z.object({
  content: z.string().trim().max(20_000).default(''),
  attachment_ids: z.array(z.string().uuid()).max(16).default([]),
}).refine((value) => value.content.length > 0 || value.attachment_ids.length > 0, {
  message: '请输入文字或添加图片',
});

/** Opik 固定 SSE 入口：可省略 conversation_id，由服务端自动建会话。 */
export const OpikChatMessageRequestSchema = z.object({
  content: z.string().trim().min(1).max(20_000),
  conversation_id: z.string().trim().min(1).max(64).optional(),
  title: z.string().trim().max(120).optional(),
});
export const UpdateConversationRequestSchema = z.object({
  title: z.string().trim().min(1).max(120).nullable().optional(),
  model_override: z.string().trim().max(250).nullable().optional(),
});
/** 归档评价提交（web 端）：对故障终稿回写 正确/模糊/失败，与知音楼归档同口径。 */
export const SubmitMessageFeedbackSchema = z.strictObject({
  resolution_state: ResolutionStateSchema.optional(),
  failure_reason: FailureReasonSchema.optional(),
  actual_cause: z.string().trim().max(1000).optional(),
  resolution: z.string().trim().max(1000).optional(),
  verdict: z.enum(['correct', 'vague', 'failed']),
});

const credentialFreeHttpUrl = (value: string) => {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.hostname.length > 0 &&
    parsed.username.length === 0 &&
    parsed.password.length === 0 &&
    parsed.search.length === 0 &&
    parsed.hash.length === 0
  );
};

export const ModelConfigRequestSchema = z
  .object({
    provider: z.string().min(2).max(50),
    model_name: z.string().min(1).max(200),
    base_url: z.string().trim().max(2_000).nullable().default(null),
    api_key: z.string().max(4_096).nullable().default(null),
    no_api_key: z.boolean().default(false),
    compatibility_mode: z.enum(['standard', 'relaxed']).default('standard'),
  })
  .superRefine((value, ctx) => {
    if (value.base_url != null && value.base_url !== '' && !credentialFreeHttpUrl(value.base_url)) {
      ctx.addIssue({ code: 'custom', path: ['base_url'], message: 'base_url must be an absolute HTTP(S) URL without credentials, query, or fragment' });
    }
    if (value.no_api_key && value.api_key) {
      ctx.addIssue({ code: 'custom', path: ['api_key'], message: 'api_key must be empty when no_api_key is enabled' });
    }
  })
  .transform((value) => ({
    ...value,
    provider: value.provider.trim(),
    model_name: value.model_name.trim(),
    base_url: value.base_url?.trim().replace(/\/+$/, '') || null,
  }))
  .pipe(z.object({
    provider: z.string().min(2).max(50),
    model_name: z.string().min(1).max(200),
    base_url: z.string().max(2_000).nullable(),
    api_key: z.string().max(4_096).nullable(),
    no_api_key: z.boolean(),
    compatibility_mode: z.enum(['standard', 'relaxed']),
  }));

export const AvailableModelsRequestSchema = z.object({
  provider: z.string().min(2).max(50),
  base_url: z.string().max(2_000).nullable().default(null),
  api_key: z.string().nullable().default(null),
  no_api_key: z.boolean().default(false),
});

export const ModelProviderPresetSchema = z.object({
  id: z.string(),
  name: z.string(),
  base_url: z.string(),
  default_model: z.string(),
  suggested_models: z.array(z.string()).default([]),
  requires_api_key: z.boolean().default(true),
  api_key_env: nullableText.default(null),
  note: z.string().default(''),
});
export const ModelStatusSchema = z.object({
  mode: z.string(),
  configured: z.boolean(),
  provider: nullableText.default(null),
  provider_name: nullableText.default(null),
  model_name: nullableText.default(null),
  base_url: nullableText.default(null),
  api_key_configured: z.boolean().default(false),
  source: nullableText.default(null),
  compatibility_mode: z.string().default('standard'),
});
export const ModelConnectionResultSchema = z.object({
  ok: z.boolean(),
  provider: z.string(),
  model_name: z.string(),
  latency_ms: z.number().int(),
  response_preview: z.string(),
});

export const RepositoryRecordSchema = z.object({
  id: z.string().default(() => `repo-${randomUUID().replaceAll('-', '').slice(0, 10)}`),
  name: z.string(),
  url: z.string(),
  // Kept as the persisted ref field for database compatibility. Active source
  // selection comes only from version-registry, never from this value.
  default_branch: z.string(),
  created_at: isoDateTime.default(nowIsoDateTime),
  updated_at: isoDateTime.default(nowIsoDateTime),
});
export const RepositorySnapshotSchema = z.object({
  repository_id: z.string(),
  repository_name: z.string(),
  requested_ref: z.string(),
  resolved_commit: z.string(),
  workspace_path: z.string(),
  source: z.enum(['git', 'gitlab-api-archive']).optional(),
  created_at: isoDateTime.default(nowIsoDateTime),
});

export const SkillSummarySchema = z.object({
  name: z.string(), description: z.string(), version: z.string(), stage: z.string(),
});
export const MetaResponseSchema = z.object({
  mode: z.string(),
  model: nullableText,
  skills: z.array(SkillSummarySchema),
  mcp_tools: z.array(z.string()),
  constraints: z.array(z.string()),
  context_windows: z.record(z.string(), z.number().int()).default({}),
  model_prices: z.record(z.string(), z.strictObject({ input: z.number(), output: z.number() })).default({}),
});
export const HealthResponseSchema = z.object({
  status: z.string(), mode: z.string(), model: nullableText, provider: nullableText,
});

export type Verdict = z.infer<typeof VerdictSchema>;
export type Severity = z.infer<typeof SeveritySchema>;
export type EvidenceKind = z.infer<typeof EvidenceKindSchema>;
export type SourceSnapshotIdentity = z.infer<typeof SourceSnapshotIdentitySchema>;
export type SourceObservationContext = z.infer<typeof SourceObservationContextSchema>;
export type Responsibility = z.infer<typeof ResponsibilitySchema>;
export type DiagnosisTaskType = z.infer<typeof DiagnosisTaskTypeSchema>;
export type RunState = z.infer<typeof RunStateSchema>;
export type RemoteConclusion = z.infer<typeof RemoteConclusionSchema>;
export type VerifiedClaim = z.infer<typeof VerifiedClaimSchema>;
export type JointAssessment = z.infer<typeof JointAssessmentSchema>;
export type NextAction = z.infer<typeof NextActionSchema>;
export type Evidence = z.infer<typeof EvidenceSchema>;
export type EvidenceCitation = z.infer<typeof EvidenceCitationSchema>;
export type RootCauseCandidate = z.infer<typeof RootCauseCandidateSchema>;
export type DiagnosisReport = z.infer<typeof DiagnosisReportSchema>;
export type DiagnosisReportDraft = z.infer<typeof DiagnosisReportDraftSchema>;
export type ToolEvent = z.infer<typeof ToolEventSchema>;
export type ChatMessage = z.infer<typeof ChatMessageSchema>;
export type ExternalConsultation = z.infer<typeof ExternalConsultationSchema>;
export type SlotAudit = z.infer<typeof SlotAuditSchema>;
export type ConversationRecord = z.infer<typeof ConversationRecordSchema>;
export type H5SourceBinding = z.infer<typeof H5SourceBindingSchema>;
export type CompareSourceBinding = z.infer<typeof CompareSourceBindingSchema>;
export type ModelConfigRequest = z.infer<typeof ModelConfigRequestSchema>;
export type RepositoryRecord = z.infer<typeof RepositoryRecordSchema>;
export type ClientPlatform = z.infer<typeof ClientPlatformSchema>;
export type ClientProductLine = z.infer<typeof ClientProductLineSchema>;
export type ClientFormFactor = z.infer<typeof ClientFormFactorSchema>;
export type RepositorySnapshot = z.infer<typeof RepositorySnapshotSchema>;
export type SourceRepositoryBinding = z.infer<typeof SourceRepositoryBindingSchema>;
export type SourceCompleteness = z.infer<typeof SourceCompletenessSchema>;
