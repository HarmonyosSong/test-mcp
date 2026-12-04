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
