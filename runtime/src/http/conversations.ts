import { Hono, type Context } from 'hono';
import { readFile } from 'node:fs/promises';

import { findConversationObservabilityDir } from '../observability/conversation-span-file-exporter.js';
import { runWithOpikRequestId } from '../observability/opik-request-context.js';

import {
  CreateConversationRequestSchema,
  ConversationRecordSchema,
  UpdateConversationRequestSchema,
  SendMessageRequestSchema,
  OpikChatMessageRequestSchema,
  SubmitMessageFeedbackSchema,
  type ChatAttachment,
  type ConversationRecord,
  VideoFrameMetaSchema,
  type VideoFrameMeta,
} from '../domain/schemas.js';
import {
  IMAGE_MEDIA_TYPES,
  ImageAttachmentError,
  ImageAttachmentStore,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_IMAGE_BYTES,
  MAX_MODEL_IMAGE_BYTES,
  MAX_VIDEO_FRAMES,
  MAX_VIDEO_SOURCE_BYTES,
} from '../capabilities/image-attachment-store.js';
import { ConversationWriteConflictError, ProductNotFoundError, ProductStore } from '../product/store.js';
import { saveWithRetry } from '../product/write-retry.js';
import { DiagnosisAgent } from '../diagnosis/agent.js';
import {
  prepareDiagnosisRound,
  runDiagnosisRound,
  type InvestigationBudget,
  type PreparedDiagnosisRound,
  type RunDiagnosisRoundOptions,
} from '../diagnosis/run-round.js';
import { CapabilityMcp, codeIndexConfigured } from '../capabilities/mcp.js';
import type { ModelConfiguration } from '../model/configuration.js';
import { RepositoryGitError } from '../capabilities/repository.js';
import { isFaultFinalAnswer } from '../channels/yach/archive.js';
import { registerCaseReview } from './case-review.js';
import { getEvidenceCode, getToolStepResult } from './evidence-code.js';
import { invalidJsonError, requestValidationError } from './errors.js';
import { redactRecord, redactRecordInPlace, redactSensitiveText } from '../security/redaction.js';
import { requireOpikEvalToken, type AuthVariables } from '../auth/index.js';
import { InMemoryRunAdmission, type RunAdmission, type RunAdmissionGrant } from '../orchestration/admission.js';
import type { AgentSlotRegistry } from '../orchestration/agent-slot-registry.js';
import { clearIncompleteSourceBinding, type BoundSourceContext } from '../capabilities/source-binding.js';
import type { RuntimeConfig } from '../config.js';
import { enrichSimulationLoginReply } from '../capabilities/simulation-login-reply.js';
import { clearSimulationLoginTokens } from '../capabilities/simulation-login-tokens.js';

interface ConversationRouteOptions {
  config?: RuntimeConfig;
  caseArchiveDir?: string;
  /** 调试面板读取已落盘 AI trace（.data/observability）；缺省不提供 ai-traces 接口。 */
  observabilityDir?: string;
  admission?: RunAdmission;
  slotRegistry?: AgentSlotRegistry;
  compassAvailable?: boolean;
  investigationBudget?: InvestigationBudget;
  followupCapacity?: RunDiagnosisRoundOptions['followupCapacity'];
  createConversationSource?: (input: {
    platform: Exclude<ConversationRecord['platform'], null>;
    productLine: ConversationRecord['product_line'];
    formFactor: ConversationRecord['form_factor'];
    version: ConversationRecord['version'];
    build: ConversationRecord['build'];
    boundSource?: BoundSourceContext;
    signal?: AbortSignal;
  }) => Promise<Partial<Pick<ConversationRecord, 'workspace_path' | 'repository_id' | 'repository_name' | 'requested_ref' | 'resolved_commit' | 'source_repositories' | 'source_completeness' | 'source_limitations' | 'platform' | 'product_line' | 'form_factor' | 'version' | 'build'>>>;
  /** 三方 SDK 二进制反编译能力（decompile_binary）；配置完成才挂载。 */
  decompileBinary?: {
    jadxPath: string;
    cacheRoot: string;
  };
  /** H5 仓挂载依赖（prepare_h5_source 与 prepare_source 的 H5 重组钩子）；无 GitLab client 时不装配。 */
  h5Source?: RunDiagnosisRoundOptions['h5Source'];
  /**
   * Opik 测评固定 SSE 验签 Token（HARMONY_AGENT_OPIK_EVAL_TOKEN）。
   * 传入后挂载 POST /opik/chat/messages；空字符串表示入口关闭（503）。
   */
  opikEvalToken?: string;
  imageAttachmentStore?: ImageAttachmentStore;
}

function publicConversation(value: ReturnType<typeof ConversationRecordSchema.parse>) {
  const { messages_state: _messagesState, evidence_state: _evidenceState, ...publicValue } = value;
  return publicValue;
}

function jsonError(message: string, status: 400 | 403 | 404 | 409 | 413 | 415 | 422 | 503) {
  return new Response(JSON.stringify({ detail: message }), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function sse(type: string, runId: string, payload: Record<string, unknown> = {}): string {
  return `event: ${type}\ndata: ${JSON.stringify({ type, run_id: runId, timestamp: new Date().toISOString(), ...payload })}\n\n`;
}

function streamHeaders(): Headers {
  return new Headers({
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'content-type': 'text/event-stream',
    'x-accel-buffering': 'no',
  });
}

export function createConversationRoutes(
  store: ProductStore,
  diagnosisAgent?: DiagnosisAgent,
  capabilities?: CapabilityMcp,
  modelConfiguration?: ModelConfiguration,
  options: ConversationRouteOptions = {},
): Hono<{ Variables: AuthVariables }> {
  const routes = new Hono<{ Variables: AuthVariables }>();
  const admission = options.admission ?? new InMemoryRunAdmission(4);
  const imageStore = options.imageAttachmentStore
    ?? (options.config ? new ImageAttachmentStore({ config: options.config }) : undefined);
  const redact = (text: string) => modelConfiguration?.redact?.(text) ?? redactSensitiveText(text);
  const publicView = (conversation: Awaited<ReturnType<ProductStore['getConversation']>>) =>
    publicConversation(redactRecord(conversation, redact));

  /** 归档回执 CAS 施加的内部校验哨兵：映射到 404/422，区别于存储层错误。 */
  class ArchiveApplyError extends Error {
    constructor(public readonly code: 'message_not_found' | 'not_archivable') {
      super(code);
    }
  }

  const streamPreparedRound = (input: {
    id: string;
    prepared: PreparedDiagnosisRound;
    admissionGrant: RunAdmissionGrant;
    content: string;
    requestSignal: AbortSignal;
    ownerSubject?: string;
  }): Response => {
    if (!diagnosisAgent || !capabilities || !modelConfiguration) {
      throw new Error('诊断运行依赖尚未配置');
    }
    const { id, prepared, admissionGrant, content, requestSignal, ownerSubject } = input;
    const runController = new AbortController();
    const signal = AbortSignal.any([requestSignal, runController.signal]);
    let streamClosed = false;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        let terminalSent = false;
        let released = false;
        let textStarted = false;
        let runId = '';
        let assistantMessageId = '';
        const send = (value: string) => {
          if (streamClosed) return;
          try {
            controller.enqueue(encoder.encode(value));
          } catch {
            streamClosed = true;
            runController.abort();
          }
        };
        const keepalive = setInterval(() => {
          if (!streamClosed) send(': keepalive\n\n');
        }, 10_000);
        // 后台协查：终态事件照发，但连接保持到协查结果落地（或客户端断开/超时），
        // 让 web 用户不刷新也能看到协查结论。
        // 回执可能早于主轮出站后处理完成。这里只传消息 ID，终态发出后再读取最新快照。
        let followupResolve!: (messageId: string | null) => void;
        const followupDone = new Promise<string | null>((resolve) => { followupResolve = resolve; });
        const stopWaiting = () => followupResolve(null);
        let followupTimer: NodeJS.Timeout | undefined;
        try {
          const result = await runDiagnosisRound({
            store,
            diagnosisAgent,
            capabilities,
            modelConfiguration,
            conversation: prepared.conversation,
            prepared,
            content,
            abortSignal: signal,
            options: {
              caseArchiveDir: options.caseArchiveDir,
              slotRegistry: options.slotRegistry,
              compassAvailable: options.compassAvailable,
              investigationBudget: options.investigationBudget,
              followupCapacity: options.followupCapacity,
              createConversationSource: options.createConversationSource,
              codeNavigationEnabled: options.config ? codeIndexConfigured(options.config) : undefined,
              decompileBinary: options.decompileBinary,
              h5Source: options.h5Source,
              imageAttachmentStore: imageStore,
              onCompassFollowupSettled: ({ message }) => followupResolve(message.id),
              onCompassFollowupClosed: stopWaiting,
            },
            onPrepared: ({ assistantMessage, runId: preparedRunId, conversation: prepared }) => {
              runId = preparedRunId;
              assistantMessageId = assistantMessage.id;
              send(sse('RUN_STARTED', runId, { conversation_id: id, conversation: publicView(prepared) }));
            },
            onEvent: async (event) => {
              if (!runId) return;
              if (event.type === 'text') {
                const delta = redact(event.delta);
                if (!textStarted) {
                  textStarted = true;
                  send(sse('TEXT_MESSAGE_START', runId, { message_id: assistantMessageId }));
                }
                send(sse('TEXT_MESSAGE_CONTENT', runId, { message_id: assistantMessageId, delta }));
              } else if (event.type === 'tool-start') {
                send(sse('TOOL_CALL_START', runId, {
                  message_id: assistantMessageId,
                  tool_event: redactRecord(event.event, redact),
                }));
              } else if (event.type === 'tool-end') {
                send(sse('TOOL_CALL_END', runId, {
                  message_id: assistantMessageId,
                  ...(prepared.assistantMessage.investigation
                    ? { investigation: redactRecord(prepared.assistantMessage.investigation, redact) }
                    : {}),
                  tool_event: redactRecord(event.event, redact),
                }));
              }
            },
          });
          runId = result.runId;
          // 失败轮不走出站后处理：登记在本轮消息上的 Token 直接清掉，防驻留。
          if (result.terminal === 'failed') clearSimulationLoginTokens(result.assistantMessage.id);
          // enrich 双形态：persist（无签名 URL）落库；outbound（含二维码）只随终态事件出站。
          let persistContent: string | null = null;
          if (result.terminal === 'completed' && options.config) {
            try {
              const enriched = await enrichSimulationLoginReply({
                text: result.assistantMessage.content || result.text,
                messageId: result.assistantMessage.id,
                owner: ownerSubject || result.conversation.owner_subject || 'anonymous',
                config: options.config,
              });
              if (enriched.persist !== result.assistantMessage.content) {
                result.assistantMessage.content = enriched.persist;
                // CAS 轻量写者：按 id 更新正文，settle/归档等其他写者的增量不覆写；
                // 重试耗尽力抛错由外层 catch 降级（出图失败不阻断终态）。
                await saveWithRetry(store, result.conversation.id, (latest) => {
                  const target = latest.messages.find((item) => item.id === result.assistantMessage.id);
                  if (target) target.content = enriched.persist;
                  return redactRecordInPlace(latest, redact);
                });
              }
              if (enriched.outbound !== result.assistantMessage.content) {
                persistContent = result.assistantMessage.content;
                result.assistantMessage.content = enriched.outbound;
              }
            } catch {
              // 出图失败不阻断网页终态。
            }
          }
          // 终态对外可见时已允许下一轮提交。后续 SSE 订阅不持有诊断名额。
          await admission.release(admissionGrant.runId);
          released = true;
          if (textStarted) send(sse('TEXT_MESSAGE_END', runId, { message_id: result.assistantMessage.id }));
          send(sse('STATE_SNAPSHOT', runId, { conversation_id: id, conversation: publicView(result.conversation) }));
          if (result.terminal === 'completed') {
            send(sse('RUN_FINISHED', runId, { conversation_id: id, conversation: publicView(result.conversation) }));
          } else if (result.terminal === 'failed') {
            send(sse('RUN_ERROR', runId, {
              conversation_id: id,
              message_id: result.assistantMessage.id,
              error: result.assistantMessage.error,
              failure_category: result.assistantMessage.tool_usage.failure_category ?? 'runtime_error',
              conversation: publicView(result.conversation),
            }));
          }
          terminalSent = true;
          if (persistContent !== null) {
            // 出站事件已发完，立刻恢复落库版：协查 settle 等后续写库不得把签名 URL 带进去。
            result.assistantMessage.content = persistContent;
          }
          if (result.compassFollowupPending && !signal.aborted) {
            send(sse('FOLLOWUP_PENDING', runId, { conversation_id: id }));
            signal.addEventListener('abort', stopWaiting, { once: true });
            followupTimer = setTimeout(stopWaiting, 660_000);
            const messageId = await followupDone;
            if (!messageId || signal.aborted) return;
            const settled = await store.getConversation(id);
            // 新一轮已有独立事件流，旧订阅不得覆盖它的实时文本。
            const lastUser = settled.messages.filter((item) => item.role === 'user').at(-1);
            if (lastUser?.id === prepared.userMessage.id && !signal.aborted) {
              send(sse('STATE_SNAPSHOT', runId, {
                conversation_id: id,
                followup_message_id: messageId,
                conversation: publicView(settled),
              }));
            }
          }
        } catch (error) {
          if (terminalSent) return;
          const message = redact(error instanceof Error ? error.message : '诊断运行失败');
          if (runId) {
            if (textStarted) send(sse('TEXT_MESSAGE_END', runId, { message_id: assistantMessageId }));
            send(sse('RUN_ERROR', runId, {
              conversation_id: id,
              message_id: assistantMessageId,
              error: message,
              failure_category: signal.aborted ? 'cancelled' : 'runtime_error',
            }));
            terminalSent = true;
          }
        } finally {
          clearInterval(keepalive);
          clearTimeout(followupTimer);
          signal.removeEventListener('abort', stopWaiting);
          // 终态持久化或出站后处理异常同样要释放。
          if (!released) await admission.release(admissionGrant.runId);
          if (!streamClosed) controller.close();
          streamClosed = true;
        }
      },
      cancel() {
        streamClosed = true;
        runController.abort();
      },
    });
    return new Response(body, { headers: streamHeaders() });
  };

  routes.get('/conversations', async (context) => {
    // 知音楼会话同步进工作台列表（channel 字段保留，前端用于标识渠道），便于排查 IM 侧问题。
    const items = (await store.listConversations())
      .map((item) => redactRecord(item, redact));
    return context.json(items);
  });

  routes.post('/conversations', async (context) => {
    let input: unknown;
    try {
      input = await context.req.json();
    } catch {
      return invalidJsonError();
    }
    const parsed = CreateConversationRequestSchema.safeParse(input);
    if (!parsed.success) return requestValidationError(parsed.error.issues);
    try {
      const identity = context.get('identity');
      const conversation = await store.createConversation({
        title: parsed.data.title ?? '新会话',
        owner_subject: identity?.subject ?? null,
        owner_display_name: identity?.displayName?.trim() || null,
      });
      return context.json(publicView(redactRecord(conversation, redact)), 201);
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('repository not found', 404);
      if (error instanceof RepositoryGitError) return jsonError(error.message, 422);
      throw error;
    }
  });

  routes.get('/conversations/:id', async (context) => {
    try {
      const conversation = await store.getConversation(context.req.param('id'));
      return context.json(publicView(redactRecord(conversation, redact)));
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      throw error;
    }
  });

  // —— 调试面板：读取已落盘的 AI trace（模型输入/输出、工具调用原文）——
  type TraceManifestEntry = {
    ts: string;
    trace_id: string;
    message_id: string | null;
    file: string;
    summary?: Record<string, unknown>;
  };

  /** 会话时间线事件（events.jsonl 一行）：编排事实，与模型轮 trace 合并渲染。 */
  type TimelineEvent = {
    event_id: string;
    kind: string;
    at: string;
    title: string;
    detail?: string;
    data?: Record<string, unknown>;
  };

  const readTraceManifest = async (conversationId: string): Promise<TraceManifestEntry[] | null> => {
    if (!options.observabilityDir) return null;
    const dir = await findConversationObservabilityDir(options.observabilityDir, conversationId);
    if (!dir) return null;
    let raw: string;
    try {
      raw = await readFile(`${dir}/manifest.jsonl`, 'utf8');
    } catch {
      return null;
    }
    const entries: TraceManifestEntry[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line) as TraceManifestEntry;
        if (entry.trace_id && entry.file) entries.push(entry);
      } catch {
        // 跳过坏行
      }
    }
    return entries.reverse();
  };

  const readTimelineEvents = async (conversationId: string): Promise<TimelineEvent[]> => {
    if (!options.observabilityDir) return [];
    const dir = await findConversationObservabilityDir(options.observabilityDir, conversationId);
    if (!dir) return [];
    let raw: string;
    try {
      raw = await readFile(`${dir}/events.jsonl`, 'utf8');
    } catch {
      return [];
    }
    const events: TimelineEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const event = JSON.parse(line) as TimelineEvent;
        if (event.event_id && event.at && event.kind) events.push(event);
      } catch {
        // 跳过坏行
      }
    }
    return events;
  };

  // 会话时间线：trace（模型轮）与 event（编排事实）按时间合并，最新在前。
  routes.get('/conversations/:id/ai-traces', async (context) => {
    const conversationId = context.req.param('id');
    const [manifest, events] = await Promise.all([
      readTraceManifest(conversationId),
      readTimelineEvents(conversationId),
    ]);
    const traceEntries = (manifest ?? []).map(({ file: _file, ...entry }) => ({
      ...entry,
      entry_type: 'trace' as const,
    }));
    const eventEntries = events.map((event) => ({
      ts: event.at,
      trace_id: event.event_id,
      message_id: null,
      entry_type: 'event' as const,
      event_kind: event.kind,
      title: event.title,
    }));
    const merged = [...traceEntries, ...eventEntries].sort((a, b) => b.ts.localeCompare(a.ts));
    return context.json(merged);
  });

  routes.get('/conversations/:id/ai-traces/:traceId', async (context) => {
    const conversationId = context.req.param('id');
    const traceId = context.req.param('traceId');
    if (!/^[0-9a-zA-Z_-]{1,64}$/.test(traceId)) return jsonError('trace not found', 404);
    const entries = await readTraceManifest(conversationId);
    const entry = entries?.find((item) => item.trace_id === traceId);
    if (!entry) {
      // trace 清单里找不到时按时间线事件兜底（evt- 前缀）。
      const event = (await readTimelineEvents(conversationId)).find((item) => item.event_id === traceId);
      if (!event) return jsonError('trace not found', 404);
      return context.json({
        entry_type: 'event',
        conversation_id: conversationId,
        trace_id: event.event_id,
        captured_at: event.at,
        ...event,
      });
    }
    const fileName = entry.file.replace(/^traces\//, '');
    if (!/^[\w.-]+\.json$/.test(fileName)) return jsonError('trace not found', 404);
    const dir = await findConversationObservabilityDir(options.observabilityDir!, conversationId);
    try {
      const raw = await readFile(`${dir}/traces/${fileName}`, 'utf8');
      return context.json(JSON.parse(raw));
    } catch {
      return jsonError('trace not found', 404);
    }
  });

  routes.get('/conversations/:id/evidence/:evId/code', async (context) => {
    const evId = context.req.param('evId');
    try {
      const conversation = await store.getConversation(context.req.param('id'));
      const offset = Number(context.req.query('offset') ?? '0');
      const limit = Number(context.req.query('limit') ?? '200');
      const result = await getEvidenceCode({
        conversation,
        observabilityDir: options.observabilityDir,
        evId,
        offset: Number.isSafeInteger(offset) ? offset : 0,
        limit: Number.isSafeInteger(limit) ? limit : 200,
      });
      return context.json(result);
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      throw error;
    }
  });

  routes.get('/conversations/:id/tool-steps/:stepId/result', async (context) => {
    try {
      const conversation = await store.getConversation(context.req.param('id'));
      const result = await getToolStepResult({
        conversation,
        observabilityDir: options.observabilityDir,
        stepId: context.req.param('stepId'),
      });
      if (!result.found_step) return jsonError(result.reason ?? 'tool step not found', 404);
      return context.json(result);
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      throw error;
    }
  });

  routes.patch('/conversations/:id', async (context) => {
    let input: unknown;
    try {
      input = await context.req.json();
    } catch {
      return invalidJsonError();
    }
    const parsed = UpdateConversationRequestSchema.safeParse(input);
    if (!parsed.success) return requestValidationError(parsed.error.issues);
    try {
      // CAS 轻量写者：按字段施加（title/model_override），冲突重读重施加 ≤3 次。
      const saved = await saveWithRetry(store, context.req.param('id'), (latest) => {
        if (parsed.data.title != null) latest.title = parsed.data.title;
        if (parsed.data.model_override !== undefined) latest.model_override = parsed.data.model_override || null;
        return redactRecordInPlace(latest, redact);
      });
      return context.json(publicView(redactRecord(saved.record, redact)));
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      if (error instanceof ConversationWriteConflictError) return jsonError('会话正在写入，请稍后重试', 409);
      throw error;
    }
  });

  routes.delete('/conversations/:id', async (context) => {
    try {
      const conversation = await store.getConversation(context.req.param('id'));
      // 在途检查：admission grant（本进程在跑）或 messages 有 streaming（重启后 admission
      // 丢失的窗口）任一存在即拒绝——删除只会缩窗口，CAS 的禁 INSERT 才是防复活主机制。
      const busy = await admission.isConversationBusy(conversation.id);
      const streaming = conversation.messages.some((message) => message.status === 'streaming');
      if (busy || streaming) {
        return jsonError('诊断进行中，请先停止或等待完成', 409);
      }
      await store.deleteConversation(context.req.param('id'));
      return context.body(null, 204);
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      throw error;
    }
  });

  registerCaseReview(routes, store, options.caseArchiveDir);

  // 归档评价（web 端）：对指定故障终稿回写 正确/模糊/失败；重复提交以最新覆盖，与知音楼归档同口径。
  routes.post('/conversations/:id/messages/:messageId/feedback', async (context) => {
    let input: unknown;
    try {
      input = await context.req.json();
    } catch {
      return invalidJsonError();
    }
    const parsed = SubmitMessageFeedbackSchema.safeParse(input);
    if (!parsed.success) return requestValidationError(parsed.error.issues);
    try {
      // CAS 轻量写者：按 id 更新目标消息 analysis_feedback；校验与施加在同一最新记录上完成。
      const identity = context.get('identity');
      const messageId = context.req.param('messageId');
      const saved = await saveWithRetry(store, context.req.param('id'), (latest) => {
        const message = latest.messages.find((item) => item.id === messageId);
        if (!message) throw new ArchiveApplyError('message_not_found');
        if (message.role !== 'assistant' || message.status !== 'completed'
          || (message.investigation && message.investigation.validation !== 'accepted')
          || !isFaultFinalAnswer(message.content, message.response_context?.intent)) {
          throw new ArchiveApplyError('not_archivable');
        }
        message.analysis_feedback = {
          resolution_state: parsed.data.resolution_state ?? message.analysis_feedback?.resolution_state,
          failure_reason: parsed.data.verdict === 'correct' ? undefined
            : parsed.data.failure_reason ?? message.analysis_feedback?.failure_reason,
          actual_cause: parsed.data.actual_cause ?? message.analysis_feedback?.actual_cause,
          resolution: parsed.data.resolution ?? message.analysis_feedback?.resolution,
          verdict: parsed.data.verdict,
          by_work_code: identity?.subject ?? null,
          by_name: identity?.displayName?.trim() || null,
          at: new Date().toISOString(),
        };
        return redactRecordInPlace(latest, redact);
      });
      const feedback = saved.record.messages.find((item) => item.id === messageId)?.analysis_feedback ?? null;
      return context.json({ ok: true, feedback });
    } catch (error) {
      if (error instanceof ArchiveApplyError) {
        if (error.code === 'message_not_found') return jsonError('message not found', 404);
        return jsonError('仅故障终稿可归档评价', 422);
      }
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      if (error instanceof ConversationWriteConflictError) return jsonError('会话正在写入，请稍后重试', 409);
      throw error;
    }
  });

  routes.get('/attachments/config', (context) => {
    return context.json({
      enabled: Boolean(imageStore?.enabled),
      mediaTypes: IMAGE_MEDIA_TYPES,
      maxFiles: MAX_ATTACHMENTS_PER_MESSAGE,
      maxFileBytes: MAX_IMAGE_BYTES,
      video: {
        enabled: Boolean(imageStore?.enabled),
        mediaTypes: ['video/mp4', 'video/quicktime', 'video/webm'],
        maxBytes: MAX_VIDEO_SOURCE_BYTES,
        maxFrames: MAX_VIDEO_FRAMES,
      },
    });
  });

  routes.post('/attachments', async (context) => {
    if (!imageStore?.enabled) return jsonError('图片存储（COS）尚未配置', 503);
    const contentLength = Number(context.req.header('content-length') ?? 0);
    if (Number.isFinite(contentLength) && contentLength > MAX_IMAGE_BYTES) {
      return jsonError('单张图片不能超过 10MB', 413);
    }
    const rawBody = await context.req.arrayBuffer();
    const body = Buffer.from(rawBody);
    const rawFilename = context.req.header('x-filename') ?? 'image';
    let videoFrame: VideoFrameMeta | undefined;
    const rawVideoHeader = context.req.header('x-video-frame');
    if (rawVideoHeader) {
      let decoded: unknown;
      try {
        decoded = JSON.parse(decodeURIComponent(rawVideoHeader));
      } catch {
        return jsonError('X-Video-Frame 请求头不是合法编码 JSON', 400);
      }
      const parsedVideo = VideoFrameMetaSchema.safeParse(decoded);
      if (!parsedVideo.success) return jsonError('视频帧元数据格式无效', 422);
      const meta = parsedVideo.data;
      if (meta.index >= meta.total || meta.timestamp_ms > meta.duration_ms + 1_000) {
        return jsonError('视频帧序号或时间点越界', 422);
      }
      videoFrame = meta;
    }
    try {
      const stored = await imageStore.put(
        context.get('identity')?.subject,
        rawFilename,
        body,
        context.req.header('content-type') ?? undefined,
        videoFrame,
      );
      return context.json(stored.meta, 201);
    } catch (error) {
      if (error instanceof ImageAttachmentError) return jsonError(error.message, error.status);
      throw error;
    }
  });

  routes.get('/attachments/:attachmentId', async (context) => {
    if (!imageStore?.enabled) return jsonError('图片存储（COS）尚未配置', 503);
    const attachmentId = context.req.param('attachmentId');
    try {
      const found = await imageStore.readBytes(context.get('identity')?.subject, attachmentId);
      if (!found) return jsonError('图片附件不存在', 404);
      return new Response(new Uint8Array(found.bytes), {
        status: 200,
        headers: {
          'content-type': found.meta.media_type,
          'content-disposition': 'inline',
          'x-content-type-options': 'nosniff',
          'cache-control': 'private, no-store',
        },
      });
    } catch (error) {
      if (error instanceof ImageAttachmentError) return jsonError(error.message, error.status);
      throw error;
    }
  });

  const startMessageStream = async (input: {
    conversationId: string;
    content: string;
    attachmentIds?: string[];
    requestSignal: AbortSignal;
    ownerSubject?: string;
  }): Promise<Response> => {
    if (!diagnosisAgent || !capabilities || !modelConfiguration?.enabled) {
      return jsonError('聊天需要先在模型设置中配置模型', 409);
    }
    const attachments: ChatAttachment[] = [];
    if (input.attachmentIds?.length) {
      if (!imageStore?.enabled) return jsonError('图片存储（COS）尚未配置', 503);
      let totalBytes = 0;
      for (const attachmentId of input.attachmentIds) {
        const stored = await imageStore.get(input.ownerSubject, attachmentId);
        if (!stored) return jsonError('图片附件不存在或无权访问', 404);
        totalBytes += stored.meta.size;
        attachments.push(stored.meta);
      }
      if (totalBytes > MAX_MODEL_IMAGE_BYTES) return jsonError('单条消息图片总大小不能超过 40MB', 422);
      const videoAttachments = attachments.filter((item) => item.kind === 'video_frame');
      if (videoAttachments.length) {
        const groupIds = new Set(videoAttachments.map((item) => item.video?.group_id));
        if (videoAttachments.length !== attachments.length || groupIds.size !== 1 || videoAttachments.length > MAX_VIDEO_FRAMES) {
          return jsonError(`视频消息一次只能携带 1 个视频的关键帧（最多 ${MAX_VIDEO_FRAMES} 帧），请单独发送视频`, 422);
        }
      } else if (attachments.length > MAX_ATTACHMENTS_PER_MESSAGE) {
        return jsonError(`单条消息最多携带 ${MAX_ATTACHMENTS_PER_MESSAGE} 张图片`, 422);
      }
    }
    const id = input.conversationId;
    let conversation;
    try {
      conversation = await store.getConversation(id);
      redactRecordInPlace(conversation, redact);
    } catch (error) {
      if (error instanceof ProductNotFoundError) return jsonError('conversation not found', 404);
      throw error;
    }
    if (conversation.messages.some((message) => message.status === 'streaming')) {
      return jsonError('上一条回复尚未完成，请稍后再发送', 409);
    }
    const acquired = await admission.acquire({ conversationId: id });
    if (!acquired.ok) {
      if (acquired.reason === 'conversation_busy') {
        return jsonError('上一条回复尚未完成，请稍后再发送', 409);
      }
      return new Response(JSON.stringify({ detail: '当前诊断任务较多，请稍后重试', retry_after: 1 }), {
        status: 429,
        headers: { 'content-type': 'application/json', 'retry-after': '1' },
      });
    }
    const admissionGrant = acquired.grant;
    let prepared;
    try {
      clearIncompleteSourceBinding(conversation);
      prepared = await prepareDiagnosisRound({
        store,
        modelConfiguration,
        conversation,
        content: input.content,
        ...(attachments.length ? { attachments } : {}),
        runId: admissionGrant.runId,
      });
    } catch (error) {
      await admission.release(admissionGrant.runId);
      if (error instanceof RepositoryGitError) return jsonError(error.message, 422);
      throw error;
    }
    return streamPreparedRound({
      id,
      prepared,
      admissionGrant,
      content: input.content,
      requestSignal: input.requestSignal,
      ownerSubject: input.ownerSubject,
    });
  };

  routes.post('/conversations/:id/messages', async (context) => {
    let input: unknown;
    try {
      input = await context.req.json();
    } catch {
      return invalidJsonError();
    }
    const parsedInput = SendMessageRequestSchema.safeParse(input);
    if (!parsedInput.success) return requestValidationError(parsedInput.error.issues);
    return startMessageStream({
      conversationId: context.req.param('id'),
      content: parsedInput.data.content,
      attachmentIds: parsedInput.data.attachment_ids,
      requestSignal: context.req.raw.signal,
      ownerSubject: context.get('identity')?.subject,
    });
  });

  // Opik 固定 SSE：验签 → 可选自动建会话 → 复用同一套诊断流。
  routes.post('/opik/chat/messages', requireOpikEvalToken(options.opikEvalToken ?? ''), async (context) => {
    let input: unknown;
    try {
      input = await context.req.json();
    } catch {
      return invalidJsonError();
    }
    const parsed = OpikChatMessageRequestSchema.safeParse(input);
    if (!parsed.success) return requestValidationError(parsed.error.issues);

    const identity = context.get('identity');
    let conversationId = parsed.data.conversation_id;
    if (!conversationId) {
      const conversation = await store.createConversation({
        title: parsed.data.title?.trim() || 'Opik测评',
        channel: 'web',
        owner_subject: identity?.subject ?? null,
        owner_display_name: identity?.displayName?.trim() || null,
      });
      conversationId = conversation.id;
    }

    // Opik 调用时带 x_opik_request_id；透传到 OTEL 回调 header，让 Opik 关联评测请求与 trace。
    // ReadableStream 的 async start 回调在此 run 上下文里注册，store 跨 await 延续到流式执行期间。
    const opikRequestId = context.req.header('x_opik_request_id')?.trim() || '';
    const start = () => startMessageStream({
      conversationId,
      content: parsed.data.content,
      requestSignal: context.req.raw.signal,
      ownerSubject: identity?.subject,
    });
    return opikRequestId ? runWithOpikRequestId(opikRequestId, start) : start();
  });

  return routes;
}
