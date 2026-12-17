/**
 * eval-mcp 工具层测试：注入假 fetcher（不触网），验证
 * - 各工具/客户端方法调用正确的路径、方法、请求头（Bearer / If-Match / Content-Type）；
 * - 409/401 等服务端错误消息原样透传给调用方；
 * - 缺 baseUrl/token 配置时启动即报错。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import { parse as parseYaml } from 'yaml';

import { createEvalClient } from '../src/client.js';
import { buildTools } from '../src/tools.js';
import { configFromEnv } from '../src/server.js';

const BASE = 'https://host.example/xesapp-agent';
const TOKEN = 'tok-123';
const API = `${BASE}/api/eval-lab`;

type ResponseSpec = { status?: number; body?: unknown; headers?: Record<string, string> };
type RecordedCall = { url: string; method: string; headers: Record<string, string>; body?: string };

/** 假 fetcher：按序返回预设响应，并记录每次请求的 url/method/headers/body。 */
function fakeFetcher(responses: ResponseSpec[]) {
  const calls: RecordedCall[] = [];
  let index = 0;
  const fetcher: typeof fetch = async (input, init) => {
    const spec = responses[Math.min(index, responses.length - 1)] ?? {};
    index += 1;
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : undefined,
    });
    return new Response(spec.body === undefined ? null : JSON.stringify(spec.body), {
      status: spec.status ?? 200,
      headers: spec.headers,
    });
  };
  return { fetcher, calls };
}

const CASE_BODY = {
  id: 'c1',
  question: '某鸿蒙设备绑定失败，如何排查？',
  gold: { root_cause: '镜像版本过旧', key_facts: ['版本 1.2.3'] },
};

describe('createEvalClient 配置校验', () => {
  it('缺 baseUrl 启动即报错', () => {
    assert.throws(() => createEvalClient({ baseUrl: '', token: TOKEN }), /EVAL_REMOTE_BASE_URL/);
  });
  it('缺 token 启动即报错', () => {
    assert.throws(() => createEvalClient({ baseUrl: BASE, token: '' }), /EVAL_SERVICE_TOKEN/);
  });
});

describe('client 薄包 HTTP', () => {
  it('listDatasets：GET /datasets + Bearer', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { datasets: [{ file: 'a.yaml', case_count: 2, skipped_count: 0 }] } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.listDatasets();
    assert.equal(calls[0].url, `${API}/datasets`);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(result, { datasets: [{ file: 'a.yaml', case_count: 2, skipped_count: 0 }] });
  });

  it('baseUrl 末尾斜杠不产生双斜杠', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { datasets: [] } }]);
    const client = createEvalClient({ baseUrl: `${BASE}/`, token: TOKEN, fetcher });
    await client.listDatasets();
    assert.equal(calls[0].url, `${API}/datasets`);
  });

  it('listCases：GET /datasets/:file/cases，透传响应 ETag', async () => {
    const { fetcher, calls } = fakeFetcher([
      { body: { cases: [CASE_BODY], skipped: [] }, headers: { ETag: '"hash-1"' } },
    ]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.listCases('a.yaml');
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases`);
    assert.equal(calls[0].method, 'GET');
    assert.deepEqual(result, { cases: [CASE_BODY], skipped: [], etag: '"hash-1"' });
  });

  it('getCase：按 id 命中并带回 ETag；未命中报错', async () => {
    const { fetcher } = fakeFetcher([
      { body: { cases: [CASE_BODY], skipped: [] }, headers: { ETag: '"hash-1"' } },
      { body: { cases: [CASE_BODY], skipped: [] }, headers: { ETag: '"hash-1"' } },
    ]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const hit = await client.getCase('a.yaml', 'c1');
    assert.deepEqual(hit, { case: CASE_BODY, etag: '"hash-1"' });
    await assert.rejects(() => client.getCase('a.yaml', 'nope'), /不存在/);
  });

  it('upsertCase 无 If-Match：POST /datasets/:file/cases，body 为题目 JSON', async () => {
    const { fetcher, calls } = fakeFetcher([{ status: 201, body: { case: CASE_BODY } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.upsertCase('a.yaml', CASE_BODY);
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases`);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].body ?? ''), CASE_BODY);
    assert.deepEqual(result, { case: CASE_BODY });
  });

  it('upsertCase 带 If-Match：PUT /datasets/:file/cases/:id，If-Match 头原样透传', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { case: CASE_BODY } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await client.upsertCase('a.yaml', CASE_BODY, '"hash-1"');
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases/c1`);
    assert.equal(calls[0].method, 'PUT');
    assert.equal(calls[0].headers['If-Match'], '"hash-1"');
    assert.deepEqual(JSON.parse(calls[0].body ?? ''), CASE_BODY);
  });

  it('upsertCase 带 If-Match 但缺 case.id：报错', async () => {
    const { fetcher } = fakeFetcher([{ body: { case: CASE_BODY } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await assert.rejects(() => client.upsertCase('a.yaml', { question: 'x' }, '"hash-1"'), /id/);
  });

  it('deleteCase：DELETE + If-Match 透传', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { ok: true } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.deleteCase('a.yaml', 'c1', '"hash-1"');
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases/c1`);
    assert.equal(calls[0].method, 'DELETE');
    assert.equal(calls[0].headers['If-Match'], '"hash-1"');
    assert.deepEqual(result, { ok: true });
  });

  it('startRun：POST /runs，body 透传 dataset/case_id/repeat', async () => {
    const { fetcher, calls } = fakeFetcher([{ status: 201, body: { run: { id: 'r1', status: 'running' } } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.startRun({ dataset: 'datasets/a.yaml', case_id: 'c1', repeat: 3 });
    assert.equal(calls[0].url, `${API}/runs`);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].body ?? ''), { dataset: 'datasets/a.yaml', case_id: 'c1', repeat: 3 });
    assert.deepEqual(result, { run: { id: 'r1', status: 'running' } });
  });

  it('getRun：GET /runs/:id', async () => {
    const body = { run: { id: 'r1', status: 'succeeded' }, aggregate: { pass_rate: 0.9 }, attempts: [] };
    const { fetcher, calls } = fakeFetcher([{ body }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.getRun('r1');
    assert.equal(calls[0].url, `${API}/runs/r1`);
    assert.equal(calls[0].method, 'GET');
    assert.deepEqual(result, body);
  });

  it('cancelRun：POST /runs/:id/cancel', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { run: { id: 'r1', status: 'cancelled' } } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.cancelRun('r1');
    assert.equal(calls[0].url, `${API}/runs/r1/cancel`);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(result, { run: { id: 'r1', status: 'cancelled' } });
  });

  it('getReport：GET /runs/:id 返回 run/aggregate/attempts', async () => {
    const body = { run: { id: 'r1' }, aggregate: { pass_rate: 1 }, attempts: [{ pass: true }] };
    const { fetcher, calls } = fakeFetcher([{ body }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.getReport('r1');
    assert.equal(calls[0].url, `${API}/runs/r1`);
    assert.deepEqual(result, body);
  });

  it('409 错误消息原样透传', async () => {
    const { fetcher } = fakeFetcher([{ status: 409, body: { error: '题目已被他人修改，请重取再改' } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await assert.rejects(
      () => client.upsertCase('a.yaml', CASE_BODY, '"old"'),
      (error: Error) => error.message === '题目已被他人修改，请重取再改',
    );
  });

  it('401 错误消息原样透传', async () => {
    const { fetcher } = fakeFetcher([{ status: 401, body: { error: '服务令牌无效' } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await assert.rejects(
      () => client.listDatasets(),
      (error: Error) => error.message === '服务令牌无效',
    );
  });

  it('非 2xx 错误携带 HTTP status（消息文本不变，供失败分流）', async () => {
    const { fetcher } = fakeFetcher([{ status: 400, body: { error: '题目校验失败：question 不能为空' } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await assert.rejects(
      () => client.upsertCase('a.yaml', CASE_BODY),
      (error: Error & { status?: number }) => error.message === '题目校验失败：question 不能为空' && error.status === 400,
    );
  });

  it('无响应体时回落消息 HTTP <status>，同样携带 status', async () => {
    const { fetcher } = fakeFetcher([{ status: 502 }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await assert.rejects(
      () => client.listDatasets(),
      (error: Error & { status?: number }) => error.message === 'HTTP 502' && error.status === 502,
    );
  });
});

describe('buildTools MCP 工具', () => {
  const EXPECTED_NAMES = [
    'cases_list', 'cases_get', 'cases_upsert', 'cases_delete',
    'run_start', 'run_status', 'run_cancel', 'report_get',
    'badcases_list', 'badcase_fetch', 'sync_pull', 'badcase_auto_draft',
    'capture_log_fixtures',
  ];

  function setup(responses: ResponseSpec[]) {
    const { fetcher, calls } = fakeFetcher(responses);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const tools = buildTools(client);
    const byName = new Map(tools.map((tool) => [tool.name, tool]));
    return { tools, byName, calls };
  }

  it('工具名集合与约定一致', () => {
    const { tools } = setup([{ body: {} }]);
    assert.deepEqual(tools.map((tool) => tool.name).sort(), [...EXPECTED_NAMES].sort());
  });

  it('cases_list 带 file：GET cases 并返回 JSON 文本（含 etag）', async () => {
    const { byName, calls } = setup([{ body: { cases: [CASE_BODY], skipped: [] }, headers: { ETag: '"hash-1"' } }]);
    const result = await byName.get('cases_list')!.execute({ file: 'a.yaml' });
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases`);
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(result.isError, undefined);
    const parsed = JSON.parse(result.content[0].text);
    assert.deepEqual(parsed.cases, [CASE_BODY]);
    assert.equal(parsed.etag, '"hash-1"');
  });

  it('cases_list 不带 file：GET /datasets 列出数据集', async () => {
    const { byName, calls } = setup([{ body: { datasets: [{ file: 'a.yaml' }] } }]);
    const result = await byName.get('cases_list')!.execute({});
    assert.equal(calls[0].url, `${API}/datasets`);
    assert.deepEqual(JSON.parse(result.content[0].text), { datasets: [{ file: 'a.yaml' }] });
  });

  it('cases_get：按 id 取单题', async () => {
    const { byName, calls } = setup([{ body: { cases: [CASE_BODY], skipped: [] }, headers: { ETag: '"hash-1"' } }]);
    const result = await byName.get('cases_get')!.execute({ file: 'a.yaml', id: 'c1' });
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases`);
    assert.deepEqual(JSON.parse(result.content[0].text).case, CASE_BODY);
  });

  it('cases_upsert 带 if_match：PUT + If-Match 头', async () => {
    const { byName, calls } = setup([{ body: { case: CASE_BODY } }]);
    await byName.get('cases_upsert')!.execute({ file: 'a.yaml', case: CASE_BODY, if_match: '"hash-1"' });
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases/c1`);
    assert.equal(calls[0].method, 'PUT');
    assert.equal(calls[0].headers['If-Match'], '"hash-1"');
  });

  it('cases_delete：DELETE + If-Match', async () => {
    const { byName, calls } = setup([{ body: { ok: true } }]);
    const result = await byName.get('cases_delete')!.execute({ file: 'a.yaml', id: 'c1', if_match: '"hash-1"' });
    assert.equal(calls[0].method, 'DELETE');
    assert.equal(calls[0].headers['If-Match'], '"hash-1"');
    assert.deepEqual(JSON.parse(result.content[0].text), { ok: true });
  });

  it('run_start：POST /runs 透传入参', async () => {
    const { byName, calls } = setup([{ status: 201, body: { run: { id: 'r1' } } }]);
    await byName.get('run_start')!.execute({ dataset: 'datasets/a.yaml', repeat: 3 });
    assert.equal(calls[0].url, `${API}/runs`);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].body ?? ''), { dataset: 'datasets/a.yaml', repeat: 3 });
  });

  it('run_status：GET /runs/:id', async () => {
    const { byName, calls } = setup([{ body: { run: { id: 'r1', status: 'running' }, aggregate: null, attempts: null } }]);
    const result = await byName.get('run_status')!.execute({ id: 'r1' });
    assert.equal(calls[0].url, `${API}/runs/r1`);
    assert.equal(JSON.parse(result.content[0].text).run.status, 'running');
  });

  it('run_cancel：POST /runs/:id/cancel', async () => {
    const { byName, calls } = setup([{ body: { run: { id: 'r1', status: 'cancelled' } } }]);
    await byName.get('run_cancel')!.execute({ id: 'r1' });
    assert.equal(calls[0].url, `${API}/runs/r1/cancel`);
    assert.equal(calls[0].method, 'POST');
  });

  it('report_get：GET /runs/:id 返回报告 JSON', async () => {
    const { byName, calls } = setup([{ body: { run: { id: 'r1' }, aggregate: { pass_rate: 1 }, attempts: [] } }]);
    const result = await byName.get('report_get')!.execute({ id: 'r1' });
    assert.equal(calls[0].url, `${API}/runs/r1`);
    assert.deepEqual(JSON.parse(result.content[0].text).aggregate, { pass_rate: 1 });
  });

  it('409：工具返回 isError，消息原样透传', async () => {
    const { byName } = setup([{ status: 409, body: { error: '题目已被他人修改，请重取再改' } }]);
    const result = await byName.get('cases_upsert')!.execute({ file: 'a.yaml', case: CASE_BODY, if_match: '"old"' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '题目已被他人修改，请重取再改');
  });

  it('401：工具返回 isError，消息原样透传', async () => {
    const { byName } = setup([{ status: 401, body: { error: '服务令牌无效' } }]);
    const result = await byName.get('run_status')!.execute({ id: 'r1' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '服务令牌无效');
  });

  it('zod 入参校验：cases_get 缺 id 拒绝', async () => {
    const { byName } = setup([{ body: {} }]);
    await assert.rejects(() => byName.get('cases_get')!.execute({ file: 'a.yaml' }));
  });
});

describe('server 环境配置', () => {
  it('缺 EVAL_REMOTE_BASE_URL 报错', () => {
    assert.throws(() => configFromEnv({ EVAL_SERVICE_TOKEN: TOKEN }), /EVAL_REMOTE_BASE_URL/);
  });
  it('缺 EVAL_SERVICE_TOKEN 报错', () => {
    assert.throws(() => configFromEnv({ EVAL_REMOTE_BASE_URL: BASE }), /EVAL_SERVICE_TOKEN/);
  });
  it('两项齐备返回配置', () => {
    assert.deepEqual(configFromEnv({ EVAL_REMOTE_BASE_URL: BASE, EVAL_SERVICE_TOKEN: TOKEN }), {
      baseUrl: BASE,
      token: TOKEN,
    });
  });
});

/** badcase 清单条目（形状对齐服务端 extractBadcases；question 是 500 展示截断值）。 */
const BADCASE_ITEM = {
  conversation_id: 'conv-new',
  title: '绑定失败会话',
  question: '展示截断值',
  verdict: 'failed',
  feedback_at: '2026-12-02T10:00:00Z',
  feedback_by: '张三',
  updated_at: '2026-12-02T10:00:00Z',
};

/** badcase 详情（question 全文不截断 + 完整排查链路）。 */
const BADCASE_DETAIL = {
  conversation_id: 'conv-new',
  question: '全文题干：'.padEnd(600, '长'),
  verdict: 'failed',
  feedback_at: '2026-12-02T10:00:00Z',
  trace: ['prepare_source(platform=harmony)', 'read_file(path=a.md)'],
};

/** 临时目录统一登记，测试结束一次性清理。 */
const tmpDirs: string[] = [];
async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'eval-mcp-tools-'));
  tmpDirs.push(dir);
  return dir;
}
after(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('client badcase 端点', () => {
  it('listBadcases：GET /badcases + Bearer，解包 {badcases} 返回数组', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { badcases: [BADCASE_ITEM] } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.listBadcases();
    assert.equal(calls[0].url, `${API}/badcases`);
    assert.equal(calls[0].method, 'GET');
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.deepEqual(result, [BADCASE_ITEM]);
  });

  it('getBadcase：GET /badcases/:conversationId，解包 {badcase} 返回详情（全文题干）', async () => {
    const { fetcher, calls } = fakeFetcher([{ body: { badcase: BADCASE_DETAIL } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const result = await client.getBadcase('conv-new');
    assert.equal(calls[0].url, `${API}/badcases/conv-new`);
    assert.equal(calls[0].method, 'GET');
    assert.deepEqual(result, BADCASE_DETAIL);
  });

  it('getBadcase 404：错误消息原样透传', async () => {
    const { fetcher } = fakeFetcher([{ status: 404, body: { error: 'badcase 不存在（会话 id 不存在或未归档失败/模糊反馈）' } }]);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    await assert.rejects(() => client.getBadcase('conv-nope'), /badcase 不存在/);
  });
});

describe('badcases_list / badcase_fetch 工具', () => {
  function setup(responses: ResponseSpec[]) {
    const { fetcher, calls } = fakeFetcher(responses);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const byName = new Map(buildTools(client).map((tool) => [tool.name, tool]));
    return { byName, calls };
  }

  it('badcases_list：返回清单数组 JSON', async () => {
    const { byName, calls } = setup([{ body: { badcases: [BADCASE_ITEM] } }]);
    const result = await byName.get('badcases_list')!.execute({});
    assert.equal(calls[0].url, `${API}/badcases`);
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), [BADCASE_ITEM]);
  });

  it('badcase_fetch：返回详情 JSON（全文题干 + trace）', async () => {
    const { byName, calls } = setup([{ body: { badcase: BADCASE_DETAIL } }]);
    const result = await byName.get('badcase_fetch')!.execute({ conversation_id: 'conv-new' });
    assert.equal(calls[0].url, `${API}/badcases/conv-new`);
    assert.deepEqual(JSON.parse(result.content[0].text), BADCASE_DETAIL);
  });

  it('badcase_fetch 503：isError + 原消息透传', async () => {
    const { byName } = setup([{ status: 503, body: { error: '会话数据未接入（eval-lab 模块未配置 listConversationData）' } }]);
    const result = await byName.get('badcase_fetch')!.execute({ conversation_id: 'conv-new' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '会话数据未接入（eval-lab 模块未配置 listConversationData）');
  });

  it('zod 入参校验：badcase_fetch 缺 conversation_id 拒绝', async () => {
    const { byName } = setup([{ body: {} }]);
    await assert.rejects(() => byName.get('badcase_fetch')!.execute({}));
  });
});

describe('sync_pull 工具', () => {
  function setup(responses: ResponseSpec[]) {
    const { fetcher, calls } = fakeFetcher(responses);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const byName = new Map(buildTools(client).map((tool) => [tool.name, tool]));
    return { byName, calls };
  }

  it('GET 全部数据集 → yaml 重序列化原子写 targetDir，返回文件清单（含 skipped 计数）', async () => {
    const dir = await makeTmpDir();
    const targetDir = join(dir, 'mirror'); // 不存在的目录：应自动创建
    const { byName, calls } = setup([
      { body: { datasets: [{ file: 'a.yaml', case_count: 1, skipped_count: 1 }, { file: 'b.yml', case_count: 0, skipped_count: 0 }] } },
      { body: { cases: [CASE_BODY], skipped: [{ id: 'd1', reason: 'gold 待人工补（badcase 草稿）' }] } },
      { body: { cases: [], skipped: [] } },
    ]);
    const result = await byName.get('sync_pull')!.execute({ targetDir });
    assert.equal(result.isError, undefined);
    assert.deepEqual(calls.map((call) => call.url), [
      `${API}/datasets`,
      `${API}/datasets/a.yaml/cases`,
      `${API}/datasets/b.yml/cases`,
    ]);
    // 镜像为语义副本：yaml 解析回来与线上 cases 一致
    assert.deepEqual(parseYaml(await readFile(join(targetDir, 'a.yaml'), 'utf8')), [CASE_BODY]);
    assert.deepEqual(parseYaml(await readFile(join(targetDir, 'b.yml'), 'utf8')), []);
    // 原子写：目录里只有正式文件，无 .tmp- 残留
    assert.deepEqual((await readdir(targetDir)).sort(), ['a.yaml', 'b.yml']);
    assert.deepEqual(JSON.parse(result.content[0].text), {
      targetDir,
      files: [
        { file: 'a.yaml', case_count: 1, skipped_count: 1 },
        { file: 'b.yml', case_count: 0, skipped_count: 0 },
      ],
    });
  });

  it('保留本地复核队列，不拉取同名远端文件', async () => {
    const targetDir = await makeTmpDir();
    await writeFile(join(targetDir, 'reviewed.yaml'), '本地待审草稿');
    const { byName, calls } = setup([{ body: { datasets: [{ file: 'reviewed.yaml' }] } }]);
    const result = await byName.get('sync_pull')!.execute({ targetDir });
    assert.equal(result.isError, undefined);
    assert.equal(calls.length, 1);
    assert.equal(await readFile(join(targetDir, 'reviewed.yaml'), 'utf8'), '本地待审草稿');
  });

  it('覆盖既有镜像文件（原子替换）', async () => {
    const targetDir = await makeTmpDir();
    await writeFile(join(targetDir, 'a.yaml'), '旧镜像内容');
    const { byName } = setup([
      { body: { datasets: [{ file: 'a.yaml', case_count: 1, skipped_count: 0 }] } },
      { body: { cases: [CASE_BODY], skipped: [] } },
    ]);
    const result = await byName.get('sync_pull')!.execute({ targetDir });
    assert.equal(result.isError, undefined);
    assert.deepEqual(parseYaml(await readFile(join(targetDir, 'a.yaml'), 'utf8')), [CASE_BODY]);
    assert.deepEqual(await readdir(targetDir), ['a.yaml']);
  });

  it('zod 入参校验：缺 targetDir 拒绝', async () => {
    const { byName } = setup([{ body: {} }]);
    await assert.rejects(() => byName.get('sync_pull')!.execute({}));
  });
});

describe('badcase_auto_draft 工具', () => {
  function setup(responses: ResponseSpec[]) {
    const { fetcher, calls } = fakeFetcher(responses);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const byName = new Map(buildTools(client).map((tool) => [tool.name, tool]));
    return { byName, calls };
  }

  it('全链路：读水位 → 清单 → 详情全文 → POST 占位草稿 → 写新水位', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt'); // 缺失 → 视为 null，全部参与
    const { byName, calls } = setup([
      { body: { badcases: [BADCASE_ITEM] } },
      { body: { datasets: [{ file: 'a.yaml', case_count: 0, skipped_count: 0 }] } },
      { body: { cases: [], skipped: [] } },
      { body: { badcase: BADCASE_DETAIL } },
      { status: 201, body: { case: BADCASE_DETAIL } },
    ]);
    const result = await byName.get('badcase_auto_draft')!.execute({ watermarkFile });
    assert.equal(result.isError, undefined);
    // 详情端点取全文（清单 question 是 500 展示值，不得直接入题）
    assert.equal(calls[3].url, `${API}/badcases/conv-new`);
    // 新建走 POST（无 If-Match），草稿落默认文件 badcases.yaml
    assert.equal(calls[4].url, `${API}/datasets/badcases.yaml/cases`);
    assert.equal(calls[4].method, 'POST');
    const body = JSON.parse(calls[4].body ?? '');
    assert.equal(body.id, 'badcase-20261202-new');
    assert.equal(body.question, BADCASE_DETAIL.question);
    assert.equal(body.gold.root_cause, '（待人工补）线上 badcase conv-new');
    assert.deepEqual(body.gold.key_facts, []);
    assert.equal(body.gold.trace, undefined);
    assert.deepEqual(body.draft_source.trace, BADCASE_DETAIL.trace);
    assert.equal('verdict' in body.gold, false);
    // 水位前进到已处理最大 feedback_at
    assert.equal((await readFile(watermarkFile, 'utf8')).trim(), BADCASE_ITEM.feedback_at);
    const parsed = JSON.parse(result.content[0].text);
    assert.deepEqual(parsed.drafts, [{ id: 'badcase-20261202-new', conversation_id: 'conv-new' }]);
    assert.equal(parsed.nextWatermark, BADCASE_ITEM.feedback_at);
  });

  it('503：isError 透传，水位文件不动', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const { byName } = setup([{ status: 503, body: { error: '会话数据未接入（eval-lab 模块未配置 listConversationData）' } }]);
    const result = await byName.get('badcase_auto_draft')!.execute({ watermarkFile });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '会话数据未接入（eval-lab 模块未配置 listConversationData）');
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-01T00:00:00Z');
  });

  it('毒丸条 400：skipped_permanent 随结果返回，水位越过它，后续条正常建草稿', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt'); // 缺失 → null，全部参与
    const POISON_ITEM = { ...BADCASE_ITEM, conversation_id: 'conv-poison', feedback_at: '2026-12-03T10:00:00Z' };
    const GOOD_ITEM = { ...BADCASE_ITEM, conversation_id: 'conv-good' };
    const { byName, calls } = setup([
      { body: { badcases: [POISON_ITEM, GOOD_ITEM] } },
      { body: { datasets: [] } },
      { body: { badcase: { ...BADCASE_DETAIL, conversation_id: 'conv-poison', question: '', feedback_at: POISON_ITEM.feedback_at } } },
      { status: 400, body: { error: '题目校验失败：question 不能为空' } },
      { body: { badcase: { ...BADCASE_DETAIL, conversation_id: 'conv-good' } } },
      { status: 201, body: { case: BADCASE_DETAIL } },
    ]);
    const result = await byName.get('badcase_auto_draft')!.execute({ watermarkFile });
    assert.equal(result.isError, undefined);
    // 毒丸 POST 被 400 拒绝后继续处理 GOOD（第二次 POST）
    assert.equal(calls[3].method, 'POST');
    assert.equal(calls[5].method, 'POST');
    assert.equal(JSON.parse(calls[5].body ?? '').id, 'badcase-20261202-good');
    const parsed = JSON.parse(result.content[0].text);
    assert.deepEqual(parsed.skipped_permanent, [
      { conversation_id: 'conv-poison', id: 'badcase-20261203-poison', error: '题目校验失败：question 不能为空' },
    ]);
    assert.deepEqual(parsed.drafts, [{ id: 'badcase-20261202-good', conversation_id: 'conv-good' }]);
    assert.equal(parsed.nextWatermark, POISON_ITEM.feedback_at);
    assert.equal((await readFile(watermarkFile, 'utf8')).trim(), POISON_ITEM.feedback_at);
  });

  it('zod 入参校验：缺 watermarkFile 拒绝', async () => {
    const { byName } = setup([{ body: {} }]);
    await assert.rejects(() => byName.get('badcase_auto_draft')!.execute({}));
  });
});

describe('capture_log_fixtures 工具', () => {
  /** 捕获成功响应（形状对齐服务端 CaptureLogFixturesResult）。 */
  const CAPTURE_RESULT = {
    fixtures: { entries: [{ tool: 'query_logs' }], full_count: 1, truncated_count: 0, dropped_count: 0 },
  };

  function setup(responses: ResponseSpec[]) {
    const { fetcher, calls } = fakeFetcher(responses);
    const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
    const byName = new Map(buildTools(client).map((tool) => [tool.name, tool]));
    return { client, byName, calls };
  }

  it('client.captureLogFixtures：POST /datasets/:file/cases/:id/capture-log-fixtures，body 为 {conversation_id}', async () => {
    const { client, calls } = setup([{ body: CAPTURE_RESULT }]);
    const result = await client.captureLogFixtures('a.yaml', 'c1', 'conv-1');
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases/c1/capture-log-fixtures`);
    assert.equal(calls[0].method, 'POST');
    assert.equal(calls[0].headers.Authorization, `Bearer ${TOKEN}`);
    assert.equal(calls[0].headers['Content-Type'], 'application/json');
    assert.deepEqual(JSON.parse(calls[0].body ?? ''), { conversation_id: 'conv-1' });
    assert.deepEqual(result, CAPTURE_RESULT);
  });

  it('工具：返回捕获结果 JSON 文本（entries + full/truncated/dropped 计数）', async () => {
    const { byName, calls } = setup([{ body: CAPTURE_RESULT }]);
    const result = await byName.get('capture_log_fixtures')!.execute({ file: 'a.yaml', case_id: 'c1', conversation_id: 'conv-1' });
    assert.equal(calls[0].url, `${API}/datasets/a.yaml/cases/c1/capture-log-fixtures`);
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(JSON.parse(calls[0].body ?? ''), { conversation_id: 'conv-1' });
    assert.equal(result.isError, undefined);
    assert.deepEqual(JSON.parse(result.content[0].text), CAPTURE_RESULT);
  });

  it('503（观测数据未接入）：isError + 原消息透传', async () => {
    const { byName } = setup([{ status: 503, body: { error: '会话观测数据未接入（eval-lab 模块未配置 observabilityDir/offloadDir）' } }]);
    const result = await byName.get('capture_log_fixtures')!.execute({ file: 'a.yaml', case_id: 'c1', conversation_id: 'conv-1' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '会话观测数据未接入（eval-lab 模块未配置 observabilityDir/offloadDir）');
  });

  it('404（题目不存在）：isError + 原消息透传', async () => {
    const { byName } = setup([{ status: 404, body: { error: '题目不存在：c1' } }]);
    const result = await byName.get('capture_log_fixtures')!.execute({ file: 'a.yaml', case_id: 'c1', conversation_id: 'conv-1' });
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, '题目不存在：c1');
  });

  it('zod 入参校验：缺 conversation_id 拒绝', async () => {
    const { byName } = setup([{ body: {} }]);
    await assert.rejects(() => byName.get('capture_log_fixtures')!.execute({ file: 'a.yaml', case_id: 'c1' }));
  });
});

it('草稿按 id 单独打开使用详情版本，日志捕获精确传递回答 ID', async () => {
  const { fetcher, calls } = fakeFetcher([
    { body: { cases: [], skipped: [{ id: 'draft', reason: '待补' }] }, headers: { ETag: '"old"' } },
    { body: { case: { id: 'draft', question: '完整问题' }, status: 'draft' }, headers: { ETag: '"new"' } },
    { body: { fixtures: {} } },
  ]);
  const client = createEvalClient({ baseUrl: BASE, token: TOKEN, fetcher });
  const hit = await client.getCase('a.yaml', 'draft');
  assert.equal(calls[1].url, API + '/datasets/a.yaml/cases/draft');
  assert.deepEqual(hit, { case: { id: 'draft', question: '完整问题' }, etag: '"new"' });
  const tool = buildTools(client).find(item => item.name === 'capture_log_fixtures')!;
  await tool.execute({ file: 'a.yaml', case_id: 'draft', conversation_id: 'conv', message_id: 'answer' });
  assert.deepEqual(JSON.parse(calls[2].body!), { conversation_id: 'conv', message_id: 'answer' });
});
