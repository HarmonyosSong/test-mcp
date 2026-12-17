import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createEvalLabModule } from '../src/eval-lab/index.js';
import { EvalCaseSchema } from '../src/eval-lab/dataset.js';
import {
  EvalLabConflictError,
  EvalLabNotFoundError,
  deleteCase,
  fileContentHash,
  upsertCase,
} from '../src/eval-lab/dataset-store.js';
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
      gold: {
        root_cause: 'x', key_facts: ['a'], trace: ['prepare_source 绑 android', 'prepare_source 对照绑 ios'],
        evidence_conflicts: [{ id: 'version-drift', description: '版本来源不一致', observation_a: 'manifest 为 1', observation_b: '日志为 2' }],
      },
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
    assert.deepEqual(found!.gold.evidence_conflicts, multi.gold.evidence_conflicts);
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

/** 文件原始字节 sha256 hex（ETag 期望值，独立于实现计算）。 */
async function fileSha256(path: string): Promise<string> {
  return createHash('sha256').update(await readFile(path)).digest('hex');
}

test('GET cases 响应 ETag = 文件原始字节 sha256（带引号）；写后变化；文件不存在 404 且无 ETag', async () => {
  const { dir, routes } = await setup();
  try {
    const listed = await routes.request('/datasets/seed.yaml/cases');
    assert.equal(listed.status, 200);
    const expected = await fileSha256(join(dir, 'seed.yaml'));
    assert.equal(listed.headers.get('ETag'), `"${expected}"`);

    // 写操作后文件字节变化 → ETag 必须跟着变（乐观锁的基础）
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
    const after = await routes.request('/datasets/seed.yaml/cases');
    const expectedAfter = await fileSha256(join(dir, 'seed.yaml'));
    assert.notEqual(expectedAfter, expected);
    assert.equal(after.headers.get('ETag'), `"${expectedAfter}"`);

    // 文件不存在：GET 现行为 404 不变，不带 ETag
    const missing = await routes.request('/datasets/no-such.yaml/cases');
    assert.equal(missing.status, 404);
    assert.equal(missing.headers.get('ETag'), null);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PUT 带正确 If-Match → 200；带过期 If-Match → 409 精确文案且文件逐字节不变', async () => {
  const { dir, routes } = await setup();
  try {
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
    const etag1 = (await routes.request('/datasets/seed.yaml/cases')).headers.get('ETag')!;
    assert.ok(etag1, 'GET 应返回 ETag');

    // 正确 If-Match → 200，改动落盘
    const ok = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': etag1 },
      body: JSON.stringify({ ...CASE_A, gold: { ...CASE_A.gold, verdict: '可能定位' } }),
    });
    assert.equal(ok.status, 200);
    const afterOk = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<typeof CASE_A> };
    assert.equal(afterOk.cases.find((item) => item.id === 'case-a')!.gold.verdict, '可能定位');

    // 过期 If-Match（etag1 已被上一步写操作作废）→ 409 精确文案，文件逐字节不变
    const etag2 = (await routes.request('/datasets/seed.yaml/cases')).headers.get('ETag')!;
    assert.notEqual(etag2, etag1);
    const before = await readFile(join(dir, 'seed.yaml'), 'utf8');
    const stale = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': etag1 },
      body: JSON.stringify({ ...CASE_A, question: '过期端试图覆盖' }),
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: '题目已被他人修改，请重取再改' });
    assert.equal(await readFile(join(dir, 'seed.yaml'), 'utf8'), before, '409 后文件必须逐字节不变');

    // 重取（etag2）再改 → 200（冲突可恢复）
    const retry = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': etag2 },
      body: JSON.stringify({ ...CASE_A, question: '重取后再改' }),
    });
    assert.equal(retry.status, 200);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('DELETE 带过期 If-Match → 409 精确文案且文件不变；带正确 If-Match → 200', async () => {
  const { dir, routes } = await setup();
  try {
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
    const etag1 = (await routes.request('/datasets/seed.yaml/cases')).headers.get('ETag')!;

    // 另一端先改一笔（不带 If-Match，现行为），etag1 作废
    const put = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ...CASE_A, gold: { ...CASE_A.gold, verdict: '可能定位' } }),
    });
    assert.equal(put.status, 200);

    const before = await readFile(join(dir, 'seed.yaml'), 'utf8');
    const stale = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'DELETE',
      headers: { 'If-Match': etag1 },
    });
    assert.equal(stale.status, 409);
    assert.deepEqual(await stale.json(), { error: '题目已被他人修改，请重取再改' });
    assert.equal(await readFile(join(dir, 'seed.yaml'), 'utf8'), before, '409 后文件必须逐字节不变');

    // 重取最新 ETag 再删 → 200，题目确实没了
    const etag2 = (await routes.request('/datasets/seed.yaml/cases')).headers.get('ETag')!;
    const ok = await routes.request('/datasets/seed.yaml/cases/case-a', {
      method: 'DELETE',
      headers: { 'If-Match': etag2 },
    });
    assert.equal(ok.status, 200);
    const listed = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<{ id: string }> };
    assert.ok(!listed.cases.some((item) => item.id === 'case-a'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('If-Match 边界：文件不存在带 If-Match 的 PUT/DELETE → 409；路径穿越带 If-Match 仍 400；不带 If-Match 现行为不变', async () => {
  const { dir, routes } = await setup();
  try {
    // 文件不存在：hash 为 null，与任何 If-Match 值都不匹配 → 409（而非误导性的 404/新建）
    const putMissing = await routes.request('/datasets/no-such.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': '"deadbeef"' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(putMissing.status, 409);
    assert.deepEqual(await putMissing.json(), { error: '题目已被他人修改，请重取再改' });
    const delMissing = await routes.request('/datasets/no-such.yaml/cases/case-a', {
      method: 'DELETE',
      headers: { 'If-Match': '"deadbeef"' },
    });
    assert.equal(delMissing.status, 409);

    // 路径穿越：If-Match 检查不得先于文件名白名单读文件，仍 400
    const traversal = await routes.request('/datasets/..%2F..%2F.env/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'If-Match': '"deadbeef"' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(traversal.status, 400);

    // 不带 If-Match：PUT/DELETE 现行为（404 语义）完全不变
    const putNoHeader = await routes.request('/datasets/no-such.yaml/cases/case-a', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(putNoHeader.status, 404);
    const delNoHeader = await routes.request('/datasets/no-such.yaml/cases/case-a', { method: 'DELETE' });
    assert.equal(delNoHeader.status, 404);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store 层 CAS：upsertCase expectedHash 过期 → ConflictError 精确文案且文件不变；正确 → 落盘；缺省 → 现行为', async () => {
  const { dir } = await setup();
  const path = join(dir, 'seed.yaml');
  try {
    const caseA = EvalCaseSchema.parse(CASE_A);
    // 缺省 expectedHash 建题（现行为）
    await upsertCase(dir, 'seed.yaml', caseA);
    const hash1 = await fileContentHash(dir, 'seed.yaml');
    assert.ok(hash1, 'fileContentHash 应给出当前 hash');
    // 另一端改一笔 → hash1 过期
    await upsertCase(dir, 'seed.yaml', { ...caseA, question: '另一端已改' }, 'case-a');
    const before = await readFile(path, 'utf8');

    // 过期 expectedHash → 队内冲突，文件逐字节不变
    await assert.rejects(
      upsertCase(dir, 'seed.yaml', { ...caseA, question: '过期端覆盖' }, 'case-a', hash1),
      (error: unknown) => error instanceof EvalLabConflictError && error.message === '题目已被他人修改，请重取再改',
    );
    assert.equal(await readFile(path, 'utf8'), before, 'CAS 冲突后文件必须逐字节不变');

    // 正确 expectedHash → 成功落盘
    const hash2 = await fileContentHash(dir, 'seed.yaml');
    await upsertCase(dir, 'seed.yaml', { ...caseA, question: '重取后再改' }, 'case-a', hash2!);
    assert.ok((await readFile(path, 'utf8')).includes('重取后再改'));

    // 缺省 expectedHash → 现行为（文件已变也照写，向后兼容）
    await upsertCase(dir, 'seed.yaml', { ...caseA, question: '无锁照写' }, 'case-a');
    assert.ok((await readFile(path, 'utf8')).includes('无锁照写'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store 层 CAS：deleteCase expectedHash 过期 → ConflictError 且文件不变；正确 → 删除；缺省 → 现行为', async () => {
  const { dir } = await setup();
  const path = join(dir, 'seed.yaml');
  try {
    const caseA = EvalCaseSchema.parse(CASE_A);
    await upsertCase(dir, 'seed.yaml', caseA);
    const hash1 = await fileContentHash(dir, 'seed.yaml');
    // 另一端改一笔 → hash1 过期
    await upsertCase(dir, 'seed.yaml', { ...caseA, question: '另一端已改' }, 'case-a');
    const before = await readFile(path, 'utf8');

    await assert.rejects(
      deleteCase(dir, 'seed.yaml', 'case-a', hash1!),
      (error: unknown) => error instanceof EvalLabConflictError && error.message === '题目已被他人修改，请重取再改',
    );
    assert.equal(await readFile(path, 'utf8'), before, 'CAS 冲突后文件必须逐字节不变');

    // 正确 expectedHash → 删除成功
    const hash2 = await fileContentHash(dir, 'seed.yaml');
    await deleteCase(dir, 'seed.yaml', 'case-a', hash2!);
    assert.ok(!(await readFile(path, 'utf8')).includes('case-a'));

    // 缺省 expectedHash → 现行为（重新建题后无锁删除）
    await upsertCase(dir, 'seed.yaml', caseA);
    await deleteCase(dir, 'seed.yaml', 'case-a');
    assert.ok(!(await readFile(path, 'utf8')).includes('case-a'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('store 层 CAS：文件不存在 + expectedHash → ConflictError（upsert/delete 同）；缺省 → 现行为 NotFound', async () => {
  const { dir } = await setup();
  try {
    const caseA = EvalCaseSchema.parse(CASE_A);
    // 文件不存在时任何 expectedHash 都无法匹配 → 冲突（含 POST 形态与 PUT 形态）
    for (const originalId of [undefined, 'case-a']) {
      await assert.rejects(
        upsertCase(dir, 'no-such.yaml', caseA, originalId, 'deadbeef'),
        (error: unknown) => error instanceof EvalLabConflictError && error.message === '题目已被他人修改，请重取再改',
      );
    }
    await assert.rejects(
      deleteCase(dir, 'no-such.yaml', 'case-a', 'deadbeef'),
      (error: unknown) => error instanceof EvalLabConflictError && error.message === '题目已被他人修改，请重取再改',
    );
    // 缺省 expectedHash → 现行为：NotFound 语义不变
    await assert.rejects(upsertCase(dir, 'no-such.yaml', caseA, 'case-a'), EvalLabNotFoundError);
    await assert.rejects(deleteCase(dir, 'no-such.yaml', 'case-a'), EvalLabNotFoundError);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('并发同 If-Match 双 PUT：队内 CAS 只放行一个，另一个 409（TOCTOU 修复判别）', async () => {
  const { dir, routes } = await setup();
  try {
    const created = await routes.request('/datasets/seed.yaml/cases', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(CASE_A),
    });
    assert.equal(created.status, 201);
    const etag = (await routes.request('/datasets/seed.yaml/cases')).headers.get('ETag')!;
    assert.ok(etag);

    // 两端持同一份正确 ETag 同时 PUT：队外预检会让两个都 200（后写覆盖先写）；
    // 队内 CAS 必须恰好放行一个，另一个 409。
    const [r1, r2] = await Promise.all([
      routes.request('/datasets/seed.yaml/cases/case-a', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'If-Match': etag },
        body: JSON.stringify({ ...CASE_A, question: '端一改' }),
      }),
      routes.request('/datasets/seed.yaml/cases/case-a', {
        method: 'PUT',
        headers: { 'content-type': 'application/json', 'If-Match': etag },
        body: JSON.stringify({ ...CASE_A, question: '端二改' }),
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort(), [200, 409]);
    const loser = r1.status === 409 ? r1 : r2;
    assert.deepEqual(await loser.json(), { error: '题目已被他人修改，请重取再改' });
    const raw = await readFile(join(dir, 'seed.yaml'), 'utf8');
    assert.ok(raw.includes('端一改') !== raw.includes('端二改'), '恰有一端落盘，不得双写');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('GET 单读同源契约：文件稳定时 ETag 与 body 出自同一份字节快照', async () => {
  const { dir, routes } = await setup();
  try {
    // 真正的读写交错无法在无 IO hook 下确定性构造；此测试钉死稳定快照下的同源契约：
    // ETag == 该快照 sha256，且 body == 该快照独立 parse 的结果（单读实现的结构保证）。
    const before = await readFile(join(dir, 'seed.yaml'));
    const response = await routes.request('/datasets/seed.yaml/cases');
    const after = await readFile(join(dir, 'seed.yaml'));
    assert.deepEqual(before, after, '快照稳定，同源断言才有意义');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('ETag'), `"${createHash('sha256').update(before).digest('hex')}"`);
    const { parseEvalDataset } = await import('../src/eval-lab/dataset.js');
    assert.deepEqual(await response.json(), parseEvalDataset(before.toString('utf8')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('单题复核支持草稿和过期题，保留版本锁，转正时移除草稿来源', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-review-'));
  try {
    const { routes } = makeModule(dir);
    const path = '/datasets/review.yaml/cases';
    const draft_source = { conversation_id: 'conv-one', message_id: 'msg-one', feedback_at: '2026-12-14' };
    const draft = { ...CASE_A, draft_source, gold: { root_cause: '（待人工补）', key_facts: [], trace: ['read'] } };
    const write = (url: string, body: unknown, etag?: string) => routes.request(url, {
      method: etag ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json', ...(etag ? { 'If-Match': etag } : {}) },
      body: JSON.stringify(body),
    });
    assert.equal((await write(path, draft)).status, 201);
    const before = await routes.request(path);
    const list = await before.json() as { cases: unknown[]; skipped: unknown[] };
    assert.deepEqual(list.cases, []);
    assert.doesNotMatch(JSON.stringify(list.skipped), /msg-one|read/);
    const detail = await routes.request(path + '/case-a');
    assert.deepEqual(await detail.json(), { case: draft, status: 'draft' });
    const etag = detail.headers.get('ETag')!;
    assert.equal(etag, before.headers.get('ETag'));
    assert.equal((await routes.request(path + '/missing')).status, 404);
    assert.equal((await write(path, { ...CASE_B, evidence_valid_until: '2000-01-01' })).status, 201);
    assert.equal((await write(path + '/case-a', CASE_A, etag)).status, 409);
    const fresh = await routes.request(path + '/case-a');
    assert.equal((await write(path + '/case-a', { ...CASE_A, draft_source }, fresh.headers.get('ETag')!)).status, 200);
    assert.deepEqual(await (await routes.request(path + '/case-a')).json(), { case: CASE_A, status: 'active' });
    assert.deepEqual((await (await routes.request(path)).json() as { cases: unknown[] }).cases, [CASE_A]);
    assert.equal((await (await routes.request(path + '/case-b')).json() as { status: string }).status, 'expired');
    assert.doesNotMatch(await readFile(join(dir, 'review.yaml'), 'utf8'), /msg-one/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('旧自动草稿的失败步骤独立保存，MCP 只补根因不会认可原步骤', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'legacy-review-'));
  try {
    const { routes } = makeModule(dir);
    const id = 'badcase-20261214-old';
    const path = '/datasets/old.yaml/cases/' + id;
    await writeFile(join(dir, 'old.yaml'), JSON.stringify([{
      id, question: '第一问', gold: { root_cause: '（待人工补）', key_facts: [], trace: ['wrong_path'] },
    }]));
    const before = await routes.request(path);
    const { case: item } = await before.json() as { case: { draft_trace: string[]; gold: { root_cause: string; trace?: string[] } } };
    assert.deepEqual(item.draft_trace, ['wrong_path']);
    assert.equal(item.gold.trace, undefined);
    item.gold.root_cause = '人工确认';
    const result = await routes.request(path, { method: 'PUT', body: JSON.stringify(item),
      headers: { 'Content-Type': 'application/json', 'If-Match': before.headers.get('ETag')! } });
    assert.equal(result.status, 200);
    assert.doesNotMatch(await result.text(), /wrong_path|draft_trace/);
    assert.doesNotMatch(await readFile(join(dir, 'old.yaml'), 'utf8'), /wrong_path|draft_trace/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
