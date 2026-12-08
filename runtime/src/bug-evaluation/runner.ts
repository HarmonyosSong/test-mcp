import type { ChatMessage, ConversationRecord } from '../domain/schemas.js';
import type { CapabilityMcp } from '../capabilities/mcp.js';
import type { DiagnosisAgent } from '../diagnosis/agent.js';
import {
  prepareDiagnosisRound,
  runDiagnosisRound,
  type RunDiagnosisRoundOptions,
} from '../diagnosis/run-round.js';
import type { ModelConfiguration } from '../model/configuration.js';
import type { RunAdmission } from '../orchestration/admission.js';
import type { ProductStore } from '../product/store.js';
import { evalRunEventBus } from './events.js';
import { buildEvalUserMessage } from './input.js';
import { finalizeEvalScore } from './score.js';
import {
  EvalNotFoundError,
  type EvalStore,
} from './store.js';
import type { EvalRunRecord, EvalSourceBug } from './types.js';

/** 评测输入：优先用已编辑样本，否则回退宙斯原始字段。 */
function evalDescription(source: EvalSourceBug): string {
  return source.clean_description?.trim() || source.steps?.trim() || '';
}

function evalReason(source: EvalSourceBug): string | null {
  const text = source.clean_reason?.trim() || source.reason?.trim();
  return text ? text : null;
}

/** 跑测中途若用户删了 run，写回失败不应打崩进程。 */
async function safeUpdateRun(
  store: EvalStore,
  runId: string,
  patch: Parameters<EvalStore['updateRun']>[1],
): Promise<EvalRunRecord | null> {
  try {
    return await store.updateRun(runId, patch);
  } catch (error) {
    if (error instanceof EvalNotFoundError) return null;
    throw error;
  }
}

/** 与网页 SSE 对齐：协查等待上限 = 远端 invoke 超时 + 收尾余量。 */
const COMPASS_FOLLOWUP_WAIT_MS = 660_000;

export type EvalRunnerDeps = {
  evalStore: EvalStore;
  productStore: ProductStore;
  diagnosisAgent: DiagnosisAgent;
  capabilities: CapabilityMcp;
  modelConfiguration: ModelConfiguration;
  admission: RunAdmission;
  diagnosisOptions: RunDiagnosisRoundOptions;
};

function truncateTitle(title: string, bugId: string): string {
  const prefix = `[评测]#${bugId} `;
  const rest = title.trim() || `bug-${bugId}`;
  const full = `${prefix}${rest}`;
  return full.length > 80 ? `${full.slice(0, 79)}…` : full;
}

/** 打分优先用最新完整助手消息（协查回执会追加新消息）。 */
function pickAgentTextForScoring(
  conversation: ConversationRecord,
  fallback: string,
): string {
  const lastAssistant = [...conversation.messages]
    .reverse()
    .find((message: ChatMessage) => message.role === 'assistant' && message.status === 'completed');
  const text = lastAssistant?.content?.trim();
  return text || fallback;
}

function waitWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve('timeout'), ms);
    void promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        clearTimeout(timer);
        resolve('timeout');
      },
    );
  });
}

/** 后台执行：复用 DiagnosisAgent 流程；有服务端协查时等 settle 后再打分。 */
export async function executeEvalRunInBackground(
  deps: EvalRunnerDeps,
  input: {
    run: EvalRunRecord;
    source: EvalSourceBug;
    conversationId: string;
  },
): Promise<void> {
  const { run, source, conversationId } = input;
  const acquired = await deps.admission.acquire({ conversationId });
  if (!acquired.ok) {
    const failed = await deps.evalStore.updateRun(run.id, {
      eval_status: 'failed',
      eval_error:
        acquired.reason === 'conversation_busy'
          ? '会话忙碌，无法启动评测'
          : '当前诊断任务较多，请稍后重试',
      finished_at: new Date().toISOString(),
    });
    evalRunEventBus.emit(run.id, { type: 'failed', run: failed });
    return;
  }

  try {
    evalRunEventBus.emit(run.id, {
      type: 'progress',
      run,
      detail: 'diagnosis_started',
    });

    const conversation = await deps.productStore.getConversation(conversationId);
    // 与 createRunningRun 写入的 agent_input 保持同一份文案，避免二次拼装漂移。
    const content =
      run.agent_input?.trim() ||
      buildEvalUserMessage({
        bugId: source.bug_id,
        title: source.title,
        steps: evalDescription(source),
      });
    const prepared = await prepareDiagnosisRound({
      store: deps.productStore,
      modelConfiguration: deps.modelConfiguration,
      conversation,
      content,
      runId: acquired.grant.runId,
    });

    let followupResolve!: () => void;
    const followupDone = new Promise<void>((resolve) => {
      followupResolve = resolve;
    });

    const result = await runDiagnosisRound({
      store: deps.productStore,
      diagnosisAgent: deps.diagnosisAgent,
      capabilities: deps.capabilities,
      modelConfiguration: deps.modelConfiguration,
      conversation: prepared.conversation,
      prepared,
      content,
      options: {
        ...deps.diagnosisOptions,
        onCompassFollowupSettled: async (info) => {
          try {
            await deps.diagnosisOptions.onCompassFollowupSettled?.(info);
          } finally {
            followupResolve();
          }
        },
      },
    });

    // 主轮终态即可释放准入（与网页一致）；协查在后台继续，评测状态仍保持 running。
    await deps.admission.release(acquired.grant.runId);

    let agentText = result.assistantMessage.content?.trim() || '';
    if (result.compassFollowupPending) {
      evalRunEventBus.emit(run.id, {
        type: 'progress',
        run,
        detail: 'compass_followup_pending',
      });
      const waitResult = await waitWithTimeout(followupDone, COMPASS_FOLLOWUP_WAIT_MS);
      if (waitResult === 'timeout') {
        // 协查超时：仍用当前会话最新助手正文收束，并在摘要里标明未等回协查。
        const latest = await deps.productStore.getConversation(conversationId);
        agentText = pickAgentTextForScoring(latest, agentText);
        const scored = finalizeEvalScore(agentText, evalReason(source));
        const completed = await safeUpdateRun(deps.evalStore, run.id, {
          eval_status: 'completed',
          eval_result: scored.result,
          eval_score: scored.score,
          eval_summary: `服务端协查等待超时。${scored.summary}`,
          finished_at: new Date().toISOString(),
        });
        if (completed) evalRunEventBus.emit(run.id, { type: 'completed', run: completed });
        return;
      }
      const latest = await deps.productStore.getConversation(conversationId);
      agentText = pickAgentTextForScoring(latest, agentText);
    }

    const scored = finalizeEvalScore(agentText, evalReason(source));
    const completed = await safeUpdateRun(deps.evalStore, run.id, {
      eval_status: 'completed',
      eval_result: scored.result,
      eval_score: scored.score,
      eval_summary: scored.summary,
      finished_at: new Date().toISOString(),
    });
    if (completed) evalRunEventBus.emit(run.id, { type: 'completed', run: completed });
  } catch (error) {
    if (!(error instanceof EvalNotFoundError)) {
      const message = error instanceof Error ? error.message : String(error);
      const failed = await safeUpdateRun(deps.evalStore, run.id, {
        eval_status: 'failed',
        eval_error: message.slice(0, 2000),
        finished_at: new Date().toISOString(),
      });
      if (failed) evalRunEventBus.emit(run.id, { type: 'failed', run: failed });
    }
    await deps.admission.release(acquired.grant.runId);
  }
}

/** 创建评测会话 + running 记录，并异步开跑。 */
export async function startEvalRun(
  deps: EvalRunnerDeps,
  input: {
    bugId: string;
    createdBy: string | null;
    ownerDisplayName: string | null;
  },
): Promise<{ run: EvalRunRecord; conversationId: string }> {
  if (!deps.modelConfiguration.enabled) {
    throw new Error('聊天需要先在模型设置中配置模型');
  }

  const source = await deps.evalStore.getSourceBug(input.bugId);
  if (!source) {
    throw new EvalNotFoundError(`未找到已入库记录: ${input.bugId}`);
  }

  const conversation = await deps.productStore.createConversation({
    title: truncateTitle(source.title, source.bug_id),
    channel: 'web',
    eval_bug_id: source.bug_id,
    owner_subject: input.createdBy,
    owner_display_name: input.ownerDisplayName,
  });

  const agentInput = buildEvalUserMessage({
    bugId: source.bug_id,
    title: source.title,
    steps: evalDescription(source),
  });
  const run = await deps.evalStore.createRunningRun({
    bugId: source.bug_id,
    conversationId: conversation.id,
    agentInput,
    createdBy: input.createdBy,
  });

  evalRunEventBus.emit(run.id, { type: 'started', run });

  void executeEvalRunInBackground(deps, {
    run,
    source,
    conversationId: conversation.id,
  });

  return { run, conversationId: conversation.id };
}
