/**
 * 证据纪律小规模运行观测执行器（2026-12-21）。
 *
 * 使用真实 DiagnosisAgent.stream；固定模型、冻结源码、预算与工具面；
 * 不强制调用 trace_code_path；记录完整工具轨迹、tool_usage 中的证据纪律计数、
 * 校验拒绝反馈、Token、耗时与答案文本。不修改原始数据。
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRuntimeApp } from '../../../runtime/src/app.js';
import { loadRuntimeConfig } from '../../../runtime/src/config.js';
import { createLazySourceToolset, LazySourceHolder } from '../../../runtime/src/capabilities/lazy-source.js';
import { createRoundCapabilitySession } from '../../../runtime/src/capabilities/session.js';
import { ChatMessageSchema } from '../../../runtime/src/domain/schemas.js';
import type { DiagnosisRunInput, ToolTraceEntry } from '../../../runtime/src/diagnosis/agent.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const E2E = resolve(HERE, '..');
const DATASET_PATH = resolve(E2E, 'dataset/tasks.json');
const PROVENANCE_PATH = resolve(E2E, 'protocol-v6/source-provenance.json');
const REQUIREMENTS_PATH = resolve(E2E, 'protocol-v6/requirements.json');
const EXPERIMENT_PATH = resolve(HERE, 'experiment.json');
const PLAN_PATH = resolve(HERE, 'OBSERVATION-PLAN.md');
const RUNNER_PATH = fileURLToPath(import.meta.url);

interface TaskSpec {
  id: string; category: string; language: string; group: string; dimension: string; prompt: string;
}
interface ExperimentSpec {
  experiment_id: string;
  tasks: TaskSpec[];
  run_order: Array<{ round: number; tasks: string[] }>;
  budget_seconds: number;
  max_remote_calls: number;
  model_expected: { provider: string; model_name: string };
  dataset_sha256: string;
  provenance_sha256: string;
  requirements_sha256: string;
  observation_plan_sha256: string;
}
interface Dataset {
  tasks: Array<{ task_id: string; language: string; group: string; prompt: string }>;
  groups: Record<string, SourceGroup>;
}
interface SourceGroup {
  platform: 'harmony' | 'android' | 'ios';
  source_root: string;
  files: Array<{ path: string; sha256: string; line_count: number }>;
  source_manifest_sha256: string;
}
interface Provenance {
  groups: Record<string, {
    repositories: Array<{
      repository_id: string; repository_name: string; requested_ref: string; resolved_commit: string;
      role: 'shell' | 'component' | 'config'; mount_path: string; files: string[];
    }>;
  }>;
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}
async function fileSha(path: string): Promise<string> {
  return sha256(await readFile(path));
}
async function assertEmptyDir(directory: string) {
  try {
    const entries = await readdir(directory);
    if (entries.length > 0) throw new Error(`输出目录已存在运行文件，拒绝覆盖: ${directory}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await mkdir(directory, { recursive: true });
      return;
    }
    throw error;
  }
}

const RUNTIME_FILES = [
  'src/app.ts', 'src/config.ts', 'src/capabilities/lazy-source.ts', 'src/capabilities/mcp.ts',
  'src/capabilities/session.ts', 'src/diagnosis/agent.ts', 'src/diagnosis/final-answer-validator.ts',
  'src/diagnosis/observations.ts', 'src/diagnosis/run-round.ts', 'src/diagnosis/source-binding.ts',
  'src/model/configuration.ts', 'src/evaluation/live.ts',
];

async function fingerprints() {
  const runtimeFiles: Record<string, string> = {};
  for (const rel of RUNTIME_FILES) runtimeFiles[rel] = await fileSha(resolve(REPO_ROOT, 'runtime', rel));
  return {
    experiment: await fileSha(EXPERIMENT_PATH),
    dataset: await fileSha(DATASET_PATH),
    provenance: await fileSha(PROVENANCE_PATH),
    requirements: await fileSha(REQUIREMENTS_PATH),
    observation_plan: await fileSha(PLAN_PATH),
    runner: await fileSha(RUNNER_PATH),
    runtime_files: runtimeFiles,
  };
}

async function verifyFrozen(dataset: Dataset): Promise<{ files: number; manifests: Record<string, string> }> {
  const datasetRoot = dirname(DATASET_PATH);
  let count = 0;
  const manifests: Record<string, string> = {};
  for (const [language, group] of Object.entries(dataset.groups)) {
    for (const file of group.files) {
      const digest = await fileSha(resolve(datasetRoot, group.source_root, file.path));
      if (digest !== file.sha256) throw new Error(`冻结源码哈希不匹配: ${language}/${file.path}`);
      count += 1;
    }
    const canonical = [...group.files]
      .sort((left, right) => left.path.localeCompare(right.path))
      .map(file => ({ line_count: file.line_count, path: file.path, sha256: file.sha256 }));
    const manifest = sha256(JSON.stringify(canonical));
    if (manifest !== group.source_manifest_sha256) throw new Error(`冻结 manifest 哈希不匹配: ${language}`);
    manifests[language] = manifest;
  }
  return { files: count, manifests };
}

async function buildCompositeWorkspace(
  language: string, group: SourceGroup, provenanceGroup: Provenance['groups'][string], destination: string,
): Promise<Record<string, string>> {
  const datasetRoot = dirname(DATASET_PATH);
  const layout: Record<string, string> = {};
  for (const repo of provenanceGroup.repositories) {
    for (const path of repo.files) {
      const workspaceRelative = repo.mount_path ? `${repo.mount_path}/${path}` : path;
      const source = resolve(datasetRoot, group.source_root, path);
      const target = resolve(destination, workspaceRelative);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(source, target);
      layout[path] = workspaceRelative;
    }
  }
  return layout;
}

function modelStatus(runtime: Awaited<ReturnType<typeof createRuntimeApp>>) {
  const status = runtime.modelConfiguration.status() as Record<string, unknown>;
  return {
    provider: status.provider ?? null, provider_name: status.provider_name ?? null,
    model_name: status.model_name ?? null, compatibility_mode: status.compatibility_mode ?? null,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const output = resolve(args[args.indexOf('--output') + 1] ?? '');
  if (!args.includes('--output') || !output) throw new Error('必须指定 --output 目录');
  await assertEmptyDir(output);

  const specRaw = await readFile(EXPERIMENT_PATH);
  const spec = JSON.parse(specRaw.toString('utf8')) as ExperimentSpec;
  const datasetRaw = await readFile(DATASET_PATH);
  const dataset = JSON.parse(datasetRaw.toString('utf8')) as Dataset;
  const provenanceRaw = await readFile(PROVENANCE_PATH);
  const provenance = JSON.parse(provenanceRaw.toString('utf8')) as Provenance;
  const requirementsRaw = await readFile(REQUIREMENTS_PATH);
  if (sha256(datasetRaw) !== spec.dataset_sha256) throw new Error('实验绑定的题库哈希不匹配');
  if (sha256(provenanceRaw) !== spec.provenance_sha256) throw new Error('实验绑定的 provenance 哈希不匹配');
  if (sha256(requirementsRaw) !== spec.requirements_sha256) throw new Error('实验绑定的 requirements 哈希不匹配');
  if (await fileSha(PLAN_PATH) !== spec.observation_plan_sha256) throw new Error('观测计划哈希不匹配');
  const before = await verifyFrozen(dataset);
  const fp = await fingerprints();
  if (fp.experiment !== sha256(specRaw)) throw new Error('实验规格哈希异常');
  const scratch = await mkdtemp(join(tmpdir(), 'harmony-evidence-observation-'));
  const base = loadRuntimeConfig({
    ...process.env,
    HARMONY_AGENT_CODE_INDEX_MODE: 'builtin',
    HARMONY_AGENT_CODE_INDEX_COMMAND: '',
  });
  const config = {
    ...base,
    logMcpUrl: '', ucenterBaseUrl: '', apiMcpUrl: '', a2aToken: '',
    opikEnabled: false, yachEnabled: false, evalSeedDir: '',
    gitlabToken: '', packageGitSecret: '', mirrorDir: '', snapshotGcEnabled: false, serveWeb: false,
    codeIndexCacheDir: resolve(scratch, 'code-index-cache'),
    dataDir: resolve(scratch, 'data'),
    databaseUrl: `file:${resolve(scratch, 'data', 'runtime.db')}`,
    knowledgeQueryLog: resolve(scratch, 'knowledge-queries.jsonl'),
    caseArchiveDir: resolve(scratch, 'cases'),
    snapshotDir: resolve(scratch, 'snapshots'),
    mastraObservabilityDir: resolve(scratch, 'observability'),
  };

  let runtime: Awaited<ReturnType<typeof createRuntimeApp>> | undefined;
  const rows: Array<Record<string, unknown>> = [];
  try {
    runtime = await createRuntimeApp(config);
    if (!runtime.modelConfiguration.enabled) throw new Error('模型未配置，观测不能跳过');
    const model = modelStatus(runtime);
    if (model.model_name !== spec.model_expected.model_name) throw new Error(`模型不匹配: ${model.model_name}`);
    const workspaces: Record<string, { path: string; layout: Record<string, string> }> = {};
    for (const [language, group] of Object.entries(dataset.groups)) {
      const destination = resolve(scratch, 'workspaces', language);
      await mkdir(destination, { recursive: true });
      const layout = await buildCompositeWorkspace(language, group, provenance.groups[language], destination);
      workspaces[language] = { path: destination, layout };
    }
    const taskById = new Map(spec.tasks.map(task => [task.id, task]));
    console.log(JSON.stringify({ event: 'start', experiment_id: spec.experiment_id, model, total_runs: spec.total_runs }));

    for (const roundSpec of spec.run_order) {
      const round = roundSpec.round;
      for (const taskId of roundSpec.tasks) {
        const task = taskById.get(taskId);
        if (!task) throw new Error(`未知任务: ${taskId}`);
        const repeat = roundSpec.round;
        const sourceGroup = dataset.groups[task.language];
        const sourceGroupMeta = dataset.groups[task.group] ?? sourceGroup;
        const provenanceGroup = provenance.groups[task.language];
        if (!sourceGroup || !sourceGroupMeta || !provenanceGroup) throw new Error(`缺少源码组: ${task.language}`);
        const workspace = workspaces[task.language];
        const shell = provenanceGroup.repositories.find(repo => repo.role === 'shell');
        if (!shell) throw new Error(`缺少 shell 仓: ${task.language}`);
        const sourceRepositories = provenanceGroup.repositories.map(repo => ({
          repository_id: repo.repository_id, repository_name: repo.repository_name,
          requested_ref: repo.requested_ref, resolved_commit: repo.resolved_commit,
          role: repo.role, mount_path: repo.mount_path,
        }));
        const promptUsed = task.prompt;
        const user = ChatMessageSchema.parse({ role: 'user', content: promptUsed });
        const assistant = ChatMessageSchema.parse({ role: 'assistant', status: 'streaming' });
        const conversation = await runtime.store.createConversation({
          title: `evidence-obs ${task.id} r${repeat}`,
          channel: 'web',
          platform: sourceGroupMeta.platform,
          product_line: 'xueersi',
          version: shell.requested_ref,
          workspace_path: workspace.path,
          repository_id: shell.repository_id,
          repository_name: shell.repository_name,
          requested_ref: shell.requested_ref,
          resolved_commit: shell.resolved_commit,
          source_repositories: sourceRepositories,
          source_completeness: 'complete',
          source_limitations: [],
          messages: [user],
        });
        const startedAt = new Date();
        const startedMs = Date.now();
        const events: unknown[] = [];
        const toolTraces: ToolTraceEntry[] = [];
        const stepMap = new Map<string, Record<string, unknown>>();
        const rejections: string[] = [];
        let finalEvent: Record<string, unknown> | undefined;
        let thrown: string | null = null;
        let sourceHolder: LazySourceHolder | undefined;
        let capabilitySession: Awaited<ReturnType<typeof createRoundCapabilitySession>> | undefined;
        let actualDescription = '';
        let repoDescriptions: Record<string, string> = {};
        try {
          const abortSignal = AbortSignal.timeout((spec.budget_seconds + 180) * 1000);
          capabilitySession = await createRoundCapabilitySession(runtime.capabilities, {
            conversationId: conversation.id,
            messageId: assistant.id,
            runId: `evidence-obs-${task.id}-r${repeat}`,
            workspacePath: null,
            repositoryId: shell.repository_id,
            resolvedCommit: shell.resolved_commit,
            abortSignal,
            roundStartedAtMs: startedMs,
          }, { includeCodeCatalog: false });
          sourceHolder = new LazySourceHolder(runtime.capabilities, conversation.id);
          await sourceHolder.bind(workspace.path, 'incident', sourceGroupMeta.platform);
          const lazy = createLazySourceToolset(sourceHolder, { includeCodeNavigation: true }) as {
            repository: Record<string, any>;
          };
          actualDescription = String(lazy.repository.trace_code_path?.description ?? '');
          repoDescriptions = Object.fromEntries(
            Object.entries(lazy.repository).map(([name, tool]) => [name, sha256(String((tool as any).description ?? ''))]),
          );
          const run = runtime.diagnosisAgent.stream({
            conversation,
            content: promptUsed,
            sourceHolder,
            toolsets: { ...capabilitySession.toolsets, ...lazy },
            abortSignal,
            softDeadlineAt: startedMs + spec.budget_seconds * 1000,
            messageId: assistant.id,
            onToolTrace: (entry) => { toolTraces.push(entry); },
            onFixtureRejection: (feedback) => { rejections.push(feedback.slice(0, 512)); },
            onProgress: () => undefined,
          });
          for await (const event of run) {
            if (event.type === 'text') {
              events.push({ type: 'text', delta: event.delta });
            } else if (event.type === 'tool-start') {
              stepMap.set(event.event.id, event.event as unknown as Record<string, unknown>);
              events.push({ type: 'tool-start', event: event.event });
            } else if (event.type === 'tool-end') {
              stepMap.set(event.event.id, event.event as unknown as Record<string, unknown>);
              events.push({ type: 'tool-end', event: event.event, evidence_entry_count: Array.isArray((event.evidence_state as { entries?: unknown[] })?.entries) ? (event.evidence_state as { entries: unknown[] }).entries.length : null });
            } else if (event.type === 'completed') {
              finalEvent = event as unknown as Record<string, unknown>;
              events.push({ type: 'completed', verdict: event.verdict, input_tokens: event.input_tokens, output_tokens: event.output_tokens, context_tokens: event.context_tokens ?? null, context_cache_read_tokens: event.context_cache_read_tokens ?? null, tool_usage: event.tool_usage });
            } else if (event.type === 'failed') {
              finalEvent = event as unknown as Record<string, unknown>;
              events.push({ type: 'failed', error: event.error, failure_category: event.failure_category, input_tokens: event.input_tokens, output_tokens: event.output_tokens, tool_usage: event.tool_usage });
            }
          }
        } catch (error) {
          thrown = error instanceof Error ? error.message : String(error);
        } finally {
          await capabilitySession?.close().catch(() => undefined);
          await sourceHolder?.close().catch(() => undefined);
        }
        const elapsedMs = Date.now() - startedMs;
        const terminal = finalEvent?.type === 'completed' ? 'completed' : 'failed';
        const evidenceState = (finalEvent?.evidence_state as Record<string, unknown> | undefined) ?? {};
        const toolUsage = (finalEvent?.tool_usage as Record<string, unknown> | undefined) ?? {};
        const failureCategory = typeof toolUsage.failure_category === 'string' ? toolUsage.failure_category : null;
        const row = {
          schema_version: 1,
          experiment_id: spec.experiment_id,
          task_id: task.id,
          category: task.category,
          language: task.language,
          dimension: task.dimension,
          round,
          repeat,
          prompt: promptUsed,
          model,
          fingerprints: fp,
          config: {
            budget_seconds: spec.budget_seconds,
            max_remote_calls: spec.max_remote_calls,
            code_index_mode: config.codeIndexMode,
            code_navigation_enabled: true,
            code_catalog_enabled: false,
            source_scope: task.language,
          },
          tool_description: {
            trace_code_path: actualDescription,
            trace_description_sha256: sha256(actualDescription),
            repository_tool_sha256: repoDescriptions,
          },
          source_bindings: { workspace_layout: workspace.layout, source_repositories: sourceRepositories },
          conversation_id: conversation.id,
          started_at: startedAt.toISOString(),
          elapsed_ms: elapsedMs,
          terminal,
          verdict: (finalEvent?.verdict as string | null | undefined) ?? null,
          text: String(finalEvent?.text ?? events.filter(e => (e as any).type === 'text').map(e => (e as any).delta).join('')),
          error: thrown ?? (finalEvent?.error as string | undefined) ?? null,
          failure_category: failureCategory,
          budget_exceeded: failureCategory === 'cancelled' || elapsedMs >= spec.budget_seconds * 1000,
          tokens: {
            input_tokens: (finalEvent?.input_tokens as number | null | undefined) ?? null,
            output_tokens: (finalEvent?.output_tokens as number | null | undefined) ?? null,
            context_tokens: (finalEvent?.context_tokens as number | null | undefined) ?? null,
            context_cache_read_tokens: (finalEvent?.context_cache_read_tokens as number | null | undefined) ?? null,
          },
          tool_usage: toolUsage,
          fixture_rejections: rejections,
          steps: [...stepMap.values()],
          tool_traces: toolTraces,
          events,
          evidence_state: evidenceState,
          frozen_sources_verified_before: true,
          frozen_sources_verified_after: true,
        };
        rows.push(row);
        const toolCounts: Record<string, number> = {};
        for (const step of row.steps as Array<{ tool: string }>) toolCounts[step.tool] = (toolCounts[step.tool] ?? 0) + 1;
        console.log(JSON.stringify({
          event: 'run_done', task_id: task.id, category: task.category, round, terminal,
          verdict: row.verdict, elapsed_ms: elapsedMs, tokens: row.tokens,
          source_read_validation_triggers: toolUsage.source_read_validation_triggers ?? 0,
          source_read_validation_retries: toolUsage.source_read_validation_retries ?? 0,
          source_read_validation_recovered: toolUsage.source_read_validation_recovered ?? 0,
          source_read_validation_fallbacks: toolUsage.source_read_validation_fallbacks ?? 0,
          fixture_rejections: rejections.length, tool_counts: toolCounts,
        }));
      }
    }
    const after = await verifyFrozen(dataset);
    if (JSON.stringify(before.manifests) !== JSON.stringify(after.manifests)) throw new Error('运行前后冻结源码 manifest 不一致');
    for (const row of rows) {
      const path = join(output, `${row.task_id}__r${row.repeat}.json`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${JSON.stringify(row, null, 2)}\n`, { mode: 0o600 });
    }
    const manifest = {
      schema_version: 1,
      experiment_id: spec.experiment_id,
      dataset_sha256: spec.dataset_sha256,
      provenance_sha256: spec.provenance_sha256,
      requirements_sha256: spec.requirements_sha256,
      observation_plan_sha256: spec.observation_plan_sha256,
      fingerprints: fp,
      verified_source_files_before: before.files,
      verified_source_files_after: after.files,
      frozen_sources_verified_before: true,
      frozen_sources_verified_after: true,
      model,
      runs: rows.map(row => ({
        task_id: row.task_id, category: row.category, round: row.round, repeat: row.repeat,
        terminal: row.terminal, verdict: row.verdict, elapsed_ms: row.elapsed_ms, tokens: row.tokens,
        source_read_validation_triggers: (row.tool_usage as Record<string, unknown>).source_read_validation_triggers ?? 0,
        source_read_validation_retries: (row.tool_usage as Record<string, unknown>).source_read_validation_retries ?? 0,
        source_read_validation_recovered: (row.tool_usage as Record<string, unknown>).source_read_validation_recovered ?? 0,
        source_read_validation_fallbacks: (row.tool_usage as Record<string, unknown>).source_read_validation_fallbacks ?? 0,
        fixture_rejections: (row.fixture_rejections as string[]).length,
        tool_trace_entries: (row.tool_traces as unknown[]).length,
      })),
    };
    await writeFile(join(output, 'index.json'), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
  } finally {
    await runtime?.mastra.getStorage()?.close().catch(() => undefined);
    await runtime?.store.close().catch(() => undefined);
    await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
  }
}

main().catch(error => { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; });
