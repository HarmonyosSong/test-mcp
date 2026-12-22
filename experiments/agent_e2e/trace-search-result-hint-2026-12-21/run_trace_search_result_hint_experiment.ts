/**
 * trace_code_path 搜索结果轻量发现引导小范围配对实验运行器（2026-12-21）。
 *
 * - 只改变工具发现方式：不改 AST 后端、不改 prompt、不改 trace_code_path 说明、不强制调用。
 * - 两道控制臂：control（当前 runtime 工具说明，无额外提示）与 hint（仅 search_project_text/search_code_symbols/get_code_outline 返回结果附加轻量发现提示）。
 * - 同一模型、冻结源码、预算；每题每个 arm 运行两次，独立会话。
 * - 真实调用 DiagnosisAgent.stream；完整记录工具请求/响应、证据、Token、耗时。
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
const RUNNER_PATH = fileURLToPath(import.meta.url);

type Arm = 'control' | 'hint';

interface ExperimentSpec {
  experiment_id: string;
  tasks: Array<{ task_id: string; language: string; group: string; dimension: string; prompt: string }>;
  arms: Record<Arm, { discovery_hint: string | null; discovery_hint_sha256?: string; discovery_tools: string[] }>;
  repeats: number;
  run_order: Array<{ repeat: number; order: Arm[] }>;
  budget_seconds: number;
  dataset_sha256: string;
  provenance_sha256: string;
  requirements_sha256: string;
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
      repository_id: string;
      repository_name: string;
      requested_ref: string;
      resolved_commit: string;
      role: 'shell' | 'component' | 'config';
      mount_path: string;
      files: string[];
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
  'src/app.ts',
  'src/config.ts',
  'src/capabilities/lazy-source.ts',
  'src/capabilities/mcp.ts',
  'src/capabilities/session.ts',
  'src/diagnosis/agent.ts',
  'src/diagnosis/final-answer-validator.ts',
  'src/diagnosis/observations.ts',
  'src/diagnosis/run-round.ts',
  'src/diagnosis/source-binding.ts',
  'src/model/configuration.ts',
];

async function fingerprints() {
  const runtimeFiles: Record<string, string> = {};
  for (const rel of RUNTIME_FILES) runtimeFiles[rel] = await fileSha(resolve(REPO_ROOT, 'runtime', rel));
  return {
    experiment: await fileSha(EXPERIMENT_PATH),
    dataset: await fileSha(DATASET_PATH),
    provenance: await fileSha(PROVENANCE_PATH),
    requirements: await fileSha(REQUIREMENTS_PATH),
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
  language: string,
  group: SourceGroup,
  provenanceGroup: Provenance['groups'][string],
  destination: string,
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
    provider: status.provider ?? null,
    provider_name: status.provider_name ?? null,
    model_name: status.model_name ?? null,
    compatibility_mode: status.compatibility_mode ?? null,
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
  if (sha256(specRaw) !== (await fingerprints()).experiment) throw new Error('实验规格哈希异常');
  if (sha256(datasetRaw) !== spec.dataset_sha256) throw new Error('实验绑定的题库哈希不匹配');
  if (sha256(provenanceRaw) !== spec.provenance_sha256) throw new Error('实验绑定的 provenance 哈希不匹配');
  if (sha256(requirementsRaw) !== spec.requirements_sha256) throw new Error('实验绑定的 requirements 哈希不匹配');
  for (const arm of ['control', 'hint'] as const) {
    const hint = spec.arms[arm].discovery_hint;
    if (arm === 'hint' && (!hint || sha256(hint) !== spec.arms[arm].discovery_hint_sha256)) {
      throw new Error('hint 发现提示哈希不匹配');
    }
  }
  const before = await verifyFrozen(dataset);
  const fp = await fingerprints();
  const scratch = await mkdtemp(join(tmpdir(), 'harmony-trace-description-'));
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
    if (!runtime.modelConfiguration.enabled) throw new Error('模型未配置，实验不能跳过');
    const model = modelStatus(runtime);
    if (model.model_name !== spec.model_expected.model_name) throw new Error(`模型不匹配: ${model.model_name}`);
    const workspaces: Record<string, { path: string; layout: Record<string, string> }> = {};
    for (const [language, group] of Object.entries(dataset.groups)) {
      const destination = resolve(scratch, 'workspaces', language);
      await mkdir(destination, { recursive: true });
      const layout = await buildCompositeWorkspace(language, group, provenance.groups[language], destination);
      workspaces[language] = { path: destination, layout };
    }
    console.log(JSON.stringify({
      event: 'start', experiment_id: spec.experiment_id, model,
      tasks: spec.tasks.map(task => task.task_id), repeats: spec.repeats,
      budget_seconds: spec.budget_seconds, source_files_verified: before.files,
    }));

    for (let repeat = 1; repeat <= spec.repeats; repeat += 1) {
      const order = spec.run_order.find(item => item.repeat === repeat)?.order ?? ['control', 'hint'];
      for (const arm of order) {
        for (const task of spec.tasks) {
          const sourceGroup = dataset.groups[task.language];
          if (!sourceGroup || !provenance.groups[task.language]) throw new Error(`缺少源码组: ${task.language}`);
          const sourceGroupMeta = dataset.groups[task.group] ?? sourceGroup;
          const provenanceGroup = provenance.groups[task.language];
          const workspace = workspaces[task.language];
          const shell = provenanceGroup.repositories.find(repo => repo.role === 'shell');
          if (!shell) throw new Error(`缺少 shell 仓: ${task.language}`);
          const sourceRepositories = provenanceGroup.repositories.map(repo => ({
            repository_id: repo.repository_id,
            repository_name: repo.repository_name,
            requested_ref: repo.requested_ref,
            resolved_commit: repo.resolved_commit,
            role: repo.role,
            mount_path: repo.mount_path,
          }));
          const user = ChatMessageSchema.parse({ role: 'user', content: task.prompt });
          const assistant = ChatMessageSchema.parse({ role: 'assistant', status: 'streaming' });
          const conversation = await runtime.store.createConversation({
            title: `trace-desc ${arm} ${task.task_id} r${repeat}`,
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
              runId: `trace-exp-${arm}-${task.task_id}-r${repeat}`,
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
            const discoveryHint = spec.arms[arm].discovery_hint;
            if (discoveryHint !== null) {
              for (const toolName of spec.arms[arm].discovery_tools) {
                const originalTool = lazy.repository[toolName];
                if (!originalTool?.execute) throw new Error(`缺少发现提示工具: ${toolName}`);
                lazy.repository[toolName] = {
                  ...originalTool,
                  execute: async (args: unknown, context: unknown) => {
                    const result = await originalTool.execute(args, context);
                    if (
                      result && typeof result === 'object' && !Array.isArray(result)
                      && !(result as { error?: unknown }).error && !(result as { isError?: unknown }).isError
                    ) {
                      return { ...(result as Record<string, unknown>), discovery_hint: discoveryHint };
                    }
                    return result;
                  },
                };
              }
            }
            repoDescriptions = Object.fromEntries(
              Object.entries(lazy.repository).map(([name, tool]) => [name, sha256(String((tool as any).description ?? ''))]),
            );
            const run = runtime.diagnosisAgent.stream({
              conversation,
              content: task.prompt,
              sourceHolder,
              toolsets: { ...capabilitySession.toolsets, ...lazy },
              abortSignal,
              softDeadlineAt: startedMs + spec.budget_seconds * 1000,
              messageId: assistant.id,
              onToolTrace: (entry) => { toolTraces.push(entry); },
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
                events.push({
                  type: 'completed', verdict: event.verdict, input_tokens: event.input_tokens,
                  output_tokens: event.output_tokens, context_tokens: event.context_tokens ?? null,
                  context_cache_read_tokens: event.context_cache_read_tokens ?? null, tool_usage: event.tool_usage,
                });
              } else if (event.type === 'failed') {
                finalEvent = event as unknown as Record<string, unknown>;
                events.push({
                  type: 'failed', error: event.error, failure_category: event.failure_category,
                  input_tokens: event.input_tokens, output_tokens: event.output_tokens, tool_usage: event.tool_usage,
                });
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
            arm,
            repeat,
            group: arm,
            task_id: task.task_id,
            language: task.language,
            dimension: task.dimension,
            prompt: task.prompt,
            model,
            fingerprints: fp,
            config: {
              budget_seconds: spec.budget_seconds,
              max_remote_calls: 0,
              code_index_mode: config.codeIndexMode,
              code_navigation_enabled: true,
              code_catalog_enabled: false,
              source_scope: task.language,
            },
            tool_description: {
              trace_code_path: actualDescription,
              trace_description_sha256: sha256(actualDescription),
              discovery_hint: spec.arms[arm].discovery_hint,
              discovery_hint_sha256: spec.arms[arm].discovery_hint_sha256 ?? null,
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
            event: 'run_done', arm, task_id: task.task_id, repeat, terminal,
            verdict: row.verdict, elapsed_ms: elapsedMs, tokens: row.tokens,
            tool_counts: toolCounts, tool_trace_entries: toolTraces.length,
            trace_description_sha256: sha256(actualDescription),
          }));
        }
      }
    }
    const after = await verifyFrozen(dataset);
    if (JSON.stringify(before.manifests) !== JSON.stringify(after.manifests)) throw new Error('运行前后冻结源码 manifest 不一致');
    for (const row of rows) {
      const arm = String(row.arm);
      const path = join(output, arm, `${row.task_id}__r${row.repeat}.json`);
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, `${JSON.stringify(row, null, 2)}\n`, { mode: 0o600 });
    }
    const manifest = {
      schema_version: 1,
      experiment_id: spec.experiment_id,
      dataset_sha256: spec.dataset_sha256,
      provenance_sha256: spec.provenance_sha256,
      requirements_sha256: spec.requirements_sha256,
      fingerprints: fp,
      verified_source_files_before: before.files,
      verified_source_files_after: after.files,
      frozen_sources_verified_before: true,
      frozen_sources_verified_after: true,
      model,
      runs: rows.map(row => ({
        arm: row.arm, task_id: row.task_id, repeat: row.repeat, terminal: row.terminal,
        verdict: row.verdict, elapsed_ms: row.elapsed_ms, tokens: row.tokens,
        tool_counts: (() => { const counts: Record<string, number> = {}; for (const step of row.steps as Array<{ tool: string }>) counts[step.tool] = (counts[step.tool] ?? 0) + 1; return counts; })(),
        trace_description_sha256: (row.tool_description as { trace_description_sha256: string }).trace_description_sha256,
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

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
