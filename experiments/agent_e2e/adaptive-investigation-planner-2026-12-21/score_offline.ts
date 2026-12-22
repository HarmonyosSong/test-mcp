/**
 * 自适应调查规划离线评分：24 题路由矩阵 + 服务端契约边界 + 既有 60 份答案回放。
 * 不调用模型，不覆盖旧实验或原始数据。
 */
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { validateFinalAnswer } from '../../../runtime/src/diagnosis/final-answer-validator.js';
import { assessInvestigationScope } from '../../../runtime/src/diagnosis/investigation-scope.js';
import { ObservationRegistry } from '../../../runtime/src/diagnosis/observations.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const MATRIX = resolve(HERE, 'ROUTING-MATRIX.json');
const EXPANDED = resolve(HERE, '../trace-entry-card-expanded-2026-12-21/raw');
const OUTPUT = resolve(HERE, 'offline-results.json');
const TASKS = ['arkts-portrait-chain', 'java-localcache-write', 'swift-setmode-callers'];
const ARMS = ['control', 'hint'];
const EXPECTED_REJECTIONS = [
  'control/swift-setmode-callers/r6',
  'control/swift-setmode-callers/r8',
  'hint/java-localcache-write/r3',
  'hint/java-localcache-write/r10',
];
const PLATFORM: Record<string, string> = { arkts: 'harmony', java: 'android', swift: 'ios' };
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');

type MatrixCase = {
  id: string; question: string; scope: string; required_evidence: string[]; a2a_required: boolean;
};
type RawRun = {
  arm: string; task_id: string; repeat: number; language: string; original_prompt: string;
  text: string; evidence_state: unknown;
  source_bindings?: { source_repositories?: Array<{ repository_id: string; resolved_commit: string }> };
};

function readId(registry: ObservationRegistry, path = 'src/ClientRequest.ts'): string {
  const captured = registry.capture('read_project_file', { relative_path: path }, {
    path, start_line: 1, end_line: 1, content: '1: return true;',
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

function consultId(registry: ObservationRegistry): string {
  const captured = registry.capture('consult_compass', { question: '核查服务端契约' }, {
    status: 'completed', conclusion: '服务端要求 userId、token，token 必须非空。',
    consultation_id: 'offline-contract', truncated: false,
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

function verdictFor(item: MatrixCase): 'blocked' | 'accepted' | 'unchanged' {
  const registry = new ObservationRegistry();
  if (item.a2a_required) {
    const remote = consultId(registry);
    const source = readId(registry);
    const claim = item.scope === 'mixed'
      ? `判定：信息查询\n客户端发送 token（${source}）；后端接受 token 并校验必填。`
      : '判定：信息查询\n后端需要 userId 和 token 两个参数。';
    const without = validateFinalAnswer(claim, registry, { question: item.question });
    const withRemote = validateFinalAnswer(
      item.scope === 'mixed'
        ? `判定：信息查询\n客户端发送 token（${source}）；后端接受 token 并校验必填，见 ${remote}。`
        : `判定：信息查询\n后端需要 userId 和 token 两个参数，见 ${remote}。`,
      registry, { question: item.question },
    );
    if (without.ok || (!without.ok && without.code !== 'server_claim_without_remote_evidence')) return 'unchanged';
    if (!withRemote.ok) return 'unchanged';
    return 'blocked';
  }
  if (item.scope === 'client_source') {
    const source = readId(registry);
    const answer = `判定：信息查询\n客户端在源码中组装并发送参数，见 ${source}。`;
    return validateFinalAnswer(answer, registry, { question: item.question }).ok ? 'accepted' : 'unchanged';
  }
  const answer = item.scope === 'ordinary'
    ? '判定：信息查询\n查询结果如下。'
    : '判定：证据不足\n现有信息不足以确认本次结果，需要补充现场日志或服务端记录。';
  return validateFinalAnswer(answer, registry, { question: item.question }).ok ? 'accepted' : 'unchanged';
}

async function main() {
  const matrixRaw = await readFile(MATRIX, 'utf8');
  const matrix = JSON.parse(matrixRaw) as { cases: MatrixCase[] };
  const rows: Array<Record<string, unknown>> = [];
  for (const item of matrix.cases) {
    const assessment = assessInvestigationScope(item.question);
    const scopeMatched = assessment.scope === item.scope;
    const needsMatched = JSON.stringify([...assessment.needs.map(need => need.source)].sort())
      === JSON.stringify([...item.required_evidence].sort());
    const a2aMatched = assessment.a2aRequired === item.a2a_required;
    const boundary = verdictFor(item);
    rows.push({
      id: item.id,
      question: item.question,
      expected_scope: item.scope,
      actual_scope: assessment.scope,
      expected_evidence: item.required_evidence,
      actual_evidence: assessment.needs.map(need => need.source),
      expected_a2a_required: item.a2a_required,
      actual_a2a_required: assessment.a2aRequired,
      confidence: assessment.confidence,
      scope_matched: scopeMatched,
      needs_matched: needsMatched,
      a2a_matched: a2aMatched,
      boundary_result: boundary,
    });
  }
  const scopeMismatches = rows.filter(row => !row.scope_matched || !row.needs_matched || !row.a2a_matched).map(row => row.id);
  const a2aRequired = rows.filter(row => row.expected_a2a_required === true);
  const nonA2a = rows.filter(row => row.expected_a2a_required === false);
  const matrixMetrics = {
    total: rows.length,
    scope_needs_a2a_matched: rows.length - scopeMismatches.length,
    mismatches: scopeMismatches,
    a2a_required_cases: a2aRequired.length,
    missing_consult_detected: a2aRequired.filter(row => row.boundary_result === 'blocked').length,
    non_a2a_cases: nonA2a.length,
    non_a2a_passed_without_consult: nonA2a.filter(row => row.boundary_result === 'accepted').length,
    unnecessary_consult_required: nonA2a.filter(row => row.actual_a2a_required === true).length,
  };

  const replayRows: Array<Record<string, unknown>> = [];
  for (const arm of ARMS) {
    for (const task of TASKS) {
      for (let repeat = 1; repeat <= 10; repeat += 1) {
        const run = JSON.parse(await readFile(join(EXPANDED, arm, `${task}__r${repeat}.json`), 'utf8')) as RawRun;
        const registry = ObservationRegistry.restore(run.evidence_state);
        const repositories = (run.source_bindings?.source_repositories ?? []).map(repo => ({
          repository_id: repo.repository_id, resolved_commit: repo.resolved_commit,
        }));
        const check = validateFinalAnswer(run.text, registry, {
          question: run.original_prompt,
          scope: { platform: PLATFORM[run.language], source_repositories: repositories },
        });
        const key = `${arm}/${task}/r${repeat}`;
        replayRows.push({
          key,
          expected_evidence_failure: EXPECTED_REJECTIONS.includes(key),
          validator_ok: check.ok,
          code: check.ok ? null : check.code ?? null,
          feedback: check.ok ? null : check.feedback,
          matched: (EXPECTED_REJECTIONS.includes(key)) === !check.ok,
        });
      }
    }
  }
  const actualRejections = replayRows.filter(row => row.validator_ok === false).map(row => row.key);
  const replayMatched = replayRows.every(row => row.matched === true);
  const result = {
    schema_version: 1,
    experiment_id: 'adaptive-investigation-planner-2026-12-21',
    matrix_sha256: sha(matrixRaw),
    matrix: matrixMetrics,
    existing_60_replay: {
      source_experiment: 'trace-entry-card-expanded-2026-12-21',
      total: replayRows.length,
      expected_rejections: EXPECTED_REJECTIONS,
      actual_rejections: actualRejections,
      accepted: replayRows.filter(row => row.validator_ok === true).length,
      matched_expectation: replayMatched,
    },
    rows,
    replay_rows: replayRows,
  };
  await writeFile(OUTPUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    matrix: matrixMetrics,
    existing_60_replay: result.existing_60_replay,
  }));
  if (scopeMismatches.length || !replayMatched
      || matrixMetrics.missing_consult_detected !== matrixMetrics.a2a_required_cases
      || matrixMetrics.non_a2a_passed_without_consult !== matrixMetrics.non_a2a_cases) process.exitCode = 1;
}

main().catch(error => { console.error(error); process.exitCode = 1; });
