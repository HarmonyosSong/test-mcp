/**
 * 具体接口场景观测汇总：范围、service consult 指标、Token/耗时与质量线索。
 */
import { readFile, readdir, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { assessInvestigationScope } from '../../../runtime/src/diagnosis/investigation-scope.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const RAW = resolve(HERE, 'raw');
const OUTPUT = resolve(HERE, 'real-observation-summary.json');

type RawRow = {
  task_id: string; category: string; repeat: number; expected_scope: string; expected_a2a_required: boolean;
  question: string; elapsed_ms: number; terminal: string; verdict: string | null;
  text: string; tokens: Record<string, unknown>;
  tool_usage: Record<string, number | string | null>;
  events: Array<Record<string, unknown>>; steps: Array<Record<string, unknown>>;
};

function number(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

async function main() {
  const files = (await readdir(RAW)).filter(name => name.endsWith('__r') || /__r\d+\.json$/.test(name)).sort();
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
    for (const step of run.steps ?? []) {
      const tool = String(step.tool ?? 'unknown');
      tools[tool] = (tools[tool] ?? 0) + 1;
    }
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
      server_consult_required: number(usage.server_consult_required),
      server_consult_called: number(usage.server_consult_called),
      server_consult_recovered: number(usage.server_consult_recovered),
      server_consult_fallbacks: number(usage.server_consult_fallbacks),
      server_claim_downgraded: number(usage.server_claim_downgraded),
      server_claim_without_remote_evidence: number(usage.server_claim_without_remote_evidence),
      validation_retries: number(usage.validation_retries),
      source_read_validation_triggers: number(usage.source_read_validation_triggers),
      tool_calls: run.steps?.length ?? 0,
      tool_counts: tools,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      billing_tokens: billing,
      elapsed_ms: run.elapsed_ms,
      text_excerpt: String(run.text ?? '').slice(0, 500),
    });
  }
  const sum = (key: string) => rows.reduce((total, row) => total + number(row[key]), 0);
  const byCategory: Record<string, unknown> = {};
  for (const category of [...new Set(rows.map(row => String(row.category)))]) {
    const subset = rows.filter(row => row.category === category);
    const s = (key: string) => subset.reduce((total, row) => total + number(row[key]), 0);
    byCategory[category] = {
      runs: subset.length,
      completed: subset.filter(row => row.terminal === 'completed').length,
      scope_matched: subset.filter(row => row.scope_matched).length,
      a2a_matched: subset.filter(row => row.a2a_matched).length,
      server_consult_required: s('server_consult_required'),
      server_consult_called: s('server_consult_called'),
      server_consult_recovered: s('server_consult_recovered'),
      server_consult_fallbacks: s('server_consult_fallbacks'),
      server_claim_downgraded: s('server_claim_downgraded'),
      server_claim_without_remote_evidence: s('server_claim_without_remote_evidence'),
      fallback_runs: subset.filter(row => row.fallback).length,
      total_billing_tokens: s('billing_tokens'),
      total_elapsed_ms: s('elapsed_ms'),
    };
  }
  const nonRequired = rows.filter(row => row.expected_a2a_required === false);
  const result = {
    schema_version: 1,
    experiment_id: 'adaptive-investigation-concrete-2026-12-22',
    total: rows.length,
    completed: rows.filter(row => row.terminal === 'completed').length,
    scope_mismatches: rows.filter(row => !row.scope_matched).map(row => `${row.task_id}#r${row.repeat}`),
    a2a_mismatches: rows.filter(row => !row.a2a_matched).map(row => `${row.task_id}#r${row.repeat}`),
    totals: {
      server_consult_required: sum('server_consult_required'),
      server_consult_called: sum('server_consult_called'),
      server_consult_recovered: sum('server_consult_recovered'),
      server_consult_fallbacks: sum('server_consult_fallbacks'),
      server_claim_downgraded: sum('server_claim_downgraded'),
      server_claim_without_remote_evidence: sum('server_claim_without_remote_evidence'),
      fallback_runs: rows.filter(row => row.fallback).length,
      non_a2a_cases_called: nonRequired.filter(row => row.server_consult_called > 0).map(row => `${row.task_id}#r${row.repeat}`),
      non_a2a_cases_claim_blocked: nonRequired.filter(row => row.server_claim_without_remote_evidence > 0).map(row => `${row.task_id}#r${row.repeat}`),
      total_billing_tokens: sum('billing_tokens'),
      total_elapsed_ms: sum('elapsed_ms'),
    },
    by_category: byCategory,
    rows,
  };
  await writeFile(OUTPUT, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(JSON.stringify({
    total: result.total, completed: result.completed,
    scope_mismatches: result.scope_mismatches, a2a_mismatches: result.a2a_mismatches,
    totals: result.totals, by_category: byCategory,
  }, null, 2));
}

main().catch(error => { console.error(error); process.exitCode = 1; });
