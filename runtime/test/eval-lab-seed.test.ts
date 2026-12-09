import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createEvalLabModule } from '../src/eval-lab/index.js';
import { loadRuntimeConfig, type RuntimeConfig } from '../src/config.js';
import { api, createTestRuntime, testRuntimeEnv } from './auth-helpers.js';

/**
 * eval-lab 题库播种（Task 3）：生产持久卷随容器重建为空时，从镜像内置播种层恢复题库。
 * 契约：仅空目录（含不存在）触发；非空一律不动；seedDir 缺省/不存在 → no-op；只拷题库 YAML。
 */

const YAML_A = '- id: seed-a\n  question: 播种题 A\n  gold:\n    root_cause: x\n    key_facts: []\n';
const YAML_B = '- id: seed-b\n  question: 播种题 B\n  gold:\n    root_cause: y\n    key_facts: []\n';

function makeModule(datasetsDir: string, seedDir?: string) {
  return createEvalLabModule({
    config: { projectRoot: '/nonexistent' } as RuntimeConfig,
    datasetsDir,
    ...(seedDir === undefined ? {} : { seedDir }),
  });
}

/** 构造播种层：两份题库 YAML（.yaml/.yml 与题库加载过滤一致）+ 非题库文件与子目录（不得被拷）。 */
async function makeSeedDir(parent: string): Promise<string> {
  const seedDir = join(parent, 'seed');
  await mkdir(seedDir);
  await writeFile(join(seedDir, 'a.yaml'), YAML_A);
  await writeFile(join(seedDir, 'b.yml'), YAML_B);
  await writeFile(join(seedDir, 'readme.txt'), '说明文件，不是题库');
  await mkdir(join(seedDir, 'nested'));
  await writeFile(join(seedDir, 'nested', 'c.yaml'), YAML_A);
  return seedDir;
}

test('空目录 + seedDir → 复制全部题库 YAML（逐字节相等），GET /datasets 可读', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'datasets');
  await mkdir(dir);
  try {
    const seedDir = await makeSeedDir(parent);
    const module = makeModule(dir, seedDir);
    // 同步签名契约：createEvalLabModule 返回时播种已完成（非 Promise）
    assert.ok(module.routes, '模块应同步返回 routes');

    assert.deepEqual((await readdir(dir)).sort(), ['a.yaml', 'b.yml']);
    assert.equal(await readFile(join(dir, 'a.yaml'), 'utf8'), YAML_A);
    assert.equal(await readFile(join(dir, 'b.yml'), 'utf8'), YAML_B);

    // 播种结果可被题库路由正常加载
    const listed = await module.routes.request('/datasets');
    assert.equal(listed.status, 200);
    const body = (await listed.json()) as { datasets: Array<{ file: string; case_count: number }> };
    assert.deepEqual(body.datasets, [
      { file: 'a.yaml', case_count: 1, skipped_count: 0 },
      { file: 'b.yml', case_count: 1, skipped_count: 0 },
    ]);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('datasetsDir 不存在 + seedDir → 自动建目录并复制', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'not-exist-yet');
  try {
    const seedDir = await makeSeedDir(parent);
    makeModule(dir, seedDir);
    assert.deepEqual((await readdir(dir)).sort(), ['a.yaml', 'b.yml']);
    assert.equal(await readFile(join(dir, 'a.yaml'), 'utf8'), YAML_A);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('非空目录 → 不动：既有文件不被覆盖，播种层文件不新增', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'datasets');
  await mkdir(dir);
  const existing = '- id: mine\n  question: 生产卷已有题目\n  gold:\n    root_cause: z\n    key_facts: []\n';
  await writeFile(join(dir, 'a.yaml'), existing); // 与播种层同名但内容不同
  try {
    const seedDir = await makeSeedDir(parent);
    makeModule(dir, seedDir);
    assert.deepEqual(await readdir(dir), ['a.yaml'], '不得新增播种层文件');
    assert.equal(await readFile(join(dir, 'a.yaml'), 'utf8'), existing, '不得覆盖已有文件');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('非空目录（仅非题库文件）→ 同样不动（播种仅空目录触发）', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'datasets');
  await mkdir(dir);
  await writeFile(join(dir, 'notes.txt'), '用户自己的文件');
  try {
    const seedDir = await makeSeedDir(parent);
    makeModule(dir, seedDir);
    assert.deepEqual(await readdir(dir), ['notes.txt'], '非空即不动，哪怕没有 .yaml');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('seedDir 缺省 → no-op：空目录保持为空，模块正常同步返回', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'datasets');
  await mkdir(dir);
  try {
    const module = makeModule(dir);
    assert.ok(module.routes);
    assert.deepEqual(await readdir(dir), []);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('seedDir 不存在 → no-op：不建目录、不抛错', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'datasets');
  try {
    const module = makeModule(dir, join(parent, 'no-such-seed'));
    assert.ok(module.routes);
    // 播种层不存在时不得有副作用：datasetsDir 维持不存在（现行为由路由按需创建）
    await assert.rejects(readdir(dir), (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('只拷顶层题库文件：.txt 与子目录（含其中 YAML）不进入 datasetsDir', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-seed-'));
  const dir = join(parent, 'datasets');
  await mkdir(dir);
  try {
    const seedDir = await makeSeedDir(parent);
    makeModule(dir, seedDir);
    const names = (await readdir(dir)).sort();
    assert.deepEqual(names, ['a.yaml', 'b.yml']);
    assert.ok(!names.includes('readme.txt'), '非题库文件不得被拷');
    assert.ok(!names.includes('nested'), '子目录不得被拷（播种层与题库目录同为扁平布局）');
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

/**
 * 播种接线（Task 12）：config 映射 HARMONY_AGENT_EVAL_SEED_DIR + 生产入口 app.ts 传 seedDir。
 * T3 播种逻辑本体零改动，这里只验证接线：空卷首启自动播种；缺省空 = 本地行为零变化。
 */

test('config：HARMONY_AGENT_EVAL_SEED_DIR 映射 evalSeedDir，缺省空字符串', () => {
  const dataDir = join(tmpdir(), 'eval-seed-dir-config');
  const configured = loadRuntimeConfig(
    testRuntimeEnv(dataDir, { HARMONY_AGENT_EVAL_SEED_DIR: '/opt/eval/datasets-seed' }),
  );
  assert.equal(configured.evalSeedDir, '/opt/eval/datasets-seed');
  const unset = loadRuntimeConfig(testRuntimeEnv(dataDir));
  assert.equal(unset.evalSeedDir, '');
});

/** createTestRuntime 所需的最小项目根骨架（与 serve-web 测试同款）。 */
async function makeProjectRoot(parent: string): Promise<string> {
  const projectRoot = join(parent, 'root');
  await mkdir(join(projectRoot, 'skills'), { recursive: true });
  await mkdir(join(projectRoot, 'mcp_server'), { recursive: true });
  await mkdir(join(projectRoot, 'runtime/contracts'), { recursive: true });
  await writeFile(
    join(projectRoot, 'runtime/contracts/server-signals.yaml'),
    'version: 1\nserviceNames: []\napiPrefixes: []\nerrorCodePatterns: []\n',
  );
  return projectRoot;
}

test('app 接线：配置 HARMONY_AGENT_EVAL_SEED_DIR 后空卷首启自动播种，API 可读', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-seed-wiring-'));
  try {
    const projectRoot = await makeProjectRoot(parent);
    const seedDir = await makeSeedDir(parent);
    const runtime = await createTestRuntime(join(parent, 'data'), {
      HARMONY_MASTRA_PROJECT_ROOT: projectRoot,
      HARMONY_AGENT_EVAL_SEED_DIR: seedDir,
      EVAL_SERVICE_TOKEN: 'seed-wiring-token',
    });
    try {
      // app.ts 不覆盖 datasetsDir：播种落在 projectRoot/eval/datasets（与生产卷化软链布局一致）
      const datasetsDir = join(projectRoot, 'eval', 'datasets');
      assert.deepEqual((await readdir(datasetsDir)).sort(), ['a.yaml', 'b.yml']);
      assert.equal(await readFile(join(datasetsDir, 'a.yaml'), 'utf8'), YAML_A);
      // 播种结果经生产路由可读（服务令牌 Bearer 直连）
      const listed = await runtime.app.request(`http://testserver${api('/eval-lab/datasets')}`, {
        headers: { Authorization: 'Bearer seed-wiring-token' },
      });
      assert.equal(listed.status, 200);
      const body = (await listed.json()) as { datasets: Array<{ file: string }> };
      assert.deepEqual(body.datasets.map((entry) => entry.file), ['a.yaml', 'b.yml']);
    } finally {
      await runtime.mastra.getStorage()?.close();
      await runtime.store.close();
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});

test('app 接线：未配置 seedDir 行为如旧（不播种、不建目录）', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-seed-wiring-off-'));
  try {
    const projectRoot = await makeProjectRoot(parent);
    // 即便磁盘上存在一份播种层目录，未配置 env 也不得被引用
    await makeSeedDir(parent);
    const runtime = await createTestRuntime(join(parent, 'data'), {
      HARMONY_MASTRA_PROJECT_ROOT: projectRoot,
    });
    try {
      const datasetsDir = join(projectRoot, 'eval', 'datasets');
      // 缺省空 = 不播种：目录不存在或保持为空（与接线前行为一致）
      if (existsSync(datasetsDir)) assert.deepEqual(await readdir(datasetsDir), []);
    } finally {
      await runtime.mastra.getStorage()?.close();
      await runtime.store.close();
    }
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});