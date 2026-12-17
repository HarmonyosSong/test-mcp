import { access, readdir } from 'node:fs/promises';
import { delimiter, resolve } from 'node:path';

/**
 * 评测前置自检（spec §6.2）：环境缺项明确报错不硬跑。
 * 每项检查返回 null=通过，string=错误描述；runPreflight 聚合全部失败项一次抛出。
 * http/spawn/文件系统均经 io 注入，测试不触网不触盘。
 */

export type PreflightCheck = { name: string; run: () => Promise<string | null> };

export type PreflightIo = {
  fetcher?: typeof fetch;
  exists?: (path: string) => Promise<boolean>;
  /** 读取目录内容（生产 preflight 校验镜像非空用）；测试注入不触盘。 */
  readdir?: (path: string) => Promise<string[]>;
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

/**
 * 默认检查集：镜像目录、log-mcp、judge 端点（要求返回非空文本）、知识 MCP 目录。
 * EVAL_PRODUCTION_PREFLIGHT=1 时追加生产能力检查（镜像非空、jadx 在位），缺项报「生产能力缺项」。
 */
export function defaultPreflightChecks(
  env: NodeJS.ProcessEnv,
  projectRoot: string,
  io: PreflightIo = {},
): PreflightCheck[] {
  const fetcher = io.fetcher ?? fetch;
  const exists = io.exists ?? defaultExists;
  const readDir = io.readdir ?? ((path: string) => readdir(path));
  // env 里的路径多为相对值（.env 按仓库根书写），而 promptfoo 的 cwd 是 eval/：一律锚到 projectRoot。
  const fromRoot = (path: string) => resolve(projectRoot, path);
  const mirrorDir = fromRoot(env.HARMONY_AGENT_MIRROR_DIR ?? '.data/mirrors');
  const knowledgeRoot = fromRoot(env.HARMONY_AGENT_KNOWLEDGE_ROOT ?? 'knowledge');
  const judgeBaseUrl = env.OPENAI_BASE_URL ?? '';
  const judgeApiKey = env.OPENAI_API_KEY ?? '';

  const checks: PreflightCheck[] = [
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
        let response: Response;
        try {
          response = await fetcher(`${judgeBaseUrl}/chat/completions`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${judgeApiKey}` },
            body: JSON.stringify({
              model: 'qwen4-max',
              messages: [{ role: 'user', content: '回复 ok' }],
              // 推理模型会先消耗 completion budget；8 token 探针可 HTTP 200 但没有可用文本。
              max_tokens: 256,
            }),
            signal: AbortSignal.timeout(30_000),
          });
        } catch {
          return 'judge 端点不可达';
        }
        if (!response.ok) return `judge 端点异常：HTTP ${response.status}`;
        let payload: {
          choices?: Array<{ message?: { content?: unknown } }>;
        };
        try {
          payload = await response.json();
        } catch {
          return 'judge 端点未返回 JSON';
        }
        const content = payload.choices?.[0]?.message?.content;
        return typeof content === 'string' && content.trim()
          ? null
          : 'judge 端点未返回非空文本';
      },
    },
  ];

  // 生产口径开关：线上容器要能跑评测且与本地分数可比，诊断能力（镜像内容、反编译工具）必须在位。
  // 开关未开时不追加任何检查，行为与现状完全一致。
  if (env.EVAL_PRODUCTION_PREFLIGHT === '1') {
    // 反编译配置沿用 runtime/src/config.ts 既有字段 HARMONY_AGENT_JADX_PATH（缺省 'jadx' 按 PATH 查找）。
    const jadxCommand = env.HARMONY_AGENT_JADX_PATH?.trim() || 'jadx';
    checks.push(
      {
        name: '生产能力：镜像内容',
        run: async () => {
          if (!(await exists(mirrorDir))) return `生产能力缺项：镜像目录不存在：${mirrorDir}`;
          let entries: string[];
          try {
            entries = await readDir(mirrorDir);
          } catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            return `生产能力缺项：镜像目录不可读：${mirrorDir}（${reason}）`;
          }
          return entries.length > 0 ? null : `生产能力缺项：镜像目录为空：${mirrorDir}`;
        },
      },
      {
        name: '生产能力：jadx 反编译',
        run: async () => {
          // 带路径分隔符→按仓库根解析（与镜像目录同口径）；裸命令→与 runtime 一致按 PATH 逐目录查找。
          if (jadxCommand.includes('/')) {
            const jadxPath = fromRoot(jadxCommand);
            return (await exists(jadxPath))
              ? null
              : `生产能力缺项：jadx 不存在：${jadxPath}（请安装 jadx 或配置 HARMONY_AGENT_JADX_PATH）`;
          }
          for (const dir of (env.PATH ?? '').split(delimiter)) {
            if (dir && (await exists(resolve(dir, jadxCommand)))) return null;
          }
          return `生产能力缺项：PATH 中未找到 ${jadxCommand}（请安装 jadx 或配置 HARMONY_AGENT_JADX_PATH）`;
        },
      },
    );
  }

  return checks;
}
