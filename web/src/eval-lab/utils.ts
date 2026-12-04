/** eval-lab 页面纯函数：表单序列化与指标展示格式化（web/test/eval-lab.test.mjs 钉住）。 */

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
  evidence_valid_until: string;
};

export type EvalCasePayload = {
  id: string;
  question: string;
  expected_scope?: { platform?: string; version?: string; platforms?: string[] };
  gold: { verdict?: string; root_cause: string; key_facts: string[]; trace?: string[] };
  evidence_valid_until?: string;
};

/** 表单 → EvalCase：空可选字段省略（schema 里它们都是 optional），key_facts/trace 按行拆分去空行。 */
export function caseFormToEvalCase(form: CaseForm): EvalCasePayload {
  const platform = form.platform.trim();
  const version = form.version.trim();
  const platforms = form.platforms_text.split(/[\s,，、]+/).map((item) => item.trim()).filter(Boolean);
  const trace = form.trace_text.split('\n').map((line) => line.trim()).filter(Boolean);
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

/** 步骤参数白名单：只挑对链路判别有用的键（三端题要能区分 prepare_source 各自绑的哪端）。 */
const TRACE_ARG_KEYS = ['platform', 'version', 'path', 'query', 'target'];

/** 单步格式化：tool(k=v …)；参数摘要被 500 字符截断/无白名单键时退回裸工具名。 */
function formatTraceStep(step: { tool?: string; arguments_summary?: string | null }): string {
  const tool = step.tool ?? '?';
  const raw = step.arguments_summary;
  if (!raw) return tool;
  try {
    const args = JSON.parse(raw) as Record<string, unknown>;
    const pairs = TRACE_ARG_KEYS.filter((key) => typeof args[key] === 'string' && args[key])
      .map((key) => `${key}=${String(args[key])}`);
    return pairs.length > 0 ? `${tool}(${pairs.join(' ')})` : tool;
  } catch {
    return tool;
  }
}

/**
 * 从评测 trace 留档 JSON（eval/reports/traces/*.json）提取正确链路步骤（gold.trace 用）。
 * 终稿口径与 eval harness finalAssistantOf 一致：最后一条非 streaming、非【服务端协查结果】的 assistant 消息；
 * 只取 status==='completed' 的步骤。文件不出浏览器（纯前端解析）。
 */
export function extractTraceFromTraceJson(jsonText: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch {
    throw new Error('文件不是合法 JSON');
  }
  const messages = (parsed as { conversation?: { messages?: unknown } })?.conversation?.messages;
  if (!Array.isArray(messages)) throw new Error('trace 文件缺少 conversation.messages（是 eval/reports/traces/ 下的留档吗？）');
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
