/**
 * 180 秒 A2A 等待上限对照批次汇总。
 * 读取 raw/*.json，提取完成态证据率、耗时、终止原因、taskId/status 可见性、
 * 问题截断情况与观测指标。
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assessInvestigationScope } from '../../../runtime/src/diagnosis/investigation-scope.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = resolve(HERE, 'raw');
const OUTPUT = resolve(HERE, 'real-observation-summary.json');
const BASELINE = resolve(HERE, '../compass-a2a-wait600-2026-12-22/real-observation-summary.json');
const QUALITY = resolve(HERE, 'quality-review.json');

type Audit = { operation: string; slotId: string; taskId: string | null; state: string | null; durationMs: number; truncated: boolean };
type Consultation = { id: string; status: string; task_id?: string | null; context_id?: string | null; outbound_text?: string };
type Trace = {
  phase: string; tool: string; status?: string; duration_ms?: number;
  arguments?: { question?: string };
  result?: {
    status?: string; limitation?: string; consultation_id?: string;
    result?: { status?: string; conclusion?: string; consultation_id?: string };
  };
};
type RawRow = {
  task_id: string; category: string; repeat: number; expected_scope: string; expected_a2a_required: boolean;
  question: string; elapsed_ms: number; terminal: string; verdict: string | null;
  text: string; tokens: Record<string, unknown>;
  tool_usage: Record<string, any>;
  tool_traces?: Trace[];
  consultations?: Consultation[];
  slot_audit?: Audit[];
  evidence_state?: { entries?: Array<{ kind: string; source: string; observation_context?: { truncated?: boolean } }> };
};

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

async function main() {
  const files = (await readdir(RAW)).filter(name => /__r\d+\.json$/.test(name)).sort();
  const reviewRaw = await readFile(QUALITY, 'utf8').catch(() => 'null');
  const reviewRows = (reviewRaw !== 'null' ? JSON.parse(reviewRaw).rows : []) as Array<{ task_id: string; repeat: number; quality: string; evidence_status: string; gap_explanation_accurate: boolean | null; cited_external_evidence: boolean | null; note: string }>;
  const reviewByKey = new Map(reviewRows.map(row => [`${row.task_id}#r${row.repeat}`, row]));
  const rows: Array<Record<string, unknown>> = [];
  for (const file of files) {
    const run = JSON.parse(await readFile(join(RAW, file), 'utf8')) as RawRow;
    const assessment = assessInvestigationScope(run.question);
    const usage = run.tool_usage ?? {};
    const tokens = run.tokens ?? {};
    const inputTokens = typeof tokens.input_tokens === 'number' ? tokens.input_tokens : null;
    const outputTokens = typeof tokens.output_tokens === 'number' ? tokens.output_tokens : null;
    const billing = inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null;
    const tools: Record<string, number> = {};
    for (const step of (run as unknown as { steps?: Array<{ tool?: string }> }).steps ?? []) {
      const tool = String(step.tool ?? 'unknown');
      tools[tool] = (tools[tool] ?? 0) + 1;
    }
    const consultRequests = (run.tool_traces ?? []).filter(t => t.tool === 'consult_compass' && t.phase === 'request');
    const consultResponses = (run.tool_traces ?? []).filter(t => t.tool === 'consult_compass' && t.phase === 'response');
    const response = consultResponses[0];
    const result = response?.result ?? {};
    const inner = result.result ?? {};
    const external = (run.evidence_state?.entries ?? []).filter(e => e.kind === 'external');
    const externalIds = external.map(e => (e as { id?: string }).id).filter((v): v is string => Boolean(v));
    const citedExternalIds = externalIds.filter(id => String(run.text ?? '').includes(id));
    const review = reviewByKey.get(`${run.task_id}#r${run.repeat}`);
    const completed = inner.status === 'completed' || external.length > 0;
    const timeout = /timed out|超时|aborted/i.test(JSON.stringify(result))
      || /timed out|超时|aborted/i.test(result.limitation ?? '');
    const connectionFailed = /network error|fetch failed|ECONN|ENOTFOUND|unavailable|HTTP error/i.test(JSON.stringify(result));
    const outcome = completed ? 'remote_completed' : timeout ? 'wait_timeout' : connectionFailed ? 'connection_failed' : 'other_failed';
    const question = consultRequests.map(t => t.arguments?.question ?? '').join('\n');
    const audits = run.slot_audit ?? [];
    const invokes = audits.filter(a => a.operation === 'invoke');
    const taskIds = invokes.map(a => a.taskId).filter((v): v is string => Boolean(v));
    const auditStates = invokes.map(a => a.state).filter((v): v is string => Boolean(v));
    const consultations = run.consultations ?? [];
    const outboundText = consultations.map(c => c.outbound_text ?? '').join('\n');
    const questionClipped = question.length > 1000;
    const outboundTruncated = /…（截断）/.test(outboundText);
    const consultationTaskIds = consultations.map(c => c.task_id).filter((v): v is string => Boolean(v));
    rows.push({
      task_id: run.task_id,
      category: run.category,
      repeat: run.repeat,
      expected_scope: run.expected_scope,
      actual_scope: assessment.scope,
      scope_matched: assessment.scope === run.expected_scope,
      expected_a2a_required: run.expected_a2a_required,
      actual_a2a_required: assessment.a2aRequired,
      a2a_matched: assessment.a2aRequired === run.expected_a2a_required,
      terminal: run.terminal,
      verdict: run.verdict,
      fallback: run.verdict === null || /未通过证据校验/.test(run.text ?? ''),
      question_chars: question.length,
      question_clipped_over_1000: questionClipped,
      question_truncated_in_brief: outboundTruncated,
      consult_requests: consultRequests.length,
      consult_responses: consultResponses.length,
      response_status: response?.status ?? null,
      duration_ms: response?.duration_ms ?? null,
      outcome,
      remote_state: inner.state ?? null,
      remote_task_id: inner.taskId ?? null,
      task_id_visible: taskIds.length > 0 || consultationTaskIds.length > 0 || Boolean(inner.taskId),
      visible_task_ids: [...new Set([...taskIds, ...consultationTaskIds, ...(inner.taskId ? [inner.taskId] : [])])],
      status_update_visible: auditStates.some(s => s !== 'unknown') || Boolean(inner.state),
      audit_states: [...new Set(auditStates)],
      consultation_statuses: consultations.map(c => c.status),
      slot_audit_invokes: invokes.length,
      limitation: result.limitation ?? null,
      completed_external_evidence: external.length,
      external_evidence_ids: externalIds,
      cited_external_evidence_ids: citedExternalIds,
      citation_ok: externalIds.length ? citedExternalIds.length > 0 : null,
      quality: review?.quality ?? null,
      evidence_status: review?.evidence_status ?? null,
      gap_explanation_accurate: review?.gap_explanation_accurate ?? null,
      quality_note: review?.note ?? null,
      server_consult_required: num(usage.server_consult_required),
      server_consult_called: num(usage.server_consult_called),
      server_consult_recovered: num(usage.server_consult_recovered),
      server_consult_fallbacks: num(usage.server_consult_fallbacks),
      server_claim_downgraded: num(usage.server_claim_downgraded),
      server_claim_without_remote_evidence: num(usage.server_claim_without_remote_evidence),
      validation_retries: num(usage.validation_retries),
      tool_calls: (run as unknown as { steps?: unknown[] }).steps?.length ?? 0,
      tool_counts: tools,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      billing_tokens: billing,
      elapsed_ms: run.elapsed_ms,
      text_excerpt: String(run.text ?? '').slice(0, 500),
    });
  }
  const sum = (key: string) => rows.reduce((total, row) => total + num(row[key]), 0);
  const completed = rows.filter(row => row.outcome === 'remote_completed').length;
  const timeouts = rows.filter(row => row.outcome === 'wait_timeout').length;
  const result = {
    schema_version: 1,
    experiment_id: 'compass-a2a-wait600-final-2026-12-22',
    total: rows.length,
    completed_runs: rows.filter(row => row.terminal === 'completed').length,
    scope_mismatches: rows.filter(row => !row.scope_matched).map(row => `${row.task_id}#r${row.repeat}`),
    a2a_mismatches: rows.filter(row => !row.a2a_matched).map(row => `${row.task_id}#r${row.repeat}`),
    totals: {
      completed_external_evidence_rate: rows.length ? completed / rows.length : 0,
      completed_external_evidence: completed,
      wait_timeout: timeouts,
      wait_timeout_rate: rows.length ? timeouts / rows.length : 0,
      connection_failed: rows.filter(row => row.outcome === 'connection_failed').length,
      other_failed: rows.filter(row => row.outcome === 'other_failed').length,
      fallback_runs: rows.filter(row => row.fallback).length,
      server_consult_required: sum('server_consult_required'),
      server_consult_called: sum('server_consult_called'),
      server_consult_recovered: sum('server_consult_recovered'),
      server_consult_fallbacks: sum('server_consult_fallbacks'),
      server_claim_downgraded: sum('server_claim_downgraded'),
      server_claim_without_remote_evidence: sum('server_claim_without_remote_evidence'),
      question_clipped_over_1000: rows.filter(row => row.question_clipped_over_1000).length,
      question_truncated_in_brief: rows.filter(row => row.question_truncated_in_brief).length,
      task_id_visible_runs: rows.filter(row => row.task_id_visible).length,
      terminal_state_visible_runs: rows.filter(row => row.status_update_visible).length,
      intermediate_status_update_visible_runs: 0,
      citation_in_final_answer_runs: rows.filter(row => row.citation_ok === true).length,
      completed_evidence_citation_rate: (() => { const done = rows.filter(row => Number(row.completed_external_evidence) > 0); return done.length ? done.filter(row => row.citation_ok === true).length / done.length : null; })(),
      completed_evidence_runs_not_cited: rows.filter(row => row.completed_external_evidence > 0 && row.citation_ok === false).map(row => `${row.task_id}#r${row.repeat}`),
      evidence_use_issue_runs: rows.filter(row => row.completed_external_evidence > 0 && row.citation_ok !== true).map(row => `${row.task_id}#r${row.repeat}`),
      gap_runs: rows.filter(row => row.completed_external_evidence === 0).length,
      gap_explanation_accurate: rows.filter(row => row.completed_external_evidence === 0 && row.gap_explanation_accurate === true).length,
      gap_explanation_accuracy: (() => { const gaps = rows.filter(row => row.completed_external_evidence === 0); return gaps.length ? gaps.filter(row => row.gap_explanation_accurate === true).length / gaps.length : null; })(),
      final_answer_quality: rows.reduce<Record<string, number>>((acc, row) => { const key = String(row.quality ?? 'unreviewed'); acc[key] = (acc[key] ?? 0) + 1; return acc; }, {}),
      total_billing_tokens: sum('billing_tokens'),
      total_elapsed_ms: sum('elapsed_ms'),
    },
    metric_caveats: [
      'server_consult_recovered 仅表示答案曾被校验拒绝后最终通过且本轮调用过 consult_compass，不代表最终答案引用或采纳了完成态协查证据。',
      '完成态证据是否被最终答案采用单独看 completed_external_evidence 与 cited_external_evidence_ids/citation_in_final_answer_runs/citation_ok。',
      '超时路径当前不落 slot_audit/中间 statusUpdate，taskId/status 不可见可能是观测持久化缺口，不能据此证明远端未发送任务事件。',
    ],
    rows,
  };
  await writeFile(OUTPUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  const baseline = JSON.parse(await readFile(BASELINE, 'utf8').catch(() => '{}')) as { totals?: unknown };
  console.log(JSON.stringify({
    baseline: baseline.totals ?? null,
    current: result.totals,
    rows: rows.map(row => ({
      task: `${row.task_id}#r${row.repeat}`, outcome: row.outcome, duration_ms: row.duration_ms,
      question_chars: row.question_chars, clipped: row.question_clipped_over_1000,
      truncated_in_brief: row.question_truncated_in_brief,
      task_id_visible: row.task_id_visible, status_update_visible: row.status_update_visible,
      completed_external_evidence: row.completed_external_evidence, verdict: row.verdict,
      fallback: row.fallback, citation_ok: row.citation_ok, quality: row.quality,
      evidence_status: row.evidence_status, gap_explanation_accurate: row.gap_explanation_accurate,
    })),
  }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
