/**
 * 真实 Agent 端到端运行器（文本组 / 索引组）。
 *
 * 运行方式（在仓库根目录）：
 *   runtime/node_modules/.bin/tsx experiments/agent_e2e/run_agent_e2e.ts \
 *     --group text --output experiments/agent_e2e/raw/2026-12-18/text
 *
 * 走真实 runtime：loadRuntimeConfig -> createRuntimeApp -> ProductStore 创建独立会话
 * -> runDiagnosisRound -> DiagnosisAgent.stream -> Repository MCP / 本地源码工具。
 * 两组使用同一模型、同一冻结源码、同一预算；仅源码工具面不同。
 */
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createRuntimeApp } from '../../runtime/src/app.js';
import { loadRuntimeConfig } from '../../runtime/src/config.js';
import { runDiagnosisRound } from '../../runtime/src/diagnosis/run-round.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '../..');

type GroupName = 'text' | 'index';
type Language = 'arkts' | 'kotlin' | 'java' | 'swift' | 'objc';

interface Task {
  task_id: string;
  language: Language;
  group: string;
  dimension: string;
  prompt: string;
  reference_answer: string;
}

interface SourceFile {
  path: string;
  sha256: string;
  line_count: number;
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
  source_root: string;
  files: SourceFile[];
  source_manifest_sha256: string;
}

interface Dataset {
  schema_version: number;
  tasks: Task[];
  groups: Record<string, SourceGroup>;
}

function parseArgs(argv: string[]) {
  const get = (name: string): string | undefined => {
    const index = argv.indexOf(name);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  const group = get('--group');
  if (group !== 'text' && group !== 'index') {
    throw new Error('必须指定 --group text 或 --group index');
  }
  const output = get('--output');
  if (!output) throw new Error('必须指定 --output 目录');
  const task = get('--task');
  const budgetSeconds = Number(get('--budget-seconds') ?? '180');
  if (!Number.isInteger(budgetSeconds) || budgetSeconds < 10 || budgetSeconds > 900) {
    throw new Error('--budget-seconds 必须是 10..900 的整数');
  }
  return { group: group as GroupName, output: resolve(output), task, budgetSeconds };
}

function sha256Bytes(value: Buffer | string): string {
  return createHash('sha256').update(value).digest('hex');
}

async function loadAndVerifyDataset(datasetPath: string) {
  const raw = await readFile(datasetPath);
  const dataset = JSON.parse(raw.toString('utf8')) as Dataset;
  if (dataset.schema_version !== 1 || dataset.tasks.length !== 10) {
    throw new Error('冻结题库 schema 或题目数量不符');
  }
  const datasetRoot = dirname(datasetPath);
  for (const [language, group] of Object.entries(dataset.groups)) {
    for (const file of group.files) {
      const content = await readFile(resolve(datasetRoot, group.source_root, file.path));
      const digest = sha256Bytes(content);
      if (digest !== file.sha256) {
        throw new Error(`冻结源码哈希不匹配: ${language}/${file.path}`);
      }
    }
  }
  return { dataset, datasetRaw: raw, datasetRoot };
}

function safeModelStatus(runtime: Awaited<ReturnType<typeof createRuntimeApp>>) {
  const status = runtime.modelConfiguration.status() as Record<string, unknown>;
  // 只记录非敏感模型身份字段，绝不读取或输出密钥。
  return {
    provider: status.provider ?? null,
    provider_name: status.provider_name ?? null,
    model_name: status.model_name ?? null,
    compatibility_mode: status.compatibility_mode ?? null,
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const datasetPath = resolve(HERE, 'dataset/tasks.json');
  const { dataset, datasetRaw, datasetRoot } = await loadAndVerifyDataset(datasetPath);
  const tasks = dataset.tasks.filter(task => !args.task || task.task_id === args.task);
  if (!tasks.length) throw new Error(`未找到任务: ${args.task}`);

  await mkdir(args.output, { recursive: true });
  const scratch = await mkdtemp(join(tmpdir(), `harmony-agent-e2e-${args.group}-`));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HARMONY_AGENT_CODE_INDEX_MODE: args.group === 'index' ? 'builtin' : 'fast',
    HARMONY_AGENT_CODE_INDEX_COMMAND: '',
  };
  const base = loadRuntimeConfig(env);
  const config = {
    ...base,
    // 隔离评测：关闭业务日志、外部协查、远程导出与快照 GC，避免碰真实 .data。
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
    dataDir: resolve(scratch, 'data'),
    databaseUrl: `file:${resolve(scratch, 'data', 'runtime.db')}`,
    knowledgeQueryLog: resolve(scratch, 'knowledge-queries.jsonl'),
    caseArchiveDir: resolve(scratch, 'cases'),
    snapshotDir: resolve(scratch, 'snapshots'),
    mastraObservabilityDir: resolve(scratch, 'observability'),
  };

  let runtime: Awaited<ReturnType<typeof createRuntimeApp>> | undefined;
  const manifestRows: Array<Record<string, unknown>> = [];
  try {
    runtime = await createRuntimeApp(config);
    if (!runtime.modelConfiguration.enabled) throw new Error('模型未配置，真实 Agent 验收不能跳过');
    const model = safeModelStatus(runtime);
    console.log(JSON.stringify({
      event: 'start',
      group: args.group,
      model,
      dataset_sha256: sha256Bytes(datasetRaw),
      code_index_mode: config.codeIndexMode,
      code_navigation_enabled: args.group === 'index',
      code_catalog_enabled: args.group === 'index',
      budget_seconds: args.budgetSeconds,
      output: args.output,
    }));

    for (const task of tasks) {
      const sourceGroup = dataset.groups[task.group];
      if (!sourceGroup) throw new Error(`任务缺少源码组: ${task.task_id}`);
      const sourceDir = resolve(datasetRoot, sourceGroup.source_root);
      const repo = sourceGroup.repository;
      const conversation = await runtime.store.createConversation({
        title: `Agent E2E ${args.group} ${task.task_id}`,
        channel: 'web',
        platform: sourceGroup.platform,
        product_line: 'xueersi',
        version: repo.requested_ref,
        workspace_path: sourceDir,
        repository_id: repo.repository_id,
        repository_name: repo.repository_name,
        requested_ref: repo.requested_ref,
        resolved_commit: repo.resolved_commit,
        source_repositories: [{
          repository_id: repo.repository_id,
          repository_name: repo.repository_name,
          requested_ref: repo.requested_ref,
          resolved_commit: repo.resolved_commit,
          role: 'shell' as const,
          mount_path: '',
        }],
        source_completeness: 'complete',
        source_limitations: [],
      });

      const startedAt = new Date();
      const startedMs = Date.now();
      const events: unknown[] = [];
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
            if (event.type === 'text') {
              events.push({ type: 'text', delta: event.delta });
            } else if (event.type === 'tool-start') {
              events.push({ type: 'tool-start', event: event.event });
            } else if (event.type === 'tool-end') {
              events.push({
                type: 'tool-end',
                event: event.event,
                evidence_entry_count: Array.isArray((event.evidence_state as { entries?: unknown[] })?.entries)
                  ? (event.evidence_state as { entries: unknown[] }).entries.length
                  : null,
              });
            } else if (event.type === 'completed') {
              events.push({
                type: 'completed',
                verdict: event.verdict,
                input_tokens: event.input_tokens,
                output_tokens: event.output_tokens,
                context_tokens: event.context_tokens ?? null,
                context_cache_read_tokens: event.context_cache_read_tokens ?? null,
                tool_usage: event.tool_usage,
              });
            } else if (event.type === 'failed') {
              events.push({
                type: 'failed',
                error: event.error,
                failure_category: event.failure_category,
                input_tokens: event.input_tokens,
                output_tokens: event.output_tokens,
                tool_usage: event.tool_usage,
              });
            }
          },
          options: {
            investigationBudget: { maxSeconds: args.budgetSeconds, maxRemoteCalls: 0 },
            codeNavigationEnabled: args.group === 'index',
            codeCatalogEnabled: args.group === 'index',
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
      const failureCategory = typeof toolUsage.failure_category === 'string'
        ? toolUsage.failure_category
        : null;
      const row = {
        schema_version: 1,
        group: args.group,
        task_id: task.task_id,
        language: task.language,
        dimension: task.dimension,
        prompt: task.prompt,
        dataset_sha256: sha256Bytes(datasetRaw),
        source_manifest_sha256: sourceGroup.source_manifest_sha256,
        model,
        config: {
          code_index_mode: config.codeIndexMode,
          code_navigation_enabled: args.group === 'index',
          code_catalog_enabled: args.group === 'index',
          budget_seconds: args.budgetSeconds,
          max_remote_calls: 0,
          history_budget_chars: config.historyBudgetChars,
          context_eviction_enabled: config.contextEvictionEnabled,
          context_eviction_budget_tokens: config.contextEvictionBudgetTokens,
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
        events,
        evidence_state: persisted.evidence_state,
        investigation: assistant?.investigation ?? null,
        source_root: sourceGroup.source_root,
        conversation: {
          id: persisted.id,
          platform: persisted.platform,
          workspace_path: persisted.workspace_path,
          repository_id: persisted.repository_id,
          resolved_commit: persisted.resolved_commit,
          messages_count: persisted.messages.length,
        },
      };
      const path = join(args.output, `${task.task_id}.json`);
      await writeFile(path, `${JSON.stringify(row, null, 2)}\n`, { mode: 0o600 });
      const toolCounts: Record<string, number> = {};
      for (const step of assistant?.steps ?? []) {
        toolCounts[step.tool] = (toolCounts[step.tool] ?? 0) + 1;
      }
      manifestRows.push({
        task_id: task.task_id,
        group: args.group,
        terminal: row.terminal,
        verdict: row.verdict,
        elapsed_ms: elapsedMs,
        input_tokens: row.tokens.input_tokens,
        output_tokens: row.tokens.output_tokens,
        budget_exceeded: row.budget_exceeded,
        tool_counts: toolCounts,
        file: path,
      });
      console.log(JSON.stringify({
        event: 'task_done',
        task_id: task.task_id,
        terminal: row.terminal,
        verdict: row.verdict,
        elapsed_ms: elapsedMs,
        input_tokens: row.tokens.input_tokens,
        output_tokens: row.tokens.output_tokens,
        tool_counts: toolCounts,
        error: row.error,
      }));
    }

    const index = {
      schema_version: 1,
      group: args.group,
      dataset_sha256: sha256Bytes(datasetRaw),
      dataset_path: datasetPath,
      model,
      config: {
        code_index_mode: config.codeIndexMode,
        code_navigation_enabled: args.group === 'index',
        code_catalog_enabled: args.group === 'index',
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
