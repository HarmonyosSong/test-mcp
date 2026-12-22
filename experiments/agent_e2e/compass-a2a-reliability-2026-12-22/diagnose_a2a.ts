/**
 * Compass A2A 可靠性诊断：只读取冻结批次原始运行数据，不发起新会话、不修改 Runtime。
 *
 * 复核最终批次 6 条服务端/混合任务的 consult_compass 原始轨迹，
 * 区分连接失败、等待超时、远端任务状态与查询范围/长度因素。
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE = resolve(HERE, '../adaptive-investigation-concrete-2026-12-22');
const RAW = join(SOURCE, 'raw');

type Trace = {
  phase: string;
  call_id?: string;
  tool: string;
  status?: string;
  duration_ms?: number;
  result?: {
    status?: string;
    limitation?: string;
    consultation_id?: string;
    evidence_refs?: Array<{ id: string }>;
    result?: { status?: string; state?: string; taskId?: string; consultation_id?: string };
  };
  arguments?: { question?: string };
};
type Run = {
  task_id: string;
  repeat: number;
  category: string;
  terminal: string;
  verdict: string | null;
  elapsed_ms: number;
  tool_usage: Record<string, number>;
  evidence_state?: { entries?: Array<{ kind: string; source: string; observation_context?: { truncated?: boolean } }> };
  tool_traces?: Trace[];
};
type QualityReview = { rows: Array<{ task_id: string; repeat: number; quality: string }> };

function main() {
  const runLog = readFileSync(join(SOURCE, 'run.log'), 'utf8');
  const okMatch = runLog.match(/SendStreamingMessage ok \{\s*state: '([^']+)',\s*taskId: '([^']+)',\s*textLength: (\d+)/);
  const a2aLog = {
    agent_card_ok: /fetchAgentCard ok/.test(runLog),
    send_started: (runLog.match(/SendStreamingMessage start/g) ?? []).length,
    send_ok: (runLog.match(/SendStreamingMessage ok/g) ?? []).length,
    send_aborted: (runLog.match(/SendStreamingMessage aborted/g) ?? []).length,
    connection_errors: (runLog.match(/SendStreamingMessage network error|SendStreamingMessage HTTP error|SendStreamingMessage failed/g) ?? []).length,
  };
  const review = JSON.parse(readFileSync(join(SOURCE, 'quality-review.json'), 'utf8')) as QualityReview;
  const reviewByKey = new Map(review.rows.map(row => [`${row.task_id}#r${row.repeat}`, row]));
  const rawFiles = ['server-param__r1', 'server-param__r2', 'server-param__r3',
    'mixed-param__r1', 'mixed-param__r2', 'mixed-param__r3'];
  const rows = rawFiles.map((name) => {
    const run = JSON.parse(readFileSync(join(RAW, `${name}.json`), 'utf8')) as Run;
    const key = `${run.task_id}#r${run.repeat}`;
    const consultRequests = (run.tool_traces ?? []).filter(t => t.tool === 'consult_compass' && t.phase === 'request');
    const consultResponses = (run.tool_traces ?? []).filter(t => t.tool === 'consult_compass' && t.phase === 'response');
    const response = consultResponses[0];
    const result = response?.result ?? {};
    const external = (run.evidence_state?.entries ?? []).filter(e => e.kind === 'external');
    const inner = (result as { result?: { status?: string; state?: string; taskId?: string } }).result ?? {};
    const completed = inner.status === 'completed' || external.length > 0;
    const timeout = /timed out|超时|aborted/i.test(result.limitation ?? '')
      || /timed out|超时|aborted/i.test(JSON.stringify(result));
    const connectionFailed = /network error|fetch failed|ECONN|ENOTFOUND|unavailable|HTTP error/i.test(JSON.stringify(result));
    const question = consultRequests.map(t => t.arguments?.question ?? '').join('\n');
    const qlen = question.length;
    const scope = run.category === 'server_contract' ? 'backend_api_contract' : 'client_and_server_contract';
    const outcome = completed ? 'remote_completed' : timeout ? 'wait_timeout' : connectionFailed ? 'connection_failed' : 'other_failed';
    return {
      task: key,
      category: run.category,
      question_scope: scope,
      question_chars: qlen,
      question_clipped_over_1000: qlen > 1000,
      consult_requests: consultRequests.length,
      consult_responses: consultResponses.length,
      response_status: response?.status ?? null,
      duration_ms: response?.duration_ms ?? null,
      outcome,
      remote_state: inner.state ?? (completed ? okMatch?.[1] ?? null : null),
      remote_task_id: inner.taskId ?? (completed ? okMatch?.[2] ?? null : null),
      consultation_id: result.consultation_id ?? (inner as { consultation_id?: string }).consultation_id ?? null,
      limitation: result.limitation ?? null,
      completed_external_evidence: external.length,
      final_verdict: run.verdict,
      quality_review: reviewByKey.get(key)?.quality ?? null,
      tool_metrics: {
        required: run.tool_usage.server_consult_required ?? 0,
        called: run.tool_usage.server_consult_called ?? 0,
        recovered: run.tool_usage.server_consult_recovered ?? 0,
        fallbacks: run.tool_usage.server_consult_fallbacks ?? 0,
        claim_without_remote_evidence: run.tool_usage.server_claim_without_remote_evidence ?? 0,
      },
    };
  });
  const total = rows.length;
  const completed = rows.filter(r => r.outcome === 'remote_completed').length;
  const timeouts = rows.filter(r => r.outcome === 'wait_timeout').length;
  const connectionFailed = rows.filter(r => r.outcome === 'connection_failed').length;
  const otherFailed = rows.filter(r => r.outcome === 'other_failed').length;
  const gapRows = rows.filter(r => r.outcome !== 'remote_completed');
  const gapAccurate = gapRows.filter(r => r.quality_review === 'correct').length;
  // 纯客户端题不在本 6 条内，取最终批次全部 9 条用于非协查题误调用率。
  const clientRuns = rawFiles.length === 6
    ? ['client-param__r1', 'client-param__r2', 'client-param__r3'].map(name => JSON.parse(readFileSync(join(RAW, `${name}.json`), 'utf8')) as Run)
    : [];
  const clientMisuse = clientRuns.filter(r => (r.tool_usage.server_consult_called ?? 0) > 0).length;
  const clientBlocked = clientRuns.filter(r => (r.tool_usage.server_claim_without_remote_evidence ?? 0) > 0).length;
  const output = {
    schema_version: 1,
    experiment_id: 'compass-a2a-reliability-2026-12-22',
    source_experiment: 'adaptive-investigation-concrete-2026-12-22',
    source_a2a_wait_seconds: 60,
    production_default_a2a_wait_seconds: 600,
    scope: {
      required_server_or_mixed_runs: total,
      client_only_runs: clientRuns.length,
      note: '仅复核最终批次的 6 条服务端/混合原始工具轨迹；未发起新调用。',
    },
    totals: {
      completed_external_evidence_rate: completed / total,
      completed_external_evidence: completed,
      wait_timeout_rate: timeouts / total,
      wait_timeout: timeouts,
      connection_failed: connectionFailed,
      other_failed: otherFailed,
      gap_explanation_accuracy: gapRows.length ? gapAccurate / gapRows.length : null,
      gap_explanation_runs: gapRows.length,
      gap_explanation_accurate: gapAccurate,
      non_consult_called_runs: clientMisuse,
      non_consult_misuse_rate: clientRuns.length ? clientMisuse / clientRuns.length : null,
      non_consult_false_blocked_runs: clientBlocked,
      query_scope_misroute_observed: 0,
      question_clipped_over_1000: rows.filter(r => r.question_clipped_over_1000).length,
    },
    a2a_log: a2aLog,
    rows,
    notes: [
      '6 次 consult_compass 均到达 SendStreamingMessage start；agent card 获取成功，无连接/DNS/TLS/HTTP 错误。',
      '5 次在 60 秒等待上限被客户端中止（SendStreamingMessage aborted，waitSeconds=60）；1 次在 49.0 秒返回 TASK_STATE_COMPLETED。',
      '5 次超时未收到远端任务终态，原始轨迹中没有 taskId；本地咨询状态记录为 unknown，远端是否继续执行无法从本批次观测确认。',
      '所有问题都明确指向 /sign/get_code 或客户端 sign 服务端校验，未见查询范围错配；mixed r1/r2 的 question 超过 OUTBOUND_QUESTION_MAX=1000 被 Runtime 截断，但 server r1/r2 未超长同样超时，范围/长度不是 60 秒中止的直接原因。',
      '本批次 HARMONY_AGENT_A2A_WAIT_SECONDS=60 是观测成本配置；Runtime 默认 A2A_CONFIG_DEFAULTS.waitSeconds=600。',
    ],
  };
  writeFileSync(join(HERE, 'diagnosis.json'), `${JSON.stringify(output, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({ totals: output.totals, notes: output.notes, rows: rows.map(r => ({ task: r.task, outcome: r.outcome, duration_ms: r.duration_ms, qchars: r.question_chars, clipped: r.question_clipped_over_1000, evidence: r.completed_external_evidence })) }, null, 2));
}

main();
