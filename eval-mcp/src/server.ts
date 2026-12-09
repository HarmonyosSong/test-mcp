/**
 * eval-mcp 入口：本地 stdio MCP server，薄包生产 eval-lab HTTP API。
 * 配置来自环境变量 EVAL_REMOTE_BASE_URL / EVAL_SERVICE_TOKEN，缺配置启动即报错。
 */
import { pathToFileURL } from 'node:url';

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { createEvalClient } from './client.js';
import { buildTools } from './tools.js';

/** 从环境变量解析配置；缺任一项立即抛错（启动失败，不进入 stdio 服务）。 */
export function configFromEnv(env: Record<string, string | undefined>): { baseUrl: string; token: string } {
  const baseUrl = env.EVAL_REMOTE_BASE_URL;
  const token = env.EVAL_SERVICE_TOKEN;
  if (!baseUrl || !baseUrl.trim()) {
    throw new Error('缺少配置：环境变量 EVAL_REMOTE_BASE_URL（eval-lab API 地址，含 origin+appPrefix）');
  }
  if (!token || !token.trim()) {
    throw new Error('缺少配置：环境变量 EVAL_SERVICE_TOKEN（eval-lab 服务令牌）');
  }
  return { baseUrl, token };
}

async function main(): Promise<void> {
  const client = createEvalClient(configFromEnv(process.env));
  const server = new McpServer({ name: 'eval-mcp', version: '0.1.0' });
  for (const tool of buildTools(client)) {
    server.registerTool(
      tool.name,
      { description: tool.description, inputSchema: tool.inputSchema },
      (args) => tool.execute(args),
    );
  }
  await server.connect(new StdioServerTransport());
}

// 仅直接运行（node dist/src/server.js / tsx src/server.ts）时启动；被测试 import 时不自动启动。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
