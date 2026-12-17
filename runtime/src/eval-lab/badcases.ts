import { createHash } from 'node:crypto';
import { FailureReasonSchema } from '../domain/schemas.js';
/**
 * badcase 导入（2026-12-04 拍板）：归档反馈为「失败/模糊」的会话 → 评测题草稿。
 * 数据走 listConversationData 的原始 data（不走 schema parse，容忍旧记录缺字段）。
 */

export type BadcaseItem = {
  failure_reason?: typeof FailureReasonSchema._output;
  has_reviewed_cause?: boolean;
  conversation_id: string;
  message_id?: string;
  title: string;
  /** 归档回答的原始提问（无消息标识时取首问）（截 500 字符），即题目草稿的 question。 */
  question: string;
  /** 逐轮清单使用稳定题号，补写反馈不改变身份。 */
  suggested_case_id?: string;
  verdict: 'failed' | 'vague';
  feedback_at: string;
  feedback_by: string | null;
  updated_at: string;
};

/**
 * 归档回答的原始提问（无消息标识时取首问）提取：知音楼渠道的拼装文本（群聊上下文包装）优先取【当前提问】之后的真实提问。
 * 详情保留全文，列表另行截断。
 */
export function firstUserQuestion(messages: unknown[]): string {
  for (const message of messages) {
    const item = message as { role?: unknown; content?: unknown };
    if (!item || item.role !== 'user' || typeof item.content !== 'string') continue;
    const marker = item.content.indexOf('【当前提问】');
    const text = (marker >= 0 ? item.content.slice(marker + '【当前提问】'.length) : item.content).trim();
    return text;
  }
  return '';
}

// Feedback and reviewed archives can describe the same answer. Keep the existing ID namespace.
export function turnCaseId(conversationId: string, messageId: string): string {
  const digest = createHash('sha256').update(JSON.stringify([conversationId, messageId])).digest('hex');
  return `badcase-turn-${digest.slice(0, 24)}`;
}

type Message = {
  id?: string;
  role?: string;
  investigation?: { question_id?: string };
  tool_usage?: { parent_message_id?: string };
  analysis_feedback?: { failure_reason?: unknown; actual_cause?: unknown; verdict?: unknown; at?: unknown; by_name?: unknown };
};

type Conversation = { id: string; title?: unknown; updated_at?: unknown };
type FeedbackRef = { index: number; at: string; verdict: BadcaseItem['verdict'] };

function selectBadcases(raw: unknown, byTurn: boolean) {
  if (!raw || typeof raw !== 'object' || ('eval_bug_id' in raw && raw.eval_bug_id)) return [];
  const conversation = raw as Conversation & { messages?: unknown };
  if (typeof conversation.id !== 'string' || !Array.isArray(conversation.messages)) return [];
  const messages = conversation.messages.filter((m): m is Message => !!m && typeof m === 'object');
  const refs: FeedbackRef[] = [];
  for (const [index, message] of messages.entries()) {
    const feedback = message.analysis_feedback;
    if (message.role !== 'assistant' || !feedback || typeof feedback.at !== 'string'
      || (feedback.verdict !== 'failed' && feedback.verdict !== 'vague')) continue;
    refs.push({ index, at: feedback.at, verdict: feedback.verdict });
  }
  refs.sort((a, b) => b.at.localeCompare(a.at) || b.index - a.index);
  const seen = new Set<string>();
  const results = [];
  for (const ref of byTurn ? refs : refs.slice(0, 1)) {
    const selected = resolveFeedback(conversation, messages, ref);
    if (!selected) continue;
    const id = selected.item.message_id;
    // Without an answer ID only the default detail endpoint can reproduce this item.
    if (!id && ref !== refs[0]) continue;
    if (id && byTurn) {
      // A consultation and its parent share a single review and log capture scope.
      if (seen.has(id)) continue;
      seen.add(id);
      selected.item.suggested_case_id = turnCaseId(conversation.id, id);
    }
    results.push(selected);
  }
  return results;
}

function resolveFeedback(conversation: Conversation, messages: Message[], latest: FeedbackRef) {
  const reviewed = messages[latest.index]!;
  const feedback = reviewed.analysis_feedback!;
  const parent = reviewed.tool_usage?.parent_message_id;
  const answerIndex = parent
    ? messages.findIndex((m, i) => i < latest.index && m.role === 'assistant' && m.id === parent)
    : latest.index;
  if (answerIndex < 0) return null;
  const answer = messages[answerIndex]!;
  const previous = messages.slice(0, answerIndex);
  const questionId = answer.investigation?.question_id;
  const messageId = typeof answer.id === 'string' && answer.id ? answer.id : undefined;
  const question = questionId
    ? previous.find(m => m.role === 'user' && m.id === questionId)
    : messageId ? previous.reverse().find(m => m.role === 'user') : undefined;
  // A missing explicit link cannot be repaired by borrowing a different turn.
  if (questionId && !question) return null;
  const text = firstUserQuestion(question ? [question] : previous);
  const cause = typeof feedback.actual_cause === 'string' ? feedback.actual_cause.trim() : '';
  const reason = FailureReasonSchema.safeParse(feedback.failure_reason).data;
  const item: BadcaseItem = {
    conversation_id: conversation.id,
    ...(reason ? { failure_reason: reason } : {}),
    ...(cause ? { has_reviewed_cause: true } : {}),
    ...(messageId ? { message_id: messageId } : {}),
    title: typeof conversation.title === 'string' ? conversation.title : '',
    question: text.slice(0, 500),
    verdict: latest.verdict,
    feedback_at: latest.at,
    feedback_by: typeof feedback.by_name === 'string' ? feedback.by_name : null,
    updated_at: typeof conversation.updated_at === 'string' ? conversation.updated_at : '',
  };
  return { item, text, cause, traceMessages: question || messageId ? [answer] : messages.slice(0, answerIndex + 1) };
}

export function extractBadcases(conversations: unknown[], byTurn = false): BadcaseItem[] {
  const items: BadcaseItem[] = [];
  for (const raw of conversations) {
    for (const { item } of selectBadcases(raw, byTurn)) items.push(item);
  }
  return items.sort((a, b) => b.feedback_at.localeCompare(a.feedback_at));
}

/** badcase 详情（badcase_fetch 用）：题干 + 判定 + 完整排查链路，本地一次取回即可导入成评测题。 */
export type BadcaseDetail = {
  actual_cause?: string;
  conversation_id: string;
  message_id?: string;
  /** 归档回答的原始提问（无消息标识时取首问）全文（不截断，与列表的 500 字符展示口径区分）。 */
  question: string;
  verdict: 'failed' | 'vague';
  feedback_at: string;
  /** 各轮终稿的 completed 工具步骤（tool(关键参数)），多轮以【第 N 轮】分隔。 */
  trace: string[];
};

/**
 * 步骤参数白名单：只挑对链路判别有用的键（三端题要能区分 prepare_source 各自绑的哪端、读的哪个文件）。
 * 口径对齐 web/src/eval-lab/utils.ts 的 formatTraceStep（web/runtime 分包，代码不共享）。
 */
const TRACE_ARG_KEYS = ['platform', 'version', 'path', 'relative_path', 'query', 'target', 'class_name', 'name', 'search', 'pattern'];

/** 单步格式化：tool(k=v …)；参数摘要缺失/JSON 损坏/无白名单键时退回裸工具名。 */
function formatTraceStep(step: { tool?: unknown; arguments_summary?: unknown }): string {
  const tool = typeof step.tool === 'string' ? step.tool : '?';
  const raw = step.arguments_summary;
  if (typeof raw !== 'string' || !raw) return tool;
  try {
    const args = JSON.parse(raw) as Record<string, unknown>;
    // 字符串 'null' 是模型误传（真实导出里出现过 {"class_name":"null"}），当空值过滤
    const pairs = TRACE_ARG_KEYS.filter((key) => typeof args[key] === 'string' && args[key] && args[key] !== 'null')
      .map((key) => `${key}=${String(args[key])}`);
    return pairs.length > 0 ? `${tool}(${pairs.join(' ')})` : tool;
  } catch {
    return tool;
  }
}

/** 终稿口径：已完成的 assistant 消息，排除服务端协查结果（协查是远端结论，不是本端排查链路）。 */
function isFinalAssistant(message: unknown): boolean {
  const item = message as { role?: unknown; status?: unknown; content?: unknown };
  return !!item && item.role === 'assistant'
    && item.status === 'completed'
    && !(typeof item.content === 'string' && item.content.startsWith('【服务端协查结果】'));
}

/** 各轮终稿的 completed steps 按序提取；终稿 >1 轮时每轮前插【第 N 轮】分隔行（口径对齐 web extractTraceFromAiEntries）。 */
export function traceOfMessages(messages: unknown[]): string[] {
  const finals = messages.filter(isFinalAssistant);
  const lines: string[] = [];
  finals.forEach((message, roundIndex) => {
    if (finals.length > 1) lines.push(`【第 ${roundIndex + 1} 轮】`);
    const steps = (message as { steps?: unknown }).steps;
    if (!Array.isArray(steps)) return;
    for (const raw of steps) {
      const step = raw as { status?: unknown; tool?: unknown; arguments_summary?: unknown };
      if (step?.status !== 'completed') continue;
      lines.push(formatTraceStep(step));
    }
  });
  return lines;
}

export function badcaseDetailOf(conversations: unknown[], conversationId: string, messageId?: string): BadcaseDetail | null {
  const conversation = conversations.find(raw => (raw as { id?: unknown })?.id === conversationId);
  const selected = selectBadcases(conversation, messageId !== undefined)
    .find(({ item }) => messageId === undefined || item.message_id === messageId);
  if (!selected) return null;
  const { item, text, cause, traceMessages } = selected;
  return {
    conversation_id: item.conversation_id,
    ...(cause ? { actual_cause: cause } : {}),
    ...(item.message_id ? { message_id: item.message_id } : {}),
    question: text,
    verdict: item.verdict,
    feedback_at: item.feedback_at,
    trace: traceOfMessages(traceMessages),
  };
}
