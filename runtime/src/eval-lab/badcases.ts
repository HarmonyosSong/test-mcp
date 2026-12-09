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

/**
 * 首条用户消息提取：知音楼渠道的拼装文本（群聊上下文包装）优先取【当前提问】之后的真实提问。
 * maxChars 缺省＝不截断（详情喂评测导入，静默截短会改变回归题语义）；列表展示路径传 500。
 */
function firstUserQuestion(messages: unknown[], maxChars?: number): string {
  for (const message of messages) {
    const item = message as { role?: unknown; content?: unknown };
    if (item.role !== 'user' || typeof item.content !== 'string') continue;
    const marker = item.content.indexOf('【当前提问】');
    const text = (marker >= 0 ? item.content.slice(marker + '【当前提问】'.length) : item.content).trim();
    return maxChars === undefined ? text : text.slice(0, maxChars);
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
      question: firstUserQuestion(conversation.messages, 500),
      verdict: latest.verdict,
      feedback_at: latest.at,
      feedback_by: latest.by,
      updated_at: typeof conversation.updated_at === 'string' ? conversation.updated_at : '',
    });
  }
  return items.sort((a, b) => b.feedback_at.localeCompare(a.feedback_at));
}

/** badcase 详情（badcase_fetch 用）：题干 + 判定 + 完整排查链路，本地一次取回即可导入成评测题。 */
export type BadcaseDetail = {
  conversation_id: string;
  /** 首条用户消息全文（不截断，与列表的 500 字符展示口径区分）。 */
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
  return item.role === 'assistant'
    && item.status === 'completed'
    && !(typeof item.content === 'string' && item.content.startsWith('【服务端协查结果】'));
}

/** 各轮终稿的 completed steps 按序提取；终稿 >1 轮时每轮前插【第 N 轮】分隔行（口径对齐 web extractTraceFromAiEntries）。 */
function traceOfMessages(messages: unknown[]): string[] {
  const finals = messages.filter(isFinalAssistant);
  const lines: string[] = [];
  finals.forEach((message, roundIndex) => {
    if (finals.length > 1) lines.push(`【第 ${roundIndex + 1} 轮】`);
    const steps = (message as { steps?: unknown }).steps;
    if (!Array.isArray(steps)) return;
    for (const raw of steps) {
      const step = raw as { status?: unknown; tool?: unknown; arguments_summary?: unknown };
      if (step.status !== 'completed') continue;
      lines.push(formatTraceStep(step));
    }
  });
  return lines;
}

/**
 * 按会话 id 取 badcase 详情；会话不存在或无「失败/模糊」反馈 → null。
 * verdict/feedback_at 复用 extractBadcases（同会话取最新反馈）；question 共用【当前提问】提取逻辑
 * 但**不做 500 字符截断**——那是列表展示口径，详情喂评测导入，静默截短会改变回归题语义。
 */
export function badcaseDetailOf(conversations: unknown[], conversationId: string): BadcaseDetail | null {
  const item = extractBadcases(conversations).find((badcase) => badcase.conversation_id === conversationId);
  if (!item) return null;
  const raw = conversations.find((candidate) =>
    typeof candidate === 'object' && candidate !== null && (candidate as { id?: unknown }).id === conversationId);
  const rawMessages = (raw as { messages?: unknown } | undefined)?.messages;
  const messages: unknown[] = Array.isArray(rawMessages) ? rawMessages : [];
  return {
    conversation_id: item.conversation_id,
    question: firstUserQuestion(messages),
    verdict: item.verdict,
    feedback_at: item.feedback_at,
    trace: traceOfMessages(messages),
  };
}
