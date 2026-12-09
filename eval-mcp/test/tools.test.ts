/**
 * eval-mcp 工具层测试：注入假 fetcher（不触网），验证
 * - 各工具/客户端方法调用正确的路径、方法、请求头（Bearer / If-Match / Content-Type）；
 * - 409/401 等服务端错误消息原样透传给调用方；
 * - 缺 baseUrl/token 配置时启动即报错。
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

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
});

describe('buildTools MCP 工具', () => {
  const EXPECTED_NAMES = [
    'cases_list', 'cases_get', 'cases_upsert', 'cases_delete',
    'run_start', 'run_status', 'run_cancel', 'report_get',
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