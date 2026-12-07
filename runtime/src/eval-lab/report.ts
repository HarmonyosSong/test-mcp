/**
 * promptfoo 报告 → 聚合指标（纯函数）。
 * 口径与 eval/README「指标口径」一致：
 * - success：run_completed && rule_passed && judge_status==='ok' && success；
 * - 幻觉：judge_status==='ok' 的遍进分母，unsupported_claims 非空进分子（judge skipped/error 不算）；
 * - verdict 分布只计非空 verdict；scope_mismatch 单独计数。
 */

export type CaseAggregate = {
  case_id: string;
  runs: number;
  success: number;
  hallucination: number;
  verdicts: Record<string, number>;
  avg_elapsed_ms: number;
  avg_tokens: number;
};

export type RunAggregate = {
  total_cases: number;
  total_runs: number;
  success_rate: number;
  hallucination_rate: number;
  verdict_dist: Record<string, number>;
  scope_mismatch: number;
  cases: CaseAggregate[];
};

type RowMetadata = {
  run_completed?: unknown;
  rule_passed?: unknown;
  rule_failures?: unknown;
  judge_status?: unknown;
  judge_reason?: unknown;
  judge_error?: unknown;
  success?: unknown;
  unsupported_claims?: unknown;
  verdict?: unknown;
  scope_mismatch?: unknown;
  tokens?: unknown;
  elapsed_ms?: unknown;
  steps_summary?: unknown;
};

/** 每遍明细（「存为 gold.trace」与逐遍复核用）：rows 不是数组 → null（报告缺失/损坏）。 */
export type RunAttempt = {
  case_id: string;
  success: boolean;
  /** 失败归因分类：incomplete=诊断未完成 rule=规则门失败 judge_error=judge 调用失败 judge_fail=judge 判失败 success=成功。 */
  failure_category: 'incomplete' | 'rule' | 'judge_error' | 'judge_fail' | 'success';
  verdict: string | null;
  judge_status: string;
  /** 规则门失败原因列表（rule 类有值），web 逐遍明细展示用。 */
  rule_failures: string[];
  /** judge 的成功/失败理由（judge_status=ok 时有值）。 */
  judge_reason: string | null;
  /** judge 调用失败的错误详情（judge_status=judge_error 时有值）。 */
  judge_error: string | null;
  /** judge 判出的幻觉断言（claim/why）。 */
  unsupported_claims: Array<{ claim: string; why: string }>;
  steps: Array<{ tool: string; ok: boolean }>;
  elapsed_ms: number;
};

export function extractAttempts(reportJson: unknown): RunAttempt[] | null {
  const rows = (reportJson as { results?: { results?: unknown } } | null)?.results?.results;
  if (!Array.isArray(rows)) return null;
  return rows.map((row) => {
    const meta = ((row as { response?: { metadata?: RowMetadata } })?.response?.metadata ?? {}) as RowMetadata;
    const steps = Array.isArray(meta.steps_summary)
      ? (meta.steps_summary as Array<{ tool?: unknown; ok?: unknown }>).map((step) => ({
          tool: String(step.tool ?? '?'),
          ok: step.ok === true,
        }))
      : [];
    const success = meta.run_completed === true && meta.rule_passed === true
      && meta.judge_status === 'ok' && meta.success === true;
    // 归因优先级：诊断未完成 > 规则门 > judge 调用失败 > judge 判失败 > 成功
    const failureCategory: RunAttempt['failure_category'] = meta.run_completed !== true
      ? 'incomplete'
      : meta.rule_passed !== true
        ? 'rule'
        : meta.judge_status === 'judge_error'
          ? 'judge_error'
          : !success
            ? 'judge_fail'
            : 'success';
    const ruleFailures = Array.isArray(meta.rule_failures)
      ? (meta.rule_failures as unknown[]).map(String)
      : [];
    const unsupportedClaims = Array.isArray(meta.unsupported_claims)
      ? (meta.unsupported_claims as Array<{ claim?: unknown; why?: unknown }>).map((item) => ({
          claim: String(item.claim ?? ''),
          why: String(item.why ?? ''),
        }))
      : [];
    return {
      case_id: String((row as { vars?: { case_id?: unknown } })?.vars?.case_id ?? 'unknown'),
      success,
      failure_category: failureCategory,
      verdict: typeof meta.verdict === 'string' && meta.verdict ? meta.verdict : null,
      judge_status: typeof meta.judge_status === 'string' ? meta.judge_status : 'unknown',
      rule_failures: ruleFailures,
      judge_reason: typeof meta.judge_reason === 'string' && meta.judge_reason ? meta.judge_reason : null,
      judge_error: typeof meta.judge_error === 'string' && meta.judge_error ? meta.judge_error : null,
      unsupported_claims: unsupportedClaims,
      steps,
      elapsed_ms: Number(meta.elapsed_ms ?? 0),
    };
  });
}

export function aggregateReport(reportJson: unknown): RunAggregate | null {
  const rows = (reportJson as { results?: { results?: unknown } } | null)?.results?.results;
  if (!Array.isArray(rows) || rows.length === 0) return null;

  let successCount = 0;
  let hallucinationDenom = 0;
  let hallucinationCount = 0;
  let scopeMismatch = 0;
  const verdictDist: Record<string, number> = {};
  const byCase = new Map<string, {
    runs: number; success: number; hallucination: number;
    verdicts: Record<string, number>; elapsedSum: number; tokensSum: number;
  }>();

  for (const row of rows) {
    const meta = ((row as { response?: { metadata?: RowMetadata } })?.response?.metadata ?? {}) as RowMetadata;
    const caseId = String((row as { vars?: { case_id?: unknown } })?.vars?.case_id ?? 'unknown');
    const success = meta.run_completed === true && meta.rule_passed === true
      && meta.judge_status === 'ok' && meta.success === true;
    const judgeable = meta.judge_status === 'ok';
    const hallucinated = judgeable && Array.isArray(meta.unsupported_claims) && meta.unsupported_claims.length > 0;
    const verdict = typeof meta.verdict === 'string' && meta.verdict ? meta.verdict : null;
    const tokens = meta.tokens && typeof meta.tokens === 'object'
      ? (Number((meta.tokens as { input?: unknown }).input ?? 0) + Number((meta.tokens as { output?: unknown }).output ?? 0))
      : 0;
    const elapsed = Number(meta.elapsed_ms ?? 0);

    if (success) successCount += 1;
    if (judgeable) hallucinationDenom += 1;
    if (hallucinated) hallucinationCount += 1;
    if (meta.scope_mismatch === true) scopeMismatch += 1;
    if (verdict) verdictDist[verdict] = (verdictDist[verdict] ?? 0) + 1;

    const bucket = byCase.get(caseId) ?? { runs: 0, success: 0, hallucination: 0, verdicts: {}, elapsedSum: 0, tokensSum: 0 };
    bucket.runs += 1;
    if (success) bucket.success += 1;
    if (hallucinated) bucket.hallucination += 1;
    if (verdict) bucket.verdicts[verdict] = (bucket.verdicts[verdict] ?? 0) + 1;
    bucket.elapsedSum += elapsed;
    bucket.tokensSum += tokens;
    byCase.set(caseId, bucket);
  }

  const cases: CaseAggregate[] = [...byCase.entries()].map(([case_id, bucket]) => ({
    case_id,
    runs: bucket.runs,
    success: bucket.success,
    hallucination: bucket.hallucination,
    verdicts: bucket.verdicts,
    avg_elapsed_ms: Math.round(bucket.elapsedSum / bucket.runs),
    avg_tokens: Math.round(bucket.tokensSum / bucket.runs),
  }));

  return {
    total_cases: byCase.size,
    total_runs: rows.length,
    success_rate: successCount / rows.length,
    hallucination_rate: hallucinationDenom > 0 ? hallucinationCount / hallucinationDenom : 0,
    verdict_dist: verdictDist,
    scope_mismatch: scopeMismatch,
    cases,
  };
}
