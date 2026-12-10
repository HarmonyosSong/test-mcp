import { Hono } from 'hono';

import type { AuthVariables } from '../auth/index.js';
import type { ContactResolver } from '../channels/yach/contacts.js';
import { evalRunEventBus, type EvalRunSseEvent } from './events.js';
import {
  resolveEvalOperatorNames,
  resolveOperatorNameForImport,
} from './resolve-operator-names.js';
import { startEvalRun, type EvalRunnerDeps } from './runner.js';
import {
  EvalConflictError,
  EvalNotFoundError,
  EvalUnprocessableError,
  toPublicEvalCase,
  type EvalStore,
} from './store.js';
import type { ZeusOnlineBugRow } from './types.js';
import {
  fetchZeusOnlineBugs,
  isValidDateYmd,
  openedAtFromMs,
  zeusDetailUrl,
  ZeusOnlineBugError,
  type ZeusOnlineBugConfig,
} from './zeus.js';

export type BugEvaluationRoutesDeps = {
  store: EvalStore;
  zeus: ZeusOnlineBugConfig;
  /** 与用量统计同款：工号 → 姓名（本地登录 displayName 常等于工号）。 */
  contactResolver?: ContactResolver;
  /** 未注入时 POST /run 返回 503（模型/诊断依赖未齐）。 */
  runner?: EvalRunnerDeps;
};

function asBugId(value: string | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

function streamHeaders(): Headers {
  return new Headers({
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
  });
}

function ssePayload(event: EvalRunSseEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function createBugEvaluationRoutes(deps: BugEvaluationRoutesDeps) {
  const app = new Hono<{ Variables: AuthVariables }>();

  app.get('/source', async (context) => {
    const startDate = context.req.query('startDate')?.trim() || '';
    const endDate = context.req.query('endDate')?.trim() || '';
    if (!isValidDateYmd(startDate) || !isValidDateYmd(endDate)) {
      return context.json({ detail: 'startDate/endDate 需为 YYYY-MM-DD' }, 422);
    }
    if (startDate > endDate) {
      return context.json({ detail: 'startDate 不能晚于 endDate' }, 422);
    }

    try {
      const [remote, importedIds] = await Promise.all([
        fetchZeusOnlineBugs(deps.zeus, { startDate, endDate }),
        deps.store.listImportedBugIds(),
      ]);
      const items = remote.map((row) => {
        const bugId = String(row.id);
        return {
          bug_id: bugId,
          imported: importedIds.has(bugId),
          title: String(row.title ?? `bug-${bugId}`),
          status: row.status == null ? null : String(row.status),
          module_name: row.moduleName == null ? null : String(row.moduleName),
          assigned_user: row.assignedUser == null ? null : String(row.assignedUser),
          resolution: row.resolution == null ? null : String(row.resolution),
          reason: row.reason == null ? null : String(row.reason),
          solution_desc: row.solutionDesc == null ? null : String(row.solutionDesc),
          steps: row.steps == null ? null : String(row.steps),
          bug_type: row.type == null ? null : String(row.type),
          feedback_count:
            typeof row.feedbackCount === 'number'
              ? row.feedbackCount
              : row.feedbackCount == null
                ? null
                : Number(row.feedbackCount),
          opened_at: openedAtFromMs(
            typeof row.openedDate === 'number' ? row.openedDate : undefined,
          ),
          zeus_detail_url: zeusDetailUrl(bugId),
          /** 入库时原样回传给 import */
          source_row: row,
        };
      });
      return context.json({
        product_id: deps.zeus.productId,
        start_date: startDate,
        end_date: endDate,
        items,
      });
    } catch (error) {
      if (error instanceof ZeusOnlineBugError) {
        return context.json({ detail: error.message }, error.status);
      }
      throw error;
    }
  });

  app.post('/source/:bugId/import', async (context) => {
    const bugId = asBugId(context.req.param('bugId'));
    if (!bugId) return context.json({ detail: 'bugId 无效' }, 422);

    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ detail: '请求体需为 JSON' }, 422);
    }
    if (!body || typeof body !== 'object') {
      return context.json({ detail: '请求体无效' }, 422);
    }
    const row = body as ZeusOnlineBugRow;
    if (String(row.id) !== bugId) {
      return context.json({ detail: 'path bugId 与 body.id 不一致' }, 422);
    }

    const identity = context.get('identity');
    try {
      const importedByName = await resolveOperatorNameForImport(
        {
          subject: identity?.subject ?? null,
          displayName: identity?.displayName?.trim() || null,
        },
        deps.contactResolver,
      );
      const imported = await deps.store.importBug(row, {
        productId: deps.zeus.productId,
        importedBy: identity?.subject ?? null,
        importedByName,
      });
      return context.json(
        {
          ...imported,
          zeus_detail_url: zeusDetailUrl(imported.bug_id),
        },
        201,
      );
    } catch (error) {
      if (error instanceof EvalConflictError) {
        return context.json({ detail: error.message }, 409);
      }
      throw error;
    }
  });

  app.delete('/source/:bugId', async (context) => {
    const bugId = asBugId(context.req.param('bugId'));
    if (!bugId) return context.json({ detail: 'bugId 无效' }, 422);
    try {
      await deps.store.deleteBug(bugId);
      return context.json({ ok: true, bug_id: bugId });
    } catch (error) {
      if (error instanceof EvalNotFoundError) {
        return context.json({ detail: error.message }, 404);
      }
      throw error;
    }
  });

  app.get('/cases', async (context) => {
    const cases = await deps.store.listCases();
    if (deps.contactResolver) {
      await resolveEvalOperatorNames(cases, deps.contactResolver, (bugId, name) =>
        deps.store.updateImportedByName(bugId, name),
      );
    }
    return context.json({ items: cases });
  });

  app.post('/cases/manual', async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ detail: '请求体需为 JSON' }, 422);
    }
    if (!body || typeof body !== 'object') {
      return context.json({ detail: '请求体无效' }, 422);
    }
    const payload = body as Record<string, unknown>;
    const asOptionalText = (value: unknown): string | null =>
      typeof value === 'string' ? value : null;

    const identity = context.get('identity');
    try {
      const importedByName = await resolveOperatorNameForImport(
        {
          subject: identity?.subject ?? null,
          displayName: identity?.displayName?.trim() || null,
        },
        deps.contactResolver,
      );
      const created = await deps.store.createManualBug(
        {
          title: typeof payload.title === 'string' ? payload.title : '',
          module_name: asOptionalText(payload.module_name),
          description: typeof payload.description === 'string' ? payload.description : '',
          reason: typeof payload.reason === 'string' ? payload.reason : '',
        },
        {
          productId: deps.zeus.productId,
          importedBy: identity?.subject ?? null,
          importedByName,
        },
      );
      return context.json(
        {
          ...toPublicEvalCase(created),
          latest_run: null,
        },
        201,
      );
    } catch (error) {
      if (error instanceof EvalUnprocessableError) {
        return context.json({ detail: error.message }, 422);
      }
      throw error;
    }
  });

  app.get('/cases/:bugId', async (context) => {
    const bugId = asBugId(context.req.param('bugId'));
    if (!bugId) return context.json({ detail: 'bugId 无效' }, 422);
    const item = await deps.store.getSourceBug(bugId);
    if (!item) return context.json({ detail: `未找到已入库记录: ${bugId}` }, 404);
    return context.json(toPublicEvalCase(item));
  });

  app.put('/cases/:bugId/clean', async (context) => {
    const bugId = asBugId(context.req.param('bugId'));
    if (!bugId) return context.json({ detail: 'bugId 无效' }, 422);

    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ detail: '请求体需为 JSON' }, 422);
    }
    if (!body || typeof body !== 'object') {
      return context.json({ detail: '请求体无效' }, 422);
    }
    const payload = body as { description?: unknown; reason?: unknown };
    const description = typeof payload.description === 'string' ? payload.description : '';
    const reason = typeof payload.reason === 'string' ? payload.reason : '';

    try {
      const saved = await deps.store.saveClean(bugId, { description, reason });
      return context.json(toPublicEvalCase(saved));
    } catch (error) {
      if (error instanceof EvalNotFoundError) {
        return context.json({ detail: error.message }, 404);
      }
      if (error instanceof EvalUnprocessableError) {
        return context.json({ detail: error.message }, 422);
      }
      throw error;
    }
  });

  app.get('/cases/:bugId/runs', async (context) => {
    const bugId = asBugId(context.req.param('bugId'));
    if (!bugId) return context.json({ detail: 'bugId 无效' }, 422);
    try {
      const runs = await deps.store.listRuns(bugId);
      return context.json({ bug_id: bugId, items: runs });
    } catch (error) {
      if (error instanceof EvalNotFoundError) {
        return context.json({ detail: error.message }, 404);
      }
      throw error;
    }
  });

  app.delete('/runs/:runId', async (context) => {
    const runId = context.req.param('runId')?.trim();
    if (!runId) return context.json({ detail: 'runId 无效' }, 422);
    try {
      const deleted = await deps.store.deleteRun(runId);
      return context.json({ ok: true, ...deleted });
    } catch (error) {
      if (error instanceof EvalNotFoundError) {
        return context.json({ detail: error.message }, 404);
      }
      throw error;
    }
  });

  app.post('/cases/:bugId/run', async (context) => {
    const bugId = asBugId(context.req.param('bugId'));
    if (!bugId) return context.json({ detail: 'bugId 无效' }, 422);
    if (!deps.runner) {
      return context.json({ detail: '评测执行依赖未就绪（模型/诊断未配置）' }, 503);
    }

    const identity = context.get('identity');
    try {
      const { run, conversationId } = await startEvalRun(deps.runner, {
        bugId,
        createdBy: identity?.subject ?? null,
        ownerDisplayName: identity?.displayName?.trim() || null,
      });
      return context.json(
        {
          run_id: run.id,
          conversation_id: conversationId,
          eval_status: run.eval_status,
          run_no: run.run_no,
          agent_input: run.agent_input,
        },
        202,
      );
    } catch (error) {
      if (error instanceof EvalNotFoundError) {
        return context.json({ detail: error.message }, 404);
      }
      if (error instanceof EvalUnprocessableError) {
        return context.json({ detail: error.message }, 422);
      }
      if (error instanceof Error && error.message.includes('模型设置')) {
        return context.json({ detail: error.message }, 409);
      }
      throw error;
    }
  });

  app.get('/runs/:runId/events', async (context) => {
    const runId = context.req.param('runId')?.trim();
    if (!runId) return context.json({ detail: 'runId 无效' }, 422);

    const existing = await deps.store.getRun(runId);
    if (!existing) return context.json({ detail: `未找到评测记录: ${runId}` }, 404);

    const requestSignal = context.req.raw.signal;
    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        const encoder = new TextEncoder();
        let closed = false;
        let unsubscribe = () => {};
        let keepalive: ReturnType<typeof setInterval> | undefined;
        const send = (chunk: string) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            closed = true;
          }
        };
        const close = () => {
          if (closed) return;
          closed = true;
          unsubscribe();
          if (keepalive) clearInterval(keepalive);
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        const push = (event: EvalRunSseEvent) => {
          send(ssePayload(event));
          if (event.type === 'completed' || event.type === 'failed') {
            close();
          }
        };

        // 先订阅再回读，避免开跑极快完成时漏掉终态事件。
        unsubscribe = evalRunEventBus.subscribe(runId, push);
        keepalive = setInterval(() => {
          if (!closed) send(': keepalive\n\n');
        }, 10_000);

        const latest = (await deps.store.getRun(runId)) ?? existing;
        if (latest.eval_status === 'completed') {
          push({ type: 'completed', run: latest });
        } else if (latest.eval_status === 'failed') {
          push({ type: 'failed', run: latest });
        } else {
          send(ssePayload({ type: 'started', run: latest }));
        }

        if (requestSignal.aborted) {
          close();
        } else {
          requestSignal.addEventListener('abort', close, { once: true });
        }
      },
      cancel() {
        // client disconnected
      },
    });

    return new Response(body, { headers: streamHeaders() });
  });

  return app;
}
