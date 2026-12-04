/**
 * badcase 导入（2026-12-04 拍板）：归档反馈为「失败/模糊」的会话 → 评测题草稿。
 * 数据走 listConversationData 的原始 data（不走 schema parse，容忍旧记录缺字段）。
 */

export type BadcaseItem = {
  conversation_id: string;
  title: string;
  /** 首条用户消息（截 500 字符），即题目草稿的 question。 */
  question: string;
  /** 同会话多条反馈取最新一条的判定。 */
  verdict: 'failed' | 'vague';
  feedback_at: string;
  feedback_by: string | null;
  updated_at: string;
};

/** 首条用户消息提取：知音楼渠道的拼装文本（群聊上下文包装）优先取【当前提问】之后的真实提问。 */
function firstUserQuestion(messages: unknown[]): string {
  for (const message of messages) {
    const item = message as { role?: unknown; content?: unknown };
    if (item.role !== 'user' || typeof item.content !== 'string') continue;
    const marker = item.content.indexOf('【当前提问】');
    return (marker >= 0 ? item.content.slice(marker + '【当前提问】'.length) : item.content).trim().slice(0, 500);
  }
  return '';
}

/** 从全量会话原始数据提取 badcase 清单（feedback_at 倒序）。 */
export function extractBadcases(conversations: unknown[]): BadcaseItem[] {
  const items: BadcaseItem[] = [];
  for (const raw of conversations) {
    const conversation = raw as { id?: unknown; title?: unknown; updated_at?: unknown; messages?: unknown };
    if (typeof conversation.id !== 'string' || !Array.isArray(conversation.messages)) continue;
    let latest: { verdict: 'failed' | 'vague'; at: string; by: string | null } | null = null;
    for (const message of conversation.messages) {
      const item = message as { analysis_feedback?: unknown };
      const feedback = item.analysis_feedback as { verdict?: unknown; at?: unknown; by_name?: unknown } | null | undefined;
      if (!feedback || (feedback.verdict !== 'failed' && feedback.verdict !== 'vague') || typeof feedback.at !== 'string') continue;
      if (!latest || feedback.at > latest.at) {
        latest = { verdict: feedback.verdict, at: feedback.at, by: typeof feedback.by_name === 'string' ? feedback.by_name : null };
      }
    }
    if (!latest) continue;
    items.push({
      conversation_id: conversation.id,
      title: typeof conversation.title === 'string' ? conversation.title : '',
      question: firstUserQuestion(conversation.messages),
      verdict: latest.verdict,
      feedback_at: latest.at,
      feedback_by: latest.by,
      updated_at: typeof conversation.updated_at === 'string' ? conversation.updated_at : '',
    });
  }
  return items.sort((a, b) => b.feedback_at.localeCompare(a.feedback_at));
}
