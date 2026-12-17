/**
 * promptfoo 报告 → 聚合指标（纯函数）。
 * 口径与 eval/README「指标口径」一致：
 * - success：run_completed && rule_passed && judge_status==='ok' && success；
 * - 幻觉：judge_status==='ok' 的遍进分母，unsupported_claims 非空进分子（judge skipped/error 不算）；
 * - verdict 分布只计非空 verdict；scope_mismatch 单独计数；失败原因按确定性优先级分类；
 * - badcase 回归仅统计当前报告中符合导入 ID 约定的样本。
 */
import { addReplayDiagnostics, emptyReplayDiagnostics, readReplayDiagnostics, type LogFixtureReplayDiagnostics } from './log-fixture-audit.js';

export type CaseAggregate = {
  case_id: string;
  runs: number;
  success: number;
  hallucination: number;
  verdicts: Record<string, number>;
  avg_elapsed_ms: number;
  avg_tokens: number | null;
  token_samples: number;
  failure_categories: Record<AttemptFailureCategory, number>;
};

export type AttemptFailureCategory = 'incomplete' | 'rule' | 'judge_error' | 'judge_fail' | 'success';

export type RunAggregate = {
  total_cases: number;
  total_runs: number;
  success_rate: number;
  hallucination_rate: number | null;
  judged_runs: number;
  verdict_dist: Record<string, number>;
  scope_mismatch: number;
  failure_categories: Record<AttemptFailureCategory, number>;
  /** Imported badcase regression samples identified by the legacy date or stable turn ID convention. */
  badcase_regression: { cases: number; runs: number; success: number; success_rate: number | null };
  located_review: { total: number; assessed: number; flagged: number; rate: number | null };
  /** Annotated conflict opportunities, successful judge assessments, and preserved assessments. */
  evidence_conflict_retention: { labeled: number; assessed: number; preserved: number; rate: number | null };
  /** Only reports that recorded replay counters contribute. Legacy reports remain explicitly unclassified. */
  log_fixture_coverage: LogFixtureReplayDiagnostics & {
    runs: number;
    hits: number;
    misses: number;
    unclassified_runs: number;
    runs_with_misses: number;
    runs_with_logs: number;
    runs_without_calls: number;
  };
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
  evidence_conflicts?: unknown;
  evidence_conflict_ids?: unknown;
  log_fixtures?: unknown;
};

export type LogFixtureRunCoverage = {
  hits: number;
  misses: number;
  entries: number;
  diagnostics: LogFixtureReplayDiagnostics | null;
};

function fixtureCoverage(value: unknown): LogFixtureRunCoverage | null {
  if (!value || typeof value !== 'object') return null;
  const raw = value as Record<string, unknown>;
  const number = (candidate: unknown): number | null =>
    typeof candidate === 'number' && Number.isSafeInteger(candidate) && candidate >= 0 ? candidate : null;
  const hits = number(raw.hits);
  const misses = number(raw.misses);
  const entries = number(raw.entries);
  if (hits === null || misses === null || entries === null) return null;
  return { hits, misses, entries, diagnostics: readReplayDiagnostics(raw.diagnostics, hits, misses) };
}

/** A judge flag invites review. It does not establish a human-confirmed error. */
function locatedReview(meta: RowMetadata): 'unassessed' | 'flagged' | 'passed' | null {
  if (meta.run_completed !== true || meta.verdict !== '已定位') return null;
  if (meta.rule_passed !== true || meta.judge_status !== 'ok'
    || typeof meta.success !== 'boolean' || !Array.isArray(meta.unsupported_claims)) return 'unassessed';
  return !meta.success || meta.unsupported_claims.length > 0 ? 'flagged' : 'passed';
}

function conflictResults(meta: RowMetadata) {
  const ids = new Set<string>(Array.isArray(meta.evidence_conflict_ids)
    ? meta.evidence_conflict_ids.filter((id): id is string => typeof id === 'string' && !!id.trim()) : []);
  const results = new Map<string, { conflict_id: string; preserved: boolean; reason: string }>();
  const seen = new Set<string>();
  if (meta.judge_status === 'ok' && Array.isArray(meta.evidence_conflicts)) {
    for (const item of meta.evidence_conflicts) {
      const id = item?.conflict_id;
      if (typeof id !== 'string' || !id.trim() || (Array.isArray(meta.evidence_conflict_ids) && !ids.has(id))) continue;
      if (seen.has(id)) {
        results.delete(id);
        continue;
      }
      seen.add(id);
      if (typeof item.preserved === 'boolean' && typeof item.reason === 'string' && item.reason.trim()) {
        results.set(id, { conflict_id: id, preserved: item.preserved, reason: item.reason.trim() });
      }
    }
  }
  // Older archives without label IDs can show individual reasons but have no measurable coverage.
  return { labeled: ids.size, results: [...results.values()] };
}

function failureCategory(meta: RowMetadata): AttemptFailureCategory {
  const success = meta.run_completed === true && meta.rule_passed === true
    && meta.judge_status === 'ok' && meta.success === true;
  return meta.run_completed !== true ? 'incomplete'
    : meta.rule_passed !== true ? 'rule'
      : meta.judge_status === 'judge_error' ? 'judge_error'
        : !success ? 'judge_fail' : 'success';
}

function emptyFailureCategories(): Record<AttemptFailureCategory, number> {
  return { incomplete: 0, rule: 0, judge_error: 0, judge_fail: 0, success: 0 };
}

/** 每遍明细（「存为 gold.trace」与逐遍复核用）：rows 不是数组 → null（报告缺失/损坏）。 */
export type RunAttempt = {
  case_id: string;
  success: boolean;
  /** 失败归因分类：incomplete=诊断未完成 rule=规则门失败 judge_error=judge 调用失败 judge_fail=judge 判失败 success=成功。 */
  failure_category: AttemptFailureCategory;
  verdict: string | null;
  judge_status: string;
  located_review: ReturnType<typeof locatedReview>;
  /** 规则门失败原因列表（rule 类有值），web 逐遍明细展示用。 */
  rule_failures: string[];
  /** judge 的成功/失败理由（judge_status=ok 时有值）。 */
  judge_reason: string | null;
  /** judge 调用失败的错误详情（judge_status=judge_error 时有值）。 */
  judge_error: string | null;
  /** judge 判出的幻觉断言（claim/why）。 */
  unsupported_claims: Array<{ claim: string; why: string }>;
  evidence_conflicts: Array<{ conflict_id: string; preserved: boolean; reason: string }>;
  log_fixtures: LogFixtureRunCoverage | null;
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
    const category = failureCategory(meta);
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
      failure_category: category,
      verdict: typeof meta.verdict === 'string' && meta.verdict ? meta.verdict : null,
      judge_status: typeof meta.judge_status === 'string' ? meta.judge_status : 'unknown',
      rule_failures: ruleFailures,
      judge_reason: typeof meta.judge_reason === 'string' && meta.judge_reason ? meta.judge_reason : null,
      judge_error: typeof meta.judge_error === 'string' && meta.judge_error ? meta.judge_error : null,
      unsupported_claims: unsupportedClaims,
      evidence_conflicts: conflictResults(meta).results,
      log_fixtures: fixtureCoverage(meta.log_fixtures),
      located_review: locatedReview(meta),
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
  const failureCategories = emptyFailureCategories();
  let locatedTotal = 0;
  let locatedAssessed = 0;
  let locatedFlagged = 0;
  let labeledConflicts = 0;
  let assessedConflicts = 0;
  let preservedConflicts = 0;
  const replayCoverage: RunAggregate['log_fixture_coverage'] = {
    runs: 0, hits: 0, misses: 0, unclassified_runs: 0,
    runs_with_misses: 0, runs_with_logs: 0, runs_without_calls: 0, ...emptyReplayDiagnostics(),
  };
  const badcaseIds = new Set<string>();
  let badcaseRuns = 0;
  let badcaseSuccess = 0;
  const verdictDist: Record<string, number> = {};
  const byCase = new Map<string, {
    runs: number; success: number; hallucination: number;
    verdicts: Record<string, number>; failureCategories: Record<AttemptFailureCategory, number>;
    elapsedSum: number; tokensSum: number; tokenSamples: number;
  }>();

  for (const row of rows) {
    const meta = ((row as { response?: { metadata?: RowMetadata } })?.response?.metadata ?? {}) as RowMetadata;
    const caseId = String((row as { vars?: { case_id?: unknown } })?.vars?.case_id ?? 'unknown');
    const success = meta.run_completed === true && meta.rule_passed === true
      && meta.judge_status === 'ok' && meta.success === true;
    const category = failureCategory(meta);
    const judgeable = meta.judge_status === 'ok';
    const hallucinated = judgeable && Array.isArray(meta.unsupported_claims) && meta.unsupported_claims.length > 0;
    const verdict = typeof meta.verdict === 'string' && meta.verdict ? meta.verdict : null;
    const usage = meta.tokens as { input?: unknown; output?: unknown } | null;
    const tokens = typeof usage?.input === 'number' && typeof usage.output === 'number'
      && Number.isFinite(usage.input + usage.output) ? usage.input + usage.output : null;
    const elapsed = Number(meta.elapsed_ms ?? 0);
    const review = locatedReview(meta);
    const fixture = fixtureCoverage(meta.log_fixtures);
    if (fixture) {
      replayCoverage.runs += 1;
      replayCoverage.hits += fixture.hits;
      replayCoverage.misses += fixture.misses;
      if (fixture.misses) replayCoverage.runs_with_misses++;
      if (!fixture.hits && !fixture.misses) replayCoverage.runs_without_calls++;
      if (fixture.diagnostics) {
        addReplayDiagnostics(replayCoverage, fixture.diagnostics);
        if (fixture.diagnostics.hit_kinds.log_records) replayCoverage.runs_with_logs++;
      } else {
        replayCoverage.unclassified_runs++;
      }
    }
    if (review !== null) locatedTotal += 1;
    if (review === 'passed' || review === 'flagged') locatedAssessed += 1;
    if (review === 'flagged') locatedFlagged += 1;

    const conflicts = conflictResults(meta);
    labeledConflicts += conflicts.labeled;
    if (conflicts.labeled) {
      assessedConflicts += conflicts.results.length;
      preservedConflicts += conflicts.results.filter(item => item.preserved).length;
    }

    if (success) successCount += 1;
    failureCategories[category] += 1;
    if (judgeable) hallucinationDenom += 1;
    if (hallucinated) hallucinationCount += 1;
    if (meta.scope_mismatch === true) scopeMismatch += 1;
    if (verdict) verdictDist[verdict] = (verdictDist[verdict] ?? 0) + 1;

    const isBadcase = /^badcase-(?:[0-9]{8}-[A-Za-z0-9._-]+|turn-[a-f0-9]{24})$/.test(caseId);
    if (isBadcase) {
      badcaseIds.add(caseId);
      badcaseRuns += 1;
      if (success) badcaseSuccess += 1;
    }
    const bucket = byCase.get(caseId) ?? { runs: 0, success: 0, hallucination: 0, verdicts: {}, failureCategories: emptyFailureCategories(), elapsedSum: 0, tokensSum: 0, tokenSamples: 0 };
    bucket.runs += 1;
    if (success) bucket.success += 1;
    bucket.failureCategories[category] += 1;
    if (hallucinated) bucket.hallucination += 1;
    if (verdict) bucket.verdicts[verdict] = (bucket.verdicts[verdict] ?? 0) + 1;
    bucket.elapsedSum += elapsed;
    if (tokens != null) {
      bucket.tokensSum += tokens;
      bucket.tokenSamples += 1;
    }
    byCase.set(caseId, bucket);
  }

  const cases: CaseAggregate[] = [...byCase.entries()].map(([case_id, bucket]) => ({
    case_id,
    runs: bucket.runs,
    success: bucket.success,
    hallucination: bucket.hallucination,
    verdicts: bucket.verdicts,
    avg_elapsed_ms: Math.round(bucket.elapsedSum / bucket.runs),
    avg_tokens: bucket.tokenSamples ? Math.round(bucket.tokensSum / bucket.tokenSamples) : null,
    token_samples: bucket.tokenSamples,
    failure_categories: bucket.failureCategories,
  }));

  return {
    total_cases: byCase.size,
    total_runs: rows.length,
    success_rate: successCount / rows.length,
    hallucination_rate: hallucinationDenom > 0 ? hallucinationCount / hallucinationDenom : null,
    judged_runs: hallucinationDenom,
    verdict_dist: verdictDist,
    scope_mismatch: scopeMismatch,
    failure_categories: failureCategories,
    located_review: {
      total: locatedTotal,
      assessed: locatedAssessed,
      flagged: locatedFlagged,
      rate: locatedAssessed ? locatedFlagged / locatedAssessed : null,
    },
    evidence_conflict_retention: {
      labeled: labeledConflicts,
      assessed: assessedConflicts,
      preserved: preservedConflicts,
      rate: assessedConflicts > 0 ? preservedConflicts / assessedConflicts : null,
    },
    log_fixture_coverage: replayCoverage,
    badcase_regression: {
      cases: badcaseIds.size,
      runs: badcaseRuns,
      success: badcaseSuccess,
      success_rate: badcaseRuns ? badcaseSuccess / badcaseRuns : null,
    },
    cases,
  };
}
