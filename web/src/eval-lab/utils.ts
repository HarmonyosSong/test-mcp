/** eval-lab 页面纯函数：表单序列化与指标展示格式化（web/test/eval-lab.test.mjs 钉住）。 */

export type CaseForm = {
  id: string;
  question: string;
  platform: string;
  version: string;
  verdict: string;
  root_cause: string;
  key_facts_text: string;
  evidence_valid_until: string;
};

export type EvalCasePayload = {
  id: string;
  question: string;
  expected_scope?: { platform?: string; version?: string };
  gold: { verdict?: string; root_cause: string; key_facts: string[] };
  evidence_valid_until?: string;
};

/** 表单 → EvalCase：空可选字段省略（schema 里它们都是 optional），key_facts 按行拆分去空行。 */
export function caseFormToEvalCase(form: CaseForm): EvalCasePayload {
  const platform = form.platform.trim();
  const version = form.version.trim();
  const verdict = form.verdict.trim();
  const validUntil = form.evidence_valid_until.trim();
  return {
    id: form.id.trim(),
    question: form.question.trim(),
    ...(platform || version
      ? { expected_scope: { ...(platform ? { platform } : {}), ...(version ? { version } : {}) } }
      : {}),
    gold: {
      ...(verdict ? { verdict } : {}),
      root_cause: form.root_cause.trim(),
      key_facts: form.key_facts_text.split('\n').map((line) => line.trim()).filter(Boolean),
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
