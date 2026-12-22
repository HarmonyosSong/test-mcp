/**
 * Agent 端到端运行器 v2（评测修复版）。
 *
 * 修复：多仓库来源挂载、完整工具请求/响应轨迹、冻结指纹、配置隔离、拒绝覆盖输出。
 * 旧运行器/旧运行产物保持不动；新运行写入新目录。
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRuntimeApp } from '../../runtime/src/app.js';
import { loadRuntimeConfig } from '../../runtime/src/config.js';
import { runDiagnosisRound } from '../../runtime/src/diagnosis/run-round.js';
import type { ToolTraceEntry } from '../../runtime/src/diagnosis/agent.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');
const DATASET_PATH = resolve(HERE, 'dataset/tasks.json');
const PROVENANCE_PATH = resolve(HERE, 'protocol-v2/source-provenance.json');
const REQUIREMENTS_PATH = resolve(HERE, 'protocol-v2/requirements.json');
const PROTOCOL_PATH = resolve(HERE, 'protocol-v2/PROTOCOL.md');
const SCORER_PATH = resolve(HERE, 'score_agent_e2e_v2.py');
const RUNNER_PATH = fileURLToPath(import.meta.url);

type GroupName = 'text' | 'index';
type Language = 'arkts' | 'kotlin' | 'java' | 'swift' | 'objc';

interface SourceFile {
  path: string;
  sha256: string;
  line_count: number;
}

interface RepositorySpec {
  repository_id: string;
  repository_name: string;
  requested_ref: string;
  resolved_commit: string;
  role: 'shell' | 'component' | 'config';
  mount_path: string;
  files: string[];
}

interface SourceGroup {
  language: Language;
  platform: 'harmony' | 'android' | 'ios';
  repository: {
    repository_id: string;
    repository_name: string;
    requested_ref: string;
    resolved_commit: string;
  };
  extra_repositories?: Array<{
    repository_id: string;
    repository_name: string;
    requested_ref: string;
    resolved_commit: string;
  }>;
  source_root: string;
  files: SourceFile[];
  source_manifest_sha256: string;
}

interface Dataset {
  schema_version: number;
  tasks: Array<{
    task_id: string;
    language: Language;
    group: string;
    dimension: string;
    prompt: string;
  }>;
  groups: Record<string, SourceGroup>;
}

interface Provenance {
  schema_version: number;
  dataset_sha256: string;
  groups: Record<string, {
    source_root: string;
    source_manifest_sha256: string;
    repositories: RepositorySpec[];
  }>;
}

function parseArgs(argv: string[]) {
  const get = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const group = get('--group');
  if (group !== 'text' && group !== 'index') throw new Error('必须指定 --group text 或 --group index');
  const output = get('--output');
  if (!output) throw new Error('必须指定 --output 目录');
  const task = get('--task');
  const budgetSeconds = Number(get('--budget-seconds') ?? '180');
  if (!Number.isInteger(budgetSeconds) || budgetSeconds < 10 || budgetSeconds > 900) {
    throw new Error('--budget-seconds 必须是 10..900 的整数');
  }
  return { group: group as GroupName, output: resolve(output), task, budgetSeconds };
}

function sha256(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function fileSha(path: string): Promise<string> {
  return sha256(await readFile(path));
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
  'src/evaluation/live.ts',
  'src/http/conversations.ts',
  'src/model/configuration.ts',
  'src/security/redaction.ts',
];

async function collectFingerprints() {
  const runtimeFiles: Record<string, string> = {};
  for (const rel of RUNTIME_FILES) {
    runtimeFiles[rel] = await fileSha(resolve(REPO_ROOT, 'runtime', rel));
  }
  const protocolFiles: Record<string, string> = {};
  for (const [key, path] of [
    ['protocol', PROTOCOL_PATH],
    ['provenance', PROVENANCE_PATH],
    ['requirements', REQUIREMENTS_PATH],
    ['scorer', SCORER_PATH],
  ] as const) {
    protocolFiles[key] = await fileSha(path);
  }
  return {
    runner: await fileSha(RUNNER_PATH),
    dataset: await fileSha(DATASET_PATH),
    protocol_files: protocolFiles,
    runtime_files: runtimeFiles,
  };
}

async function verifyFrozen(dataset: Dataset, provenance: Provenance): Promise<{ files: number; manifests: Record<string, string> }> {
  const datasetRoot = dirname(DATASET_PATH);
  let count = 0;
  const manifests: Record<string, string> = {};
  for (const [language, group] of Object.entries(dataset.groups)) {
    for (const file of group.files) {
      const digest = await fileSha(resolve(datasetRoot, group.source_root, file.path));
      if (digest !== file.sha256) throw new Error(`冻结源码哈希不匹配: ${language}/${file.path}`);
      count += 1;
    }
    const canonicalFiles = [...group.files]
      .sort((left, right) => left.path.localeCompare(right.path))
      .map(file => ({ line_count: file.line_count, path: file.path, sha256: file.sha256 }));
    const canonical = JSON.stringify(canonicalFiles);
    const manifest = sha256(canonical);
    if (manifest !== group.source_manifest_sha256) throw new Error(`冻结 manifest 哈希不匹配: ${language}`);
    if (provenance.groups[language]?.source_manifest_sha256 !== group.source_manifest_sha256) {
      throw new Error(`来源映射 manifest 不匹配: ${language}`);
    }
    const expected = group.files.map(file => file.path).sort();
    const mapped = provenance.groups[language].repositories.flatMap(repo => repo.files).sort();
    if (JSON.stringify(expected) !== JSON.stringify(mapped)) throw new Error(`来源映射文件集合不匹配: ${language}`);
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

function safeModelStatus(runtime: Awaited<ReturnType<typeof createRuntimeApp>>) {
  const status = runtime.modelConfiguration.status() as Record<string, unknown>;
  return {
    provider: status.provider ?? null,
    provider_name: status.provider_name ?? null,
    model_name: status.model_name ?? null,
    compatibility_mode: status.compatibility_mode ?? null,
  };
}

async function assertOutputDirectoryEmpty(directory: string) {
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

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await assertOutputDirectoryEmpty(args.output);

  const datasetRaw = await readFile(DATASET_PATH);
  const dataset = JSON.parse(datasetRaw.toString('utf8')) as Dataset;
  const provenanceRaw = await readFile(PROVENANCE_PATH);
  const provenance = JSON.parse(provenanceRaw.toString('utf8')) as Provenance;
  const requirementsRaw = await readFile(REQUIREMENTS_PATH);
  const requirements = JSON.parse(requirementsRaw.toString('utf8')) as {
    dataset_sha256: string;
    source_provenance_sha256: string;
  };
  if (dataset.tasks.length !== 10) throw new Error('冻结题库必须包含 10 题');
  if (provenance.schema_version !== 1 || requirements.dataset_sha256 !== sha256(datasetRaw)) {
    throw new Error('v2 协议与冻结题库哈希不匹配');
  }
  if (requirements.source_provenance_sha256 !== sha256(provenanceRaw)) {
    throw new Error('v2 要求清单与来源映射哈希不匹配');
  }
  const tasks = dataset.tasks.filter(task => !args.task || task.task_id === args.task);
  if (!tasks.length) throw new Error(`未找到任务: ${args.task}`);

  const before = await verifyFrozen(dataset, provenance);
  const fingerprints = await collectFingerprints();
  const scratch = await mkdtemp(join(tmpdir(), `harmony-agent-e2e-v2-${args.group}-`));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARMONY_AGENT_CODE_INDEX_MODE: args.group === 'index' ? 'builtin' : 'fast',
    HARMONY_AGENT_CODE_INDEX_COMMAND: '',
  };
  const base = loadRuntimeConfig(env);
  const config = {
    ...base,
    logMcpUrl: '',
    ucenterBaseUrl: '',
    apiMcpUrl: '',
    a2aToken: '',
    opikEnabled: false,
    yachEnabled: false,
    evalSeedDir: '',
    gitlabToken: '',
    packageGitSecret: '',
    mirrorDir: '',
    snapshotGcEnabled: false,
    serveWeb: false,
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
    if (!runtime.modelConfiguration.enabled) throw new Error('模型未配置，真实 Agent 验收不能跳过');
    const model = safeModelStatus(runtime);
    const workspaces: Record<string, { path: string; layout: Record<string, string> }> = {};
    for (const [language, group] of Object.entries(dataset.groups)) {
      const destination = resolve(scratch, 'workspaces', language);
      await mkdir(destination, { recursive: true });
      const layout = await buildCompositeWorkspace(language, group, provenance.groups[language], destination);
      workspaces[language] = { path: destination, layout };
    }
    console.log(JSON.stringify({
      event: 'start',
      group: args.group,
      model,
      dataset_sha256: sha256(datasetRaw),
      source_files_verified_before: before.files,
      protocol_version: 2,
      code_index_mode: config.codeIndexMode,
      code_navigation_enabled: args.group === 'index',
      code_catalog_enabled: false,
      budget_seconds: args.budgetSeconds,
      output: args.output,
    }));

    for (const task of tasks) {
      const sourceGroup = dataset.groups[task.group];
      const provenanceGroup = provenance.groups[task.group];
      if (!sourceGroup || !provenanceGroup) throw new Error(`任务缺少源码组: ${task.task_id}`);
      const workspace = workspaces[task.language];
      const shellRepository = provenanceGroup.repositories.find(repo => repo.role === 'shell');
      if (!shellRepository) throw new Error(`缺少 shell 仓库: ${task.language}`);
      const sourceRepositories = provenanceGroup.repositories.map(repo => ({
        repository_id: repo.repository_id,
        repository_name: repo.repository_name,
        requested_ref: repo.requested_ref,
        resolved_commit: repo.resolved_commit,
        role: repo.role,
        mount_path: repo.mount_path,
      }));
      const conversation = await runtime.store.createConversation({
        title: `Agent E2E v2 ${args.group} ${task.task_id}`,
        channel: 'web',
        platform: sourceGroup.platform,
        product_line: 'xueersi',
        version: shellRepository.requested_ref,
        workspace_path: workspace.path,
        repository_id: shellRepository.repository_id,
        repository_name: shellRepository.repository_name,
        requested_ref: shellRepository.requested_ref,
        resolved_commit: shellRepository.resolved_commit,
        source_repositories: sourceRepositories,
        source_completeness: 'complete',
        source_limitations: [],
      });

      const startedAt = new Date();
      const startedMs = Date.now();
      const events: unknown[] = [];
      const toolTraces: ToolTraceEntry[] = [];
      let result: Awaited<ReturnType<typeof runDiagnosisRound>> | undefined;
      let thrown: string | null = null;
      try {
        result = await runDiagnosisRound({
          store: runtime.store,
          diagnosisAgent: runtime.diagnosisAgent,
          capabilities: runtime.capabilities,
          modelConfiguration: runtime.modelConfiguration,
          conversation,
          content: task.prompt,
          onEvent: async (event) => {
            if (event.type === 'text') events.push({ type: 'text', delta: event.delta });
            else if (event.type === 'tool-start') events.push({ type: 'tool-start', event: event.event });
            else if (event.type === 'tool-end') {
              events.push({
                type: 'tool-end',
                event: event.event,
                evidence_entry_count: Array.isArray((event.evidence_state as { entries?: unknown[] })?.entries)
                  ? (event.evidence_state as { entries: unknown[] }).entries.length
                  : null,
              });
            } else if (event.type === 'completed') {
              events.push({
                type: 'completed', verdict: event.verdict, input_tokens: event.input_tokens,
                output_tokens: event.output_tokens, context_tokens: event.context_tokens ?? null,
                context_cache_read_tokens: event.context_cache_read_tokens ?? null, tool_usage: event.tool_usage,
              });
            } else if (event.type === 'failed') {
              events.push({
                type: 'failed', error: event.error, failure_category: event.failure_category,
                input_tokens: event.input_tokens, output_tokens: event.output_tokens, tool_usage: event.tool_usage,
              });
            }
          },
          options: {
            investigationBudget: { maxSeconds: args.budgetSeconds, maxRemoteCalls: 0 },
            codeNavigationEnabled: args.group === 'index',
            codeCatalogEnabled: false,
            onToolTrace: (entry) => { toolTraces.push(entry); },
            caseArchiveDir: config.caseArchiveDir,
            knowledgeQueryLog: config.knowledgeQueryLog,
          },
        });
      } catch (error) {
        thrown = error instanceof Error ? error.message : String(error);
      }
      const elapsedMs = Date.now() - startedMs;
      const persisted = await runtime.store.getConversation(conversation.id).catch(() => conversation);
      const assistant = result?.assistantMessage
        ?? [...persisted.messages].reverse().find(message => message.role === 'assistant');
      const toolUsage = (assistant?.tool_usage ?? {}) as Record<string, unknown>;
      const failureCategory = typeof toolUsage.failure_category === 'string' ? toolUsage.failure_category : null;
      const row = {
        schema_version: 2,
        group: args.group,
        task_id: task.task_id,
        language: task.language,
        dimension: task.dimension,
        prompt: task.prompt,
        dataset_sha256: sha256(datasetRaw),
        source_manifest_sha256: sourceGroup.source_manifest_sha256,
        fingerprints,
        model,
        config: {
          protocol_version: 2,
          code_index_mode: config.codeIndexMode,
          code_navigation_enabled: args.group === 'index',
          code_catalog_enabled: false,
          budget_seconds: args.budgetSeconds,
          max_remote_calls: 0,
          history_budget_chars: config.historyBudgetChars,
          context_eviction_enabled: config.contextEvictionEnabled,
          context_eviction_budget_tokens: config.contextEvictionBudgetTokens,
        },
        source_bindings: {
          workspace_layout: workspace.layout,
          source_repositories: sourceRepositories,
        },
        conversation_id: conversation.id,
        started_at: startedAt.toISOString(),
        elapsed_ms: elapsedMs,
        terminal: result?.terminal ?? (thrown ? 'failed' : 'unknown'),
        verdict: assistant?.investigation?.verdict ?? null,
        text: assistant?.content ?? '',
        error: thrown ?? assistant?.error ?? null,
        failure_category: failureCategory,
        budget_exceeded: failureCategory === 'cancelled'
          || elapsedMs >= args.budgetSeconds * 1000
          || /收尾时间|工具已关闭|timeout|aborted|中断/.test(String(thrown ?? assistant?.error ?? '')),
        tokens: {
          input_tokens: assistant?.input_tokens ?? null,
          output_tokens: assistant?.output_tokens ?? null,
          context_tokens: assistant?.context_tokens ?? null,
          context_cache_read_tokens: assistant?.context_cache_read_tokens ?? null,
        },
        tool_usage: toolUsage,
        steps: assistant?.steps ?? [],
        tool_traces: toolTraces,
        events,
        evidence_state: persisted.evidence_state,
        investigation: assistant?.investigation ?? null,
        conversation: {
          id: persisted.id,
          platform: persisted.platform,
          workspace_path: persisted.workspace_path,
          repository_id: persisted.repository_id,
          resolved_commit: persisted.resolved_commit,
          source_repositories: persisted.source_repositories,
          messages_count: persisted.messages.length,
        },
      };
      rows.push(row);
      const toolCounts: Record<string, number> = {};
      for (const step of assistant?.steps ?? []) toolCounts[step.tool] = (toolCounts[step.tool] ?? 0) + 1;
      console.log(JSON.stringify({
        event: 'task_done', task_id: task.task_id, terminal: row.terminal, verdict: row.verdict,
        elapsed_ms: elapsedMs, input_tokens: row.tokens.input_tokens, output_tokens: row.tokens.output_tokens,
        tool_counts: toolCounts, tool_trace_entries: toolTraces.length, error: row.error,
      }));
    }

    const after = await verifyFrozen(dataset, provenance);
    if (JSON.stringify(before.manifests) !== JSON.stringify(after.manifests)) {
      throw new Error('运行前后冻结源码 manifest 不一致');
    }
    for (const row of rows) {
      row.frozen_sources_verified_before = true;
      row.frozen_sources_verified_after = true;
      const path = join(args.output, `${row.task_id}.json`);
      await writeFile(path, `${JSON.stringify(row, null, 2)}\n`, { mode: 0o600 });
    }
    const manifestRows = rows.map((row) => ({
      task_id: row.task_id,
      group: row.group,
      terminal: row.terminal,
      verdict: row.verdict,
      elapsed_ms: row.elapsed_ms,
      input_tokens: (row.tokens as Record<string, unknown>).input_tokens,
      output_tokens: (row.tokens as Record<string, unknown>).output_tokens,
      budget_exceeded: row.budget_exceeded,
      tool_counts: (() => {
        const counts: Record<string, number> = {};
        for (const step of row.steps as Array<{ tool: string }>) counts[step.tool] = (counts[step.tool] ?? 0) + 1;
        return counts;
      })(),
      tool_trace_entries: (row.tool_traces as unknown[]).length,
      file: join(args.output, `${row.task_id}.json`),
    }));
    const index = {
      schema_version: 2,
      protocol_id: 'agent-e2e-runner-v2',
      group: args.group,
      dataset_sha256: sha256(datasetRaw),
      provenance_sha256: sha256(provenanceRaw),
      requirements_sha256: sha256(requirementsRaw),
      fingerprints,
      frozen_sources_verified_before: true,
      frozen_sources_verified_after: true,
      verified_source_files_before: before.files,
      verified_source_files_after: after.files,
      manifest_hashes: after.manifests,
      dataset_path: DATASET_PATH,
      model,
      config: {
        code_index_mode: config.codeIndexMode,
        code_navigation_enabled: args.group === 'index',
        code_catalog_enabled: false,
        budget_seconds: args.budgetSeconds,
      },
      runs: manifestRows,
    };
    await writeFile(join(args.output, 'index.json'), `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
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
