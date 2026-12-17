import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse as parseYaml } from 'yaml';

import { createEvalLabModule } from '../src/eval-lab/index.js';
import { syncPullFromRemote } from '../src/eval-lab/remote-sync.js';
import type { RuntimeConfig } from '../src/config.js';

/** 线上同步（单副本拉取）：远端覆盖本地同名文件、本地独有保留、未配置/远端错误显式、穿越拦截。 */

const CASE_A = { id: 'case-a', question: '线上题一', gold: { root_cause: '根因一', key_facts: [] } };
const CASE_B = { id: 'case-b', question: '线上题二', gold: { root_cause: '根因二', key_facts: [] } };

function fakeRemote(routes: Record<string, { status: number; body: unknown }>) {
  const calls: string[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url);
    calls.push(path);
    const hit = Object.entries(routes).find(([suffix]) => path.endsWith(suffix));
    if (!hit) return new Response(JSON.stringify({ error: 'not found' }), { status: 404 });
    return new Response(JSON.stringify(hit[1].body), { status: hit[1].status });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

test('syncPullFromRemote：远端覆盖本地同名文件、本地独有保留、返回统计、Bearer 带上', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-sync-'));
  try {
    await writeFile(join(dir, 'seed.yaml'), '- id: old\n  question: 旧题\n  gold:\n    root_cause: x\n    key_facts: []\n');
    await writeFile(join(dir, 'local-only.yaml'), '- id: local\n  question: 本地实验题\n  gold:\n    root_cause: y\n    key_facts: []\n');
    await writeFile(join(dir, 'reviewed.yaml'), 'local review');
    const { fetcher, calls } = fakeRemote({
      '/api/eval-lab/datasets': { status: 200, body: { datasets: [{ file: 'seed.yaml' }, { file: 'extra.yaml' }, { file: 'reviewed.yaml' }] } },
      '/api/eval-lab/datasets/seed.yaml/cases': { status: 200, body: { cases: [CASE_A], skipped: [] } },
      '/api/eval-lab/datasets/extra.yaml/cases': { status: 200, body: { cases: [CASE_B], skipped: [] } },
    });
    const result = await syncPullFromRemote({ remoteBaseUrl: 'https://prod.example/xesapp-agent/', token: 'tk', datasetsDir: dir, fetcher });
    assert.deepEqual(result.files, [{ file: 'seed.yaml', case_count: 1 }, { file: 'extra.yaml', case_count: 1 }]);
    assert.equal(await readFile(join(dir, 'reviewed.yaml'), 'utf8'), 'local review');
    assert.ok(!calls.some(url => url.endsWith('/reviewed.yaml/cases')));
    const seed = parseYaml(await readFile(join(dir, 'seed.yaml'), 'utf8')) as Array<{ id: string }>;
    assert.deepEqual(seed.map((item) => item.id), ['case-a'], '同名文件被远端覆盖');
    const extra = parseYaml(await readFile(join(dir, 'extra.yaml'), 'utf8')) as Array<{ id: string }>;
    assert.deepEqual(extra.map((item) => item.id), ['case-b']);
    assert.ok((await readdir(dir)).includes('local-only.yaml'), '本地独有文件保留');
    assert.ok(calls.every((url) => url.startsWith('https://prod.example/xesapp-agent/api/')), '尾斜杠不产生双斜杠');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncPullFromRemote：未配置远端/令牌 → 显式报错不写盘', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-sync-'));
  try {
    await assert.rejects(
      syncPullFromRemote({ remoteBaseUrl: '', token: 'tk', datasetsDir: dir }),
      /未配置/,
    );
    await assert.rejects(
      syncPullFromRemote({ remoteBaseUrl: 'https://x', token: '', datasetsDir: dir }),
      /未配置/,
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('syncPullFromRemote：远端 401 消息透传；穿越文件名拒绝', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-sync-'));
  try {
    const unauthorized = fakeRemote({
      '/api/eval-lab/datasets': { status: 401, body: { error: 'Authentication required' } },
    });
    await assert.rejects(
      syncPullFromRemote({ remoteBaseUrl: 'https://x', token: 'bad', datasetsDir: dir, fetcher: unauthorized.fetcher }),
      /Authentication required/,
    );
    const traversal = fakeRemote({
      '/api/eval-lab/datasets': { status: 200, body: { datasets: [{ file: '../evil.yaml' }] } },
    });
    await assert.rejects(
      syncPullFromRemote({ remoteBaseUrl: 'https://x', token: 'tk', datasetsDir: dir, fetcher: traversal.fetcher }),
      /非法题库文件名/,
    );
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('路由 POST /sync-pull：配置远端 200 返回统计；未配置 400', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-sync-'));
  try {
    const { fetcher } = fakeRemote({
      '/api/eval-lab/datasets': { status: 200, body: { datasets: [{ file: 'seed.yaml' }] } },
      '/api/eval-lab/datasets/seed.yaml/cases': { status: 200, body: { cases: [CASE_A], skipped: [] } },
    });
    const configured = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      datasetsDir: dir,
      remoteSync: { baseUrl: 'https://prod.example', token: 'tk', fetcher },
    });
    const ok = await configured.routes.request('/sync-pull', { method: 'POST' });
    assert.equal(ok.status, 200);
    const body = await ok.json() as { sync: { files: Array<{ file: string; case_count: number }> } };
    assert.deepEqual(body.sync.files, [{ file: 'seed.yaml', case_count: 1 }]);

    const unconfigured = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      datasetsDir: dir,
    });
    const bad = await unconfigured.routes.request('/sync-pull', { method: 'POST' });
    assert.equal(bad.status, 400);
    assert.match(((await bad.json()) as { error: string }).error, /未配置/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
