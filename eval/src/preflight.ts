import { access } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * 评测前置自检（spec §6.2）：环境缺项明确报错不硬跑。
 * 每项检查返回 null=通过，string=错误描述；runPreflight 聚合全部失败项一次抛出。
 * http/spawn/文件系统均经 io 注入，测试不触网不触盘。
 */

export type PreflightCheck = { name: string; run: () => Promise<string | null> };

export type PreflightIo = {
  fetcher?: typeof fetch;
  exists?: (path: string) => Promise<boolean>;
};

export async function runPreflight(checks: PreflightCheck[]): Promise<void> {
  const failures: string[] = [];
  for (const check of checks) {
    let problem: string | null;
    try {
      problem = await check.run();
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error);
    }
    if (problem) failures.push(`${check.name}: ${problem}`);
  }
  if (failures.length > 0) {
    throw new Error(`评测前置自检未通过：\n${failures.join('\n')}`);
  }
}

const defaultExists = async (path: string): Promise<boolean> => {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
};

/** 默认检查集：镜像目录、log-mcp、judge 端点（1-token 探针）、知识 MCP 目录。 */
export function defaultPreflightChecks(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  io: PreflightIo = {},
): PreflightCheck[] {
  const fetcher = io.fetcher ?? fetch;
  const exists = io.exists ?? defaultExists;
  // env 里的路径多为相对值（.env 按仓库根书写），而 promptfoo 的 cwd 是 eval/：一律锚到 projectRoot。
  const fromRoot = (path: string) => resolve(projectRoot, path);
  const mirrorDir = fromRoot(env.HARMONY_AGENT_MIRROR_DIR ?? '.data/mirrors');
  const knowledgeRoot = fromRoot(env.HARMONY_AGENT_KNOWLEDGE_ROOT ?? 'knowledge');
  const judgeBaseUrl = env.OPENAI_BASE_URL ?? '';
  const judgeApiKey = env.OPENAI_API_KEY ?? '';

  return [
    {
      name: '仓库镜像目录',
      run: async () => (await exists(mirrorDir)) ? null : `镜像目录不存在：${mirrorDir}`,
    },
    {
      name: '知识 MCP',
      run: async () => (await exists(resolve(projectRoot, 'mcp_server'))) && (await exists(knowledgeRoot))
        ? null
        : 'mcp_server 或知识库目录缺失',
    },
    {
      name: 'log-mcp',
      run: async () => {
        try {
          const response = await fetcher('http://127.0.0.1:8766/', { signal: AbortSignal.timeout(3000) });
          return response.status < 500 ? null : `log-mcp 响应异常：HTTP ${response.status}`;
        } catch {
          return 'log-mcp 不可达（127.0.0.1:8766）';
        }
      },
    },
    {
      name: 'judge 端点（qwen4-max）',
      run: async () => {
        if (!judgeBaseUrl || !judgeApiKey) return 'OPENAI_BASE_URL/OPENAI_API_KEY 未配置';
        try {
          const response = await fetcher(`${judgeBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${judgeApiKey}` },
            body: JSON.stringify({
              model: 'qwen4-max',
              messages: [{ role: 'user', content: '回复 ok' }],
              max_tokens: 8,
            }),
            signal: AbortSignal.timeout(30_000),
          });
          return response.ok ? null : `judge 端点异常：HTTP ${response.status}`;
        } catch {
          return 'judge 端点不可达';
        }
      },
    },
  ];
}
