import type { ChatMessage, ConversationRecord } from '../domain/schemas.js';
import { extractCurrentQuestion } from '../channels/yach/history.js';
import { parseVerdictMarker } from '../diagnosis/final-answer-validator.js';
import { countQuality, emptyQuality } from './quality.js';
import { isInstantInRange } from './day.js';
import type { UsageFeedbackVerdict, UsageStatsItem, UsageStatsResult } from './types.js';

const QUESTION_MAX = 200;
const CONCLUSION_MAX = 280;

const VERDICT_LABEL: Record<string, string> = {
  located: '已定位',
  probable: '可能定位',
  insufficient_evidence: '证据不足',
  tool_error: '工具异常',
  info_lookup: '信息查询',
};

function truncate(text: string, max: number): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  if (trimmed.length <= max) return trimmed;
  return `${trimmed.slice(0, max - 1)}…`;
}

// Explicit links take priority. Legacy main answers belong to the preceding user message.
// A late reply must carry a parent ID to be attributed, even when the next question is already present.
function answersByQuestion(messages: ChatMessage[]): Map<string, ChatMessage> {
  const parents = new Map<string, string>();
  const answers = new Map<string, ChatMessage>();
  let lastQuestion: string | undefined;
  for (const message of messages) {
    if (message.role === 'user') {
      lastQuestion = message.id;
      continue;
    }
    const parent = message.tool_usage.parent_message_id;
    const question = message.investigation?.question_id ?? (typeof parent === 'string'
      ? parents.get(parent) : message.tool_usage.compass_followup ? undefined : lastQuestion);
    if (!question) continue;
    parents.set(message.id, question);
    if (message.status !== 'completed' || message.content.startsWith('【服务端协查结果】')) continue;
    if (message.investigation && message.investigation.validation !== 'accepted') continue;
    if (!message.investigation?.verdict && !parseVerdictMarker(message.content)) continue;
    if (/判定\s*[:：]\s*\S+?\s*[（(]初步/.test(message.content)) continue;
    const prior = answers.get(question);
    if (!prior?.analysis_feedback || message.analysis_feedback) answers.set(question, message);
  }
  return answers;
}

/**
 * Aggregate usage for an inclusive calendar-day range (Web + 知音楼).
 * A conversation counts if it has ≥1 user message in [fromYmd, toYmd].
 */
export function aggregateUsageStats(
  conversations: ConversationRecord[],
  fromYmd: string,
  toYmd: string,
  timeZone: string,
): UsageStatsResult {
  const from = fromYmd <= toYmd ? fromYmd : toYmd;
  const to = fromYmd <= toYmd ? toYmd : fromYmd;
  const users = new Set<string>();
  let userMessages = 0;
  let withVerdict = 0;
  const conversationIds = new Set<string>();
  const quality = emptyQuality();
  const feedback = { correct: 0, vague: 0, failed: 0, none: 0 };
  const items: UsageStatsItem[] = [];

  for (const conversation of conversations) {
    // Sandbox/evaluation conversations are synthetic traffic, not product usage.
    if (conversation.eval_bug_id) continue;
    const rangeUserMessages = conversation.messages.filter(
      (message) =>
        message.role === 'user' && isInstantInRange(message.created_at, from, to, timeZone),
    );
    if (rangeUserMessages.length === 0) continue;
    conversationIds.add(conversation.id);

    userMessages += rangeUserMessages.length;
    if (conversation.owner_subject) users.add(conversation.owner_subject);

    const answers = answersByQuestion(conversation.messages);
    for (const questionSource of rangeUserMessages) {
      const conclusionMsg = answers.get(questionSource.id);
      const marker = conclusionMsg?.investigation?.verdict ?? parseVerdictMarker(conclusionMsg?.content ?? '');
      const verdict = marker ? VERDICT_LABEL[marker]! : null;
      if (verdict) withVerdict += 1;
      if (marker && conclusionMsg) countQuality(quality, marker, conclusionMsg);
      const archived = conclusionMsg?.analysis_feedback;
      const feedbackVerdict: UsageFeedbackVerdict = archived?.verdict ?? 'none';
      const feedbackBy = archived ? archived.by_name || archived.by_work_code || null : null;
      if (archived?.verdict === 'correct') feedback.correct += 1;
      else if (archived?.verdict === 'vague') feedback.vague += 1;
      else if (archived?.verdict === 'failed') feedback.failed += 1;
      else feedback.none += 1;
      items.push({
        conversation_id: conversation.id,
        message_id: questionSource.id,
        answer_id: conclusionMsg?.id ?? null,
        diagnostic_verdict: marker === 'info_lookup' ? null : marker,
        channel: conversation.channel ?? 'web',
        owner_subject: conversation.owner_subject ?? null,
        owner_display_name: conversation.owner_display_name ?? null,
        question: truncate(extractCurrentQuestion(questionSource.content) || conversation.title || '(无正文)', QUESTION_MAX),
        verdict,
        conclusion_excerpt: conclusionMsg ? truncate(conclusionMsg.content, CONCLUSION_MAX) : null,
        feedback: feedbackVerdict,
        feedback_by: feedbackBy,
        at: questionSource.created_at,
      });
    }
  }

  items.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));

  return {
    from,
    to,
    date: from === to ? from : `${from}~${to}`,
    range: null,
    timezone: timeZone,
    summary: {
      unique_users: users.size,
      conversations: conversationIds.size,
      user_messages: userMessages,
      with_verdict: withVerdict,
      feedback,
      quality,
    },
    items,
  };
}

/** Single calendar day (日报). */
export function aggregateUsageStatsForDay(
  conversations: ConversationRecord[],
  dateYmd: string,
  timeZone: string,
): UsageStatsResult {
  return aggregateUsageStats(conversations, dateYmd, dateYmd, timeZone);
}
