import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Hono } from 'hono';
import { z } from 'zod';

import { reviewQuality } from '../evaluation/review-quality.js';
import { collectReviewedDrafts, currentReviewedCause, REVIEWED_FILE } from './reviewed-drafts.js';
import { EvalCaseSchema } from './dataset.js';

import { badcaseDetailOf, extractBadcases } from './badcases.js';

import {
  EvalLabBadRequestError,
  EvalLabConflictError,
  EvalLabNotFoundError,
  appendReviewedDrafts,
  deleteCase,
  listDatasets,
  readCase,
  readCases,
  upsertCase,
} from './dataset-store.js';
import { aggregateReport, extractAttempts } from './report.js';
import { syncPullFromRemote, type RemoteSyncOptions } from './remote-sync.js';
import {
  captureConversationLogFixtures,
  readFixtureFile,
  type FetchLogToolSchemas,
} from './log-fixture-io.js';
import type { RunManager } from './run-manager.js';

const StartRunSchema = z.object({
  // 相对 eval/ 的数据集路径（文件或目录），缺省整个 datasets/ 目录。
  dataset: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/, '非法数据集路径')
    .refine((value) => !value.includes('..'), '数据集路径不允许 ..')
    .default('datasets'),
  case_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, '非法题 id').nullish(),
  repeat: z.number().int().min(1).max(50).default(10),
});

/** 捕获日志 fixture 请求体：conversation_id 白名单与题 id 同口径（拼路径，挡穿越）。 */
const CaptureLogFixturesSchema = z.object({
  message_id: z.string().trim().min(1).optional(),
  conversation_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, '非法会话 id').refine((value) => !value.includes('..'), '会话 id 不允许 ..'),
});

/** eval-lab 路由（挂载于 EVAL_LAB_API_MOUNT=/api/eval-lab）：题库 CRUD + 评测 run 管理。 */
export function createEvalLabRoutes(options: {
  datasetsDir: string;
  caseArchiveDir?: string;
  evalDir: string;
  runManager: RunManager;
  listConversationData?: () => Promise<unknown[]>;
  /** 线上同步源（单副本拉取）；缺省时 POST /sync-pull 报未配置。 */
  remoteSync?: RemoteSyncOptions;
  /** 会话观测根目录（trace 主源）；与 offloadDir 任一缺省时捕获端点报 503。 */
  observabilityDir?: string;
  /** evidence-offload 根目录（超大结果补充源）。 */
  offloadDir?: string;
  /** 真 log-mcp 地址（抓 inputSchema 快照）；缺省时 tool_schemas 为空对象。 */
  logMcpUrl?: string;
  /** schema 抓取注入点（测试不触网）；缺省走 MCPClient tools/list。 */
  fetchLogToolSchemas?: FetchLogToolSchemas;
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
   * If-Match 头 → expectedHash（trim + 去首尾双引号）；头缺失 → undefined = 不带锁（现行为）。
   * 比对在 store 写队列内执行（队内 CAS），此处只做值转换，不做队外预检（TOCTOU）。
   */
  const ifMatchToHash = (ifMatch: string | undefined): string | undefined =>
    ifMatch === undefined ? undefined : ifMatch.trim().replace(/^"(.*)"$/, '$1');

  // 线上同步（单副本拉取）：远端覆盖本地同名题库文件，本地独有保留；未配置远端 → 400。
  routes.post('/sync-pull', async (context) => {
    try {
      if (!options.remoteSync?.baseUrl || !options.remoteSync.token) {
        throw new EvalLabBadRequestError('未配置 EVAL_REMOTE_BASE_URL/EVAL_SERVICE_TOKEN，无法从线上同步');
      }
      const sync = await syncPullFromRemote({
        remoteBaseUrl: options.remoteSync.baseUrl,
        token: options.remoteSync.token,
        datasetsDir: dir,
        ...(options.remoteSync.fetcher ? { fetcher: options.remoteSync.fetcher } : {}),
      });
      return context.json({ sync });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.get('/review-quality', async (context) => {
    if (!options.caseArchiveDir) return context.json({ error: '未配置案例归档目录' }, 503);
    context.header('Cache-Control', 'no-store');
    try {
      return context.json(await reviewQuality(options.caseArchiveDir));
    } catch {
      return context.json({ error: '读取复核统计失败' }, 503);
    }
  });

  routes.post('/reviewed-drafts', async (context) => {
    if (!options.caseArchiveDir) return context.json({ error: '未配置案例归档目录' }, 503);
    try {
      const { drafts, unconfirmed, invalid } = await collectReviewedDrafts(options.caseArchiveDir);
      const created = await appendReviewedDrafts(dir, drafts);
      return context.json({ file: REVIEWED_FILE, created, existing: drafts.length - created, unconfirmed, invalid });
    } catch (error) {
      return toResponse(context, error);
    }
  });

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
      return context.json({ badcases: extractBadcases(await options.listConversationData(), context.req.query('scope') === 'turn') });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  // badcase 详情（badcase_fetch）：题干 + 完整排查链路一次取回，供本地 MCP 导入成评测题。
  routes.get('/badcases/:conversationId', async (context) => {
    if (!options.listConversationData) {
      return context.json({ error: '会话数据未接入（eval-lab 模块未配置 listConversationData）' }, 503);
    }
    try {
      const detail = badcaseDetailOf(await options.listConversationData(), context.req.param('conversationId'), context.req.query('message_id'));
      if (!detail) return context.json({ error: 'badcase 不存在（会话 id 不存在或未归档失败/模糊反馈）' }, 404);
      return context.json({ badcase: detail });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.get('/datasets/:file/cases', async (context) => {
    try {
      // 单读：同一份文件字节产 body 与 ETag（标准带引号格式）；404 等错误路径不带 ETag，现行为不变。
      const { hash, ...data } = await readCases(dir, context.req.param('file'));
      context.header('ETag', `"${hash}"`);
      return context.json(data);
    } catch (error) {
      return toResponse(context, error);
    }
  });

  // Keep skipped bodies out of bulk listing and sync. The reviewer explicitly opens one item.
  routes.get('/datasets/:file/cases/:id', async (context) => {
    try {
      const { hash, ...data } = await readCase(dir, context.req.param('file'), context.req.param('id'));
      if (data.case.draft_source?.review_digest && context.req.query('review') === 'true') {
        context.header('Cache-Control', 'no-store');
        context.header('ETag', `"${hash}"`);
        return context.json({ ...data, reviewed_cause: await currentReviewedCause(options.caseArchiveDir, data.case) ?? null });
      }
      context.header('ETag', `"${hash}"`);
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
      const saved = await upsertCase(dir, context.req.param('file'), parsed.data);
      return context.json({ case: saved }, 201);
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
      // If-Match → expectedHash，CAS 在写队列内执行（不匹配 → 409「题目已被他人修改，请重取再改」）
      const saved = await upsertCase(dir, context.req.param('file'), parsed.data, context.req.param('id'),
        ifMatchToHash(context.req.header('If-Match')), {
          archiveDir: options.caseArchiveDir, manual: context.req.header('X-Review-Mode') === 'manual',
        });
      return context.json({ case: saved });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  routes.delete('/datasets/:file/cases/:id', async (context) => {
    try {
      // If-Match → expectedHash，CAS 在写队列内执行
      await deleteCase(dir, context.req.param('file'), context.req.param('id'), ifMatchToHash(context.req.header('If-Match')));
      return context.json({ ok: true });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  // 捕获源会话日志工具观测为 fixture（A 方案精确回放）：trace 主源 + offload 补超大结果 + inputSchema 快照。
  routes.post('/datasets/:file/cases/:id/capture-log-fixtures', async (context) => {
    if (!options.observabilityDir || !options.offloadDir) {
      return context.json({ error: '会话观测数据未接入（eval-lab 模块未配置 observabilityDir/offloadDir）' }, 503);
    }
    try {
      const body: unknown = await context.req.json().catch(() => null);
      const parsed = CaptureLogFixturesSchema.safeParse(body);
      if (!parsed.success) {
        return context.json({ error: `参数校验失败：${parsed.error.issues.map((issue) => issue.message).join('；')}` }, 400);
      }
      const caseId = context.req.param('id');
      // 题存在性校验：fixture 必须挂在题库真实题目上；cases+skipped 全集都算存在——
      // badcase 占位草稿（gold 待人工补）与过期题归 skipped，但同样允许捕获（建题自动捕获核心链路）。
      const { cases, skipped } = await readCases(dir, context.req.param('file'));
      if (!cases.some((item) => item.id === caseId) && !skipped.some((item) => item.id === caseId)) {
        throw new EvalLabNotFoundError(`题目不存在：${caseId}`);
      }
      const fixtures = await captureConversationLogFixtures({
        datasetsDir: dir,
        caseId,
        conversationId: parsed.data.conversation_id,
        messageId: parsed.data.message_id,
        observabilityDir: options.observabilityDir,
        offloadDir: options.offloadDir,
        ...(options.logMcpUrl ? { logMcpUrl: options.logMcpUrl } : {}),
        ...(options.fetchLogToolSchemas ? { fetchToolSchemas: options.fetchLogToolSchemas } : {}),
      });
      return context.json({ fixtures });
    } catch (error) {
      return toResponse(context, error);
    }
  });

  // fixture 摘要（题目表单展示 N 条 full/M 条 truncated）：无 fixture 文件 → null（现行为零变化）。
  routes.get('/datasets/:file/cases/:id/log-fixtures', async (context) => {
    try {
      const fixture = await readFixtureFile(dir, context.req.param('id'));
      if (!fixture) return context.json({ fixtures: null });
      return context.json({
        fixtures: {
          full_count: fixture.entries.filter((entry) => entry.fidelity === 'full').length,
          truncated_count: fixture.entries.filter((entry) => entry.fidelity === 'truncated').length,
          dropped_count: fixture.dropped.length,
          captured_at: fixture.captured_at,
        },
      });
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
