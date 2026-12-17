import assert from 'node:assert/strict';
import test from 'node:test';

import { defaultPreflightChecks, runPreflight, type PreflightCheck } from '../src/preflight.js';

/** 前置自检聚合（Task 1）：全部通过才放行，失败项聚合报错。 */

test('全部检查通过（null）时 resolve', async () => {
  const checks: PreflightCheck[] = [
    { name: '镜像目录', run: async () => null },
    { name: 'log-mcp', run: async () => null },
  ];
  await runPreflight(checks);
});

test('任一失败即 reject，错误聚合全部失败项名称', async () => {
  const checks: PreflightCheck[] = [
    { name: '镜像目录', run: async () => '目录不存在' },
    { name: 'log-mcp', run: async () => null },
    { name: 'judge 端点', run: async () => '连接拒绝' },
  ];
  await assert.rejects(
    () => runPreflight(checks),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes('镜像目录') && message.includes('judge 端点') && !message.includes('log-mcp:');
    },
  );
});

test('检查自身抛异常按失败处理（消息进聚合）', async () => {
  const checks: PreflightCheck[] = [
    { name: 'judge 端点', run: async () => { throw new Error('网络不可达'); } },
  ];
  await assert.rejects(() => runPreflight(checks), /judge 端点.*网络不可达/);
});

test('defaultPreflightChecks：相对 env 路径按 projectRoot 解析，且镜像读 HARMONY_AGENT_MIRROR_DIR', async () => {
  const seen: string[] = [];
  const checks = defaultPreflightChecks(
    {
      // custom/mirrors 与默认值 .data/mirrors 不同：若读错变量名或漏解析，断言都会炸。
      HARMONY_AGENT_MIRROR_DIR: 'custom/mirrors',
      HARMONY_AGENT_KNOWLEDGE_ROOT: 'knowledge',
    },
    '/repo',
    { exists: async (path) => { seen.push(path); return true; } },
  );
  const byName = new Map(checks.map((check) => [check.name, check]));
  assert.equal(await byName.get('仓库镜像目录')!.run(), null);
  assert.equal(await byName.get('知识 MCP')!.run(), null);
  assert.ok(seen.includes('/repo/custom/mirrors'), `seen=${seen.join(',')}`);
  assert.ok(seen.includes('/repo/mcp_server'), `seen=${seen.join(',')}`);
  assert.ok(seen.includes('/repo/knowledge'), `seen=${seen.join(',')}`);
});

/**
 * 生产 preflight（Task 7）：EVAL_PRODUCTION_PREFLIGHT=1 时追加生产能力检查
 * （镜像目录非空、jadx 反编译工具在位），缺项报错文案含「生产能力缺项」。
 * 反编译配置沿用 runtime/src/config.ts 既有字段 HARMONY_AGENT_JADX_PATH（缺省 'jadx' 按 PATH 查找）。
 */

/** 生产口径 env：judge 配置齐全，jadx 用带路径的相对值（锚到 projectRoot）。 */
const productionEnv = {
  EVAL_PRODUCTION_PREFLIGHT: '1',
  HARMONY_AGENT_MIRROR_DIR: 'custom/mirrors',
  HARMONY_AGENT_JADX_PATH: 'tools/jadx/bin/jadx',
  OPENAI_BASE_URL: 'http://judge.local/v1',
  OPENAI_API_KEY: 'test-key',
};

/** 全部外部依赖通过的 io：judge 探针返回可用文本，readdir 结果可覆写。 */
const passingIo = (overrides: {
  exists?: (path: string) => Promise<boolean>;
  readdir?: (path: string) => Promise<string[]>;
} = {}) => ({
  fetcher: async () => Response.json({ choices: [{ message: { content: 'ok' } }] }, { status: 200 }),
  exists: overrides.exists ?? (async () => true),
  readdir: overrides.readdir ?? (async () => ['some-repo']),
});

test('judge 探针拒绝 HTTP 200 但无文本内容的响应', async () => {
  const checks = defaultPreflightChecks(productionEnv, '/repo', {
    ...passingIo(),
    fetcher: async () => Response.json({ choices: [{ message: { content: '' } }] }, { status: 200 }),
  });
  await assert.rejects(() => runPreflight(checks), /judge 端点未返回非空文本/);
});

test('judge 探针请求有足够 completion budget 并验证返回文本', async () => {
  const captured: { requestBody?: Record<string, unknown> } = {};
  const checks = defaultPreflightChecks(productionEnv, '/repo', {
    ...passingIo(),
    fetcher: async (_url, init) => {
      captured.requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return Response.json({ choices: [{ message: { content: 'ok' } }] }, { status: 200 });
    },
  });
  const judgeCheck = checks.find(check => check.name.startsWith('judge 端点'))!;
  assert.equal(await judgeCheck.run(), null);
  assert.equal(captured.requestBody?.max_tokens, 256);
});

test('生产开关非 1（未设置/0/true）：检查集与现状完全一致，不读目录内容', async () => {
  for (const flag of [undefined, '0', 'true']) {
    let readdirCalls = 0;
    const checks = defaultPreflightChecks(
      { ...productionEnv, EVAL_PRODUCTION_PREFLIGHT: flag },
      '/repo',
      passingIo({ readdir: async () => { readdirCalls += 1; return []; } }),
    );
    assert.deepEqual(
      checks.map((check) => check.name),
      ['仓库镜像目录', '知识 MCP', 'log-mcp', 'judge 端点（qwen4-max）'],
      `flag=${flag}`,
    );
    assert.equal(readdirCalls, 0, `flag=${flag} 不应触发 readdir`);
  }
});

test('生产开关开 + 镜像目录为空：聚合报错含「生产能力缺项」与目录路径', async () => {
  const checks = defaultPreflightChecks(productionEnv, '/repo', passingIo({ readdir: async () => [] }));
  await assert.rejects(
    () => runPreflight(checks),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes('生产能力缺项') && message.includes('/repo/custom/mirrors');
    },
  );
});

test('生产开关开 + 镜像目录不存在：同样报「生产能力缺项」', async () => {
  const checks = defaultPreflightChecks(
    productionEnv,
    '/repo',
    passingIo({ exists: async (path) => path !== '/repo/custom/mirrors' }),
  );
  await assert.rejects(() => runPreflight(checks), /生产能力缺项/);
});

test('生产开关开 + 镜像目录不可读（readdir 抛异常）：按缺项报错而非裸异常', async () => {
  const checks = defaultPreflightChecks(
    productionEnv,
    '/repo',
    passingIo({ readdir: async () => { throw new Error('ENOTDIR'); } }),
  );
  await assert.rejects(
    () => runPreflight(checks),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes('生产能力缺项') && message.includes('ENOTDIR');
    },
  );
});

test('生产开关开 + jadx 路径不存在：报「生产能力缺项」并提示配置名', async () => {
  const checks = defaultPreflightChecks(
    productionEnv,
    '/repo',
    passingIo({ exists: async (path) => !path.includes('jadx') }),
  );
  await assert.rejects(
    () => runPreflight(checks),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      return message.includes('生产能力缺项')
        && message.includes('/repo/tools/jadx/bin/jadx')
        && message.includes('HARMONY_AGENT_JADX_PATH');
    },
  );
});

test('生产能力齐备（镜像有内容 + jadx 在位）：全部检查通过', async () => {
  const seen: string[] = [];
  const checks = defaultPreflightChecks(
    productionEnv,
    '/repo',
    passingIo({
      exists: async (path) => { seen.push(path); return true; },
      readdir: async (path) => { seen.push(path); return ['some-repo']; },
    }),
  );
  // 现状 4 项 + 生产 2 项
  assert.equal(checks.length, 6);
  await runPreflight(checks);
  assert.ok(seen.includes('/repo/custom/mirrors'), `seen=${seen.join(',')}`);
  assert.ok(seen.includes('/repo/tools/jadx/bin/jadx'), `seen=${seen.join(',')}`);
});

test('jadx 配置为裸命令：按 PATH 逐目录查找可执行', async () => {
  const seen: string[] = [];
  const checks = defaultPreflightChecks(
    {
      ...productionEnv,
      HARMONY_AGENT_JADX_PATH: undefined,
      PATH: '/usr/bin:/opt/tools/bin',
    },
    '/repo',
    passingIo({
      // 仅 /opt/tools/bin/jadx 命中；其余 jadx 候选不存在，非 jadx 路径（镜像/知识库）一律在位。
      exists: async (path) => { seen.push(path); return !path.endsWith('/jadx') || path === '/opt/tools/bin/jadx'; },
    }),
  );
  await runPreflight(checks);
  assert.ok(seen.includes('/opt/tools/bin/jadx'), `seen=${seen.join(',')}`);
});

test('jadx 裸命令在 PATH 中找不到：报「生产能力缺项」', async () => {
  const checks = defaultPreflightChecks(
    { ...productionEnv, HARMONY_AGENT_JADX_PATH: undefined, PATH: '/usr/bin' },
    '/repo',
    passingIo({ exists: async (path) => !path.endsWith('/jadx') }),
  );
  await assert.rejects(() => runPreflight(checks), /生产能力缺项.*jadx/);
});
