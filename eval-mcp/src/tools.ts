/**
 * MCP 工具定义（薄包 eval-lab API）：zod 入参、返回 JSON 文本；
 * 服务端错误（401/409 等）以 isError + 原消息透传给调用方，不做业务加工。
 */
import { z } from 'zod';

import type { EvalClient, EvalCaseBody } from './client.js';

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
      '按 id 取单题（含所在文件当前 ETag，供后续带锁更新/删除）。',
      z.object({
        file: z.string().describe('数据集文件名'),
        id: z.string().describe('题目 id'),
      }),
      async (args) => client.getCase(args.file, args.id),
    ),
    defineTool(
      'cases_upsert',
      '新增/更新题目：不带 if_match 走 POST upsert；带 if_match（list/get 返回的 ETag）走 PUT 乐观锁更新，版本冲突返回 409 原消息。',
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
  ];
}