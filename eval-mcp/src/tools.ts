/**
 * MCP 工具定义（薄包 eval-lab API）：zod 入参、返回 JSON 文本；
 * 服务端错误（401/409 等）以 isError + 原消息透传给调用方，不做业务加工。
 */
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import { stringify as stringifyYaml } from 'yaml';
import { z } from 'zod';

import type { EvalClient, EvalCaseBody } from './client.js';
import { DEFAULT_DRAFT_FILE, autoDraft, writeFileAtomic } from './draft.js';

export type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

export type EvalToolDefinition = {
  name: string;
  description: string;
  /** zod raw shape，供 MCP SDK registerTool 生成 JSON Schema。 */
  inputSchema: z.ZodRawShape;
  execute: (args: Record<string, unknown>) => Promise<ToolResult>;
};

/** 题目 body 宽松 schema：字段原样透传，校验权威在服务端（不复制 EvalCaseSchema）。 */
const caseBodySchema = z.object({ id: z.string().optional() }).passthrough();

/** 组装单个工具：入参 zod 校验；成功返回 JSON 文本，失败 isError + 原错误消息。 */
function defineTool<S extends z.ZodRawShape>(
  name: string,
  description: string,
  schema: z.ZodObject<S>,
  run: (args: z.infer<z.ZodObject<S>>) => Promise<unknown>,
): EvalToolDefinition {
  return {
    name,
    description,
    inputSchema: schema.shape,
    execute: async (args) => {
      const parsed = schema.parse(args);
      try {
        const result = await run(parsed);
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return { isError: true, content: [{ type: 'text', text: message }] };
      }
    },
  };
}

/**
 * sync_pull 编排：GET 全部数据集内容 → yaml 包重序列化 → 原子写 targetDir 本地镜像。
 * 镜像为语义副本（服务端无原始字节端点，格式差异可接受）；只含参评题——
 * 草稿/过期题在 skipped 里只有 {id, reason} 没有 body，不写盘（计数随清单返回供调用方知悉）。
 * git commit 由调用方 agent 用本地权限做（MCP 不碰 git）。
 */
async function syncPull(client: EvalClient, targetDir: string): Promise<unknown> {
  const data = (await client.listDatasets()) as { datasets?: Array<{ file: string }> };
  await mkdir(targetDir, { recursive: true });
  const files: Array<{ file: string; case_count: number; skipped_count: number }> = [];
  for (const { file } of data.datasets ?? []) {
    // Reviewed case questions may contain private incident details and remain local.
    if (file === 'reviewed.yaml') continue;
    // 防御：只允许 basename（服务端已白名单，这里再挡一道路径穿越）
    if (file.includes('/') || file.includes('\\') || file.includes('..')) throw new Error(`非法题库文件名：${file}`);
    const { cases, skipped } = await client.listCases(file);
    await writeFileAtomic(join(targetDir, file), stringifyYaml(cases));
    files.push({ file, case_count: cases.length, skipped_count: Array.isArray(skipped) ? skipped.length : 0 });
  }
  return { targetDir, files };
}

export function buildTools(client: EvalClient): EvalToolDefinition[] {
  return [
    defineTool(
      'cases_list',
      '列出线上题库：不带 file 返回数据集文件清单；带 file 返回该文件题目（cases/skipped）及响应 ETag（用于 If-Match 乐观锁）。',
      z.object({ file: z.string().optional().describe('数据集文件名（相对 datasets/，如 a.yaml）；缺省列出全部数据集') }),
      async (args) => (args.file === undefined ? client.listDatasets() : client.listCases(args.file)),
    ),
    defineTool(
      'cases_get',
      '按 id 读取参评题、待复核草稿或过期题，返回文件当前 ETag 供带锁更新。',
      z.object({
        file: z.string().describe('数据集文件名'),
        id: z.string().describe('题目 id'),
      }),
      async (args) => client.getCase(args.file, args.id),
    ),
    defineTool(
      'cases_upsert',
      '新建/更新题目：不带 if_match 仅新建（POST，id 已存在返回 409，不做 upsert）；更新须带 if_match（list/get 返回的 ETag）走 PUT 乐观锁，版本冲突返回 409 原消息。',
      z.object({
        file: z.string().describe('数据集文件名'),
        case: caseBodySchema.describe('完整题目 body（EvalCase：id/question/gold 等），服务端校验'),
        if_match: z.string().optional().describe('可选 If-Match 头值（ETag，含引号），带上则要求 case.id 且走 PUT'),
      }),
      async (args) => client.upsertCase(args.file, args.case as EvalCaseBody, args.if_match),
    ),
    defineTool(
      'cases_delete',
      '删除题目；可选 if_match（ETag）做乐观锁，冲突返回 409 原消息。',
      z.object({
        file: z.string().describe('数据集文件名'),
        id: z.string().describe('题目 id'),
        if_match: z.string().optional().describe('可选 If-Match 头值（ETag，含引号）'),
      }),
      async (args) => client.deleteCase(args.file, args.id, args.if_match),
    ),
    defineTool(
      'run_start',
      '启动评测 run：dataset 缺省整个 datasets/ 目录；case_id 限定单题；repeat 为重复遍数（服务端默认 10）。',
      z.object({
        dataset: z.string().optional().describe('数据集路径（文件或目录，相对 eval/）'),
        case_id: z.string().optional().describe('限定单题 id'),
        repeat: z.number().int().positive().optional().describe('重复遍数'),
      }),
      async (args) => client.startRun({ dataset: args.dataset, case_id: args.case_id, repeat: args.repeat }),
    ),
    defineTool(
      'run_status',
      '查询 run 状态（返回 run/aggregate/attempts；报告未生成时 aggregate/attempts 为 null）。',
      z.object({ id: z.string().describe('run id') }),
      async (args) => client.getRun(args.id),
    ),
    defineTool(
      'run_cancel',
      '取消运行中的 run。',
      z.object({ id: z.string().describe('run id') }),
      async (args) => client.cancelRun(args.id),
    ),
    defineTool(
      'report_get',
      '取 run 评测报告（aggregate 聚合 + attempts 逐遍明细，随 run 详情端点返回）。',
      z.object({ id: z.string().describe('run id') }),
      async (args) => client.getReport(args.id),
    ),
    defineTool(
      'badcases_list',
      '列出线上 badcase（归档失败/模糊反馈的会话，feedback_at 倒序）。question 为 500 字符展示截断值，全文题干用 badcase_fetch 取。',
      z.object({ scope: z.literal('turn').optional().describe('传 turn 按回答列出，省略时每会话只列最新失败或模糊反馈。') }),
      async (args) => client.listBadcases(args.scope),
    ),
    defineTool(
      'badcase_fetch',
      '取单个 badcase 详情：全文题干（不截断）+ 完整排查链路 trace，供导入为评测题。',
      z.object({
        conversation_id: z.string().describe('会话 id（badcases_list 返回的 conversation_id）'),
        message_id: z.string().trim().min(1).optional().describe('逐轮导入时传清单中的回答 id，避免取到其他轮。'),
      }),
      async (args) => client.getBadcase(args.conversation_id, args.message_id),
    ),
    defineTool(
      'capture_log_fixtures',
      '为指定题目捕获源会话的日志工具观测 fixture（评测精确回放）：trace 主源 + offload 补超大结果 + inputSchema 快照，返回 entries 与 full/truncated/dropped 计数。题目须已存在（否则 404）；观测数据未接入返回 503 原消息。',
      z.object({
        file: z.string().describe('数据集文件名'),
        case_id: z.string().describe('题目 id（须已存在）'),
        message_id: z.string().trim().min(1).optional().describe('源回答 id。优先使用 badcase_fetch 的 message_id，只捕获该轮日志。'),
        conversation_id: z.string().describe('源会话 id（badcases_list 返回的 conversation_id，或存为评测题时的会话 id）'),
      }),
      async (args) => client.captureLogFixtures(args.file, args.case_id, args.conversation_id, args.message_id),
    ),
    defineTool(
      'sync_pull',
      '全量拉取线上题库写本地 YAML 镜像（yaml 重序列化的语义副本，原子写 tmp+rename），返回文件清单。只含参评题（草稿/过期题不写盘，计数见 skipped_count）；git commit 由调用方 agent 做。',
      z.object({ targetDir: z.string().min(1).describe('本地镜像目录（不存在则创建），如 eval/datasets') }),
      async (args) => syncPull(client, args.targetDir),
    ),
    defineTool(
      'badcase_auto_draft',
      '自动草稿：逐轮读取失败或模糊反馈，按回答去重并补录遗漏轮次，原步骤仅存 draft_source.trace，人工确认后才写入 gold.trace。取详情全文建占位草稿题（root_cause「（待人工补」开头，服务端不参评）→ 原子写新水位。只 POST 新建，不改既有题；gold 待人工补齐后自动恢复参评。校验类永久失败（HTTP 400，如空题干）逐条隔离记入 skipped_permanent 并越过；瞬时失败（网络/409/5xx）停止且水位不动。',
      z.object({
        watermarkFile: z.string().min(1).describe('水位文件路径（记录已处理的最大 feedback_at；缺失视为首次全量）'),
        file: z.string().optional().describe(`草稿落库的数据集文件名（缺省 ${DEFAULT_DRAFT_FILE}）`),
      }),
      async (args) => autoDraft(client, { watermarkFile: args.watermarkFile, file: args.file }),
    ),
  ];
}
