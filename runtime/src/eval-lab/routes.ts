import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Hono } from 'hono';
import { z } from 'zod';

import { EvalCaseSchema } from './dataset.js';

import { extractBadcases } from './badcases.js';

import {
  EvalLabBadRequestError,
  EvalLabConflictError,
  EvalLabNotFoundError,
  deleteCase,
  fileContentHash,
  listDatasets,
  readCases,
  upsertCase,
} from './dataset-store.js';
import { aggregateReport, extractAttempts } from './report.js';
import type { RunManager } from './run-manager.js';

const StartRunSchema = z.object({
  // 相对 eval/ 的数据集路径（文件或目录），缺省整个 datasets/ 目录。
  dataset: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, '非法数据集路径')
    .refine((value) => !value.includes('..'), '数据集路径不允许 ..')
    .default('datasets'),
  case_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, '非法题 id').nullish(),
  repeat: z.number().int().min(1).max(50).default(10),
});

/** eval-lab 路由（挂载于 EVAL_LAB_API_MOUNT=/api/eval-lab）：题库 CRUD + 评测 run 管理。 */
export function createEvalLabRoutes(options: {
  datasetsDir: string;
  evalDir: string;
  runManager: RunManager;
  listConversationData?: () => Promise<unknown[]>;
}): Hono {
  const routes = new Hono();
  const dir = options.datasetsDir;
  const runManager = options.runManager;

  const toResponse = (context: { json: (body: unknown, status?: number) => Response }, error: unknown): Response => {
    if (error instanceof EvalLabBadRequestError) return context.json({ error: error.message }, 400);
    if (error instanceof EvalLabNotFoundError) return context.json({ error: error.message }, 404);
    if (error instanceof EvalLabConflictError) return context.json({ error: error.message }, 409);
    const message = error instanceof Error ? error.message : String(error);
    return context.json({ error: message }, 500);
  };

  /**
   * If-Match 乐观锁：去引号后与当前文件字节 sha256 比对，不匹配（含文件不存在）→ 409。
   * 不带 If-Match → 直接放行（向后兼容，现行为不变）。检查在 upsert/delete 调用前执行，
   * 不触碰模块级串行写队列。
   */
  const assertIfMatch = async (file: string, ifMatch: string | undefined): Promise<void> => {
    if (ifMatch === undefined) return;
    const hash = await fileContentHash(dir, file);
    const provided = ifMatch.trim().replace(/^"(.*)"$/, '$1');
    if (hash === null || provided !== hash) {
      throw new EvalLabConflictError('题目已被他人修改，请重取再改');
    }
  };

  routes.get('/datasets', async (context) => {
    try {
      return context.json({ datasets: await listDatasets(dir) });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  // badcase 清单：归档反馈为「失败/模糊」的会话（倒序），供导入为题目草稿。
  routes.get('/badcases', async (context) => {
    if (!options.listConversationData) {
      return context.json({ error: '会话数据未接入（eval-lab 模块未配置 listConversationData）' }, 503);
    }
    try {
      return context.json({ badcases: extractBadcases(await options.listConversationData()) });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.get('/datasets/:file/cases', async (context) => {
    try {
      const file = context.req.param('file');
      const [data, hash] = await Promise.all([readCases(dir, file), fileContentHash(dir, file)]);
      // ETag = 原始文件字节 sha256（标准带引号格式）；404 等错误路径不带 ETag，现行为不变。
      if (hash !== null) context.header('ETag', `"${hash}"`);
      return context.json(data);
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.post('/datasets/:file/cases', async (context) => {
    try {
      const body: unknown = await context.req.json().catch(() => null);
      const parsed = EvalCaseSchema.safeParse(body);
      if (!parsed.success) {
        return context.json({ error: `题目校验失败：${parsed.error.issues.map((issue) => issue.message).join('；')}` }, 400);
      }
      await upsertCase(dir, context.req.param('file'), parsed.data);
      return context.json({ case: parsed.data }, 201);
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.put('/datasets/:file/cases/:id', async (context) => {
    try {
      const file = context.req.param('file');
      // 乐观锁检查必须先于 upsertCase（写队列）调用
      await assertIfMatch(file, context.req.header('If-Match'));
      const body: unknown = await context.req.json().catch(() => null);
      const parsed = EvalCaseSchema.safeParse(body);
      if (!parsed.success) {
        return context.json({ error: `题目校验失败：${parsed.error.issues.map((issue) => issue.message).join('；')}` }, 400);
      }
      await upsertCase(dir, file, parsed.data, context.req.param('id'));
      return context.json({ case: parsed.data });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.delete('/datasets/:file/cases/:id', async (context) => {
    try {
      const file = context.req.param('file');
      // 乐观锁检查必须先于 deleteCase（写队列）调用
      await assertIfMatch(file, context.req.header('If-Match'));
      await deleteCase(dir, file, context.req.param('id'));
      return context.json({ ok: true });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.post('/runs', async (context) => {
    try {
      const body: unknown = await context.req.json().catch(() => ({}));
      const parsed = StartRunSchema.safeParse(body ?? {});
      if (!parsed.success) {
        return context.json({ error: `参数校验失败：${parsed.error.issues.map((issue) => issue.message).join('；')}` }, 400);
      }
      const run = await runManager.start({
        dataset: parsed.data.dataset,
        caseId: parsed.data.case_id ?? null,
        repeat: parsed.data.repeat,
      });
      return context.json({ run }, 201);
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.get('/runs', (context) => context.json({ runs: runManager.list() }));

  routes.get('/runs/:id', async (context) => {
    const run = runManager.get(context.req.param('id'));
    if (!run) return context.json({ error: 'run 不存在' }, 404);
    // 报告聚合与逐遍明细：报告缺失/损坏 → aggregate/attempts 为 null，不影响 run 记录本身。
    let aggregate: ReturnType<typeof aggregateReport> = null;
    let attempts: ReturnType<typeof extractAttempts> = null;
    if (run.report_path) {
      try {
        const reportJson: unknown = JSON.parse(await readFile(resolve(options.evalDir, run.report_path), 'utf8'));
        aggregate = aggregateReport(reportJson);
        attempts = extractAttempts(reportJson);
      } catch {
        aggregate = null;
        attempts = null;
      }
    }
    return context.json({ run, aggregate, attempts });
  });

  routes.post('/runs/:id/cancel', (context) => {
    try {
      return context.json({ run: runManager.cancel(context.req.param('id')) });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  return routes;
}
