import { Hono } from 'hono';

import { EvalCaseSchema } from './dataset.js';

import {
  EvalLabBadRequestError,
  EvalLabConflictError,
  EvalLabNotFoundError,
  deleteCase,
  listDatasets,
  readCases,
  upsertCase,
} from './dataset-store.js';

/** eval-lab 题库 CRUD 路由（挂载于 EVAL_LAB_API_MOUNT=/api/eval-lab）。 */
export function createEvalLabRoutes(options: { datasetsDir: string }): Hono {
  const routes = new Hono();
  const dir = options.datasetsDir;

  const toResponse = (context: { json: (body: unknown, status?: number) => Response }, error: unknown): Response => {
    if (error instanceof EvalLabBadRequestError) return context.json({ error: error.message }, 400);
    if (error instanceof EvalLabNotFoundError) return context.json({ error: error.message }, 404);
    if (error instanceof EvalLabConflictError) return context.json({ error: error.message }, 409);
    const message = error instanceof Error ? error.message : String(error);
    return context.json({ error: message }, 500);
  };

  routes.get('/datasets', async (context) => {
    try {
      return context.json({ datasets: await listDatasets(dir) });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.get('/datasets/:file/cases', async (context) => {
    try {
      return context.json(await readCases(dir, context.req.param('file')));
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
      const body: unknown = await context.req.json().catch(() => null);
      const parsed = EvalCaseSchema.safeParse(body);
      if (!parsed.success) {
        return context.json({ error: `题目校验失败：${parsed.error.issues.map((issue) => issue.message).join('；')}` }, 400);
      }
      await upsertCase(dir, context.req.param('file'), parsed.data, context.req.param('id'));
      return context.json({ case: parsed.data });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.delete('/datasets/:file/cases/:id', async (context) => {
    try {
      await deleteCase(dir, context.req.param('file'), context.req.param('id'));
      return context.json({ ok: true });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  return routes;
}
