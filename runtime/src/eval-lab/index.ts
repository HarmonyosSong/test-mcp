import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import type { Hono } from 'hono';

import type { RuntimeConfig } from '../config.js';
import type { RemoteSyncOptions } from './remote-sync.js';
import type { FetchLogToolSchemas } from './log-fixture-io.js';
import { createEvalLabRoutes } from './routes.js';
import { createRunManager, type RunManager, type RunManagerOptions } from './run-manager.js';

/** Backend mount → /xesapp-agent/api/eval-lab/* */
export const EVAL_LAB_API_MOUNT = '/api/eval-lab';

export type EvalLabModule = {
  routes: Hono;
  runManager: RunManager;
};

/**
 * 题库播种（卷化布局支撑）：生产持久卷随容器重建为空时，从镜像内置播种层恢复题库。
 * - 仅空目录（含不存在）触发；非空一律不动，避免覆盖生产卷上已有题库；
 * - seedDir 缺省/不存在/无题库文件 → no-op（不建目录，维持路由按需创建的现行为）；
 * - 只拷顶层题库文件（.yaml/.yml，与 listDatasets 过滤一致），不拷其他文件与子目录；
 * - 同步 fs API：保持 createEvalLabModule 同步签名，返回前播种已完成（启动期一次性拷贝，代价可忽略）。
 */
function seedDatasetsDir(datasetsDir: string, seedDir: string | undefined): void {
  if (!seedDir || !existsSync(seedDir)) return;
  if (existsSync(datasetsDir) && readdirSync(datasetsDir).length > 0) return;
  const seeds = readdirSync(seedDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.ya?ml$/.test(entry.name))
    .map((entry) => entry.name);
  if (seeds.length === 0) return;
  mkdirSync(datasetsDir, { recursive: true });
  for (const name of seeds) {
    copyFileSync(join(seedDir, name), join(datasetsDir, name));
  }
}

/**
 * eval-lab 模块：题库 CRUD（写回 eval/datasets/*.yaml）+ 评测 run 管理（spawn promptfoo 管线）
 * + badcase 导入（归档失败/模糊的会话 → 题目草稿）。
 * 事实源是 YAML 文件与 reports/runs.json；会话数据经 listConversationData 可选注入（生产由 app.ts 接 ProductStore）。
 */
export function createEvalLabModule(options: {
  config: RuntimeConfig;
  datasetsDir?: string;
  evalDir?: string;
  /** 镜像内置题库播种层：datasetsDir 不存在或为空目录时复制其中全部题库 YAML；缺省/不存在 → no-op。 */
  seedDir?: string;
  runManagerOptions?: Partial<RunManagerOptions>;
  /** 全量会话原始数据（badcase 提取用）；缺省时 GET /badcases 返回 503。 */
  listConversationData?: () => Promise<unknown[]>;
  /** 线上同步源（单副本拉取）；缺省/未配置时 POST /sync-pull 报 400。 */
  remoteSync?: RemoteSyncOptions;
  /** 会话观测根目录（config.mastraObservabilityDir）；与 offloadDir 任一缺省时捕获端点报 503。 */
  observabilityDir?: string;
  /** evidence-offload 根目录（resolve(config.dataDir,'evidence-offload')）。 */
  offloadDir?: string;
  /** 真 log-mcp 地址（config.logMcpUrl，抓 inputSchema 快照）；缺省时 tool_schemas 为空对象。 */
  logMcpUrl?: string;
  /** schema 抓取注入点（测试不触网）；缺省走 MCPClient tools/list。 */
  fetchLogToolSchemas?: FetchLogToolSchemas;
}): EvalLabModule {
  const evalDir = options.evalDir ?? resolve(options.config.projectRoot, 'eval');
  const datasetsDir = options.datasetsDir ?? resolve(evalDir, 'datasets');
  seedDatasetsDir(datasetsDir, options.seedDir);
  const runManager = createRunManager({
    evalDir,
    ...options.runManagerOptions,
    // 评测子进程强制 local 模式：harness 以 loopback 免登驱动进程内 HTTP，生产 SSO（RUN_MODE=server）下也必须成立。
    // 只注入子进程 env（spawnEnv 通道），主进程 RUN_MODE 不受影响；local 放在展开之后保证不被覆盖。
    spawnEnv: { ...options.runManagerOptions?.spawnEnv, HARMONY_AGENT_RUN_MODE: 'local' },
  });
  return {
    routes: createEvalLabRoutes({
      datasetsDir,
      caseArchiveDir: options.config.caseArchiveDir,
      evalDir,
      runManager,
      ...(options.listConversationData ? { listConversationData: options.listConversationData } : {}),
      ...(options.remoteSync ? { remoteSync: options.remoteSync } : {}),
      ...(options.observabilityDir ? { observabilityDir: options.observabilityDir } : {}),
      ...(options.offloadDir ? { offloadDir: options.offloadDir } : {}),
      ...(options.logMcpUrl ? { logMcpUrl: options.logMcpUrl } : {}),
      ...(options.fetchLogToolSchemas ? { fetchLogToolSchemas: options.fetchLogToolSchemas } : {}),
    }),
    runManager,
  };
}
