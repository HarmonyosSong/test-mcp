import { resolve } from 'node:path';

import type { Hono } from 'hono';

import type { RuntimeConfig } from '../config.js';
import { createEvalLabRoutes } from './routes.js';
import { createRunManager, type RunManager, type RunManagerOptions } from './run-manager.js';

/** Backend mount → /xesapp-agent/api/eval-lab/* */
export const EVAL_LAB_API_MOUNT = '/api/eval-lab';

export type EvalLabModule = {
  routes: Hono;
  runManager: RunManager;
};

/**
 * eval-lab 模块：题库 CRUD（写回 eval/datasets/*.yaml）+ 评测 run 管理（spawn promptfoo 管线）
 * + badcase 导入（归档失败/模糊的会话 → 题目草稿）。
 * 事实源是 YAML 文件与 reports/runs.json；会话数据经 listConversationData 可选注入（生产由 app.ts 接 ProductStore）。
 */
export function createEvalLabModule(options: {
  config: RuntimeConfig;
  datasetsDir?: string;
  evalDir?: string;
  runManagerOptions?: Partial<RunManagerOptions>;
  /** 全量会话原始数据（badcase 提取用）；缺省时 GET /badcases 返回 503。 */
  listConversationData?: () => Promise<unknown[]>;
}): EvalLabModule {
  const evalDir = options.evalDir ?? resolve(options.config.projectRoot, 'eval');
  const datasetsDir = options.datasetsDir ?? resolve(evalDir, 'datasets');
  const runManager = createRunManager({ evalDir, ...options.runManagerOptions });
  return {
    routes: createEvalLabRoutes({
      datasetsDir,
      evalDir,
      runManager,
      ...(options.listConversationData ? { listConversationData: options.listConversationData } : {}),
    }),
    runManager,
  };
}
