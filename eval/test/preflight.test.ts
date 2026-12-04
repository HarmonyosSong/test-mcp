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
