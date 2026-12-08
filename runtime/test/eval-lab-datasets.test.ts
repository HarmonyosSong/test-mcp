import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createEvalLabModule } from '../src/eval-lab/index.js';
import type { RuntimeConfig } from '../src/config.js';

/** eval-lab 题目 CRUD（Task 2）：写回 YAML、串行队列、原子替换、字段校验、路径穿越拦截。 */

const CASE_A = {
  id: 'case-a',
  question: '学而思安卓 7.106 用户反馈课程详情页闪退，请分析。',
  expected_scope: { platform: 'android', version: '7.106.0' },
  gold: { verdict: '已定位', root_cause: 'X 组件空指针', key_facts: ['堆栈落在 X.onCreate'] },
  evidence_valid_until: '2099-01-01',
};

const CASE_B = {
  id: 'case-b',
  question: '学家云 HD 5.106 首页白屏，请分析。',
  gold: { root_cause: '聚合接口空态', key_facts: [] },
};

function makeModule(dir: string) {
  return createEvalLabModule({
    config: { projectRoot: '/nonexistent' } as RuntimeConfig,
    datasetsDir: dir,
  });
}

async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-'));
  await writeFile(join(dir, 'seed.yaml'), '- id: existing\n  question: 已有题目\n  gold:\n    root_cause: x\n    key_facts: []\n');
  const module = makeModule(dir);
  return { dir, routes: module.routes };
}

test('CRUD 往返：POST 建题 → GET 读回字段全等 → PUT 改 verdict → DELETE 后 404；重复 id POST 409', async () => {
  const { dir, routes } = await setup();
  try {
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);

    const dup = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(dup.status, 409);

    const listed = await routes.request('/datasets/seed.yaml/cases');
    const body = await listed.json() as { cases: Array<typeof CASE_A & { verdict?: string }> };
    const found = body.cases.find((item) => item.id === 'case-a');
    assert.ok(found, '建题后应能读回');
    assert.equal(found!.question, CASE_A.question);
    assert.equal(found!.gold.verdict, '已定位');
    assert.equal(found!.expected_scope?.version, '7.106.0');

    const updated = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CASE_A, gold: { ...CASE_A.gold, verdict: '可能定位' } }),
    });
    assert.equal(updated.status, 200);
    const afterPut = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<typeof CASE_A> };
    assert.equal(afterPut.cases.find((item) => item.id === 'case-a')!.gold.verdict, '可能定位');

    const removed = await routes.request('/datasets/seed.yaml/cases/case-a', { method: 'DELETE' });
    assert.equal(removed.status, 200);
    const afterDelete = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(afterDelete.status, 404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('非法题 400 且文件内容不变（question 空 / verdict 词表外 / id 非法）', async () => {
  const { dir, routes } = await setup();
  const before = await readFile(join(dir, 'seed.yaml'), 'utf8');
  try {
    for (const bad of [
      { ...CASE_A, id: 'bad-1', question: '' },
      { ...CASE_A, id: 'bad-2', gold: { ...CASE_A.gold, verdict: '疑似缺陷' } },
      { ...CASE_A, id: 'not valid id!' },
    ]) {
      const response = await routes.request('/datasets/seed.yaml/cases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(bad),
      });
      assert.equal(response.status, 400, JSON.stringify(bad));
    }
    assert.equal(await readFile(join(dir, 'seed.yaml'), 'utf8'), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('并发写同一文件：两个 POST 都生效（串行队列防撕裂）', async () => {
  const { dir, routes } = await setup();
  try {
    const [r1, r2] = await Promise.all([
      routes.request('/datasets/seed.yaml/cases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(CASE_A),
      }),
      routes.request('/datasets/seed.yaml/cases', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(CASE_B),
      }),
    ]);
    assert.equal(r1.status, 201);
    assert.equal(r2.status, 201);
    const listed = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<{ id: string }> };
    const ids = listed.cases.map((item) => item.id).sort();
    assert.deepEqual(ids, ['case-a', 'case-b', 'existing']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test(':file 路径穿越拦截（含 / 或 .. 的 400）', async () => {
  const { dir, routes } = await setup();
  try {
    const traversal = await routes.request('/datasets/..%2F..%2F.env/cases');
    assert.equal(traversal.status, 400);
    const notYaml = await routes.request('/datasets/readme.txt/cases');
    assert.equal(notYaml.status, 400);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('题库文件损坏（YAML 语法错）：POST/PUT/DELETE 报 400 且文件逐字节不变——不得当不存在静默覆盖', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-'));
  await writeFile(join(dir, 'broken.yaml'), '- id: existing\n  question: [未闭合\n');
  const routes = makeModule(dir).routes;
  const before = await readFile(join(dir, 'broken.yaml'), 'utf8');
  try {
    const posted = await routes.request('/datasets/broken.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(posted.status, 400, '损坏文件 POST 不得隐式重建覆盖');
    const put = await routes.request('/datasets/broken.yaml/cases/existing', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(put.status, 400, '损坏文件 PUT 不得报误导性 404');
    const del = await routes.request('/datasets/broken.yaml/cases/existing', { method: 'DELETE' });
    assert.equal(del.status, 400, '损坏文件 DELETE 不得报误导性 404');
    assert.equal(await readFile(join(dir, 'broken.yaml'), 'utf8'), before, '损坏文件必须原样保留');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('写路径临时文件命名不带 .yaml 后缀：kill -9 残留不会被当题库加载', async () => {
  const { dir, routes } = await setup();
  try {
    // 动态 import：helper 未导出时断言失败而非整个测试文件链接错误
    const { datasetTmpFileName } = await import('../src/eval-lab/dataset-store.js');
    assert.equal(typeof datasetTmpFileName, 'function', 'dataset-store 应导出 datasetTmpFileName');
    const tmpName = datasetTmpFileName!();
    assert.ok(!/\.ya?ml$/.test(tmpName), `tmp 名 ${tmpName} 不应匹配题库目录过滤`);
    // 行为面：目录里躺一个该命名的残留（内容与正式题重复 id），加载与列表不受影响
    await writeFile(join(dir, tmpName), '- id: existing\n  question: 残留\n  gold:\n    root_cause: x\n    key_facts: []\n');
    const listed = await routes.request('/datasets');
    assert.equal(listed.status, 200);
    const body = await listed.json() as { datasets: Array<{ file: string }> };
    assert.deepEqual(body.datasets.map((item) => item.file), ['seed.yaml']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('过期题在 GET 响应的 skipped 里；GET /datasets 列出文件与计数', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-'));
  try {
    await writeFile(
      join(dir, 'seed.yaml'),
      '- id: old\n  question: 过期题\n  gold:\n    root_cause: x\n    key_facts: []\n  evidence_valid_until: \'2020-01-01\'\n',
    );
    const routes = makeModule(dir).routes;
    const listed = await routes.request('/datasets/seed.yaml/cases');
    const body = await listed.json() as { cases: unknown[]; skipped: Array<{ id: string; reason: string }> };
    assert.equal(body.cases.length, 0);
    assert.equal(body.skipped[0]!.id, 'old');
    assert.match(body.skipped[0]!.reason, /过期/);

    const datasets = await (await routes.request('/datasets')).json() as { datasets: Array<{ file: string; case_count: number; skipped_count: number }> };
    assert.deepEqual(datasets.datasets, [{ file: 'seed.yaml', case_count: 0, skipped_count: 1 }]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('多端 platforms 与 gold.trace 经 CRUD 写回保留（字段序与文件内容）', async () => {
  const { dir, routes } = await setup();
  try {
    const multi = {
      id: 'multi-1',
      question: '对比三端登录态续期逻辑',
      expected_scope: { platforms: ['harmony', 'android', 'ios'] },
      gold: { root_cause: 'x', key_facts: ['a'], trace: ['prepare_source 绑 android', 'prepare_source 对照绑 ios'] },
    };
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(multi),
    });
    assert.equal(created.status, 201);
    const listed = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<typeof multi> };
    const found = listed.cases.find((item) => item.id === 'multi-1');
    assert.deepEqual(found!.expected_scope, { platforms: ['harmony', 'android', 'ios'] });
    assert.deepEqual(found!.gold.trace, ['prepare_source 绑 android', 'prepare_source 对照绑 ios']);
    const raw = await readFile(join(dir, 'seed.yaml'), 'utf8');
    assert.ok(raw.includes('platforms'), '文件应保留 platforms');
    assert.ok(raw.includes('trace'), '文件应保留 trace');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('跨文件重复 id：POST 409 指明冲突文件；PUT 改名撞他文件 409；PUT 保留自身 id 不受影响', async () => {
  const { dir, routes } = await setup();
  try {
    // other.yaml 先建 case-b（POST 可新建文件）
    const other = await routes.request('/datasets/other.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_B),
    });
    assert.equal(other.status, 201);
    // seed.yaml 建 case-a 供 PUT 用
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
    const before = await readFile(join(dir, 'seed.yaml'), 'utf8');

    // 1) POST 撞他文件 id → 409 且指明冲突文件
    const dupPost = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CASE_A, id: 'case-b' }),
    });
    assert.equal(dupPost.status, 409);
    assert.ok(((await dupPost.json()) as { error: string }).error.includes('other.yaml'));

    // 2) PUT 改名撞他文件 id → 409
    const dupPut = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CASE_A, id: 'case-b' }),
    });
    assert.equal(dupPut.status, 409);
    assert.ok(((await dupPut.json()) as { error: string }).error.includes('other.yaml'));

    // 冲突后 seed.yaml 逐字节不变
    assert.equal(await readFile(join(dir, 'seed.yaml'), 'utf8'), before);

    // 3) PUT 保留自身 id 改 verdict → 200（回归）
    const okPut = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CASE_A, gold: { ...CASE_A.gold, verdict: '可能定位' } }),
    });
    assert.equal(okPut.status, 200);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('其他文件损坏（YAML 语法错）不阻塞建题：跨文件查重跳过坏文件', async () => {
  const { dir, routes } = await setup();
  try {
    await writeFile(join(dir, 'other.yaml'), '[[[坏');
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('超长题干（20001 字符）POST 400 且文件逐字节不变', async () => {
  const { dir, routes } = await setup();
  const before = await readFile(join(dir, 'seed.yaml'), 'utf8');
  try {
    const response = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CASE_A, id: 'too-long', question: 'x'.repeat(20001) }),
    });
    assert.equal(response.status, 400);
    assert.equal(await readFile(join(dir, 'seed.yaml'), 'utf8'), before);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('目录不存在时 POST 建题 201：跨文件查重容忍目录缺失（mkdir 前的 readdir 不得炸）', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'eval-lab-'));
  const dir = join(parent, 'not-exist-yet');
  const routes = makeModule(dir).routes;
  try {
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
