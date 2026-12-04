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
 * eval-lab 模块：题库 CRUD（写回 eval/datasets/*.yaml）+ 评测 run 管理（spawn promptfoo 管线）。
 * 无 DB 依赖——事实源是 YAML 文件与 reports/runs.json。
 */
export function createEvalLabModule(options: {
  config: RuntimeConfig;
  datasetsDir?: string;
  evalDir?: string;
  runManagerOptions?: Partial<RunManagerOptions>;
}): EvalLabModule {
  const evalDir = options.evalDir ?? resolve(options.config.projectRoot, 'eval');
  const datasetsDir = options.datasetsDir ?? resolve(evalDir, 'datasets');
  const runManager = createRunManager({ evalDir, ...options.runManagerOptions });
  return { routes: createEvalLabRoutes({ datasetsDir, evalDir, runManager }), runManager };
}
