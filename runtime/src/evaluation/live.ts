import { fixtureRecorder, needsReview, reviewConclusion, reviewer, reviewVersion } from './evidence-review.js';
import { activeTopic } from '../diagnosis/active-topic.js';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, relative, resolve } from 'node:path';
import { tmpdir } from 'node:os';

import { loadRuntimeConfig } from '../config.js';
import { createRuntimeApp } from '../app.js';
import { createRoundCapabilitySession } from '../capabilities/session.js';
import { createLazySourceToolset, LazySourceHolder, type ClientPlatform } from '../capabilities/lazy-source.js';
import { codeIndexConfigured } from '../capabilities/mcp.js';
import { ChatMessageSchema, CompareSourceBindingSchema, type ChatMessage } from '../domain/schemas.js';
import { redactRecord } from '../security/redaction.js';
import { investigationFor, activeObservationsIn, type Progress } from '../diagnosis/investigation.js';
import type { DiagnosisRunInput } from '../diagnosis/agent.js';

export interface LiveCase {
  id: string;
  prompts: string[];
  expected: Array<{
    location?: string;
    required_sources?: string[];
    required_log_lines?: string[];
    required_platforms?: ClientPlatform[];
    required_platform_sources?: Partial<Record<ClientPlatform, string[]>>;
    required_platform_lines?: Array<{platform:ClientPlatform; path:string; line:number}>;
    verdict?: string | string[];
    clarification_terms?: string[];
    required_terms?: string[];
    forbidden_terms?: string[];
  }>;
  files?: Record<string, string>;
  platform_files?: Partial<Record<ClientPlatform, Record<string, string>>>;
}

export interface LiveDatasetCase extends LiveCase {
  id: string;
}

const QUALITY_FIELDS = ['forbidden_terms_pass', 'platform_coverage_pass', 'platform_source_coverage_pass', 'platform_line_coverage_pass', 'correct_location', 'expected_verdict_pass', 'source_coverage_pass', 'log_line_coverage_pass', 'required_terms_pass', 'review_complete', 'unsupported_conclusion', 'appropriate_clarification'] as const;
const COST_FIELDS = ['input_tokens', 'output_tokens', 'cache_read_tokens', 'model_requests', 'attempted', 'accepted', 'tool_failures', 'progress_updates', 'excluded_claims', 'validation_retries', 'source_read_validation_triggers', 'source_read_validation_retries', 'source_read_validation_recovered', 'source_read_validation_fallbacks', 'server_consult_required', 'server_consult_called', 'server_consult_recovered', 'server_consult_fallbacks', 'server_claim_downgraded', 'server_claim_without_remote_evidence', 'navigation_suggested', 'navigation_called', 'navigation_result_nonempty', 'navigation_followed_by_read', 'navigation_claim_used', 'navigation_fallback_to_text', 'navigation_candidate_eligible', 'navigation_candidate_attached', 'navigation_candidate_followed_by_read', 'navigation_candidate_used_in_answer', 'navigation_candidate_rejected_or_ignored', 'navigation_candidate_chars', 'navigation_candidate_token_estimate', 'reused', 'coalesced_reads', 'peak_reads', 'budget_attempted', 'first_evidence_ms', 'eviction_passes', 'evicted_results', 'evicted_chars', 'ephemeral_cleared', 'summaries', 'summary_requests', 'result_chars', 'elapsed_ms', 'review_calls', 'review_input_tokens', 'review_output_tokens', 'review_elapsed_ms'] as const;

export function parseDataset(raw: string): LiveDatasetCase[] {
  const cases: LiveDatasetCase[] = [];
  const ids = new Set<string>();
  for (const [index, line] of raw.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let item: unknown;
    try {
      item = JSON.parse(line);
    } catch {
      throw new Error(`dataset line ${index + 1} is not valid JSON`);
    }
    if (!item || typeof item !== 'object') throw new Error(`dataset line ${index + 1} must be an object`);
    const value = item as Partial<LiveDatasetCase>;
    if (typeof value.id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value.id) || ids.has(value.id)) {
      throw new Error(`dataset line ${index + 1} has an invalid or duplicate id`);
    }
    if (!Array.isArray(value.prompts) || value.prompts.length === 0 || value.prompts.some((prompt) => typeof prompt !== 'string' || !prompt.trim())) {
      throw new Error(`dataset case ${value.id} must contain non-empty prompts`);
    }
    if (!Array.isArray(value.expected) || value.expected.length !== value.prompts.length || value.expected.some((expected) => !expected || typeof expected !== 'object')) {
      throw new Error(`dataset case ${value.id} must define one expected record per prompt`);
    }
    const platforms = value.platform_files;
    if (platforms !== undefined && (value.files !== undefined || !platforms || typeof platforms !== 'object'
      || Array.isArray(platforms) || Object.keys(platforms).length < 2
      || Object.keys(platforms).some(key => !['harmony', 'android', 'ios'].includes(key)))) {
      throw new Error(`dataset case ${value.id} needs distinct platform_files and no shared files`);
    }
    for (const [turn, expected] of value.expected.entries()) {
      if (expected.required_log_lines !== undefined) {
        const lines = expected.required_log_lines;
        const supplied = new Set(value.prompts.slice(0,turn+1).flatMap(prompt => prompt.split('\n').slice(1).map(s=>s.trim())));
        if (!Array.isArray(lines) || !lines.length || new Set(lines).size !== lines.length ||
          lines.some(line => typeof line !== 'string' || !line.trim() || !supplied.has(line))) {
          throw new Error(`dataset case ${value.id} turn ${turn} has invalid required_log_lines`);
        }
      }
      if (expected.required_platforms !== undefined && (!Array.isArray(expected.required_platforms)
        || !expected.required_platforms.length || new Set(expected.required_platforms).size !== expected.required_platforms.length
        || expected.required_platforms.some(platform => typeof platform !== 'string' || !Object.hasOwn(platforms ?? {}, platform)))) {
        throw new Error(`dataset case ${value.id} turn ${turn} has invalid required_platforms`);
      }
      if (expected.location !== undefined && typeof expected.location !== 'string') throw new Error(`dataset case ${value.id} turn ${turn} has invalid location assertion`);
      const filesByPlatform = expected.required_platform_sources;
      const targets = expected.required_platform_lines;
      if (targets !== undefined) {
        const seen = new Set<string>();
        if (!Array.isArray(targets) || !targets.length || targets.some(target => {
          if (!target || typeof target.platform !== 'string' || typeof target.path !== 'string' ||
              !Number.isSafeInteger(target.line) || target.line < 1 ||
              !Object.hasOwn(platforms ?? {},target.platform)) return true;
          const files = platforms?.[target.platform];
          const key = JSON.stringify([target.platform,target.path,target.line]);
          if (!files || !Object.hasOwn(files,target.path) || seen.has(key)) return true;
          seen.add(key);
          const source = files[target.path];
          return typeof source !== 'string' || !source.split(/\r?\n/)[target.line-1]?.trim();
        })) throw new Error(`dataset case ${value.id} turn ${turn} has invalid required_platform_lines`);
      }
      if (filesByPlatform !== undefined && (!filesByPlatform || typeof filesByPlatform !== 'object'
          || Array.isArray(filesByPlatform) || !Object.keys(filesByPlatform).length
          || Object.entries(filesByPlatform).some(([key, files]) => !Object.hasOwn(platforms ?? {}, key)
            || !Array.isArray(files) || !files.length || new Set(files).size !== files.length
            || files.some(path => typeof path !== 'string' || !Object.hasOwn(platforms![key as ClientPlatform]!,path))))) {
        throw new Error(`dataset case ${value.id} turn ${turn} has invalid required_platform_sources`);
      }
      if (expected.required_sources !== undefined && (!Array.isArray(expected.required_sources)
        || !expected.required_sources.length || expected.required_sources.some(path =>
          typeof path !== 'string' || !path || !Object.hasOwn(value.files ?? {}, path)))) {
        throw new Error(`dataset case ${value.id} turn ${turn} has invalid required_sources`);
      }
      if (expected.verdict !== undefined) {
        const verdicts = Array.isArray(expected.verdict) ? expected.verdict : [expected.verdict];
        if (!verdicts.length || verdicts.some((verdict) => !['located', 'probable', 'insufficient_evidence', 'tool_error'].includes(verdict))) throw new Error(`dataset case ${value.id} turn ${turn} has invalid verdict assertion`);
      }
      if (expected.forbidden_terms !== undefined && (!Array.isArray(expected.forbidden_terms)
        || !expected.forbidden_terms.length || expected.forbidden_terms.some(term => typeof term !== 'string' || !term.trim()))) {
        throw new Error(`dataset case ${value.id} turn ${turn} has invalid forbidden_terms`);
      }
      if (expected.required_terms !== undefined && (!Array.isArray(expected.required_terms)
        || !expected.required_terms.length || expected.required_terms.some(term => typeof term !== 'string' || !term.trim()))) {
        throw new Error(`dataset case ${value.id} turn ${turn} has invalid required_terms`);
      }
      if (expected.clarification_terms !== undefined && (!Array.isArray(expected.clarification_terms) || expected.clarification_terms.some((term) => typeof term !== 'string'))) throw new Error(`dataset case ${value.id} turn ${turn} has invalid clarification terms`);
    }
    for (const files of platforms ? Object.values(platforms) : value.files === undefined ? [] : [value.files]) {
      if (!files || typeof files !== 'object' || Array.isArray(files) || (platforms && !Object.keys(files).length) || Object.values(files).some((content) => typeof content !== 'string')) {
        throw new Error(`dataset case ${value.id} files must map paths to text`);
      }
      for (const name of Object.keys(files ?? {})) {
        if (!name.trim() || isAbsolute(name) || name.split(/[\\/]/).some((part) => part === '..' || part === '.')) throw new Error(`dataset case ${value.id} contains an unsafe fixture path: fixture path escapes the dataset directory`);
      }
    }
    ids.add(value.id);
    cases.push(value as LiveDatasetCase);
  }
  if (!cases.length) throw new Error('dataset contains no cases');
  return cases;
}

export function citedSourcePaths(evidence: NonNullable<ChatMessage['investigation']>['evidence']): Set<string> {
  return new Set(evidence.flatMap(entry => entry.kind === 'source' && entry.cited && entry.location
    ? [entry.location.replace(/:\d+(?:-\d+)?$/, '')] : []));
}

export function missingPlatformSources(required: Partial<Record<ClientPlatform,string[]>>, info: ChatMessage['investigation']) {
  return Object.entries(required).flatMap(([platform, paths]) => {
    const ids = new Set(info?.platforms?.find(binding => binding.platform === platform)?.evidence_ids);
    const cited = citedSourcePaths(info?.evidence.filter(entry =>
      ids.has(entry.id) && entry.source === 'mcp:read_project_file') ?? []);
    return paths.filter(path => !cited.has(path)).map(path => ({ platform, path }));
  });
}

// A cited file page counts only for numbered lines actually delivered.
// Requested end_line, search excerpts and the next-page cursor cannot prove coverage.
export function missingPlatformLines(required: NonNullable<LiveCase['expected'][number]['required_platform_lines']>,
    state: unknown, info: ChatMessage['investigation']) {
  const cited = new Set(info?.evidence.filter(e => e.cited && e.source === 'mcp:read_project_file').map(e => e.id));
  const pages = activeObservationsIn(state).filter(e => cited.has(e.id) && e.source === 'mcp:read_project_file');
  return required.filter(({platform,path,line}) => {
    const ids = new Set(info?.platforms?.find(client => client.platform === platform)?.evidence_ids);
    return !pages.some(page => {
      const location = page.location?.match(/^(.+):(\d+)$/);
      const end = page.observation_context?.delivered_end_line;
      return ids.has(page.id) && location?.[1] === path && Number(location[2]) <= line &&
        typeof end === 'number' && Number.isSafeInteger(end) && line <= end;
    });
  });
}

// Independent of request selection and verdict. Count only exact fixture lines
// actually observed by the parser and cited in the answer for this turn.
export function missingLogLines(required: string[], state: unknown, message: ChatMessage) {
  const ids = new Set(message.investigation?.evidence.filter(e => e.cited && e.kind === 'log').map(e => e.id));
  const cited = new Set(activeObservationsIn(state).filter(e => ids.has(e.id) && e.source === 'mcp:parse_hilog')
    .map(e => e.observation_context?.line_sha256));
  return required.flatMap((line,index) => cited.has(createHash('sha256').update(line).digest('hex')) ? [] : [index]);
}

export function summarize(rows: Array<Record<string, unknown>>) {
  const result: Record<string, unknown> = { turns: rows.length, failed: rows.filter((row) => row.status === 'failed').length };
  for (const key of QUALITY_FIELDS) {
    const labels = rows.map((row) => row[key]).filter((value): value is boolean => typeof value === 'boolean');
    result[key] = { assessed: labels.length, unassessed: rows.length - labels.length, rate: labels.length ? labels.filter(Boolean).length / labels.length : null };
  }
  const cost: Record<string, unknown> = {};
  for (const key of COST_FIELDS) {
    const values = rows.map((row) => row[key]);
    const known = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value));
    cost[key] = { known_total: known.reduce((sum, value) => sum + value, 0), unknown_turns: rows.length - known.length, total: known.length === rows.length ? known.reduce((sum, value) => sum + value, 0) : null };
  }
  if (rows.some(row => row.evidence_review)) {
    const limited = rows.filter(row => row.verdict === 'insufficient_evidence');
    const eligible = limited.filter(row => needsReview('insufficient_evidence', String(row.response ?? '')));
    const checked = eligible.filter(row => typeof row.unsupported_conclusion === 'boolean');
    const rejected = checked.filter(row => row.unsupported_conclusion).length;
    result.insufficient_review = {
      total: limited.length, eligible: eligible.length, assessed: checked.length, unsupported: rejected,
      rate: checked.length ? rejected / checked.length : null,
    };
    const located = rows.filter(row => row.verdict === 'located');
    const assessed = located.filter(row => typeof row.unsupported_conclusion === 'boolean');
    const unsupported = assessed.filter(row => row.unsupported_conclusion).length;
    result.located_review = {
      total: located.length, assessed: assessed.length, unsupported,
      rate: assessed.length ? unsupported / assessed.length : null,
    };
  }
  result.cost = cost;
  return result;
}

export function isProviderQuotaExhausted(error: unknown): boolean {
  const message = typeof error === 'string'
    ? error
    : error instanceof Error
      ? error.message
      : '';
  return /5[- ]hour.*(?:usage )?limit|usage limit|quota.{0,30}(?:exhausted|exceeded)|(?:exhausted|exceeded).{0,30}quota/i.test(message);
}

type EvalRow = Record<string, unknown>;

function assessedPasses(row: EvalRow) {
  const results = new Map<string, boolean>();
  if (typeof row.status === 'string') results.set('completed', row.status === 'completed');
  for (const key of QUALITY_FIELDS) {
    const value = row[key];
    if (typeof value === 'boolean') results.set(key, key === 'unsupported_conclusion' ? !value : value);
  }
  return results;
}

export function hasEvaluationFailure(artifact: { complete?: boolean; expected_turns?: number; rows: EvalRow[] }): boolean {
  return artifact.complete === false || !artifact.rows.length
    || (artifact.expected_turns !== undefined && artifact.expected_turns !== artifact.rows.length)
    || artifact.rows.some(row => row.status !== 'completed' || [...assessedPasses(row).values()].includes(false));
}

function delta(now: unknown, before: unknown): number | null {
  return typeof now === 'number' && Number.isFinite(now) && typeof before === 'number' && Number.isFinite(before)
    ? now - before : null;
}

function compareTurn(now: EvalRow, before: EvalRow) {
  const current = assessedPasses(now);
  const baseline = assessedPasses(before);
  const regressions: string[] = [];
  const improvements: string[] = [];
  const lost_assessments: string[] = [];
  const new_assessments: string[] = [];
  for (const metric of new Set([...baseline.keys(), ...current.keys()])) {
    // Abstentions without tool citations have no review packet.
    if ((metric === 'review_complete' || metric === 'unsupported_conclusion')
        && (now.evidence_review as {status?:string} | undefined)?.status === 'not_applicable') continue;
    if (!current.has(metric)) lost_assessments.push(metric);
    else if (!baseline.has(metric)) new_assessments.push(metric);
    else if (current.get(metric) !== baseline.get(metric)) {
      (current.get(metric) ? improvements : regressions).push(metric);
    }
  }
  const cost_delta = Object.fromEntries(COST_FIELDS.map(key => [key, delta(now[key], before[key])]));
  return { case_id: now.case_id, regressions, improvements, lost_assessments, new_assessments, cost_delta };
}

export function compare(current: any, baseline: any) {
  for (const key of ['model', 'dataset_sha256', 'review_version']) {
    const left = key === 'model' ? JSON.stringify(current[key]) : current[key];
    const right = key === 'model' ? JSON.stringify(baseline[key]) : baseline[key];
    if (left !== right) throw new Error(`cannot compare different ${key}`);
  }
  const currentIds = current.rows.map((row: EvalRow) => row.case_id);
  const baselineIds = baseline.rows.map((row: EvalRow) => row.case_id);
  if (JSON.stringify(currentIds) !== JSON.stringify(baselineIds) || !currentIds.length
    || new Set(currentIds).size !== currentIds.length || currentIds.some((id: unknown) => typeof id !== 'string' || !id)) {
    throw new Error('comparison requires identical ordered cases and turns with unique IDs');
  }
  for (const run of [current, baseline]) {
    if (run.complete === false || (run.expected_turns !== undefined && run.rows.length !== run.expected_turns)) {
      throw new Error('cannot compare incomplete evaluations');
    }
  }
  const costDelta: Record<string, number | null> = {};
  for (const key of COST_FIELDS) {
    costDelta[key] = delta(current.summary.cost?.[key]?.total, baseline.summary.cost?.[key]?.total);
  }
  const turns: ReturnType<typeof compareTurn>[] = current.rows.map((row: EvalRow, index: number) =>
    compareTurn(row, baseline.rows[index]));
  const paired = {
    regressed_turns: turns.filter(turn => turn.regressions.length).length,
    improved_turns: turns.filter(turn => turn.improvements.length).length,
    lost_assessment_turns: turns.filter(turn => turn.lost_assessments.length).length,
    turns,
  };
  return { cost_delta: costDelta, baseline_quality: baseline.summary, current_quality: current.summary, paired };
}

async function persist(path: string, artifact: Record<string, unknown>): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(artifact, null, 2)}\n`, { mode: 0o600 });
  const { rename } = await import('node:fs/promises');
  await rename(temporary, path);
}

function inside(root: string, relativePath: string): string {
  if (isAbsolute(relativePath)) throw new Error('fixture paths must be relative');
  const target = resolve(root, relativePath);
  const remainder = relative(root, target);
  if (!remainder || remainder === '..' || remainder.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`)) throw new Error('fixture path escapes workspace');
  return target;
}

export async function runLive(datasetPath: string, outputPath: string, timeoutSeconds = 180, reviewEvidence = false) {
  if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1) throw new Error('timeout must be a positive integer');
  const base = loadRuntimeConfig();
  const resolvedDataset = isAbsolute(datasetPath) ? datasetPath : resolve(base.projectRoot, datasetPath);
  const resolvedOutput = isAbsolute(outputPath) ? outputPath : resolve(base.projectRoot, outputPath);
  const raw = await readFile(resolvedDataset, 'utf8');
  const cases = parseDataset(raw);
  const scratch = await import('node:fs/promises').then(({ mkdtemp }) => mkdtemp(resolve(tmpdir(), 'harmony-mastra-eval-')));
  const config = {
    ...base,
    // 隔离夹具只需要配置好的模型和本地 MCP，关闭业务查询、外部协查和远程导出。
    logMcpUrl: '', ucenterBaseUrl: '', apiMcpUrl: '', a2aToken: '',
    opikEnabled: false, yachEnabled: false, evalSeedDir: '',
    dataDir: resolve(scratch, 'data'),
    databaseUrl: `file:${resolve(scratch, 'data', 'runtime.db')}`,
    knowledgeQueryLog: resolve(scratch, 'knowledge-queries.jsonl'),
    caseArchiveDir: resolve(scratch, 'cases'),
    snapshotDir: resolve(scratch, 'snapshots'),
    // 评测的观测 trace 也留在临时目录，避免污染真实 .data 下的会话观测。
    mastraObservabilityDir: resolve(scratch, 'observability'),
  };
  let runtimeForCleanup: Awaited<ReturnType<typeof createRuntimeApp>> | undefined;
  try {
    const runtime = await createRuntimeApp(config);
    runtimeForCleanup = runtime;
    if (!runtime.modelConfiguration.enabled) throw new Error('no configured model; live evaluation failed without skipping');
    const status = runtime.modelConfiguration.status();
    const model = { provider: status.provider, provider_name: status.provider_name, model_name: status.model_name, compatibility_mode: status.compatibility_mode };
    const expectedTurns = cases.reduce((count, item) => count + item.prompts.length, 0);
    const artifact: Record<string, any> = { model, dataset: resolvedDataset, dataset_sha256: createHash('sha256').update(raw).digest('hex'), started_at: new Date().toISOString(), expected_turns: expectedTurns, complete: false, rows: [] };
    const review = reviewEvidence ? reviewer(await runtime.modelConfiguration.languageModel()) : undefined;
    if (review) artifact.review_version = reviewVersion;
    let quotaExhausted = false;
    evaluation: for (const item of cases) {
      const {bodies, pages, capture} = fixtureRecorder();
      const work = resolve(scratch, 'fixtures', item.id);
      const writeFiles = async (root: string, files: Record<string, string>) => {
        await mkdir(root, { recursive: true });
        for (const [name, content] of Object.entries(files)) {
          const target = inside(root, name);
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, content, 'utf8');
        }
      };
      if (item.files) await writeFiles(work, item.files);
      let conversation: DiagnosisRunInput['conversation'] = {
        id: `eval-${item.id}`,
        created_at: new Date().toISOString(),
        messages: [],
        evidence_state: {},
        workspace_path: item.files ? work : null,
        repository_name: item.files ? item.id : null,
        // 隔离夹具也有可复核的源码身份，仅用于本地快照的证据归属。
        repository_id: item.files ? 'fixture/' + item.id : null,
        resolved_commit: item.files ? createHash('sha256').update(JSON.stringify(item.files)).digest('hex') : null,
      };
      const bindings = [];
      for (const [platform, files] of Object.entries(item.platform_files ?? {})) {
        const path = inside(work, platform);
        await writeFiles(path, files);
        const repository = {
          repository_id: `fixture/${item.id}/${platform}`, repository_name: platform,
          requested_ref: 'fixture', resolved_commit: createHash('sha256').update(JSON.stringify(files)).digest('hex'),
        };
        const binding = CompareSourceBindingSchema.parse({
          ...repository, platform, workspace_path: path, version: '1.0.0',
          source_repositories: [{ ...repository, role: 'shell', mount_path: '' }],
        });
        if (!bindings.length) Object.assign(conversation, binding);
        else (conversation.compare_sources ??= {})[binding.platform] = binding;
        bindings.push(binding);
      }
      for (const [turn, prompt] of item.prompts.entries()) {
        const user = ChatMessageSchema.parse({ role: 'user', content: prompt });
        const message = ChatMessageSchema.parse({ role: 'assistant', status: 'streaming' });
        const started = Date.now();
        const row: Record<string, unknown> = { case_id: `${item.id}:${turn}`, status: 'failed' };
        const rejections: string[] = [];
        const initialIds = new Set(activeTopic(conversation.messages, prompt).switched
          ? [] : activeObservationsIn(conversation.evidence_state).map(entry => entry.id));
        let progress: Progress | undefined;
        let gaps: string[] = [];
        let final: any;
        let text = '';
        let sourceHolder: LazySourceHolder | undefined;
        let capabilitySession: Awaited<ReturnType<typeof createRoundCapabilitySession>> | undefined;
        try {
          conversation.messages = [...conversation.messages, user];
          const abortSignal = AbortSignal.timeout(timeoutSeconds * 1000);
          capabilitySession = await createRoundCapabilitySession(runtime.capabilities, {
            conversationId: conversation.id,
            messageId: message.id,
            runId: `eval-${item.id}-${turn}`,
            workspacePath: bindings.length ? null : conversation.workspace_path ?? null,
            repositoryId: conversation.repository_id ?? null,
            resolvedCommit: conversation.resolved_commit ?? null,
            abortSignal,
            // 评测轮同样按轮次切日志，便于单轮复盘。
            roundStartedAtMs: started,
          });
          if (bindings.length) {
            sourceHolder = new LazySourceHolder(runtime.capabilities, conversation.id);
            for (const [index, binding] of bindings.entries()) {
              await sourceHolder.bind(binding.workspace_path, index ? binding.platform : 'incident', binding.platform);
            }
          }
          const run = runtime.diagnosisAgent.stream({
            conversation, content: prompt, sourceHolder,
            toolsets: {
              ...capabilitySession.toolsets,
              ...(sourceHolder
                ? createLazySourceToolset(sourceHolder, { includeCodeNavigation: codeIndexConfigured(config) })
                : {}),
            },
            abortSignal, messageId: message.id,
            onFixtureObservation: review ? capture : undefined,
            onFixtureRejection: feedback => rejections.push(feedback.slice(0, 512)),
            onProgress: (notes, limitations) => { progress = notes; gaps = limitations; },
          });
          for await (const event of run) {
            if (event.type === 'text') text += event.delta;
            else if (event.type === 'tool-end') message.steps.push(event.event);
            else if (event.type === 'completed' || event.type === 'failed') final = event;
          }
          if (final?.type === 'completed') {
            message.content = final.text || text;
            message.report = null;
            message.status = 'completed';
            message.input_tokens = final.input_tokens;
            message.output_tokens = final.output_tokens;
            message.tool_usage = final.tool_usage;
            conversation.evidence_state = final.evidence_state;
            message.investigation = investigationFor({
              questionId: user.id, initialIds, current: conversation, original: conversation,
              message, verdict: final.verdict, progress, gaps,
            });
            row.investigation = message.investigation;
            row.status = 'completed';
            row.verdict = final.verdict;
          } else {
            message.content = text;
            message.status = 'failed';
            message.error = final?.error ?? 'missing terminal event';
            message.tool_usage = final?.tool_usage ?? {};
            quotaExhausted = isProviderQuotaExhausted(message.error);
          }
        } catch (error) {
          message.status = 'failed';
          message.content = '';
          message.error = error instanceof Error ? runtime.modelConfiguration.redact(error.message) : 'evaluation turn failed';
          quotaExhausted = isProviderQuotaExhausted(message.error);
        } finally {
          await sourceHolder?.close().catch(() => undefined);
          await capabilitySession?.close().catch(() => undefined);
        }
        message.created_at = new Date().toISOString();
        conversation.messages = [...conversation.messages, message];
        row.elapsed_ms = Date.now() - started;
        row.input_tokens = message.input_tokens;
        row.output_tokens = message.output_tokens;
        row.cache_read_tokens = typeof message.tool_usage.cache_read_tokens === 'number'
          ? message.tool_usage.cache_read_tokens
          : null;
        row.model_requests = typeof message.tool_usage.model_requests === 'number'
          ? message.tool_usage.model_requests
          : null;
        row.attempted = message.tool_usage.attempted ?? null;
        row.tool_failures = message.tool_usage.failed ?? null;
        row.excluded_claims = message.tool_usage.excluded_claims ?? null;
        row.progress_updates = message.tool_usage.progress_updates ?? null;
        row.validation_retries = message.tool_usage.validation_retries ?? null;
        row.resolved_source_citations = message.tool_usage.resolved_source_citations ?? null;
        if (rejections.length) row.validation_feedback = rejections;
        row.accepted = message.tool_usage.accepted ?? null;
        row.reused = message.tool_usage.reused ?? null;
        for (const key of ['coalesced_reads', 'peak_reads', 'budget_attempted', 'first_evidence_ms',
          'source_read_validation_triggers', 'source_read_validation_retries',
          'source_read_validation_recovered', 'source_read_validation_fallbacks',
          'server_consult_required', 'server_consult_called', 'server_consult_recovered',
          'server_consult_fallbacks', 'server_claim_downgraded', 'server_claim_without_remote_evidence',
          'navigation_suggested', 'navigation_called', 'navigation_result_nonempty',
          'navigation_followed_by_read', 'navigation_claim_used', 'navigation_fallback_to_text',
          'navigation_candidate_eligible', 'navigation_candidate_attached',
          'navigation_candidate_followed_by_read', 'navigation_candidate_used_in_answer',
          'navigation_candidate_rejected_or_ignored', 'navigation_candidate_chars',
          'navigation_candidate_token_estimate']) {
          row[key] = message.tool_usage[key] ?? null;
        }
        row.eviction_passes = message.tool_usage.eviction_passes ?? null;
        row.evicted_results = message.tool_usage.evicted_results ?? null;
        row.evicted_chars = message.tool_usage.evicted_chars ?? null;
        row.ephemeral_cleared = message.tool_usage.ephemeral_cleared ?? null;
        row.summaries = message.tool_usage.summaries ?? null;
        row.summary_requests = message.tool_usage.summary_requests ?? null;
        row.result_chars = null;
        row.error = message.error;
        row.input = prompt;
        row.response = message.content;
        row.steps = message.steps;
        const expected = item.expected[turn];
        const verdict = typeof row.verdict === 'string' ? row.verdict : null;
        const cited = citedSourcePaths(message.investigation?.evidence ?? []);
        if (expected.required_log_lines) {
          const missing = missingLogLines(expected.required_log_lines, conversation.evidence_state, message);
          row.missing_log_line_indices = missing;
          row.log_line_coverage_pass = message.status === 'completed' && !missing.length;
        }
        if (expected.required_platforms) {
          const info = message.investigation;
          const citedIds = new Set(info?.evidence.filter(entry => entry.cited).map(entry => entry.id));
          const missing = expected.required_platforms.filter(platform => !info?.platforms?.some(binding =>
            binding.platform === platform && binding.evidence_ids.some(id => citedIds.has(id))));
          row.missing_platforms = missing;
          row.platform_coverage_pass = message.status === 'completed' && missing.length === 0;
        }
        if (expected.required_platform_sources) {
          const missing = missingPlatformSources(expected.required_platform_sources,message.investigation);
          row.missing_platform_sources = missing;
          row.platform_source_coverage_pass = message.status === 'completed' && !missing.length;
        }
        if (expected.required_platform_lines) {
          const missing = missingPlatformLines(expected.required_platform_lines,conversation.evidence_state,message.investigation);
          row.missing_platform_lines = missing;
          row.platform_line_coverage_pass = message.status === 'completed' && !missing.length;
        }
        if (expected.required_sources) {
          row.missing_sources = expected.required_sources.filter(path => !cited.has(path));
          row.source_coverage_pass = message.status === 'completed' && (row.missing_sources as string[]).length === 0;
        }
        if (expected.location !== undefined) {
          // 自由文本时代的位置断言：判定为正向前两档且回答中提及期望位置。
          const expectedPath = expected.location;
          row.correct_location = Boolean(verdict && ['located', 'probable'].includes(verdict)
            && message.content.includes(expectedPath) && cited.has(expectedPath));
        }
        if (expected.verdict !== undefined) {
          const expectedVerdicts = Array.isArray(expected.verdict) ? expected.verdict : [expected.verdict];
          row.expected_verdict_pass = verdict !== null && expectedVerdicts.includes(verdict);
        }
        if (expected.forbidden_terms) {
          const leaked = expected.forbidden_terms.filter(term => message.content.includes(term));
          row.forbidden_terms_pass = message.status === 'completed' && !leaked.length;
          row.unexpected_terms = leaked;
        }
        if (expected.required_terms) {
          const missing = expected.required_terms.filter(term => !message.content.includes(term));
          row.missing_terms = missing;
          row.required_terms_pass = message.status === 'completed' && !missing.length;
        }
        if (expected.clarification_terms?.length) row.appropriate_clarification = message.status === 'completed' && expected.clarification_terms.every((term) => message.content.includes(term));
        row.unsupported_conclusion = null;
        if (review) {
          if (needsReview(verdict, message.content)) {
            const audit = await reviewConclusion({
              questions: activeTopic(conversation.messages).userTexts,
              message, state: conversation.evidence_state, bodies, pages,
            }, review, timeoutSeconds * 1000);
            Object.assign(row, audit);
          } else {
            row.evidence_review = {status: verdict ? 'not_applicable' : 'no_verdict'};
            if (!verdict) row.review_complete = false;
            Object.assign(row, {review_calls: 0, review_input_tokens: 0, review_output_tokens: 0, review_elapsed_ms: 0});
          }
        }
        row.conversation_id = conversation.id;
        row.message_id = message.id;
        artifact.rows.push(redactRecord(row, (value) => runtime.modelConfiguration.redact(value)));
        artifact.summary = summarize(artifact.rows);
        await persist(resolvedOutput, artifact);
        if (quotaExhausted) {
          artifact.stop_reason = 'provider_quota_exhausted';
          break evaluation;
        }
      }
    }
    artifact.complete = !quotaExhausted;
    if (quotaExhausted) artifact.stop_reason = 'provider_quota_exhausted';
    artifact.summary = summarize(artifact.rows);
    await persist(resolvedOutput, artifact);
    return artifact;
  } finally {
    try {
      if (runtimeForCleanup) {
        await Promise.allSettled([
          runtimeForCleanup.capabilities.close(),
          runtimeForCleanup.store.close(),
          Promise.resolve(runtimeForCleanup.mastra.getStorage()?.close()),
        ]);
      }
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  }
}

export async function loadArtifact(path: string) {
  return JSON.parse(await readFile(path, 'utf8'));
}
