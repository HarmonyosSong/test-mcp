/**
 * mock log-mcp 精确回放测试（SDK Client + StreamableHTTPClientTransport 真握手）。
 * 空形状期望值来自对本机真 log-mcp 的校准留档：
 * .superpowers/sdd/2026-12-10-eval-log-fixture-replay/real-empty-responses.json 等。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { startLogMock } from '../src/log-mock.js';
import { LOG_MCP_TOOL_NAMES } from '../../runtime/src/model/metadata.js';
import type { LogFixtureFile } from '../../runtime/src/eval-lab/log-fixtures.js';

/** 最小 fixture：两条 full（search_services/count）、一条 truncated（query）、部分 schema 快照。 */
function makeFixture(): LogFixtureFile {
  return {
    case_id: 'case-1',
    source_conversation: 'conv-1',
    captured_at: '2026-12-10T00:00:00.000Z',
    tool_schemas: {
      search_services: { type: 'object', properties: { keyword: { type: 'string' } }, required: ['keyword'] },
      count: { type: 'object', properties: { serviceId: { type: 'integer' }, time: { type: 'string' } }, required: ['serviceId'] },
    },
    entries: [
      { tool: 'search_services', args: { keyword: '学而思' }, result_text: '{"services":[{"id":1116}]}', fidelity: 'full' },
      { tool: 'count', args: { serviceId: 1116, time: '15m' }, result_text: '{"total":42}', fidelity: 'full' },
      { tool: 'query', args: { serviceId: 1116 }, result_text: '截断结果…', fidelity: 'truncated' },
    ],
    dropped: [],
  };
}

/** 起 mock + 真握手客户端，收尾保证双侧关闭。 */
async function withMock<T>(fixture: LogFixtureFile, fn: (client: Client, mock: Awaited<ReturnType<typeof startLogMock>>) => Promise<T>): Promise<T> {
  const mock = await startLogMock(fixture);
  const client = new Client({ name: 'log-mock-test', version: '0.0.1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mock.url)));
    return await fn(client, mock);
  } finally {
    await client.close().catch(() => undefined);
    await mock.close();
  }
}

/** 取 callTool 结果首段文本。 */
function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  const content = result.content as Array<{ type: string; text?: string }>;
  return content.map((c) => c.text ?? '').join('\n');
}

test('tools/list 恰 14 个全量工具面，schema 来自 fixture 快照，缺省宽松 object', async () => {
  const fixture = makeFixture();
  await withMock(fixture, async (client) => {
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), [...LOG_MCP_TOOL_NAMES]);
    const byName = new Map(tools.map((t) => [t.name, t]));
    // 有快照的工具原样服务（防 schema 漂移）。
    assert.deepEqual(byName.get('search_services')!.inputSchema, fixture.tool_schemas.search_services);
    assert.deepEqual(byName.get('count')!.inputSchema, fixture.tool_schemas.count);
    // 无快照的工具宽松 object 兜底。
    const loose = byName.get('query')!.inputSchema as { type?: string };
    assert.equal(loose.type, 'object');
  });
});

test('命中 full 条目返回原文，匹配与 args 键序无关', async () => {
  await withMock(makeFixture(), async (client, mock) => {
    const hit1 = await client.callTool({ name: 'search_services', arguments: { keyword: '学而思' } });
    assert.equal(textOf(hit1), '{"services":[{"id":1116}]}');
    // 键序颠倒仍精确命中（fixtureMatchKey 键排序稳定 JSON）。
    const hit2 = await client.callTool({ name: 'count', arguments: { time: '15m', serviceId: 1116 } });
    assert.equal(textOf(hit2), '{"total":42}');
    assert.deepEqual(mock.stats(), { hits: 2, misses: 0 });
    assert.deepEqual(mock.diagnostics(), {
      hit_kinds: { log_records: 0, aggregate: 1, metadata: 1, empty: 0, incomplete: 0, unknown: 0 },
      miss_kinds: { truncated_entry: 0, unrecorded_query: 0, unrecorded_tool: 0 },
    });
  });
});

test('miss 返回校准空形状：search_services not_found、count 零命中并回显身份参数', async () => {
  await withMock(makeFixture(), async (client, mock) => {
    const miss1 = await client.callTool({ name: 'search_services', arguments: { keyword: '不存在的词' } });
    assert.notEqual(miss1.isError, true);
    assert.deepEqual(JSON.parse(textOf(miss1)), { source: 'logcenter', result_type: 'not_found', services: [] });
    const miss2 = await client.callTool({ name: 'count', arguments: { serviceId: 2222, time: '1h' } });
    const parsed = JSON.parse(textOf(miss2));
    assert.equal(parsed.source, 'logcenter');
    assert.equal(parsed.service_id, 2222); // 回显调用方自己的 serviceId，不泄露校准值
    assert.equal(parsed.time, '1h');
    assert.equal(parsed.total, 0);
    assert.deepEqual(mock.stats(), { hits: 0, misses: 2 });
  });
});

test('truncated 条目不参与回放：精确 args 也按 miss 返回空形状', async () => {
  await withMock(makeFixture(), async (client, mock) => {
    const res = await client.callTool({ name: 'query', arguments: { serviceId: 1116 } });
    const text = textOf(res);
    assert.notEqual(text, '截断结果…');
    const parsed = JSON.parse(text);
    assert.equal(parsed.total, 0);
    assert.deepEqual(parsed.logs, []);
    assert.equal(parsed.service_id, 1116);
    assert.deepEqual(mock.stats(), { hits: 0, misses: 1 });
    assert.deepEqual(mock.diagnostics().miss_kinds, { truncated_entry: 1, unrecorded_query: 0, unrecorded_tool: 0 });
  });
});

test('未记录工具返回该工具校准空形状（get_fields/get_storage_type）', async () => {
  await withMock(makeFixture(), async (client) => {
    const fields = await client.callTool({ name: 'get_fields', arguments: { serviceId: 999 } });
    assert.deepEqual(JSON.parse(textOf(fields)), { source: 'logcenter', service_id: 999, found: false, fields: [] });
    // get_storage_type 校准到的唯一形状是「服务不存在」错误（isError=true）。
    const storage = await client.callTool({ name: 'get_storage_type', arguments: { serviceId: 999 } });
    assert.equal(storage.isError, true);
    const parsed = JSON.parse(textOf(storage));
    assert.equal(parsed.error.code, 'upstream');
    assert.equal(parsed.error.upstream.service_id, 999);
  });
});

test('cloud_accounts：默认 vendor 返回校准元数据，其他 vendor 返回校准错误', async () => {
  await withMock(makeFixture(), async (client) => {
    const meta = await client.callTool({ name: 'cloud_accounts', arguments: {} });
    const parsed = JSON.parse(textOf(meta));
    assert.equal(parsed.source, 'cloud');
    assert.equal(parsed.vendor, 'aliyun');
    assert.equal(parsed.total, 57);
    assert.equal(parsed.accounts.length, 57);
    const err = await client.callTool({ name: 'cloud_accounts', arguments: { vendor: 'tencent' } });
    assert.equal(err.isError, true);
    assert.match(JSON.parse(textOf(err)).error.message, /vendor=tencent 不支持/);
  });
});

test('search_both_logs 按是否传 cloud 选择校准变体', async () => {
  await withMock(makeFixture(), async (client) => {
    const base = await client.callTool({ name: 'search_both_logs', arguments: { time: '15m', keyword: 'zzz' } });
    const baseParsed = JSON.parse(textOf(base));
    assert.equal(baseParsed.cloud, null);
    assert.deepEqual(baseParsed.logcenter.results, []);
    const withCloud = await client.callTool({ name: 'search_both_logs', arguments: { time: '15m', cloud: { query: 'zzz' } } });
    const cloudParsed = JSON.parse(textOf(withCloud));
    assert.deepEqual(cloudParsed.cloud.results, []);
    assert.equal(cloudParsed.cloud.matched_topics, 0);
  });
});

test('cloud_search miss 回显 topic/account/collection/region 且零命中', async () => {
  await withMock(makeFixture(), async (client) => {
    const res = await client.callTool({
      name: 'cloud_search',
      arguments: { topic: 'my-topic', time: '1h', query: 'zzz', account: '123', collection: 'col', region: 'cn-hangzhou' },
    });
    const parsed = JSON.parse(textOf(res));
    assert.equal(parsed.topic, 'my-topic');
    assert.equal(parsed.account, '123');
    assert.equal(parsed.collection, 'col');
    assert.equal(parsed.region, 'cn-hangzhou');
    assert.equal(parsed.time, '1h');
    assert.equal(parsed.total, 0);
    assert.deepEqual(parsed.logs, []);
  });
});

test('未知工具（不在 14 工具面）报错且计 miss', async () => {
  await withMock(makeFixture(), async (client, mock) => {
    await assert.rejects(client.callTool({ name: 'not_a_log_tool', arguments: {} }));
    assert.deepEqual(mock.stats(), { hits: 0, misses: 1 });
  });
});

test('未知/缺失会话回 404（MCP 规范：触发客户端重新 initialize，而非 400）', async () => {
  const mock = await startLogMock(makeFixture());
  try {
    // POST 非 initialize 请求且无会话头 → 404。
    const post = await fetch(mock.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.equal(post.status, 404);
    // GET/DELETE 带未知会话 ID → 404。
    const get = await fetch(mock.url, { headers: { 'mcp-session-id': 'unknown-session' } });
    assert.equal(get.status, 404);
    const del = await fetch(mock.url, { method: 'DELETE', headers: { 'mcp-session-id': 'unknown-session' } });
    assert.equal(del.status, 404);
  } finally {
    await mock.close();
  }
});

test('close 后端口不再接受连接；指定 port 可复用', async () => {
  const mock1 = await startLogMock(makeFixture());
  const port = Number(new URL(mock1.url).port);
  assert.ok(port > 0);
  assert.equal(new URL(mock1.url).pathname, '/mcp');
  await mock1.close();
  // 关闭后真握手应失败。
  const client = new Client({ name: 'after-close', version: '0.0.1' });
  await assert.rejects(client.connect(new StreamableHTTPClientTransport(new URL(mock1.url))));
  await client.close().catch(() => undefined);
  // 显式 port 复用（刚释放的端口）。
  const mock2 = await startLogMock(makeFixture(), { port });
  try {
    assert.equal(Number(new URL(mock2.url).port), port);
    const client2 = new Client({ name: 'reuse-port', version: '0.0.1' });
    await client2.connect(new StreamableHTTPClientTransport(new URL(mock2.url)));
    const { tools } = await client2.listTools();
    assert.equal(tools.length, 14);
    await client2.close();
  } finally {
    await mock2.close();
  }
});

// ———— Task 7：args 默认值规范化（2026-12-10 用户批准设计变更：跨模型 args 形态差异） ————

/** cloud_search schema 快照（带 default，参照真 server 形状）；条目 args 为源模型稀疏形态。 */
const CLOUD_SEARCH_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    query: { type: 'string', default: '*' },
    time: { type: 'string', default: '15m' },
    size: { type: 'integer', default: 30 },
  },
  required: ['topic'],
};

/** 造单条 cloud_search full 条目的 fixture（args 形态由参数决定）。 */
function makeCloudSearchFixture(args: Record<string, unknown>): LogFixtureFile {
  return {
    case_id: 'case-norm',
    source_conversation: 'conv-norm',
    captured_at: '2026-12-10T00:00:00.000Z',
    tool_schemas: { cloud_search: CLOUD_SEARCH_SCHEMA },
    entries: [
      { tool: 'cloud_search', args, result_text: '{"total":7,"logs":["原文"]}', fidelity: 'full' },
    ],
    dropped: [],
  };
}

const SPARSE_ARGS = { topic: 'pay-topic', query: '2592373' };
const FILLED_ARGS = { topic: 'pay-topic', query: '2592373', time: '15m', size: 30 };

test('稀疏 fixture 条目 + 写满默认值的调用 → 命中返回原文（规范化弥合跨模型形态差异）', async () => {
  await withMock(makeCloudSearchFixture(SPARSE_ARGS), async (client, mock) => {
    const res = await client.callTool({ name: 'cloud_search', arguments: FILLED_ARGS });
    assert.equal(textOf(res), '{"total":7,"logs":["原文"]}');
    assert.deepEqual(mock.stats(), { hits: 1, misses: 0 });
  });
});

test('反向同样命中：fixture 条目写满默认值 + 稀疏调用（两侧都规范化）', async () => {
  await withMock(makeCloudSearchFixture(FILLED_ARGS), async (client, mock) => {
    const res = await client.callTool({ name: 'cloud_search', arguments: SPARSE_ARGS });
    assert.equal(textOf(res), '{"total":7,"logs":["原文"]}');
    assert.deepEqual(mock.stats(), { hits: 1, misses: 0 });
  });
});

test('显式非默认值仍 miss（A 方案：只回放原会话查过的，不引入新数据）', async () => {
  await withMock(makeCloudSearchFixture(SPARSE_ARGS), async (client, mock) => {
    const res = await client.callTool({
      name: 'cloud_search',
      arguments: { ...FILLED_ARGS, time: '1h' },
    });
    const parsed = JSON.parse(textOf(res));
    assert.equal(parsed.total, 0);
    assert.deepEqual(parsed.logs, []);
    assert.equal(parsed.time, '1h'); // miss 空形状仍回显调用方自己的 args
    assert.deepEqual(mock.stats(), { hits: 0, misses: 1 });
  });
});

test('显式 null 不被 default 覆盖 → 与默认值条目不同键，miss', async () => {
  await withMock(makeCloudSearchFixture(SPARSE_ARGS), async (client, mock) => {
    const res = await client.callTool({
      name: 'cloud_search',
      arguments: { ...FILLED_ARGS, time: null },
    });
    assert.equal(JSON.parse(textOf(res)).total, 0);
    assert.deepEqual(mock.stats(), { hits: 0, misses: 1 });
  });
});

// ———— Task 8 Minor：索引建键合并策略镜像 capture 去重规则（full 优先，其余保持首条） ————
// 背景：T7 前捕获的旧 fixture 按原始键去重，可能存规范化后同键的多条条目；
// 原索引 Map.set 后条覆盖前条，与捕获端「full 优先、其余保持首条」口径分叉。

/** 造同规范化键多条目的 fixture（entries 顺序即观测顺序）。 */
function makeDupKeyFixture(entries: Array<{ args: Record<string, unknown>; result_text: string; fidelity: 'full' | 'truncated' }>): LogFixtureFile {
  return {
    case_id: 'case-dup',
    source_conversation: 'conv-dup',
    captured_at: '2026-12-10T00:00:00.000Z',
    tool_schemas: { cloud_search: CLOUD_SEARCH_SCHEMA },
    entries: entries.map((e) => ({ tool: 'cloud_search', ...e })),
    dropped: [],
  };
}

test('同规范化键：首条 full + 后条 truncated → 保持首条 full（不得被 truncated 覆盖成 miss）', async () => {
  const fixture = makeDupKeyFixture([
    { args: SPARSE_ARGS, result_text: '首条全量', fidelity: 'full' },
    { args: FILLED_ARGS, result_text: '截断结果…', fidelity: 'truncated' },
  ]);
  await withMock(fixture, async (client, mock) => {
    const res = await client.callTool({ name: 'cloud_search', arguments: SPARSE_ARGS });
    assert.equal(textOf(res), '首条全量');
    assert.deepEqual(mock.stats(), { hits: 1, misses: 0 });
  });
});

test('同规范化键：都 full → 保持首条（与捕获去重同口径，不取后条）', async () => {
  const fixture = makeDupKeyFixture([
    { args: SPARSE_ARGS, result_text: '结果一', fidelity: 'full' },
    { args: FILLED_ARGS, result_text: '结果二', fidelity: 'full' },
  ]);
  await withMock(fixture, async (client, mock) => {
    const res = await client.callTool({ name: 'cloud_search', arguments: FILLED_ARGS });
    assert.equal(textOf(res), '结果一');
    assert.deepEqual(mock.stats(), { hits: 1, misses: 0 });
  });
});

test('同规范化键：首条 truncated + 后条 full → full 优先替换（守护用例）', async () => {
  const fixture = makeDupKeyFixture([
    { args: SPARSE_ARGS, result_text: '截断结果…', fidelity: 'truncated' },
    { args: FILLED_ARGS, result_text: '后条全量', fidelity: 'full' },
  ]);
  await withMock(fixture, async (client, mock) => {
    const res = await client.callTool({ name: 'cloud_search', arguments: SPARSE_ARGS });
    assert.equal(textOf(res), '后条全量');
    assert.deepEqual(mock.stats(), { hits: 1, misses: 0 });
  });
});

test('同规范化键：都 truncated → 不参与回放，miss 空形状（守护用例）', async () => {
  const fixture = makeDupKeyFixture([
    { args: SPARSE_ARGS, result_text: '截断一…', fidelity: 'truncated' },
    { args: FILLED_ARGS, result_text: '截断二…', fidelity: 'truncated' },
  ]);
  await withMock(fixture, async (client, mock) => {
    const res = await client.callTool({ name: 'cloud_search', arguments: SPARSE_ARGS });
    assert.equal(JSON.parse(textOf(res)).total, 0);
    assert.deepEqual(mock.stats(), { hits: 0, misses: 1 });
  });
});

test('回放诊断按调用计数且不输出参数，真实空结果与未录制分开', async () => {
  const fixture = makeFixture();
  fixture.entries.push({ tool: 'cloud_search', args: { query: 'private' }, result_text: '{"logs":[]}', fidelity:'full' });
  await withMock(fixture, async (client, mock) => {
    for (const query of ['private', 'private', 'other']) await client.callTool({name:'cloud_search',arguments:{query}});
    await client.callTool({name:'list_services', arguments:{}});
    assert.deepEqual(mock.diagnostics(), {
      hit_kinds:{log_records:0,aggregate:0,metadata:0,empty:2,incomplete:0,unknown:0},
      miss_kinds:{unrecorded_query:1,unrecorded_tool:1,truncated_entry:0},
    });
    mock.diagnostics().hit_kinds.empty = 0;
    assert.equal(mock.diagnostics().hit_kinds.empty, 2);
  });
});

test('录制失败保留错误状态，不能误报命中日志', async () => {
  const { captureLogFixtures } = await import('../../runtime/src/eval-lab/log-fixtures.js');
  const fixture = makeFixture();
  const input = { name:'query',input_preview:'{}',success:false,output_preview:'{"logs":[{"msg":"test"}]}' };
  const { entries } = captureLogFixtures({traceTools:[input],offloadEntries:[],logToolNames:['query']});
  assert.equal(entries[0]?.is_error,true);
  await withMock({...fixture,entries}, async (client,mock) => {
    const result = await client.callTool({ name:'query',arguments:{} });
    assert.equal(result.isError,true);
    assert.equal(textOf(result),input.output_preview);
    assert.equal(mock.diagnostics().hit_kinds.incomplete,1);
    assert.equal(mock.diagnostics().hit_kinds.log_records,0);
  });
});
