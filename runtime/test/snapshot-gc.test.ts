import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  collectUsageIndex,
  executeGc,
  planGc,
  runSnapshotGc,
  scanSnapshotEntries,
  shouldDeferGcForEval,
  type GcEntry,
} from '../src/capabilities/snapshot-gc.js';
import { registryRecordId } from '../src/capabilities/repository.js';

const MB = 1024 * 1024;
const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-12-02T00:00:00.000Z');

const entry = (layer: GcEntry['layer'], relativePath: string, sizeMb: number, createdDaysAgo: number): GcEntry => ({
  layer,
  relativePath,
  sizeBytes: sizeMb * MB,
  createdAtMs: NOW - createdDaysAgo * DAY,
});

test('planGc：窗口内豁免（超配额也保留），窗口外删除', () => {
  const entries = [
    entry('multi', 'multi/inside', 3000, 10),
    entry('multi', 'multi/outside', 3000, 10),
  ];
  const usage = new Map([
    ['multi/inside', NOW - 1 * DAY],
    ['multi/outside', NOW - 10 * DAY],
  ]);
  const plan = planGc({
    entries,
    usage,
    quotas: { multi: 2000 * MB, repo: 0, derived: 0 },
    now: NOW,
    protectMs: 3 * DAY,
  });
  assert.deepEqual(plan.map((item) => item.relativePath), ['multi/outside']);
});

test('planGc：窗口外从最久未用开始删，直到层内总量回落到配额内', () => {
  const entries = [
    entry('repo', 'registry-a/c1', 1000, 10),
    entry('repo', 'registry-b/c2', 1000, 8),
    entry('repo', 'registry-c/c3', 1000, 5),
  ];
  const usage = new Map([
    ['registry-a/c1', NOW - 10 * DAY],
    ['registry-b/c2', NOW - 8 * DAY],
    ['registry-c/c3', NOW - 5 * DAY],
  ]);
  const plan = planGc({
    entries,
    usage,
    quotas: { multi: 0, repo: 1500 * MB, derived: 0 },
    now: NOW,
    protectMs: 3 * DAY,
  });
  assert.deepEqual(plan.map((item) => item.relativePath), ['registry-a/c1', 'registry-b/c2']);
});

test('planGc：无会话引用的条目按 manifest created_at 参与排序；配额未超不删；配额 0 跳过该层', () => {
  const entries = [
    entry('multi', 'multi/stale', 500, 30),
    entry('multi', 'multi/fresh', 500, 1),
    entry('repo', 'registry-x/c9', 100, 30),
  ];
  const usage = new Map([['multi/fresh', NOW - 1 * DAY]]);
  // multi 总 1000MB > 配额 800MB：stale（无引用，created 30 天前）窗口外删除，fresh 窗口内豁免。
  const plan = planGc({
    entries,
    usage,
    quotas: { multi: 800 * MB, repo: 0, derived: 0 },
    now: NOW,
    protectMs: 3 * DAY,
  });
  assert.deepEqual(plan.map((item) => item.relativePath), ['multi/stale'], 'repo 层配额 0 跳过，multi 只删窗口外');
  // 配额未超：一份都不删
  const none = planGc({
    entries,
    usage,
    quotas: { multi: 2000 * MB, repo: 0, derived: 0 },
    now: NOW,
    protectMs: 3 * DAY,
  });
  assert.deepEqual(none, []);
});

test('collectUsageIndex：workspace_path / source_repositories / h5_sources / compare_source 全来源归一，多会话取 max', () => {
  const snapshotDir = '/data/workspaces';
  const conversations = [
    {
      updated_at: '2026-12-01T10:00:00.000Z',
      workspace_path: '/data/workspaces/multi/aaa',
      source_repositories: [
        { repository_id: 'registry-shell', resolved_commit: 'c1' },
        { repository_id: 'peiyou_group/LibCode', resolved_commit: 'c2' },
      ],
      h5_sources: [{ repository_id: 'registry-h5', resolved_commit: 'c3' }],
      compare_source: { workspace_path: '/data/workspaces/multi/bbb', source_repositories: [{ repository_id: 'registry-cmp', resolved_commit: 'c4' }] },
    },
    {
      updated_at: '2026-12-02T08:00:00.000Z',
      workspace_path: '/data/workspaces/multi/aaa', // 同路径更新时间更晚
      source_repositories: [],
      h5_sources: [],
      compare_source: null,
    },
    {
      updated_at: '2026-12-02T09:00:00.000Z',
      workspace_path: '/etc/passwd', // snapshotDir 外，跳过
      source_repositories: [{ repository_id: 'registry-nocommit', resolved_commit: '' }], // 缺 commit 跳过
      h5_sources: [],
      compare_source: null,
    },
    { workspace_path: '/data/workspaces/multi/noat', source_repositories: [], h5_sources: [] }, // 无 updated_at 跳过
  ];
  const usage = collectUsageIndex(conversations, snapshotDir);
  assert.equal(usage.get('multi/aaa'), Date.parse('2026-12-02T08:00:00.000Z'), '同路径取 max(updated_at)');
  assert.equal(usage.get('multi/bbb'), Date.parse('2026-12-01T10:00:00.000Z'));
  assert.equal(usage.get('registry-shell/c1'), Date.parse('2026-12-01T10:00:00.000Z'));
  assert.equal(usage.get(`${registryRecordId('peiyou_group/LibCode')}/c2`), Date.parse('2026-12-01T10:00:00.000Z'), '非 registry- 形态按 recordId 算法换算');
  assert.equal(usage.get('registry-h5/c3'), Date.parse('2026-12-01T10:00:00.000Z'));
  assert.equal(usage.get('registry-cmp/c4'), Date.parse('2026-12-01T10:00:00.000Z'));
  assert.equal(usage.has('multi/noat'), false);
  assert.equal([...usage.keys()].every((key) => !key.includes('etc')), true);
});

test('scanSnapshotEntries：三层目录扫描、manifest created_at 取值、.tmp 与 .gc 目录跳过', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-gc-scan-'));
  try {
    // repo 层：registry-x/c1 + manifest
    const repoDir = join(root, 'registry-x', 'c1');
    await mkdir(repoDir, { recursive: true });
    await writeFile(join(repoDir, 'f.ts'), 'x'.repeat(100));
    await writeFile(join(repoDir, '.harmony-agent-snapshot.json'), JSON.stringify({ created_at: '2026-11-01T00:00:00.000Z' }));
    // multi 层：multi/h1 + manifest
    const multiDir = join(root, 'multi', 'h1');
    await mkdir(multiDir, { recursive: true });
    await writeFile(join(multiDir, 'f.ts'), 'x'.repeat(200));
    await writeFile(join(multiDir, '.harmony-agent-multi-snapshot.json'), JSON.stringify({ created_at: '2026-11-02T00:00:00.000Z' }));
    // derived 层：derived/decompiled/s1 + DONE_MARKER
    const derivedDir = join(root, 'derived', 'decompiled', 's1');
    await mkdir(derivedDir, { recursive: true });
    await writeFile(join(derivedDir, '.decompile-done'), 'done');
    // 干扰项：在途暂存与 trash
    await mkdir(join(root, 'multi', '.tmp-abc'), { recursive: true });
    await mkdir(join(root, '.gc-trash', 'old'), { recursive: true });
    const entries = await scanSnapshotEntries(root);
    const byPath = new Map(entries.map((item) => [item.relativePath, item]));
    assert.equal(byPath.get('registry-x/c1')?.layer, 'repo');
    assert.equal(byPath.get('registry-x/c1')?.createdAtMs, Date.parse('2026-11-01T00:00:00.000Z'));
    assert.ok((byPath.get('registry-x/c1')?.sizeBytes ?? 0) >= 100, '目录大小含文件与 manifest');
    assert.equal(byPath.get('multi/h1')?.layer, 'multi');
    assert.equal(byPath.get('multi/h1')?.createdAtMs, Date.parse('2026-11-02T00:00:00.000Z'));
    assert.equal(byPath.get('derived/decompiled/s1')?.layer, 'derived');
    assert.ok((byPath.get('derived/decompiled/s1')?.createdAtMs ?? 0) > 0);
    assert.equal(byPath.has('multi/.tmp-abc'), false, '在途暂存跳过');
    assert.equal(entries.some((item) => item.relativePath.includes('.gc-trash')), false, 'trash 跳过');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('executeGc：删除目标先进 trash 再清除，repo 层删除后对全部 mirror 跑 worktree prune', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-gc-exec-'));
  try {
    const snapshotDir = join(root, 'workspaces');
    const mirrorDir = join(root, 'mirrors');
    await mkdir(join(snapshotDir, 'multi', 'old'), { recursive: true });
    await writeFile(join(snapshotDir, 'multi', 'old', 'f.ts'), 'x'.repeat(500));
    await mkdir(join(snapshotDir, 'registry-r', 'c1'), { recursive: true });
    await writeFile(join(snapshotDir, 'registry-r', 'c1', 'g.ts'), 'y'.repeat(300));
    await mkdir(join(mirrorDir, 'a.git'), { recursive: true });
    await mkdir(join(mirrorDir, 'b.git'), { recursive: true });
    const gitCalls: string[][] = [];
    const plan: GcEntry[] = [
      { layer: 'multi', relativePath: 'multi/old', sizeBytes: 500, createdAtMs: NOW - 10 * DAY },
      { layer: 'repo', relativePath: 'registry-r/c1', sizeBytes: 300, createdAtMs: NOW - 10 * DAY },
    ];
    const result = await executeGc(plan, {
      snapshotDir,
      mirrorDir,
      runGit: async (args) => { gitCalls.push(args); },
      log: () => {},
    });
    assert.equal(result.deleted, 2);
    assert.equal(result.freedBytes, 800);
    await assert.rejects(stat(join(snapshotDir, 'multi', 'old')), { code: 'ENOENT' });
    await assert.rejects(stat(join(snapshotDir, 'registry-r', 'c1')), { code: 'ENOENT' });
    await assert.rejects(stat(join(snapshotDir, '.gc-trash')), { code: 'ENOENT' }, 'trash 最终清空');
    assert.equal(result.prunedMirrors, 2, '两个 mirror 各 prune 一次');
    assert.equal(gitCalls.length, 2);
    assert.ok(gitCalls.every((args) => args[0] === '-C' && args.slice(-2).join(' ') === 'worktree prune'));
    // 仅 multi 删除（无 repo 层）不跑 prune
    const none = await executeGc(
      [{ layer: 'multi', relativePath: 'multi/missing-ok', sizeBytes: 1, createdAtMs: NOW - 10 * DAY }],
      { snapshotDir, mirrorDir, runGit: async (args) => { gitCalls.push(args); }, log: () => {} },
    );
    assert.equal(none.deleted, 0, '目标不存在不阻塞，记 0');
    assert.equal(gitCalls.length, 2, '无 repo 层删除不跑 prune');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runSnapshotGc 端到端：窗口外超配额删除、窗口内与配额内保留', async () => {
  const root = await mkdtemp(join(tmpdir(), 'snapshot-gc-e2e-'));
  try {
    const snapshotDir = join(root, 'workspaces');
    const keepDir = join(snapshotDir, 'multi', 'keep');
    const dropDir = join(snapshotDir, 'multi', 'drop');
    await mkdir(keepDir, { recursive: true });
    await writeFile(join(keepDir, 'k.ts'), 'x'.repeat(2048));
    await writeFile(join(keepDir, '.harmony-agent-multi-snapshot.json'), JSON.stringify({ created_at: '2026-12-01T00:00:00.000Z' }));
    await mkdir(dropDir, { recursive: true });
    await writeFile(join(dropDir, 'd.ts'), 'x'.repeat(4096));
    await writeFile(join(dropDir, '.harmony-agent-multi-snapshot.json'), JSON.stringify({ created_at: '2026-11-01T00:00:00.000Z' }));
    const conversations = [{
      updated_at: new Date().toISOString(), // 窗口内活跃会话引用 keep
      workspace_path: keepDir,
      source_repositories: [],
      h5_sources: [],
      compare_source: null,
    }];
    const logs: string[] = [];
    const result = await runSnapshotGc({
      snapshotDir,
      mirrorDir: join(root, 'mirrors'),
      loadConversations: async () => conversations,
      quotasMb: { multi: 0.004, repo: 0, derived: 0 }, // ~4KB：drop(4KB+) 超额，keep 窗口内豁免
      protectMs: 3 * DAY,
      log: (line) => logs.push(line),
      runGit: async () => {},
    });
    assert.equal(result.deleted, 1);
    await assert.rejects(stat(dropDir), { code: 'ENOENT' }, '窗口外超配额的 drop 被删');
    await stat(keepDir); // keep 窗口内保留
    assert.ok(logs.some((line) => line.includes('扫描') && line.includes('删除')));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('collectUsageIndex：compare_sources map 形态各平台条目都提取（新形态），旧单对象仍兼容', () => {
  const snapshotDir = '/data/workspaces';
  const conversations = [
    {
      updated_at: '2026-12-08T10:00:00.000Z',
      workspace_path: '/data/workspaces/multi/main',
      source_repositories: [],
      h5_sources: [],
      // 新 map 形态：两个平台槽
      compare_sources: {
        ios: { workspace_path: '/data/workspaces/multi/ios', source_repositories: [{ repository_id: 'registry-ios', resolved_commit: 'ci' }] },
        android: { workspace_path: '/data/workspaces/multi/android', source_repositories: [{ repository_id: 'registry-android', resolved_commit: 'ca' }] },
      },
    },
    {
      updated_at: '2026-12-08T09:00:00.000Z',
      workspace_path: '/data/workspaces/multi/legacy',
      source_repositories: [],
      h5_sources: [],
      // 旧单对象形态（未经 zod 的原始数据）仍须提取
      compare_source: { workspace_path: '/data/workspaces/multi/old-compare', source_repositories: [{ repository_id: 'registry-old', resolved_commit: 'co' }] },
    },
  ];
  const usage = collectUsageIndex(conversations, snapshotDir);
  const at = Date.parse('2026-12-08T10:00:00.000Z');
  assert.equal(usage.get('multi/ios'), at);
  assert.equal(usage.get('multi/android'), at);
  assert.equal(usage.get('registry-ios/ci'), at);
  assert.equal(usage.get('registry-android/ca'), at);
  const legacyAt = Date.parse('2026-12-08T09:00:00.000Z');
  assert.equal(usage.get('multi/old-compare'), legacyAt);
  assert.equal(usage.get('registry-old/co'), legacyAt);
});

test('shouldDeferGcForEval：任一 run 在途（running）即推迟本轮 GC', () => {
  assert.equal(shouldDeferGcForEval([{ status: 'running' }]), true);
  // 混合状态：只要有一条 running 就推迟
  assert.equal(shouldDeferGcForEval([{ status: 'done' }, { status: 'running' }, { status: 'failed' }]), true);
});

test('shouldDeferGcForEval：终态（done/failed/cancelled/interrupted）与空数组不推迟', () => {
  assert.equal(shouldDeferGcForEval([]), false);
  for (const status of ['done', 'failed', 'cancelled', 'interrupted']) {
    assert.equal(shouldDeferGcForEval([{ status }]), false, `${status} 不应推迟`);
  }
  assert.equal(
    shouldDeferGcForEval([{ status: 'done' }, { status: 'failed' }, { status: 'cancelled' }, { status: 'interrupted' }]),
    false,
  );
});
