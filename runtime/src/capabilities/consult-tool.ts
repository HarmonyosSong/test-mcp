import { activeTopic } from '../diagnosis/active-topic.js';
import { CompassBudget, type FollowupCapacity } from '../orchestration/compass-budget.js';
import { z } from 'zod';

import { createTool } from '@mastra/core/tools';

import type { ConversationRecord, ChatMessage, RemoteConclusion } from '../domain/schemas.js';
import { extractCurrentQuestion } from '../channels/yach/history.js';
import type { CapabilityContext } from './session.js';
import { pickBindingSnapshot, type BindingSnapshot } from './source-binding.js';
import {
  approveExternalConsultation,
  createExternalConsultation,
  markExternalConsultationSent,
  transitionExternalConsultation,
  type ExternalConsultation,
} from '../orchestration/consultation.js';
import type { AgentSlotRegistry } from '../orchestration/agent-slot-registry.js';

/**
 * consult_compass：把"跨侧协查"从 Supervisor 编排（分支 + 自动授权 + 联合阶段）
 * 改为模型可见工具。模型自主决定何时委派服务端/全栈排查；Runtime 保留：
 * 固定结构摘要（用户原文 + 明确问题）、轮次预算、发送前落库检查点、
 * 超时/截断/审计。完成态结论由观测注册表登记为正式观测（kind=external，
 * 可引用 ev-ID），与本地证据同级参与诊断。
 */

// 外发限长：只带用户原文和明确协查问题（与现行编排一致）。
const OUTBOUND_USER_MESSAGE_MAX = 2_000;
const OUTBOUND_USER_TOTAL_MAX = 8_000;
const OUTBOUND_QUESTION_MAX = 1_000;
/** 对账凭据：每条一行（原始对账键），服务端按它逐条核对，禁止模型手工汇总计数。 */
const EVIDENCE_LINE_MAX = 200;
const EVIDENCE_MAX_ITEMS = 8;

function clipCodepoints(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max).join('')}…（截断）`;
}

/** 固定摘要构造：当前问题的用户消息原文（逐条与总量限长）+ 模型给出的协查问题。
 *  知音楼群聊消息先剥离「群聊近期上下文」段，只带当前提问——
 *  群里无关问题外发只会干扰 Compass 判断。 */
export function buildConsultationBrief(
  conversation: ConversationRecord,
  question: string,
  fallbackContent: string,
): string {
  const userMessages = activeTopic(conversation.messages).userTexts
    .filter(text => text.trim())
    .map(text => clipCodepoints(extractCurrentQuestion(text.trim()), OUTBOUND_USER_MESSAGE_MAX));
  const userLines: string[] = [];
  let userTotal = 0;
  // Keep the most recent correction, then restore chronological order.
  for (let index = userMessages.length - 1; index >= 0; index--) {
    const text = userMessages[index]!;
    const line = userMessages.length > 1 ? `[${index + 1}] ${text}` : text;
    if (userTotal + line.length > OUTBOUND_USER_TOTAL_MAX) {
      userLines.unshift(`…（较早的 ${index + 1} 条用户消息超出外发长度上限，未包含）`);
      break;
    }
    userLines.unshift(line);
    userTotal += line.length + 1;
  }
  return [
    `用户问题原文：\n${userLines.join('\n') || clipCodepoints(extractCurrentQuestion(fallbackContent), OUTBOUND_USER_MESSAGE_MAX)}`,
    `请协查的问题：\n${clipCodepoints(question, OUTBOUND_QUESTION_MAX)}`,
    '协查范围约束：只核查上述服务端日志、接口字段语义、服务端代码与配置问题，不要替客户端侧下原生客户端代码结论；若本地未挂载安卓/iOS/鸿蒙客户端源码，无需在结论中输出「未提供客户端源码/请客户端侧提供源码或另行取证」类占位章节，直接给出已核实的字段、接口与服务端事实即可。',
  ].join('\n\n');
}

function upsertConsultation(conversation: ConversationRecord, consultation: ExternalConsultation): void {
  const index = conversation.consultations.findIndex((item) => item.id === consultation.id);
  if (index < 0) conversation.consultations.push(consultation);
  else conversation.consultations[index] = consultation;
}

function upsertExternalFinding(conversation: ConversationRecord, finding: RemoteConclusion): void {
  const index = conversation.external_findings.findIndex((item) => item.consultation_id === finding.consultation_id);
  if (index < 0) conversation.external_findings.push(finding);
  else conversation.external_findings[index] = finding;
}

function parseCompassResult(value: unknown): {
  text: string;
  taskId: string | null;
  contextId: string | null;
  state: string | null;
} {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Slot 返回结构无效');
  const record = value as Record<string, unknown>;
  if (typeof record.text !== 'string') throw new Error('Slot 返回缺少文本结论');
  return {
    text: record.text,
    taskId: typeof record.taskId === 'string' ? record.taskId : null,
    contextId: typeof record.contextId === 'string' ? record.contextId : null,
    state: typeof record.state === 'string' ? record.state : null,
  };
}

export function createConsultCompassTool(options: {
  conversation: ConversationRecord;
  messageId: string;
  runId: string;
  registry: AgentSlotRegistry;
  capabilityContext: CapabilityContext;
  saveConversation: (conversation: ConversationRecord) => Promise<void>;
  /** 本轮用户消息原文，用户消息缺失时的兜底。 */
  content: string;
  maxCalls?: number;
  budget?: CompassBudget;
}): ReturnType<typeof createTool> {
  const {
    conversation, messageId, runId, registry, capabilityContext,
    saveConversation, content,
  } = options;
  const budget = options.budget ?? new CompassBudget(options.maxCalls ?? 4);

  return createTool({
    id: 'consult_compass',
    description:
      '把问题委派给统一外部全栈 Agent（Compass）协查服务端/前端/H5 侧。' +
      '本地证据指向服务端、或本地证据与源码不足以回答规则/实现查询时使用；' +
      'question 须写明具体协查问题，用户原文由 Runtime 自动附上。' +
      '协查只针对服务端/接口事实：不要向 Compass 索要安卓/iOS/鸿蒙客户端原生代码判定或跨端客户端对照（客户端对照由本地绑对照快照自查）。' +
      '完成态结论登记为正式观测（可引用 ev-ID），与本地证据同级使用。每轮调用次数有限，避免重复委派。',
    inputSchema: z.object({
      question: z.string().min(1).describe('具体的协查问题（含已知关键事实与缺口；只问服务端事实，客户端代码判定由本地源码工具自查）'),
    }),
    execute: async (args) => {
      capabilityContext.abortSignal?.throwIfAborted();
      if (!budget.take()) {
        return {
          status: 'budget_exhausted',
          limitation: `本轮外部协查已达到 ${budget.limit} 次上限。请基于已有远端结论与本地证据收尾，或在下一轮再发起协查。`,
        };
      }


      const brief = buildConsultationBrief(conversation, args.question, content);
      let consultation = approveExternalConsultation(
        createExternalConsultation({
          conversationId: conversation.id,
          messageId,
          runId,
          reason: `模型发起协查：${clipCodepoints(args.question, 120)}`,
          outboundText: brief,
          // Compass 及其模型链路均在内网，外发使用用户原文，不脱敏（2026-11-13 起）。
          redact: (text) => text,
        }),
        { conversationId: conversation.id, runId },
      );

      let slot;
      try {
        slot = await registry.resolve('compass', capabilityContext);
      } catch (error) {
        return {
          status: 'unavailable',
          limitation: `外部协查 Agent 不可用：${error instanceof Error ? error.message : String(error)}。请基于本地证据回答并说明该缺口。`,
        };
      }

      consultation = markExternalConsultationSent(consultation);
      upsertConsultation(conversation, consultation);
      // 发送检查点落库之前不得产生任何远端 HTTP。
      await saveConversation(conversation);

      const startedAt = Date.now();
      try {
        const result = await registry.invoke(slot, {
          text: consultation.outbound_text,
          contextId: consultation.context_id ?? undefined,
        }, capabilityContext);
        const data = parseCompassResult(result.data);
        conversation.slot_audit.push({
          operation: 'invoke',
          slotId: String(result.audit?.slotId ?? slot.slotId),
          taskId: typeof result.audit?.taskId === 'string' ? result.audit.taskId : data.taskId,
          state: typeof result.audit?.state === 'string' ? result.audit.state : data.state,
          durationMs: Number(result.audit?.durationMs ?? Date.now() - startedAt),
          truncated: Boolean(result.audit?.truncated ?? result.truncated),
        });
        const completed = data.state === 'TASK_STATE_COMPLETED';
        consultation = transitionExternalConsultation(
          consultation,
          completed ? 'completed' : 'failed',
          { taskId: data.taskId, contextId: data.contextId },
        );
        upsertConsultation(conversation, consultation);
        const finding: RemoteConclusion = {
          consultation_id: consultation.id,
          task_id: data.taskId,
          context_id: data.contextId,
          agent_id: slot.slotId,
          agent_version: null,
          state: data.state,
          text: data.text,
          truncated: result.truncated,
          scope: ['current_question', 'correlation'],
          limitations: result.limitations,
          request_digest: consultation.outbound_digest,
          received_at: new Date().toISOString(),
        };
        upsertExternalFinding(conversation, finding);
        await saveConversation(conversation);
        return {
          status: completed ? 'completed' : 'failed',
          conclusion: data.text,
          truncated: result.truncated,
          limitations: result.limitations,
          consultation_id: consultation.id,
        };
      } catch (error) {
        capabilityContext.abortSignal?.throwIfAborted();
        consultation = transitionExternalConsultation(consultation, 'unknown', { taskId: consultation.task_id });
        upsertConsultation(conversation, consultation);
        await saveConversation(conversation).catch(() => undefined);
        return {
          status: 'failed',
          limitation: `外部协查失败或超时，远端状态待确认：${error instanceof Error ? error.message : String(error)}。请基于本地证据收尾并说明该缺口。`,
          consultation_id: consultation.id,
        };
      }
    },
  });
}

// ———— 异步协查跟进（先行结论 + 后台协查） ————

/** 一轮内后台协查的状态容器：run-round 创建，工具写入，终态后由 run-round 安排收尾。 */
export type CompassFollowupOutcome = {
  state: 'completed' | 'failed';
  text: string;
  taskId: string | null;
  contextId: string | null;
  truncated: boolean;
  limitations?: string[];
  durationMs: number;
  error?: string;
};

export type CompassFollowupHandle = {
  release?: () => void;
  binding: BindingSnapshot;
  modelOverride: ConversationRecord['model_override'];
  consultationId: string;
  question: string;
  startedAt: string;
  promise: Promise<CompassFollowupOutcome>;
};

export type CompassFollowupState = {
  handle: CompassFollowupHandle | null;
};

/** 协查结果追加进会话的消息文本；analysis 为客户端侧源码交叉分析（有则附上）。 */
export function composeFollowupMessage(outcome: CompassFollowupOutcome, analysis?: string | null): string {
  if (outcome.state === 'completed') {
    const parts = [
      '【服务端协查结果】',
      ...(outcome.truncated ? ['回执已截断，仅供参考，请核实完整结果。'] : []),
      outcome.text.trim() ? outcome.text : '未收到有效的服务端结论。',
    ];
    if (analysis?.trim()) {
      parts.push('', '【客户端侧补充分析】', analysis.trim());
    }
    parts.push('', '以上为服务端协查（Compass）结论，请与此前的初步判定一并参考；如有冲突以可观测证据为准。');
    return parts.join('\n');
  }
  return [
    '【服务端协查结果】',
    `协查超时或失败（${outcome.error ?? '远端未返回完成态'}）。`,
    '以上述初步判定为准；如需服务端结论，可再次提问重新发起协查。',
  ].join('\n');
}

/**
 * request_compass_followup：本地归因已形成、还需服务端协查但不应让用户干等时使用。
 * 发起后立即返回（不阻塞本轮），模型随即可用初步判定收尾；协查结果由 Runtime
 * 在后台等待并以新消息追加进会话（知音楼会主动推送到群）。每轮最多一次。
 */
export function createRequestCompassFollowupTool(options: {
  conversation: ConversationRecord;
  messageId: string;
  runId: string;
  registry: AgentSlotRegistry;
  capabilityContext: CapabilityContext;
  saveConversation: (conversation: ConversationRecord) => Promise<void>;
  content: string;
  followupState: CompassFollowupState;
  capacity?: FollowupCapacity;
  budget?: CompassBudget;
}): ReturnType<typeof createTool> {
  const {
    conversation, messageId, runId, registry, capabilityContext,
    saveConversation, content, followupState,
  } = options;

  return createTool({
    id: 'request_compass_followup',
    description:
      '发起服务端/全栈协查（Compass）但不等待结果：本地已有初步归因或需要服务端结论补强时使用。' +
      (conversation.channel === 'yach_im'
        ? '调用后立即返回，请随即用已确认内容完成本轮内部初稿；后台核实状态由渠道进度卡反馈，正文不要写状态提示、不要承诺完成时间或稍后补充，渠道会在核实结束后统一发送唯一最终答复。当结论取决于服务端接口实际字段值/类型/业务口径而本地源码或日志无法核实时，应主动调用本工具，不要只要求老师补 uid/抓包就结束。'
        : '调用后立即返回，你应随即用初步判定收尾本轮（最终答复必须标注「初步」并说明协查结果稍后同步）；协查结果由系统在后台等待并以新消息推送。') +
      'question 只写要服务端查什么与已确认事实（客户端跨端对照如安卓/iOS 按钮判定条件不要交给服务端代查，本地绑对照快照自查）；' +
      'key_evidence 逐条携带每条请求特有的对账键（北京时间、接口路径、httpCode、业务判定等），服务端按凭据逐条核对；' +
      'uid/client_ip/devid 等身份字段写在 question 里一次即可，不要逐条重复。',
    inputSchema: z.object({
      question: z.string().min(1).describe('具体的协查问题（含本地已确认的关键事实与缺口；不要手工罗列请求时间清单，计数以凭据区为准）'),
      key_evidence: z
        .array(z.string().min(1))
        .min(1)
        .max(8)
        .describe(
          '每条请求特有的对账凭据，逐条一行（≤120 字为宜）：北京时间（秒级）+ 接口路径 + httpCode + 客户端业务判定，' +
            '失败请求逐条列出，正常样本列 1-2 条对照。身份字段（uid/client_ip/devid）已在 question 里写过，不要逐条重复；' +
            '客户端 traceId（network_apm_*）服务端日志查不到，如需保留放行尾并标注「客户端侧」。' +
            '关键字段从日志观测原文照抄，不要改写、不要汇总',
        ),
    }),
    execute: async (args) => {
      capabilityContext.abortSignal?.throwIfAborted();
      if (followupState.handle) {
        return {
          status: 'already_started',
          note: conversation.channel === 'yach_im'
            ? '本轮已提交过后台核实，渠道会在完成或超时后统一答复；请直接用已确认内容完成本轮内部初稿，不要重复提交。'
            : '本轮已发起过后台协查，结果稍后同步；请直接用初步判定收尾。',
        };
      }

      const release = options.capacity?.tryAcquire();
      if (release === null) {
        return { status: 'busy', limitation: '后台协查已满，本次未发出。请说明缺口，不要承诺回执或重复提交。' };
      }
      try {
        if (options.budget && !options.budget.take()) {
          return { status: 'budget_exhausted', limitation: '本轮协查预算已用完，未发出后台协查。' };
        }
        const brief = buildConsultationBrief(conversation, args.question, content);
        // 对账凭据区：逐条原样（仅做长度钳制），服务端按它核对，不做任何汇总改写。
        const evidenceLines = args.key_evidence
          .slice(0, EVIDENCE_MAX_ITEMS)
          .map((line, index) => `${index + 1}. ${clipCodepoints(line.trim(), EVIDENCE_LINE_MAX)}`);
        const outboundText = `${brief}\n\n对账凭据（客户端原始观测，逐条可核对）：\n${evidenceLines.join('\n')}`;
        let consultation = approveExternalConsultation(
          createExternalConsultation({
            conversationId: conversation.id,
            messageId,
            runId,
            reason: `模型发起后台协查：${clipCodepoints(args.question, 120)}`,
            outboundText,
            redact: (text) => text,
          }),
          { conversationId: conversation.id, runId },
        );

        let slot;
        try {
          slot = await registry.resolve('compass', capabilityContext);
        } catch (error) {
          return {
            status: 'unavailable',
            limitation: `外部协查 Agent 不可用：${error instanceof Error ? error.message : String(error)}。请基于本地证据回答并说明该缺口。`,
          };
        }

        consultation = markExternalConsultationSent(consultation);
        upsertConsultation(conversation, consultation);
        // 发送检查点落库之前不得产生任何远端 HTTP。
        try {
          await saveConversation(conversation);
        } catch (error) {
          // 检查点失败时没有发出请求，后续主轮保存也不能带回幽灵 sent 记录。
          conversation.consultations = conversation.consultations.filter(item => item.id !== consultation.id);
          throw error;
        }

        const startedAt = Date.now();
        const consultationId = consultation.id;
        // 后台等待：不带轮次 abortSignal，轮次结束/客户端断连不影响协查收尾。
        const detachedContext: CapabilityContext = { ...capabilityContext, abortSignal: undefined };
        const promise = (async (): Promise<CompassFollowupOutcome> => {
          try {
            const result = await registry.invoke(slot, {
              text: consultation.outbound_text,
              contextId: consultation.context_id ?? undefined,
            }, detachedContext);
            const data = parseCompassResult(result.data);
            return {
              state: data.state === 'TASK_STATE_COMPLETED' ? 'completed' : 'failed',
              text: data.text,
              taskId: data.taskId,
              contextId: data.contextId,
              truncated: result.truncated,
              limitations: result.limitations,
              durationMs: Number(result.audit?.durationMs ?? Date.now() - startedAt),
              ...(data.state === 'TASK_STATE_COMPLETED' ? {} : { error: `远端状态 ${data.state ?? '未知'}` }),
            };
          } catch (error) {
            return {
              state: 'failed',
              text: '',
              taskId: null,
              contextId: null,
              truncated: false,
              durationMs: Date.now() - startedAt,
              error: error instanceof Error ? error.message : String(error),
            };
          }
        })();

        followupState.handle = {
          release,
          binding: pickBindingSnapshot(conversation),
          modelOverride: conversation.model_override,
          consultationId,
          question: args.question,
          startedAt: new Date().toISOString(),
          promise,
        };
      } finally {
        if (!followupState.handle) release?.();
      }
      return {
        status: 'started',
        note: conversation.channel === 'yach_im'
          ? '服务端核实请求已提交。请立即用已确认内容完成本轮内部初稿；后台核实状态由渠道进度卡反馈，正文不要写状态提示、不要承诺具体完成时间、不要写稍后补充。不要再调用 consult_compass 同步等待同一问题。'
          : '服务端协查已在后台发起。请立即用初步判定收尾本轮：最终答复首行照常给判定锚点，正文标注「初步判定」并在【补充信息】写明「服务端协查进行中，结果稍后本会话内同步」。不要再调用 consult_compass 同步等待同一问题。',
      };
    },
  });
}
