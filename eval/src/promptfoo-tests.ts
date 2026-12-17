import type { EvalCase } from './dataset.js';

/** 生成的 promptfoo test 行（tests.json 元素）。 */
export type PromptfooTest = {
  vars: Record<string, unknown>;
  options: { disableVarExpansion: boolean };
};

/**
 * EvalCase → promptfoo test。2026-12-04 事故钉死：数组型 vars 必须配
 * options.disableVarExpansion，否则 promptfoo 的 generateVarCombinations 把
 * gold_key_facts × gold_trace × expected_platforms 做笛卡尔积（一题最高 11700 次调用）。
 */
export function buildPromptfooTests(cases: EvalCase[]): PromptfooTest[] {
  return cases.map((item) => ({
    vars: {
      case_id: item.id,
      question: item.question,
      gold_root_cause: item.gold.root_cause,
      gold_key_facts: item.gold.key_facts,
      gold_verdict: item.gold.verdict ?? null,
      expected_platform: item.expected_scope?.platform ?? null,
      expected_version: item.expected_scope?.version ?? null,
      expected_platforms: item.expected_scope?.platforms ?? null,
      gold_trace: item.gold.trace ?? null,
      gold_evidence_conflicts: item.gold.evidence_conflicts ?? null,
    },
    options: { disableVarExpansion: true },
  }));
}
