/** eval-lab 页面纯函数：表单序列化与指标展示格式化（web/test/eval-lab.test.mjs 钉住）。 */

import type { AttemptFailureCategory, DraftSource, RunAggregate } from './types';

/** 归因分类中文标签（web 逐遍明细展示用）。 */
export const ATTEMPT_CATEGORY_LABEL: Record<AttemptFailureCategory, string> = {
  success: '成功',
  rule: '规则门失败',
  judge_fail: 'judge 判失败',
  judge_error: 'judge 调用失败',
  incomplete: '诊断未完成',
};

/** 归因分类固定展示顺序：成功在前，失败按归因优先级（诊断未完成排最后，它最不可行动）。 */
const CATEGORY_ORDER: AttemptFailureCategory[] = ['success', 'rule', 'judge_fail', 'judge_error', 'incomplete'];

/** 逐遍明细按归因分类计数：固定顺序、0 计数省略（每题归因分布汇总条用）。 */
export function summarizeAttemptCategories(
  attempts: Array<{ failure_category: AttemptFailureCategory }>,
): Array<{ category: AttemptFailureCategory; count: number }> {
  return CATEGORY_ORDER.map((category) => ({
    category,
    count: attempts.filter((attempt) => attempt.failure_category === category).length,
  })).filter((item) => item.count > 0);
}

/** 归因详情容错提取：旧版 runtime 的 attempts 没有这些字段，直接 .length 会白屏——缺省给空。 */
export function attemptWhy(attempt: {
  rule_failures?: string[];
  judge_error?: string | null;
  judge_reason?: string | null;
  unsupported_claims?: Array<{ claim: string; why: string }>;
  evidence_conflicts?: Array<{ conflict_id: string; preserved: boolean; reason: string }>;
}): {
  rule_failures: string[];
  judge_error: string | null;
  judge_reason: string | null;
  unsupported_claims: Array<{ claim: string; why: string }>;
  evidence_conflicts: Array<{ conflict_id: string; preserved: boolean; reason: string }>;
} {
  return {
    rule_failures: Array.isArray(attempt.rule_failures) ? attempt.rule_failures : [],
    judge_error: attempt.judge_error ?? null,
    judge_reason: attempt.judge_reason ?? null,
    unsupported_claims: Array.isArray(attempt.unsupported_claims) ? attempt.unsupported_claims : [],
    evidence_conflicts: Array.isArray(attempt.evidence_conflicts) ? attempt.evidence_conflicts : [],
  };
}

/** 归因标签兜底：旧服务无 failure_category 时退回成功/失败，不渲染空白。 */
export function attemptCategoryLabel(attempt: {
  success: boolean;
  failure_category?: AttemptFailureCategory;
}): string {
  return (attempt.failure_category && ATTEMPT_CATEGORY_LABEL[attempt.failure_category])
    || (attempt.success ? '成功' : '失败');
}

export type CaseForm = {
  id: string;
  question: string;
  platform: string;
  version: string;
  /** 多端对比平台集合：逗号/空格/顿号分隔（如 "harmony, android ios"）。 */
  platforms_text: string;
  verdict: string;
  root_cause: string;
  key_facts_text: string;
  /** gold 正确链路参考：每行一步。 */
  trace_text: string;
  /** JSON array matching gold.evidence_conflicts schema. */
  evidence_conflicts_text: string;
  evidence_valid_until: string;
};

export type EvalCasePayload = {
  draft_source?: DraftSource;
  id: string;
  question: string;
  expected_scope?: { platform?: string; version?: string; platforms?: string[] };
  gold: {
    verdict?: string;
    root_cause: string;
    key_facts: string[];
    trace?: string[];
    evidence_conflicts?: Array<{ id: string; description: string; observation_a: string; observation_b: string }>;
  };
  evidence_valid_until?: string;
};

/** 表单 → EvalCase：空可选字段省略（schema 里它们都是 optional），key_facts/trace 按行拆分去空行。 */
export function caseFormToEvalCase(form: CaseForm): EvalCasePayload {
  const platform = form.platform.trim();
  const version = form.version.trim();
  const platforms = form.platforms_text.split(/[\s,，、]+/).map((item) => item.trim()).filter(Boolean);
  const trace = form.trace_text.split('\n').map((line) => line.trim()).filter(Boolean);
  const conflictText = (form.evidence_conflicts_text ?? '').trim();
  const evidenceConflicts = conflictText ? JSON.parse(conflictText) as NonNullable<EvalCasePayload['gold']['evidence_conflicts']> : [];
  if (!Array.isArray(evidenceConflicts)) throw new Error('冲突证据须填写 JSON 数组，清空标注请留空或填写 []');
  const verdict = form.verdict.trim();
  const validUntil = form.evidence_valid_until.trim();
  return {
    id: form.id.trim(),
    question: form.question.trim(),
    ...(platform || version || platforms.length > 0
      ? {
          expected_scope: {
            ...(platform ? { platform } : {}),
            ...(version ? { version } : {}),
            ...(platforms.length > 0 ? { platforms } : {}),
          },
        }
      : {}),
    gold: {
      ...(verdict ? { verdict } : {}),
      root_cause: form.root_cause.trim(),
      key_facts: form.key_facts_text.split('\n').map((line) => line.trim()).filter(Boolean),
      ...(trace.length > 0 ? { trace } : {}),
      ...(evidenceConflicts.length > 0 ? { evidence_conflicts: evidenceConflicts } : {}),
    },
    ...(validUntil ? { evidence_valid_until: validUntil } : {}),
  };
}

/** 0.6 → '60%'；保留最多一位小数。 */
export function formatPercent(rate: number): string {
  const percent = rate * 100;
  return `${Number.isInteger(percent) ? percent : percent.toFixed(1)}%`;
}

/** 137235 → '2分17秒'；不足一分钟 → '9.5秒'。 */
export function formatElapsed(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${Math.round(seconds * 10) / 10}秒`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}分${Math.round(seconds % 60)}秒`;
}

/** 步骤参数白名单：只挑对链路判别有用的键（三端题要能区分 prepare_source 各自绑的哪端、读的哪个文件）。 */
const TRACE_ARG_KEYS = ['platform', 'version', 'path', 'relative_path', 'query', 'target', 'class_name', 'name', 'search', 'pattern'];

/** 单步格式化：tool(k=v …)；参数摘要被 500 字符截断/无白名单键时退回裸工具名。 */
function formatTraceStep(step: { tool?: string; arguments_summary?: string | null }): string {
  const tool = step.tool ?? '?';
  const raw = step.arguments_summary;
  if (!raw) return tool;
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

/** AI 调试面板导出 JSON（AiTracePanel 整包下载）的条目形态：{summary, detail} 数组，detail 为模型轮 trace 或时间线事件。 */
type AiExportEntry = {
  summary?: { ts?: string };
  detail?: {
    entry_type?: string;
    steps?: Array<{ step_index?: number; tools?: Array<{ name?: string; success?: boolean | null; input_preview?: string }> }>;
    orphan_tools?: Array<{ name?: string; success?: boolean | null; input_preview?: string }>;
  };
};

/** AI 导出格式提取：过滤编排事件条目，轮次倒序→正序，多轮插分隔行；失败工具（success===false）剔除，孤儿工具附该轮末尾。badcase 导入路径直接复用。 */
export function extractTraceFromAiEntries(entries: AiExportEntry[]): string[] {
  const traceEntries = entries
    .filter((entry) => entry.detail && entry.detail.entry_type !== 'event')
    .reverse();
  const lines: string[] = [];
  traceEntries.forEach((entry, roundIndex) => {
    if (traceEntries.length > 1) lines.push(`【第 ${roundIndex + 1} 轮】`);
    const steps = Array.isArray(entry.detail?.steps) ? [...entry.detail.steps] : [];
    steps.sort((a, b) => (a.step_index ?? 0) - (b.step_index ?? 0));
    const tools = [
      ...steps.flatMap((step) => step.tools ?? []),
      ...(entry.detail?.orphan_tools ?? []),
    ];
    for (const tool of tools) {
      if (tool.success === false) continue;
      lines.push(formatTraceStep({ tool: tool.name, arguments_summary: tool.input_preview ?? null }));
    }
  });
  if (!lines.some(line => !/^【第 \d+ 轮】$/.test(line))) throw new Error('导出里没有成功的工具调用步骤');
  return lines;
}

/**
 * 提取正确链路步骤（gold.trace 用），支持两种文件：
 * 1. 评测留档（eval/reports/traces/*.json）：{case_id, conversation, outcome}——终稿口径同 harness（排除协查消息）；
 * 2. AI 调试面板导出 JSON（AiTracePanel 整包下载）：{summary, detail} 数组。
 * 只取成功步骤。文件不出浏览器（纯前端解析）。
 */
export function extractTraceFromTraceJson(jsonText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('文件不是合法 JSON');
  }
  if (Array.isArray(parsed)) return extractTraceFromAiEntries(parsed as AiExportEntry[]);
  const messages = (parsed as { conversation?: { messages?: unknown } })?.conversation?.messages;
  if (!Array.isArray(messages)) {
    throw new Error('无法识别的结构——支持的格式：eval/reports/traces/ 评测留档、AI 调试面板「导出 JSON」');
  }
  const finalAssistant = [...messages].reverse().find((message) => {
    const item = message as { role?: string; status?: string; content?: string };
    return item.role === 'assistant' && item.status !== 'streaming' && !(item.content ?? '').startsWith('【服务端协查结果】');
  }) as { steps?: unknown } | undefined;
  if (!finalAssistant) throw new Error('trace 里找不到终稿消息');
  const steps = Array.isArray(finalAssistant.steps) ? finalAssistant.steps : [];
  const lines = steps
    .filter((step) => (step as { status?: string }).status === 'completed')
    .map((step) => formatTraceStep(step as { tool?: string; arguments_summary?: string | null }));
  if (lines.length === 0) throw new Error('终稿没有成功的工具调用步骤');
  return lines;
}

/** badcase 导入的题 id 建议：badcase-<反馈日期 yyyymmdd>-<会话短码>（题 id 正则：字母数字 ._-，字母数字开头）。 */
export function suggestBadcaseId(conversationId: string, feedbackAt: string): string {
  const shortCode = conversationId.replace(/^conv-/, '').replace(/[^A-Za-z0-9._-]/g, '') || 'unknown';
  const day = feedbackAt.slice(0, 10).replaceAll('-', '');
  return `badcase-${day || '00000000'}-${shortCode}`;
}

/** 题目 verdict 五词表（与 runtime EvalCaseSchema/判定锚点同源）：弹层下拉与判定解析共用。 */
export const CASE_VERDICT_OPTIONS = ['已定位', '可能定位', '证据不足', '工具异常', '信息查询'] as const;

/** 会话侧「存为评测题」的题 id 建议：case-<保存日期 yyyymmdd>-<会话短码>。 */
export function suggestCaseId(conversationId: string, now: Date = new Date()): string {
  const shortCode = conversationId.replace(/^conv-/, '').replace(/[^A-Za-z0-9._-]/g, '') || 'unknown';
  const day = now.toISOString().slice(0, 10).replaceAll('-', '');
  return `case-${day}-${shortCode}`;
}

/**
 * 首条用户消息提取（question 预填）：知音楼拼装文本取【当前提问】之后。
 * 与 runtime badcases.ts 同口径，但**不做 500 字符截断**——那是列表展示用的，
 * 静默截断会改变回归题语义；上限由 EvalCaseSchema 的 20000 在保存时把关。
 */
export function extractFirstUserQuestion(messages: Array<{ role?: string; content?: string }>): string {
  for (const message of messages) {
    if (message.role !== 'user' || typeof message.content !== 'string') continue;
    const marker = message.content.indexOf('【当前提问】');
    return (marker >= 0 ? message.content.slice(marker + '【当前提问】'.length) : message.content).trim();
  }
  return '';
}

/** 新消息按调查原问定位。旧记录只回溯选中回答前最近一条提问，禁止取之后的消息。 */
export function questionForAnswer(messages: Array<{ id: string; role: string; content: string }>, answerId: string, questionId?: string): string {
  const index = messages.findIndex(message => message.id === answerId);
  if (index < 1) return '';
  const before = messages.slice(0, index).reverse();
  return extractFirstUserQuestion(questionId ? before.filter(item => item.id === questionId) : before);
}

/** 终稿判定锚点解析（五词，含信息查询；排除「（初步）」）：与归档条四词锚点独立。 */
export function parseFinalVerdict(content: string): string | null {
  const match = content.match(/判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)(?!\s*[（(]\s*初步)/);
  return match ? match[1]! : null;
}

/** 「存为评测题」按钮可见性：完成的 assistant 终稿、非协查结果、含五词判定锚点。 */
export function isSavableFinalMessage(message: { role: string; status: string; content: string }): boolean {
  return message.role === 'assistant'
    && message.status === 'completed'
    && !message.content.startsWith('【服务端协查结果】')
    && parseFinalVerdict(message.content) !== null;
}

/**
 * trace 提取失败提示分类：零成功步骤（含无 trace 记录）时导出上传同样为空，
 * 不得把用户支去干无效的事；网络/其他错误才是「拉取失败」。
 */
export function traceNoteForExtractError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('没有成功的工具调用步骤')
    ? '无成功工具步骤，trace 留空（gold.trace 可空，不影响保存）'
    : 'trace 拉取失败，可之后从 AI 调试面板导出上传';
}

export function formatLocatedReview(review: RunAggregate['located_review']): string {
  if (!review || !review.total) return '';
  const flagged = review.rate == null ? '暂无有效样本' : `${review.flagged}/${review.assessed}（${formatPercent(review.rate)}）`;
  return `已定位待复核 ${flagged} · 有效判分 ${review.assessed}/${review.total}`;
}

export function matchesDraftSource(source: DraftSource, feedback: DraftSource): boolean {
  return feedback.conversation_id === source.conversation_id && feedback.message_id === source.message_id
    && feedback.feedback_at === source.feedback_at;
}
