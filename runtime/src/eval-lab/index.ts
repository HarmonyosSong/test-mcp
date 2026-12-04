import { resolve } from 'node:path';

import type { Hono } from 'hono';

import type { RuntimeConfig } from '../config.js';
import { createEvalLabRoutes } from './routes.js';

/** Backend mount → /xesapp-agent/api/eval-lab/* */
export const EVAL_LAB_API_MOUNT = '/api/eval-lab';

export type EvalLabModule = {
  routes: Hono;
};

/**
 * eval-lab 模块：题库 CRUD（写回 eval/datasets/*.yaml）+ 评测 run 管理（Task 3 追加）。
 * 无 DB 依赖——事实源是 YAML 文件与 runs.json。
 */
export function createEvalLabModule(options: {
  config: RuntimeConfig;
  datasetsDir?: string;
}): EvalLabModule {
  const datasetsDir = options.datasetsDir ?? resolve(options.config.projectRoot, 'eval/datasets');
  return { routes: createEvalLabRoutes({ datasetsDir }) };
}
