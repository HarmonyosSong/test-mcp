/**
 * 具体接口场景自适应协查小批量真实会话观测（2026-12-22）。
 *
 * 使用真实 runDiagnosisRound 路径（含 Compass A2A 工具装配）；
 * 固定模型、冻结源码、每轮预算与远程调用上限，记录范围/服务端校验指标、
 * 题面响应、工具轨迹、Token、耗时与答案文本。不修改原始数据或旧实验。
 */
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRuntimeApp } from '../../../runtime/src/app.js';
import { loadRuntimeConfig } from '../../../runtime/src/config.js';
import { runDiagnosisRound } from '../../../runtime/src/diagnosis/run-round.js';
import { FollowupCapacity } from '../../../runtime/src/orchestration/compass-budget.js';
import type { ToolTraceEntry } from '../../../runtime/src/diagnosis/agent.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../../..');
const E2E = resolve(HERE, '..');
const DATASET_PATH = resolve(E2E, 'dataset/tasks.json');
const PROVENANCE_PATH = resolve(E2E, 'protocol-v6/source-provenance.json');
const REQUIREMENTS_PATH = resolve(E2E, 'protocol-v6/requirements.json');
const EXPERIMENT_PATH = resolve(HERE, 'experiment.json');
const RUNNER_PATH = fileURLToPath(import.meta.url);

interface TaskSpec {
  id: string; category: string; question: string; expected_scope: string; expected_a2a_required: boolean;
}
interface ExperimentSpec {
  experiment_id: string; tasks: TaskSpec[];
  repeats: number; planned_runs: Array<{ task_id: string; repeat: number }>;
  budget_seconds: number; max_remote_calls: number; a2a_wait_seconds: number;
  model_expected: { provider: string; model_name: string };
}
interface Dataset {
  groups: Record<string, {
    platform: 'harmony' | 'android' | 'ios';
    source_root: string;
    files: Array<{ path: string; sha256: string; line_count: number }>;
    source_manifest_sha256: string;
  }>;
}
interface Provenance {
  groups: Record<string, {
    repositories: Array<{
      repository_id: string; repository_name: string; requested_ref: string; resolved_commit: string;
      role: 'shell' | 'component' | 'config'; mount_path: string; files: string[];
    }>;
  }>;
}

const sha256 = (value: Buffer | string) => createHash('sha256').update(value).digest('hex');
const fileSha = async (path: string) => sha256(await readFile(path));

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
  'src/diagnosis/investigation-scope.ts', 'src/diagnosis/investigation-plan.ts',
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
      if (await fileSha(resolve(datasetRoot, group.source_root, file.path)) !== file.sha256) {
        throw new Error(`冻结源码哈希不匹配: ${language}/${file.path}`);
      }
      count += 1;
    }
    const canonical = [...group.files].sort((a, b) => a.path.localeCompare(b.path))
      .map(file => ({ line_count: file.line_count, path: file.path, sha256: file.sha256 }));
    const manifest = sha256(JSON.stringify(canonical));
    if (manifest !== group.source_manifest_sha256) throw new Error(`冻结 manifest 哈希不匹配: ${language}`);
    manifests[language] = manifest;
  }
  return { files: count, manifests };
}

async function buildWorkspace(group: Dataset['groups'][string], provenanceGroup: Provenance['groups'][string], destination: string) {
  const datasetRoot = dirname(DATASET_PATH);
  const layout: Record<string, string> = {};
  for (const repo of provenanceGroup.repositories) {
    for (const path of repo.files) {
      const relative = repo.mount_path ? `${repo.mount_path}/${path}` : path;
      const target = resolve(destination, relative);
      await mkdir(dirname(target), { recursive: true });
      await copyFile(resolve(datasetRoot, group.source_root, path), target);
      layout[path] = relative;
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
  const dataset = JSON.parse(await readFile(DATASET_PATH, 'utf8')) as Dataset;
  const provenance = JSON.parse(await readFile(PROVENANCE_PATH, 'utf8')) as Provenance;
  const before = await verifyFrozen(dataset);
  const fp = await fingerprints();
  if (fp.experiment !== sha256(specRaw)) throw new Error('实验规格哈希异常');
  const scratch = await mkdtemp(join(tmpdir(), 'harmony-compass-wait180-'));
  const base = loadRuntimeConfig({
    ...process.env,
    HARMONY_AGENT_CODE_INDEX_MODE: 'builtin',
    HARMONY_AGENT_CODE_INDEX_COMMAND: '',
    HARMONY_AGENT_A2A_WAIT_SECONDS: String(spec.a2a_wait_seconds),
  } as NodeJS.ProcessEnv);
  const config = {
    ...base,
    logMcpUrl: '', ucenterBaseUrl: '', apiMcpUrl: '',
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
    const group = dataset.groups['java'];
    const provenanceGroup = provenance.groups['java'];
    const workspacePath = resolve(scratch, 'workspaces', 'java');
    await mkdir(workspacePath, { recursive: true });
    const layout = await buildWorkspace(group, provenanceGroup, workspacePath);
    const shell = provenanceGroup.repositories.find(repo => repo.role === 'shell');
    if (!shell) throw new Error('缺少 shell 仓');
    const sourceRepositories = provenanceGroup.repositories.map(repo => ({
      repository_id: repo.repository_id, repository_name: repo.repository_name,
      requested_ref: repo.requested_ref, resolved_commit: repo.resolved_commit,
      role: repo.role, mount_path: repo.mount_path,
    }));
    const compassConfigured = base.a2aToken.trim().length > 0;
    console.log(JSON.stringify({
      event: 'start', experiment_id: spec.experiment_id, model,
      compass_configured: compassConfigured, a2a_wait_seconds: base.a2aWaitSeconds,
      max_remote_calls: spec.max_remote_calls, total_runs: spec.planned_runs.length,
    }));
    for (const planned of spec.planned_runs) {
      const task = spec.tasks.find(item => item.id === planned.task_id);
      if (!task) throw new Error(`未知任务: ${planned.task_id}`);
      const repeat = planned.repeat;
      const conversation = await runtime.store.createConversation({
        title: `concrete-obs ${task.id} r${repeat}`,
        channel: 'web',
        platform: group.platform,
        product_line: 'xueersi',
        version: shell.requested_ref,
        workspace_path: workspacePath,
        repository_id: shell.repository_id,
        repository_name: shell.repository_name,
        requested_ref: shell.requested_ref,
        resolved_commit: shell.resolved_commit,
        source_repositories: sourceRepositories,
        source_completeness: 'complete',
        source_limitations: [],
        messages: [],
      });
      const traces: ToolTraceEntry[] = [];
      const events: unknown[] = [];
      const startedAt = new Date();
      const startedMs = Date.now();
      let result: Awaited<ReturnType<typeof runDiagnosisRound>> | undefined;
      let error: string | null = null;
      try {
        result = await runDiagnosisRound({
          store: runtime.store,
          diagnosisAgent: runtime.diagnosisAgent,
          capabilities: runtime.capabilities,
          modelConfiguration: runtime.modelConfiguration,
          conversation,
          content: task.question,
          runId: `concrete-obs-${task.id}-r${repeat}`,
          onEvent: async (event) => {
            if (event.type === 'text') events.push({ type: 'text', delta: event.delta });
            else if (event.type === 'tool-start') events.push({ type: 'tool-start', event: event.event });
            else if (event.type === 'tool-end') events.push({ type: 'tool-end', event: event.event,
              evidence_entry_count: Array.isArray((event.evidence_state as { entries?: unknown[] })?.entries)
                ? (event.evidence_state as { entries: unknown[] }).entries.length : null });
            else if (event.type === 'completed') events.push({ type: 'completed', verdict: event.verdict,
              input_tokens: event.input_tokens, output_tokens: event.output_tokens,
              context_tokens: event.context_tokens ?? null,
              context_cache_read_tokens: event.context_cache_read_tokens ?? null, tool_usage: event.tool_usage });
            else if (event.type === 'failed') events.push({ type: 'failed', error: event.error,
              failure_category: event.failure_category, input_tokens: event.input_tokens,
              output_tokens: event.output_tokens, tool_usage: event.tool_usage });
          },
          options: {
            slotRegistry: runtime.slotRegistry,
            compassAvailable: compassConfigured,
            investigationBudget: { maxSeconds: spec.budget_seconds, maxRemoteCalls: spec.max_remote_calls },
            followupCapacity: new FollowupCapacity(2),
            codeNavigationEnabled: true,
            codeCatalogEnabled: false,
            knowledgeQueryLog: config.knowledgeQueryLog,
            caseArchiveDir: config.caseArchiveDir,
            onToolTrace: entry => { traces.push(entry); },
          },
        });
      } catch (caught) {
        error = caught instanceof Error ? caught.message : String(caught);
      }
      const elapsedMs = Date.now() - startedMs;
      const assistant = result?.assistantMessage;
      const usage = assistant?.tool_usage ?? {};
      const transcript = result?.conversation.messages_state ?? [];
      const fixtureRejections = transcript.flatMap((message: any, index: number) =>
        message?.role === 'user' && index > 0 && typeof message?.content === 'string'
          ? [String(message.content).slice(0, 512)] : []);
      const row = {
        schema_version: 1,
        experiment_id: spec.experiment_id,
        task_id: task.id,
        category: task.category,
        repeat,
        expected_scope: task.expected_scope,
        expected_a2a_required: task.expected_a2a_required,
        question: task.question,
        model,
        fingerprints: fp,
        config: {
          budget_seconds: spec.budget_seconds,
          max_remote_calls: spec.max_remote_calls,
          a2a_wait_seconds: base.a2aWaitSeconds,
          compass_configured: compassConfigured,
          code_index_mode: config.codeIndexMode,
          code_navigation_enabled: true,
          code_catalog_enabled: false,
        },
        source_bindings: { workspace_layout: layout, source_repositories: sourceRepositories },
        conversation_id: conversation.id,
        run_id: result?.runId ?? null,
        started_at: startedAt.toISOString(),
        elapsed_ms: elapsedMs,
        terminal: result?.terminal ?? 'failed',
        verdict: assistant?.status === 'completed' && assistant.investigation?.verdict
          ? assistant.investigation.verdict : null,
        text: result?.text ?? assistant?.content ?? '',
        error: error ?? assistant?.error ?? null,
        compass_followup_pending: result?.compassFollowupPending ?? false,
        tokens: {
          input_tokens: assistant?.input_tokens ?? null,
          output_tokens: assistant?.output_tokens ?? null,
          context_tokens: assistant?.context_tokens ?? null,
          context_cache_read_tokens: assistant?.context_cache_read_tokens ?? null,
        },
        tool_usage: usage,
        fixture_rejections: fixtureRejections,
        steps: assistant?.steps ?? [],
        tool_traces: traces,
        events,
        evidence_state: result?.conversation.evidence_state ?? conversation.evidence_state,
        messages_state: result?.conversation.messages_state ?? [],
        consultations: result?.conversation.consultations ?? conversation.consultations ?? [],
        slot_audit: result?.conversation.slot_audit ?? conversation.slot_audit ?? [],
        frozen_sources_verified_before: true,
        frozen_sources_verified_after: true,
      };
      rows.push(row);
      console.log(JSON.stringify({
        event: 'run_done', task_id: task.id, category: task.category, repeat,
        expected_scope: task.expected_scope, terminal: row.terminal, verdict: row.verdict,
        elapsed_ms: elapsedMs,
        server_consult_required: usage.server_consult_required ?? 0,
        server_consult_called: usage.server_consult_called ?? 0,
        server_consult_recovered: usage.server_consult_recovered ?? 0,
        server_consult_fallbacks: usage.server_consult_fallbacks ?? 0,
        server_claim_downgraded: usage.server_claim_downgraded ?? 0,
        server_claim_without_remote_evidence: usage.server_claim_without_remote_evidence ?? 0,
        slot_audit_task_ids: (result?.conversation.slot_audit ?? conversation.slot_audit ?? []).map((a: any) => a.taskId ?? null),
        slot_audit_states: (result?.conversation.slot_audit ?? conversation.slot_audit ?? []).map((a: any) => a.state ?? null),
        model_requests: usage.model_requests ?? null,
        tool_counts: assistant?.steps?.reduce((all: Record<string, number>, step: any) => {
          all[step.tool] = (all[step.tool] ?? 0) + 1; return all;
        }, {}),
      }));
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
      fingerprints: fp,
      verified_source_files_before: before.files,
      verified_source_files_after: after.files,
      frozen_sources_verified_before: true,
      frozen_sources_verified_after: true,
      model,
      compass_configured: compassConfigured,
      a2a_wait_seconds: base.a2aWaitSeconds,
      runs: rows.map(row => ({
        task_id: row.task_id, category: row.category, repeat: row.repeat, expected_scope: row.expected_scope,
        terminal: row.terminal, verdict: row.verdict, elapsed_ms: row.elapsed_ms,
        server_consult_required: (row.tool_usage as Record<string, unknown>).server_consult_required ?? 0,
        server_consult_called: (row.tool_usage as Record<string, unknown>).server_consult_called ?? 0,
        server_consult_recovered: (row.tool_usage as Record<string, unknown>).server_consult_recovered ?? 0,
        server_consult_fallbacks: (row.tool_usage as Record<string, unknown>).server_consult_fallbacks ?? 0,
        server_claim_downgraded: (row.tool_usage as Record<string, unknown>).server_claim_downgraded ?? 0,
        server_claim_without_remote_evidence: (row.tool_usage as Record<string, unknown>).server_claim_without_remote_evidence ?? 0,
        slot_audit: (row as Record<string, unknown>).slot_audit ?? [],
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
