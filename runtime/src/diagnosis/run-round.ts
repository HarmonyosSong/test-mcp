import { receiptEvidence } from './followup-evidence.js';
import { extractCurrentQuestion } from '../channels/yach/history.js';
import { assessInvestigationScope } from './investigation-scope.js';
import { answerResponseContext, classifyResponseIntent, followupResponseContext } from './response-context.js';
import { activeTopic } from './active-topic.js';
import { ObservationRegistry } from './observations.js';
import { CompassBudget, type FollowupCapacity } from '../orchestration/compass-budget.js';
import { investigationFor, activeObservationsIn, type Progress } from './investigation.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { loadRuntimeConfig } from '../config.js';

import type {
  ChatMessage,
  ConversationRecord,
} from '../domain/schemas.js';
import type { CapabilityMcp } from '../capabilities/mcp.js';
import { createRoundCapabilitySession, type CapabilitySession, type CapabilityContext } from '../capabilities/session.js';
import type { ToolsetsInput } from '@mastra/core/agent';
import { createLazySourceToolset, LazySourceHolder } from '../capabilities/lazy-source.js';
import { createPrepareSourceTool } from '../capabilities/prepare-source-tool.js';
import { createPrepareH5SourceTool } from '../capabilities/prepare-h5-source-tool.js';
import { rematerializeWorkspaceWithH5 } from '../capabilities/h5-source.js';
import type { GitLabArchiveClient } from '../capabilities/gitlab-archive.js';
import type { RepositoryCapability } from '../capabilities/repository.js';
import { createDecompileBinaryTool } from '../capabilities/decompile-binary-tool.js';
import {
  composeFollowupMessage,
  createConsultCompassTool,
  createRequestCompassFollowupTool,
  type CompassFollowupOutcome,
  type CompassFollowupState,
} from '../capabilities/consult-tool.js';
import {
  transitionExternalConsultation,
  type ExternalConsultation,
} from '../orchestration/consultation.js';
import type { RemoteConclusion } from '../domain/schemas.js';
import { BINDING_FIELDS, resetTopicBinding, pickBindingSnapshot, type BindingSnapshot, type BoundSourceContext } from '../capabilities/source-binding.js';
import { prepareConversationSource, prepareRoundStartSource } from '../capabilities/prepare-source.js';
import { loadDefaultRouteTables } from './route-table-defaults.js';
import type { ModelConfiguration } from '../model/configuration.js';
import type { ProductStore } from '../product/store.js';
import { saveWithRetry } from '../product/write-retry.js';
import { redactRecord, redactRecordInPlace, redactSensitiveText } from '../security/redaction.js';
import { appendDiagnosisOutcome, archiveDiagnosisCase } from '../observability/cases.js';
import { recordConversationEvent } from '../observability/conversation-span-file-exporter.js';
import { DiagnosisAgent, type DiagnosisStreamEvent, type ToolTraceEntry } from './agent.js';
import type { SourceRouteModuleHint, SourceRouteTableComponent } from './source-scope-router.js';
import { analyzeFollowupWithSource, composeYachFollowupFallback, synthesizeYachFollowupReply, type FollowupAnalysis, type SynthesisEvidence } from './followup-analysis.js';
import { createStreamRedactor } from '../security/stream-redaction.js';
import type { AgentSlotRegistry } from '../orchestration/agent-slot-registry.js';

/** 轮次预算：软时限（到期关闭工具收尾）+ 外部协查次数。 */
export type InvestigationBudget = { maxSeconds: number; maxRemoteCalls: number };

const DEFAULT_INVESTIGATION_BUDGET: InvestigationBudget = { maxSeconds: 900, maxRemoteCalls: 4 };
/** 软时限后的收尾窗口：宽限模型用已有证据产出最终回答，之后硬 abort 兜底。 */
const FINALIZE_WINDOW_SECONDS = 180;

export interface RunDiagnosisRoundOptions {
  knowledgeQueryLog?: string;
  caseArchiveDir?: string;
  /** 缺省归档目录的根：强制走 dataRoot，不再回退到 cwd 相对 .data。 */
  dataRoot?: string;
  slotRegistry?: AgentSlotRegistry;
  /** Compass A2A 配置完成才挂载 consult_compass 工具（工具可用性即能力边界）。 */
  compassAvailable?: boolean;
  investigationBudget?: InvestigationBudget;
  followupCapacity?: FollowupCapacity;
  /** 后台协查（request_compass_followup）出结果后回调：知音楼用来主动推送，web 缺省只落库。 */
  onCompassFollowupSettled?: (info: {
    conversation: ConversationRecord;
    message: ChatMessage;
    outcome: CompassFollowupOutcome;
  }) => void | Promise<void>;
  /** 协查已结束但没有回执可推送（会话被删、重复收尾或写库失败）。 */
  onCompassFollowupClosed?: () => void;
  /** Bind a read-only source snapshot after logs reveal the real client/version. */
  createConversationSource?: (input: {
    platform: Exclude<ConversationRecord['platform'], null>;
    productLine: ConversationRecord['product_line'];
    formFactor: ConversationRecord['form_factor'];
    version: ConversationRecord['version'];
    build: ConversationRecord['build'];
    boundSource?: BoundSourceContext;
    signal?: AbortSignal;
  }) => Promise<Partial<Pick<ConversationRecord, 'workspace_path' | 'repository_id' | 'repository_name' | 'requested_ref' | 'resolved_commit' | 'source_repositories' | 'source_completeness' | 'source_limitations' | 'platform' | 'product_line' | 'form_factor' | 'version' | 'build'>>>;
  /** 只有代码索引已配置时才向模型暴露 search_code_symbols/get_code_outline/trace_code_path。 */
  codeNavigationEnabled?: boolean;
  /** 是否在调查规划中注入可选源码导航建议；缺省开启，评测 control 臂可关闭。 */
  navigationPlanning?: boolean;
  /** 是否在成功的 search_project_text 结果旁附带受限 AST 关系候选；缺省开启。 */
  searchNavigationCandidates?: boolean;
  /** 源码范围路由 / Ontology；缺省开启，显式 false 关闭（仅对照实验使用）。 */
  sourceScopeRouting?: boolean;
  /** 可选静态路由表提示（组件业务描述 + 页面 source/route），仅实验性范围路由使用。 */
  sourceRouteTable?: readonly SourceRouteTableComponent[];
  /** 可选模块/能力路由提示（中文 alias + 多端组件/页面），仅实验性范围路由使用。 */
  sourceRouteModules?: readonly SourceRouteModuleHint[];
  /** 每步在 system 提示重注入已加载 Skill 正文；默认开启。 */
  skillReinjection?: boolean;
  /** 步数收尾预算预留；缺省开启（enabled: false 可关闭）。 */
  finalResponseBudget?: { enabled: boolean; stepReserve?: number };
  /** 是否挂载版本目录代码索引（search_code_index 等）；默认挂载，评测可显式关闭以隔离工具面。 */
  codeCatalogEnabled?: boolean;
  /** 评测观察：接收未截断的完整工具请求/响应轨迹。 */
  onToolTrace?: (entry: ToolTraceEntry) => void;
  /** 配置完成才挂载 decompile_binary 工具（三方 SDK 二进制反编译；工具可用性即能力边界）。 */
  decompileBinary?: {
    jadxPath: string;
    /** 反编译产物缓存根（按二进制内容哈希分桶，跨版本复用）。 */
    cacheRoot: string;
  };
  /**
   * H5 仓挂载依赖：与 createConversationSource 同配（gitlabArchiveClient 存在）才
   * 装配 prepare_h5_source，并给 prepare_source 注入「绑定成功后自动重组保留 H5」钩子。
   */
  h5Source?: {
    client: GitLabArchiveClient;
    repositories: RepositoryCapability;
    gitlabBaseUrl: string;
    contractsDir: string;
    snapshotDir: string;
  };
}

export interface RunDiagnosisRoundInput {
  store: ProductStore;
  diagnosisAgent: DiagnosisAgent;
  capabilities: CapabilityMcp;
  modelConfiguration: ModelConfiguration;
  conversation: ConversationRecord;
  content: string;
  runId?: string;
  abortSignal?: AbortSignal;
  onPrepared?: (info: {
    conversation: ConversationRecord;
    userMessage: ChatMessage;
    assistantMessage: ChatMessage;
    runId: string;
  }) => void | Promise<void>;
  onEvent?: (event: DiagnosisStreamEvent) => void | Promise<void>;
  options?: RunDiagnosisRoundOptions;
  prepared?: PreparedDiagnosisRound;
}

export interface PreparedDiagnosisRound {
  conversation: ConversationRecord;
  userMessage: ChatMessage;
  assistantMessage: ChatMessage;
  runId: string;
}

export type CompassFollowupSettlement = {
  conversation: ConversationRecord;
  message: ChatMessage;
  outcome: CompassFollowupOutcome;
};

export interface RunDiagnosisRoundResult {
  conversation: ConversationRecord;
  assistantMessage: ChatMessage;
  runId: string;
  terminal: 'completed' | 'failed';
  terminalPersisted: boolean;
  text: string;
  /** 本轮发起了后台协查且结果待同步。 */
  compassFollowupPending: boolean;
  /** 后台协查收尾承诺；Web 可忽略并由回调推送，知音楼等待后统一发送唯一最终答复。 */
  followupSettlement?: Promise<CompassFollowupSettlement | null>;
}

async function persistTerminalConversation(
  save: (conversation: ConversationRecord) => Promise<void>,
  conversation: ConversationRecord,
): Promise<void> {
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await save(conversation);
      return;
    } catch (error) {
      lastError = error;
    }
    if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
  }
  throw lastError;
}

export { pickBindingSnapshot };

/** 已终态的 consultation 状态集合：轮次检查点不得覆盖（施加前查状态）。 */
const TERMINAL_CONSULTATION_STATUSES = new Set(['completed', 'failed', 'expired', 'rejected']);

/**
 * 轮次增量重施加（spec 逐字段所有权表）：轮次只对自己的 user/assistant 消息、
 * sent 检查点 consultation、独占字段负责；其他写者（settle 回执、归档回执、
 * PATCH 标题、enrich 正文）在最新记录上的增量全部保留。
 * 导出供测试直接钉住合并语义。
 */
export function applyRoundDelta(
  latest: ConversationRecord,
  current: ConversationRecord,
  ownMessages: readonly ChatMessage[],
  bindingSnapshot: BindingSnapshot,
): ConversationRecord {
  // messages：按 id 整对象替换自己的消息，保留其他写者的（settle 回执）。
  const ownById = new Map(ownMessages.map((message) => [message.id, message]));
  const appliedIds = new Set<string>();
  const messages = latest.messages.map((message) => {
    const own = ownById.get(message.id);
    if (own) appliedIds.add(message.id);
    return own ?? message;
  });
  for (const [id, message] of ownById) {
    if (!appliedIds.has(id)) messages.push(message);
  }

  // consultations：按 id 合并；最新记录已终态的不被轮次检查点退回。
  const consultations = [...latest.consultations];
  for (const own of current.consultations) {
    const index = consultations.findIndex((item) => item.id === own.id);
    if (index < 0) {
      consultations.push(own);
    } else if (!TERMINAL_CONSULTATION_STATUSES.has(consultations[index]!.status)) {
      consultations[index] = own;
    }
  }

  // slot_audit：append 合并（逐字段全等去重）。
  const auditSeen = new Set(latest.slot_audit.map((entry) => JSON.stringify(entry)));
  const slotAudit = [...latest.slot_audit];
  for (const entry of current.slot_audit) {
    const key = JSON.stringify(entry);
    if (!auditSeen.has(key)) {
      auditSeen.add(key);
      slotAudit.push(entry);
    }
  }

  // external_findings：按 consultation_id upsert 合并——同步协查工具在轮次内把 finding
  // 写进轮次工作副本（consult-tool.ts），只取 latest 会把本次结论静默丢弃（终审 Critical 2）。
  const findings = [...latest.external_findings];
  for (const own of current.external_findings) {
    const index = findings.findIndex((item) => item.consultation_id === own.consultation_id);
    if (index < 0) {
      findings.push(own);
    } else {
      findings[index] = own;
    }
  }

  // 绑定字段：只在轮次自身确实变更（与轮首快照不同）时写入，否则保留最新值
  // （settle 兜底绑定等非轮次写者的增量不被抹掉）。
  const merged: ConversationRecord = {
    // 标题由轮初自动命名和 PATCH 管理，后续检查点沿用 latest.title。
    ...latest,
    messages,
    consultations,
    slot_audit: slotAudit,
    external_findings: findings,
    // 轮次独占整字段。
    messages_state: current.messages_state,
    evidence_state: current.evidence_state,
    updated_at: current.updated_at,
  };
  for (const field of BINDING_FIELDS) {
    const changed = JSON.stringify(current[field]) !== JSON.stringify(bindingSnapshot[field]);
    if (!changed) continue;
    if (field === 'compare_sources') {
      // 多平台槽位按 key 合并（设计②）：轮次改动的 key 以轮次为准（含显式删除），
      // 轮次没碰的 key 保留 latest 值——settle 兜底刚补的其他平台槽不被整字段覆盖抹掉。
      merged.compare_sources = mergeCompareSourcesByKey(
        latest.compare_sources, current.compare_sources, bindingSnapshot.compare_sources,
      );
      continue;
    }
    (merged as Record<string, unknown>)[field] = current[field];
  }
  return merged;
}

/** compare_sources 按平台 key 三方合并：snapshot→current 的 diff 施加到 latest 上。 */
function mergeCompareSourcesByKey(
  latest: ConversationRecord['compare_sources'],
  current: ConversationRecord['compare_sources'],
  snapshot: ConversationRecord['compare_sources'],
): ConversationRecord['compare_sources'] {
  const merged = { ...(latest ?? {}) };
  const keys = new Set([
    ...Object.keys(snapshot ?? {}),
    ...Object.keys(current ?? {}),
  ]) as Set<'harmony' | 'android' | 'ios'>;
  for (const key of keys) {
    const now = current?.[key];
    const before = snapshot?.[key];
    if (JSON.stringify(now) === JSON.stringify(before)) continue; // 轮次没碰这个 key
    if (now) merged[key] = now;
    else delete merged[key]; // 轮次显式删除（D5 清理）
  }
  return Object.keys(merged).length > 0 ? merged : null;
}

let cachedDefaultDataRoot: string | undefined;

function defaultArchiveDataRoot(): string {
  if (!cachedDefaultDataRoot) {
    const config = loadRuntimeConfig();
    cachedDefaultDataRoot = config.dataRoot;
  }
  return cachedDefaultDataRoot;
}

async function recordTerminalCase(
  options: RunDiagnosisRoundOptions,
  conversation: ConversationRecord,
  messageId: string,
  verdict: string | null,
  outcome: 'completed' | 'failed',
  redact: (text: string) => string,
): Promise<void> {
  // 未显式配置归档目标时不写任何隐式目录（生产 app.ts 必传 dataRoot 派生的绝对路径；单测不传则不落盘）。
  if (!options.caseArchiveDir && !options.knowledgeQueryLog && !options.dataRoot) return;
  const dataRoot = options.dataRoot ?? defaultArchiveDataRoot();
  await Promise.allSettled([
    archiveDiagnosisCase(options.caseArchiveDir ?? join(dataRoot, 'knowledge-cases'), conversation, messageId, redact),
    appendDiagnosisOutcome(options.knowledgeQueryLog ?? join(dataRoot, 'knowledge-queries.jsonl'), conversation.id, messageId, verdict, outcome),
  ]);
}

/** 会话时间线事件：settle 流程的编排事实落盘（协查发起/回执/分析轮跳过等），best-effort。 */
function emitFollowupEvent(
  conversationId: string,
  conversationCreatedAt: string | null | undefined,
  event: {
    kind: string;
    title: string;
    detail?: string;
    data?: Record<string, unknown>;
    at?: string;
  },
): void {
  void recordConversationEvent(conversationId, conversationCreatedAt, event).catch(() => undefined);
}

/** 有序落盘版本：同一 settle 内先后两件事实必须保证 events.jsonl 文件顺序即发生顺序。 */
async function emitFollowupEventOrdered(
  conversationId: string,
  conversationCreatedAt: string | null | undefined,
  event: {
    kind: string;
    title: string;
    detail?: string;
    data?: Record<string, unknown>;
    at?: string;
  },
): Promise<void> {
  await recordConversationEvent(conversationId, conversationCreatedAt, event).catch(() => undefined);
}

/** 后台协查收尾：等远端出结果 → 更新 consultation/finding → 追加协查消息 → 落库 → 回调渠道。 */
function scheduleCompassFollowupSettle(input: {
  store: ProductStore;
  redact: (text: string) => string;
  conversationId: string;
  followupState: CompassFollowupState;
  options?: RunDiagnosisRoundOptions;
  /** 渠道取消信号：取消后迟到回执仍留档，但不得恢复为可出站终稿。 */
  abortSignal?: AbortSignal;
  /** 协查成功后的客户端侧源码交叉分析；返回 null 表示无可分析内容（含纯服务端原因）。 */
  analyzeFollowup?: (info: {
    conversation: ConversationRecord;
    outcome: CompassFollowupOutcome;
    /** 发起协查时的原问题（handle.question）：协查在途期间会话可能已推进到新问题，
     *  分析与综合必须锚定原问题，不得取会话尾部素材（张冠李戴防护）。 */
    question: string;
    /** 发起协查那一轮的 assistant 消息 id：锚定「客户端侧初步判定」。 */
    preliminaryMessageId?: string;
    onGap: (gap: string) => void;
    onUsage: (usage: Pick<FollowupAnalysis, 'inputTokens' | 'outputTokens'>) => void;
  }) => Promise<FollowupAnalysis | null>;
  /** 知音楼渠道：把初步判定+协查结论+客户端分析综合成模板 v2 终稿；null 回退拼装文案。 */
  synthesizeYachReply?: (info: {
    conversation: ConversationRecord;
    outcome: CompassFollowupOutcome;
    analysis: string | null;
    question: string;
    originalQuestion?: string;
    intent: ReturnType<typeof classifyResponseIntent>;
    availableEvidence: SynthesisEvidence[];
    receiptEvidenceIds?: string[];
    gaps?: string[];
    preliminaryMessageId?: string;
    onUsage: (usage: Pick<FollowupAnalysis, 'inputTokens' | 'outputTokens'>) => void;
  }) => Promise<FollowupAnalysis | null>;
}): Promise<CompassFollowupSettlement | null> | null {
  const handle = input.followupState.handle;
  if (!handle) return null;
  const settle = async (): Promise<CompassFollowupSettlement | null> => {
    const outcome = await handle.promise;
    const conversation = await input.store.getConversation(input.conversationId);
    const consultation = conversation.consultations.find((item) => item.id === handle.consultationId);
    if (consultation?.status !== 'sent') {
      const existing = conversation.messages.find((item) => item.followup_evidence?.consultation_id === handle.consultationId);
      return existing ? { conversation, message: existing, outcome } : null;
    }
    // 最新记录只用于读取原轮终稿及校验状态。分析和兜底绑定都限定在发起时的源码与历史。
    const anchor = conversation.messages.findIndex((message) => message.id === consultation.message_id);
    conversation.messages = anchor < 0 ? [] : conversation.messages.slice(0, anchor + 1);
    Object.assign(conversation, handle.binding, { model_override: handle.modelOverride });
    // 时间线事件：协查发起与回执（等待期间主轮 trace 早已封盘，只能靠事件通道看见这段）。
    // 两条顺序落盘，保证 events.jsonl 文件顺序即发生顺序。
    await emitFollowupEventOrdered(conversation.id, conversation.created_at, {
      kind: 'compass_followup_sent',
      title: '发起服务端协查',
      detail: handle.question,
      data: { consultation_id: handle.consultationId },
      at: handle.startedAt,
    });
    await emitFollowupEventOrdered(conversation.id, conversation.created_at, {
      kind: 'compass_followup_settled',
      title: outcome.state === 'completed' ? '服务端协查回执（完成）' : `服务端协查回执（${outcome.state}）`,
      detail: outcome.text || outcome.error || '',
      data: {
        consultation_id: handle.consultationId,
        task_id: outcome.taskId,
        state: outcome.state,
        wait_ms: Date.now() - new Date(handle.startedAt).getTime(),
        truncated: outcome.truncated,
      },
    });
    const finding: RemoteConclusion | null = outcome.state === 'completed'
      ? {
        consultation_id: handle.consultationId,
        task_id: outcome.taskId,
        context_id: outcome.contextId,
        agent_id: 'compass',
        agent_version: null,
        state: 'TASK_STATE_COMPLETED',
        text: outcome.text,
        truncated: outcome.truncated,
        scope: ['current_question', 'correlation'],
        limitations: outcome.limitations ?? [],
        request_digest: consultation.outbound_digest,
        received_at: new Date().toISOString(),
      }
      : null;
    // 协查成功时尝试客户端侧源码交叉分析（纯服务端原因/失败时返回 null，消息保持纯转发）。
    // question/preliminaryMessageId 锚定发起协查那一轮：协查在途期间会话可能已推进，
    // 取会话尾部素材会把本协查的结论嫁接到新问题上（张冠李戴）。
    const usages: Pick<FollowupAnalysis, 'inputTokens' | 'outputTokens'>[] = [];
    const gaps: string[] = [];
    const onUsage = (usage: Pick<FollowupAnalysis, 'inputTokens' | 'outputTokens'>) => usages.push(usage);
    const parent = conversation.messages[anchor];
    const originalQuestionId = parent?.response_context?.question_message_id
      ?? parent?.investigation?.question_id
      ?? [...conversation.messages.slice(0, Math.max(0, anchor))].reverse().find((item) => item.role === 'user')?.id
      ?? consultation.message_id;
    const originalQuestionMessage = conversation.messages.find((item) => item.id === originalQuestionId && item.role === 'user');
    const originalQuestion = originalQuestionMessage ? extractCurrentQuestion(originalQuestionMessage.content) : handle.question;
    const responseIntent = parent?.response_context?.intent ?? classifyResponseIntent(originalQuestion, {
      scope: assessInvestigationScope(originalQuestion).scope,
    });
    const usable = anchor >= 0 && !!finding && !!finding.text.trim() && !finding.truncated;
    const analysis = usable && input.analyzeFollowup
      ? await input.analyzeFollowup({
        conversation,
        outcome,
        question: originalQuestion,
        preliminaryMessageId: consultation.message_id, onUsage, onGap: gap => gaps.push(gap),
      }).catch(() => {
        gaps.push('客户端补充分析执行失败，请核实客户端实现。');
        return null;
      })
      : null;
    // 先构造本次可用的回执证据集合，再让综合轮引用真实 ev-ID（不能猜尚不存在的编号）。
    const receipt = parent
      ? receiptEvidence(conversation, parent, handle.consultationId, outcome, analysis?.sources, gaps)
      : undefined;
    const parentEvidence: SynthesisEvidence[] = (parent?.investigation?.evidence ?? [])
      .map((entry) => ({ id: entry.id, kind: entry.kind as 'external' | 'source', source: entry.source, location: entry.location }));
    const receiptEvidenceItems: SynthesisEvidence[] = (receipt?.entries ?? [])
      .map((entry) => ({ id: entry.id, kind: entry.kind, source: entry.source, location: entry.location, receipt: true }));
    const availableEvidence = [...new Map([...parentEvidence, ...receiptEvidenceItems].map((entry) => [entry.id, entry])).values()];
    // 知音楼渠道：第二轮复用自然表达与证据边界；失败回退保留事实与缺口，不回到故障模板。
    const synthesis = conversation.channel === 'yach_im' && usable && input.synthesizeYachReply
      ? await input.synthesizeYachReply({
        conversation,
        outcome,
        analysis: analysis?.text ?? null,
        question: handle.question,
        originalQuestion,
        intent: responseIntent,
        availableEvidence,
        receiptEvidenceIds: (receipt?.entries ?? []).filter((entry) => entry.kind === 'external').map((entry) => entry.id),
        gaps: receipt?.gaps ?? gaps,
        preliminaryMessageId: consultation.message_id, onUsage,
      }).catch(() => null)
      : null;
    const sumTokens = (key: 'inputTokens' | 'outputTokens') =>
      usages.length && usages.every(usage => usage[key] != null)
        ? usages.reduce((sum, usage) => sum + usage[key]!, 0) : null;
    const remoteEvidenceId = receipt?.entries.find((entry) => entry.kind === 'external')?.id ?? null;
    const fallbackContent = conversation.channel === 'yach_im'
      ? composeYachFollowupFallback({
        outcome, intent: responseIntent, analysis: analysis?.text,
        parentContent: parent?.content, remoteEvidenceId,
      })
      : composeFollowupMessage(outcome, analysis?.text);
    const message: ChatMessage = {
      id: `msg-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
      role: 'assistant',
      content: synthesis?.text ?? fallbackContent,
      response_context: conversation.channel === 'yach_im'
        ? {
          ...answerResponseContext({ intent: responseIntent, questionMessageId: originalQuestionId }),
          parent_message_id: consultation.message_id,
        }
        : followupResponseContext({
          intent: responseIntent,
          questionMessageId: originalQuestionId,
          parentMessageId: consultation.message_id,
        }),
      steps: [],
      status: 'completed',
      error: null,
      report: null,
      input_tokens: sumTokens('inputTokens'),
      output_tokens: sumTokens('outputTokens'),
      // 协查回执消息不记水位：头部快照以主诊断轮消息为准。
      context_tokens: null,      context_cache_read_tokens: null,
      analysis_feedback: null,
      tool_usage: {
        compass_followup: 1,
        parent_message_id: consultation.message_id,
        followup_model_rounds: usages.length,
        ...(analysis ? { followup_analysis: 1 } : {}),
        ...(synthesis ? { followup_synthesis: 1 } : {}),
      },
      created_at: new Date().toISOString(),
    };
    if (receipt) {
      message.followup_evidence = receipt;
      const remote = receipt.entries.find(entry => entry.kind === 'external');
      if (remote && conversation.channel === 'web') {
        message.content = message.content.replace(outcome.text, () => outcome.text + '\n\n协查依据 ' + remote.id);
      }
    }
    // 兜底绑定只允许补回发起协查的原轮，避免将两个版本的字段混合成一个快照。
    const bindingFallback = !handle.binding.workspace_path && conversation.workspace_path
      ? pickBindingSnapshot(conversation) : null;
    // CAS 落库：冲突时重读重施加 settle 增量（回执消息/终态/finding），
    // 轮次在途检查点的增量不被整记录覆写丢失。
    const saved = await saveWithRetry(input.store, input.conversationId, (latest) => {
      // consultation：施加前查状态，已终态跳过（可能已被另一 settle 或重启对账落终态）。
      const index = latest.consultations.findIndex((item) => item.id === handle.consultationId);
      if (index < 0 || latest.consultations[index]!.status !== 'sent') return latest;
      latest.consultations[index] = transitionExternalConsultation(
        latest.consultations[index] as ExternalConsultation,
        outcome.state === 'completed' ? 'completed' : 'failed',
        { taskId: outcome.taskId, contextId: outcome.contextId },
      );
      // finding：按 consultation_id upsert。
      if (finding) {
        const findingIndex = latest.external_findings.findIndex(
          (item) => item.consultation_id === handle.consultationId,
        );
        if (findingIndex < 0) latest.external_findings.push(finding);
        else latest.external_findings[findingIndex] = finding;
      }
      // 回执消息：按 id 查重追加。知音楼终稿状态在最新记录上判定：
      // 已取消或原轮终态已定的迟到回执只留档，不再成为可发送终稿。
      if (!latest.messages.some((item) => item.id === message.id)) {
        if (latest.channel === 'yach_im') {
          const parentDelivery = latest.messages.find((item) => item.id === consultation.message_id)?.final_delivery;
          const parentStatus = parentDelivery?.status;
          const lateStatus = input.abortSignal?.aborted || parentStatus === 'cancelled'
            ? 'cancelled' as const
            : parentStatus && ['sent', 'sending', 'failed', 'unknown', 'superseded'].includes(parentStatus)
              ? 'superseded' as const
              : null;
          message.final_delivery = {
            status: lateStatus ?? 'ready',
            updated_at: new Date().toISOString(),
            ...(lateStatus === 'cancelled' ? { error: 'cancelled' } : {}),
            ...(lateStatus === 'superseded' ? { error: 'final_already_closed' } : {}),
          };
        }
        latest.messages.push(message);
      }
      if (bindingFallback && anchor >= 0 && latest.messages[anchor]?.id === consultation.message_id
        && !latest.messages.slice(anchor + 1).some((item) => item.role === 'user')
        && JSON.stringify(pickBindingSnapshot(latest)) === JSON.stringify(handle.binding)) {
        Object.assign(latest, bindingFallback);
      }
      return redactConversationForPersistence(latest, input.redact);
    });
    if (!saved.record.messages.some((item) => item.id === message.id)) return null;
    try {
      await input.options?.onCompassFollowupSettled?.({ conversation: saved.record, message, outcome });
    } catch (error) {
      console.warn('[compass] 协查回调失败', input.conversationId, handle.consultationId,
        error instanceof Error ? error.name : 'unknown');
    }
    return { conversation: saved.record, message, outcome };
  };
  const completion = settle().catch((error) => {
    // 协查收尾失败不拖累主流程；consultation 停留在 sent，重启后按中断修复。
    console.warn('[compass] 协查收尾失败', input.conversationId, handle.consultationId,
      error instanceof Error ? error.name : 'unknown');
    return null;
  }).finally(() => {
    handle.release?.();
    input.options?.onCompassFollowupClosed?.();
  });
  return completion;
}

function newAssistantMessage(): ChatMessage {  return {
    id: `msg-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
    role: 'assistant',
    content: '',
    steps: [],
    status: 'streaming',
    error: null,
    report: null,
    input_tokens: null,
    output_tokens: null,
    context_tokens: null,    context_cache_read_tokens: null,
      analysis_feedback: null,
    tool_usage: {},
    created_at: new Date().toISOString(),
  };
}

function redactConversationForPersistence(
  conversation: ConversationRecord,
  redact: (text: string) => string,
): ConversationRecord {
  // 用户原文仍由会话所有者保存，后续轮次身份识别依赖它；2026-11-13 起 redact 为透传（内网不脱敏），
  // redactRecordInPlace 实际不再改写内容，保留调用以维持持久化边界。
  const originals = new Map(conversation.messages.map((message) => [message.id, message.content]));
  // 外发摘要与用户原文同级（内网全链路），持久化保留实际发送的原文，保持与 digest 一致。
  const outboundOriginals = new Map(conversation.consultations.map((item) => [item.id, item.outbound_text]));
  const result = redactRecordInPlace(conversation, redact);
  for (const message of result.messages) {
    if (message.role === 'user') message.content = originals.get(message.id) ?? message.content;
  }
  for (const consultation of result.consultations) {
    consultation.outbound_text = outboundOriginals.get(consultation.id) ?? consultation.outbound_text;
  }
  return result;
}

function roundRedactor(
  modelConfiguration: ModelConfiguration,
  _conversation: ConversationRecord,
  _content: string,
): (text: string) => string {
  return (text: string) => modelConfiguration.redact?.(text) ?? redactSensitiveText(text);
}

/** Persist admission before Web sends HTTP 200 or starts any capability clients. */
export async function prepareDiagnosisRound(
  input: Pick<RunDiagnosisRoundInput, 'store' | 'modelConfiguration' | 'content' | 'conversation' | 'runId'>,
): Promise<PreparedDiagnosisRound> {
  const { store, modelConfiguration } = input;
  const redact = roundRedactor(modelConfiguration, input.conversation, input.content);
  const runId = input.runId ?? `run-${randomUUID().replaceAll('-', '').slice(0, 12)}`;

  const content = modelConfiguration.redact?.(input.content) ?? redactSensitiveText(input.content);
  const userMessage: ChatMessage = {
    id: `msg-${randomUUID().replaceAll('-', '').slice(0, 10)}`,
    role: 'user',
    content,
    steps: [],
    status: 'completed',
    error: null,
    report: null,
    input_tokens: null,
    output_tokens: null,
    context_tokens: null,    context_cache_read_tokens: null,
      analysis_feedback: null,
    tool_usage: {},
    created_at: new Date().toISOString(),
  };
  const assistantMessage = newAssistantMessage();
  const currentQuestion = extractCurrentQuestion(content);
  const previousIntent = [...input.conversation.messages].reverse()
    .find((message) => message.role === 'assistant' && message.response_context?.intent)
    ?.response_context?.intent;
  assistantMessage.response_context = answerResponseContext({
    intent: classifyResponseIntent(currentQuestion, {
      scope: assessInvestigationScope(currentQuestion).scope,
      previous: previousIntent,
    }),
    questionMessageId: userMessage.id,
  });
  if (input.conversation.channel === 'yach_im') {
    assistantMessage.final_delivery = { status: 'investigating', updated_at: new Date().toISOString() };
  }
  // CAS 初始检查点：读-施加-CAS（冲突时重读重施加），瞬时失败立即上抛由路由兜底；
  // 不允许在途写者（settle 回执/归档回执）被本检查点覆写丢失。
  const saved = await saveWithRetry(store, input.conversation.id, (latest) => {
    // 按 id 查重：冲突重试重新施加时不重复追加。
    if (!latest.messages.some((message) => message.id === userMessage.id)) latest.messages.push(userMessage);
    if (!latest.messages.some((message) => message.id === assistantMessage.id)) latest.messages.push(assistantMessage);
    if (latest.title === '新会话') {
      latest.title = content.length > 30 ? `${content.slice(0, 30)}…` : content;
    }
    latest.updated_at = new Date().toISOString();
    // 绑定字段整组施加：调用方（web 路由的 clearIncompleteSourceBinding 等）在内存副本上的
    // 清绑/预置是本轮起点的权威意图；settle 兜底绑定晚于本检查点时按其「空位才补」规则重挂。
    for (const field of BINDING_FIELDS) {
      (latest as Record<string, unknown>)[field] = input.conversation[field];
    }
    const topic = activeTopic(latest.messages);
    if (topic.switched) {
      resetTopicBinding(latest, topic.userTexts.at(-1)!);
      latest.messages_state = [];
      latest.evidence_state = ObservationRegistry.restore(latest.evidence_state, { topicId: topic.boundaryId }).snapshot();
    }
    assistantMessage.investigation = investigationFor({
      current: latest, original: latest, message: assistantMessage, verdict: null,
      questionId: userMessage.id, initialIds: new Set(activeObservationsIn(latest.evidence_state).map(entry => entry.id)),
    });
    return redactConversationForPersistence(latest, redact);
  });
  // saved.record 里的两条自有消息换成原始对象：轮次继续就地改写 assistantMessage，
  // applyRoundDelta 依赖引用身份。
  const conversation = saved.record;
  conversation.messages = conversation.messages.map((message) =>
    message.id === userMessage.id ? userMessage : message.id === assistantMessage.id ? assistantMessage : message);

  return { conversation, userMessage, assistantMessage, runId };
}

/**
 * 单 loop 诊断轮次（去编排化后的唯一路径，Web 与知音楼 IM 共用）。
 *
 * 不再有 Supervisor/分支/阶段：准入与持久化占位后，一次性 agent.stream，
 * 模型在护栏（RoundGuard：有界并发/缓存/失败防重试/无进展提醒/软时限）内自主完成
 * 知识检索 → 日志观察 → prepare_source 绑定快照 → 读码 → 按需 consult_compass →
 * 含判定锚点的最终回答。最终回答经 FinalAnswerValidator 校验后才放出（agent 内缓冲）。
 */
export async function runDiagnosisRound(input: RunDiagnosisRoundInput): Promise<RunDiagnosisRoundResult> {
  const prepared = input.prepared ?? await prepareDiagnosisRound(input);
  const { store, diagnosisAgent, capabilities, modelConfiguration, onPrepared, onEvent, options = {} } = input;
  const budget = options.investigationBudget ?? DEFAULT_INVESTIGATION_BUDGET;
  const redact = roundRedactor(modelConfiguration, input.conversation, input.content);
  const streamRedactor = createStreamRedactor(redact);
  const { conversation, assistantMessage, runId } = prepared;
  const content = prepared.userMessage.content;
  // 轮首绑定字段快照：applyRoundDelta 据此判断轮次是否确实变更了绑定，未变更保留最新记录值。
  const bindingSnapshot = pickBindingSnapshot(conversation);
  // CAS 写通道：每次检查点读-施加-CAS（冲突时重读重施加轮次增量），成功后把合并态
  // 同步回内存对象，后续增量（含 settle 回执）在下一轮检查点继续保留。
  const ownMessages = [prepared.userMessage, prepared.assistantMessage] as const;
  const initialIds = new Set(activeObservationsIn(conversation.evidence_state).map(entry => entry.id));
  let progress: Progress | undefined;
  let gaps: string[] = [];
  let verdict: NonNullable<ChatMessage['investigation']>['verdict'] = null;
  const saveConversation = async (current: ConversationRecord) => {
    assistantMessage.investigation = investigationFor({
      current, original: bindingSnapshot, message: assistantMessage, initialIds, progress, gaps,
      questionId: prepared.userMessage.id, verdict: assistantMessage.status === 'completed' ? verdict : null,
    });
    const saved = await saveWithRetry(store, current.id, (latest) =>
      redactConversationForPersistence(
        applyRoundDelta(latest, current, ownMessages, bindingSnapshot),
        redact,
      ));
    Object.assign(current, saved.record);
  };
  await onPrepared?.(prepared);

  // 两段式时限：软时限关闭工具让模型收尾，收尾窗后硬 abort 兜底。
  const softDeadlineAt = Date.now() + budget.maxSeconds * 1_000;
  const hardDeadline = AbortSignal.timeout((budget.maxSeconds + FINALIZE_WINDOW_SECONDS) * 1_000);
  const abortSignal = input.abortSignal
    ? AbortSignal.any([input.abortSignal, hardDeadline])
    : hardDeadline;

  let text = '';
  let capabilitySession: CapabilitySession | undefined;
  let sourceHolder: LazySourceHolder | undefined;
  const followupState: CompassFollowupState = { handle: null };
  let terminal: 'completed' | 'failed' | null = null;
  let terminalPersisted = false;

  try {
    // 轮首最佳努力绑定：显式带版本的提问省一轮工具往返；歧义/缺口转为 limitations。
    // H5 挂载由 prepareRoundStartSource 在 App 准备后无条件重组恢复——
    // 完整性清理会抹掉 H5-only 工作区、App 重绑会把工作区重写为纯 App，两者都幂等恢复。
    await prepareRoundStartSource({
      conversation,
      content,
      bind: options.createConversationSource,
      h5: options.h5Source,
      signal: abortSignal,
    });
    await saveConversation(conversation);

    sourceHolder = new LazySourceHolder(capabilities, conversation.id);
    if (conversation.workspace_path) {
      try {
        await sourceHolder.bind(conversation.workspace_path, 'incident', conversation.platform ?? undefined);
      } catch (error) {
        // 快照目录失效、MCP 冷启动超时等异常不阻断本轮：代理工具返回 unbound 提示，
        // 模型可 prepare_source 重试；但必须留下可诊断日志，不能把绑定失败伪装成未选择源码。
        console.warn('[run-round] 源码快照初始绑定失败', conversation.id,
          error instanceof Error ? error.message : 'unknown');
      }
    }
    // 多平台对照槽跨轮恢复：各端快照直接挂回对应平台槽（快照目录有缓存）。
    // 按 bound_at 升序恢复，compare 别名（最近绑定对照平台）与持久化时序一致。
    const compareEntries = Object.values(conversation.compare_sources ?? {})
      .sort((left, right) => left.bound_at.localeCompare(right.bound_at));
    for (const entry of compareEntries) {
      try {
        await sourceHolder.bind(entry.workspace_path, entry.platform);
      } catch {
        // 单端恢复失败不阻断本轮；模型需要时会经 prepare_source 重新绑定。
      }
    }

    // knowledge/learner 由能力会话挂载；repository 不经直连（workspacePath 传 null），
    // 统一走懒代理工具组，由 prepare_source 轮内热绑定。
    capabilitySession = await createRoundCapabilitySession(capabilities, {
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      runId,
      workspacePath: null,
      abortSignal,
      // 本轮开始时刻：log-mcp 据此把本轮日志实时写进独立文件（秒级粒度）。
      roundStartedAtMs: Date.parse(assistantMessage.created_at) || Date.now(),
    }, { includeCodeCatalog: options.codeCatalogEnabled ?? true });

    const capabilityContext: CapabilityContext = {
      conversationId: conversation.id,
      messageId: assistantMessage.id,
      runId,
      workspacePath: conversation.workspace_path ?? null,
      abortSignal,
    };
    const roundTools: Record<string, unknown> = {};
    if (options.createConversationSource) {
      roundTools.prepare_source = createPrepareSourceTool({
        conversation,
        bind: options.createConversationSource,
        holder: sourceHolder,
        content,
        rematerializeH5: options.h5Source
          ? () => rematerializeWorkspaceWithH5({
            conversation,
            repositories: options.h5Source!.repositories,
            snapshotDir: options.h5Source!.snapshotDir,
            gitlabBaseUrl: options.h5Source!.gitlabBaseUrl,
            signal: abortSignal,
          })
          : undefined,
        abortSignal,
      });
      if (options.h5Source) {
        roundTools.prepare_h5_source = createPrepareH5SourceTool({
          conversation,
          holder: sourceHolder,
          saveConversation,
          deps: options.h5Source,
          abortSignal,
        });
      }
    }
    if (options.decompileBinary) {
      roundTools.decompile_binary = createDecompileBinaryTool({
        conversation,
        jadxPath: options.decompileBinary.jadxPath,
        cacheRoot: options.decompileBinary.cacheRoot,
        abortSignal,
      });
    }
    if (options.slotRegistry && options.compassAvailable) {
      const remoteBudget = new CompassBudget(budget.maxRemoteCalls);
      // 知音楼渠道强制「先行结论 + 后台协查」：不挂同步 consult_compass，
      // 模型只能走 request_compass_followup，避免支持老师干等远端数分钟。
      if (conversation.channel !== 'yach_im') {
        roundTools.consult_compass = createConsultCompassTool({
          conversation,
          messageId: assistantMessage.id,
          runId,
          registry: options.slotRegistry,
          capabilityContext,
          saveConversation,
          content,
          budget: remoteBudget,
        });
      }
      roundTools.request_compass_followup = createRequestCompassFollowupTool({
        conversation,
        messageId: assistantMessage.id,
        runId,
        registry: options.slotRegistry,
        capabilityContext,
        saveConversation,
        content,
        followupState,
        budget: remoteBudget,
        capacity: options.followupCapacity,
      });
    }

    const toolsets = {
      ...capabilitySession.toolsets,
      ...createLazySourceToolset(sourceHolder, {
        includeCodeNavigation: options.codeNavigationEnabled ?? true,
      }),
      ...(Object.keys(roundTools).length > 0 ? { round: roundTools } : {}),
    } as unknown as ToolsetsInput;

    const routeDefaults = options.sourceScopeRouting !== false
      && (options.sourceRouteTable === undefined || options.sourceRouteModules === undefined)
      ? await loadDefaultRouteTables()
      : undefined;
    for await (const event of diagnosisAgent.stream({
      conversation,
      sourceHolder,
      caseArchiveDir: options.caseArchiveDir,
      onProgress: (notes, limitations) => {
        progress = notes && redactRecord(notes, redact);
        gaps = limitations;
      },
      content,
      toolsets,
      abortSignal,
      softDeadlineAt,
      navigationPlanning: options.navigationPlanning,
      searchNavigationCandidates: options.searchNavigationCandidates,
      sourceScopeRouting: options.sourceScopeRouting,
      sourceRouteTable: options.sourceRouteTable ?? routeDefaults?.components,
      sourceRouteModules: options.sourceRouteModules ?? routeDefaults?.modules,
      skillReinjection: options.skillReinjection,
      finalResponseBudget: options.finalResponseBudget,
      messageId: assistantMessage.id,
      onToolTrace: options.onToolTrace
        ? (entry) => options.onToolTrace!(redactRecord(entry, redact))
        : undefined,
    })) {
      if (event.type === 'text') {
        const delta = streamRedactor.push(event.delta);
        text += delta;
        if (delta) await onEvent?.({ ...event, delta });
        continue;
      }
      const trailing = streamRedactor.flush();
      if (trailing) {
        text += trailing;
        await onEvent?.({ type: 'text', delta: trailing });
      }
      if (event.type === 'tool-start') {
        const safeEvent = redactRecord(event.event, redact);
        assistantMessage.steps.push(safeEvent);
        conversation.updated_at = new Date().toISOString();
        await saveConversation(conversation);
      } else if (event.type === 'tool-end') {
        const safeEvent = redactRecord(event.event, redact);
        assistantMessage.steps = assistantMessage.steps.map((step) => (step.id === safeEvent.id ? safeEvent : step));
        conversation.evidence_state = redactRecord(event.evidence_state, redact);
        conversation.updated_at = new Date().toISOString();
        await saveConversation(conversation);
      } else if (event.type === 'completed' && !terminal) {
        verdict = event.verdict ?? null;
        if (assistantMessage.response_context) {
          assistantMessage.response_context = {
            ...assistantMessage.response_context,
            stage: followupState.handle ? 'preliminary' : 'answer',
          };
        }
        if (assistantMessage.final_delivery) {
          assistantMessage.final_delivery = {
            ...assistantMessage.final_delivery,
            status: followupState.handle ? 'waiting_consult' : 'ready',
            updated_at: new Date().toISOString(),
          };
        }
        assistantMessage.content = redact(event.text);
        assistantMessage.evidence_claims = (event.evidence_claims ?? []).map((item) => ({
          text: redact(item.text),
          evidence_ids: [...item.evidence_ids],
        }));
        assistantMessage.status = 'completed';
        assistantMessage.report = null;
        assistantMessage.input_tokens = event.input_tokens;
        assistantMessage.output_tokens = event.output_tokens;
        assistantMessage.context_tokens = event.context_tokens ?? null;
        assistantMessage.context_cache_read_tokens = event.context_cache_read_tokens ?? null;
        assistantMessage.tool_usage = event.tool_usage;
        conversation.evidence_state = redactRecord(event.evidence_state, redact);
        conversation.messages_state = redactRecord(event.messages_state as Array<Record<string, unknown>>, redact);
        conversation.updated_at = new Date().toISOString();
        await persistTerminalConversation(saveConversation, conversation);
        terminalPersisted = true;
        // verdict 由最终答案的「判定：」锚点解析而来（agent 内已完成校验）。
        await recordTerminalCase(options, conversation, assistantMessage.id, event.verdict ?? null, 'completed', redact);
        terminal = 'completed';
        text = assistantMessage.content;
      } else if (event.type === 'failed' && !terminal) {
        const interrupted = Boolean(abortSignal.aborted);
        const failureCategory = interrupted ? 'cancelled' : event.failure_category;
        assistantMessage.content = redact(text);
        assistantMessage.status = 'failed';
        assistantMessage.error = interrupted ? '回复中断：请求已取消' : redact(event.error);
        assistantMessage.report = null;
        assistantMessage.tool_usage = { ...event.tool_usage, failure_category: failureCategory };
        assistantMessage.input_tokens = event.input_tokens;
        assistantMessage.output_tokens = event.output_tokens;
        assistantMessage.context_tokens = event.context_tokens ?? null;
        assistantMessage.context_cache_read_tokens = event.context_cache_read_tokens ?? null;
        assistantMessage.steps = assistantMessage.steps.map((step) => (step.status === 'running'
          ? { ...step, status: 'failed' as const, summary: '工具调用中断，结果未知' }
          : step));
        conversation.evidence_state = redactRecord(event.evidence_state, redact);
        conversation.updated_at = new Date().toISOString();
        await persistTerminalConversation(saveConversation, conversation);
        terminalPersisted = true;
        await recordTerminalCase(options, conversation, assistantMessage.id, null, 'failed', redact);
        terminal = 'failed';
      }
      await onEvent?.(redactRecord(event, redact));
    }
    if (!terminal) throw new Error('诊断流在终态事件前结束');
  } catch (error) {
    if (!terminal) {
      const interrupted = Boolean(abortSignal.aborted);
      const failureCategory = interrupted ? 'cancelled' : 'runtime_error';
      assistantMessage.content = redact(text);
      assistantMessage.status = 'failed';
      assistantMessage.error = interrupted
        ? '回复中断：请求已取消'
        : redact(error instanceof Error ? error.message : '诊断运行失败');
      assistantMessage.report = null;
      assistantMessage.tool_usage = { ...assistantMessage.tool_usage, failure_category: failureCategory };
      assistantMessage.steps = assistantMessage.steps.map((step) => (step.status === 'running'
        ? { ...step, status: 'failed' as const, summary: '工具调用中断，结果未知' }
        : step));
      conversation.updated_at = new Date().toISOString();
      try {
        await persistTerminalConversation(saveConversation, conversation);
        terminalPersisted = true;
        await recordTerminalCase(options, conversation, assistantMessage.id, null, 'failed', redact);
      } catch {
        console.error('Conversation terminal state persistence failed; restart recovery is required');
      }
      terminal = 'failed';
    }
  } finally {
    await capabilitySession?.close().catch(() => undefined);
    await sourceHolder?.close().catch(() => undefined);
  }

  // 后台协查：轮次终态后才开始等远端，不占用用户等待；结果以新消息追加。
  const followupSettlement = scheduleCompassFollowupSettle({
    store: input.store,
    redact,
    conversationId: conversation.id,
    followupState,
    options,
    abortSignal: input.abortSignal,
    analyzeFollowup: async ({ conversation: latest, outcome, question: anchoredQuestion, onUsage, onGap }) => {
      if (outcome.state !== 'completed') return null;
      // 仅用原轮提问和发起时的版本兜底，禁止从后续轮次推断版本。
      if (!latest.workspace_path && options.createConversationSource) {
        await prepareConversationSource(
          latest,
          content,
          options.createConversationSource,
        ).catch(() => undefined);
        if (latest.workspace_path) {
          emitFollowupEvent(latest.id, latest.created_at, {
            kind: 'followup_source_bound',
            title: '分析前自动绑定源码快照（主轮未绑定，settle 兜底）',
            data: {
              platform: latest.platform,
              version: latest.version,
              repositories: (latest.source_repositories ?? []).map((repository) => repository.repository_id),
            },
          });
        }
      }
      const analysis = await analyzeFollowupWithSource({
        modelConfiguration: input.modelConfiguration,
        capabilities: input.capabilities,
        conversation: latest,
        outcome,
        question: anchoredQuestion,
        mastra: input.diagnosisAgent.tracingMastra,
        onUsage, onGap,
        onSkip: (reason) =>
          emitFollowupEvent(latest.id, latest.created_at, {
            kind: 'followup_analysis_skipped',
            title: '未追加客户端侧源码分析',
            data: { reason },
          }),
      });
      if (analysis) {
        emitFollowupEvent(latest.id, latest.created_at, {
          kind: 'followup_analysis_completed',
          title: '客户端侧源码分析完成',
          detail: analysis.text,
          data: { input_tokens: analysis.inputTokens, output_tokens: analysis.outputTokens },
        });
      }
      return analysis;
    },
    synthesizeYachReply: async ({ conversation: latest, outcome, analysis, question: anchoredQuestion, originalQuestion, intent, availableEvidence, receiptEvidenceIds, gaps, preliminaryMessageId, onUsage }) => {
      const synthesis = await synthesizeYachFollowupReply({
        modelConfiguration: input.modelConfiguration,
        conversation: latest,
        outcome,
        question: anchoredQuestion,
        originalQuestion,
        intent,
        availableEvidence,
        receiptEvidenceIds,
        gaps,
        preliminaryMessageId,
        analysis,
        mastra: input.diagnosisAgent.tracingMastra,
        onUsage,
        onSkip: (reason) =>
          emitFollowupEvent(latest.id, latest.created_at, {
            kind: 'followup_synthesis_fallback',
            title: '知音楼综合答复未生成，回退拼装文案',
            data: { reason },
          }),
      });
      if (synthesis) {
        emitFollowupEvent(latest.id, latest.created_at, {
          kind: 'followup_synthesis_completed',
          title: '知音楼综合答复生成完成',
          data: { chars: synthesis.text.length, input_tokens: synthesis.inputTokens, output_tokens: synthesis.outputTokens },
        });
      }
      return synthesis;
    },
  });

  return {
    conversation,
    assistantMessage,
    runId,
    terminal,
    terminalPersisted,
    text: assistantMessage.content || text,
    compassFollowupPending: followupState.handle !== null,
    ...(followupSettlement ? { followupSettlement } : {}),
  };
}
