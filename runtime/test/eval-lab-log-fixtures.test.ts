import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { Hono } from 'hono';

import {
  captureLogFixtures,
  fixtureMatchKey,
  FIXTURES_DIRNAME,
  normalizeArgsWithDefaults,
  type LogFixtureEntry,
  type LogFixtureFile,
} from '../src/eval-lab/log-fixtures.js';
import { readFixtureFile } from '../src/eval-lab/log-fixture-io.js';
import { createEvalLabModule } from '../src/eval-lab/index.js';
import { EvalLabBadRequestError } from '../src/eval-lab/dataset-store.js';
import type { RuntimeConfig } from '../src/config.js';

/**
 * 日志 fixture 捕获纯函数（2026-12-10，A 方案精确回放）。
 * 主源＝trace preview（args+result 双完整）；offload 仅在 trace result 截断且唯一 join 时补全量。
 * 本测试作参数传入 logToolNames，不硬编码 LOG_MCP_TOOL_NAMES。
 */

const LOG_TOOLS = ['query', 'count', 'cloud_search'] as const;

/** 构造一条 trace 工具观测（input_preview 为 args 的 JSON 串）。 */
function traceTool(
  name: string,
  args: Record<string, unknown> | string | undefined,
  outputPreview: string | undefined,
  startedAt = '2026-12-01T10:00:00Z',
) {
  return {
    name,
    input_preview: typeof args === 'string' ? args : args === undefined ? undefined : JSON.stringify(args),
    output_preview: outputPreview,
    started_at: startedAt,
  };
}

/** 按 context-eviction 的 truncateMiddle（头部截断 + …）造 offload args_summary。 */
function summarize(argsJson: string, limit = 80): string {
  return argsJson.length <= limit ? argsJson : `${argsJson.slice(0, limit - 1)}…`;
}

test('FIXTURES_DIRNAME 常量为 fixtures', () => {
  assert.equal(FIXTURES_DIRNAME, 'fixtures');
});

test('正常捕获：args/result 完整 → fidelity=full，args 解析为对象、result 原样', () => {
  const args = { service: 'pay', query: '招行' };
  const out = '{"logs":[{"line":"招行支付失败"}]}';
  const { entries, dropped } = captureLogFixtures({
    traceTools: [traceTool('query', args, out)],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(dropped.length, 0);
  assert.equal(entries.length, 1);
  const e = entries[0] as LogFixtureEntry;
  assert.equal(e.tool, 'query');
  assert.deepEqual(e.args, args);
  assert.equal(e.result_text, out);
  assert.equal(e.fidelity, 'full');
});

test('input_preview 坏 JSON / 缺 preview → dropped{reason:args 不完整}', () => {
  const { entries, dropped } = captureLogFixtures({
    traceTools: [
      traceTool('query', '{不是 JSON', 'out'),
      traceTool('count', undefined, 'out'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 0);
  assert.deepEqual(dropped, [
    { tool: 'query', reason: 'args 不完整' },
    { tool: 'count', reason: 'args 不完整' },
  ]);
});

test('input_preview 解析为非对象（数组/字符串/null）→ dropped（args 必须是记录对象）', () => {
  const { entries, dropped } = captureLogFixtures({
    traceTools: [
      traceTool('query', '[1,2]', 'out'),
      traceTool('count', '"hello"', 'out'),
      traceTool('cloud_search', 'null', 'out'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 0);
  assert.equal(dropped.length, 3);
  assert.ok(dropped.every((d) => d.reason === 'args 不完整'));
});

test('result 以「…」结尾 → fidelity=truncated，result_text 原样保留截断标记', () => {
  const out = '{"logs":[{"line":"招行支付失败超长内容被截';
  const truncated = `${out}…`;
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', { service: 'pay' }, truncated)],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.fidelity, 'truncated');
  assert.equal(entries[0]!.result_text, truncated);
});

test('output_preview 缺失 → result_text 空串、fidelity=full（空观测视为完整）', () => {
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('count', { service: 'pay' }, undefined)],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.result_text, '');
  assert.equal(entries[0]!.fidelity, 'full');
});

test('offload 唯一 join：trace 截断 + 同工具/前缀相容/落盘晚于调用/唯一 → 换全量 result、fidelity=full', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  assert.ok(argsJson.length > 80, '夹具 args 须超 80 字符以触发摘要截断');
  const fullResult = '{"logs":[' + '{"line":"完整日志行"},'.repeat(200) + '{"line":"尾"}]}';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, `${fullResult.slice(0, 50)}…`, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(argsJson), result_text: fullResult, stored_at: '2026-12-01T10:02:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.fidelity, 'full');
  assert.equal(entries[0]!.result_text, fullResult);
});

test('offload 歧义（两条同前缀且时间邻近）→ 不补，保持 trace 截断版', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, truncated, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(argsJson), result_text: '全量A', stored_at: '2026-12-01T10:01:00Z' },
      { tool: 'query', args_summary: summarize(argsJson), result_text: '全量B', stored_at: '2026-12-01T10:03:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.fidelity, 'truncated');
  assert.equal(entries[0]!.result_text, truncated);
});

test('offload 落盘晚于调用 5min 以上仍可唯一 join（stored_at 是 eviction 落盘时刻，只要求 >= started_at，无上界）', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, truncated, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      // eviction 可能远晚于调用时刻落盘（长会话/延迟钳制），±5min 上界会系统性漏 join
      { tool: 'query', args_summary: summarize(argsJson), result_text: '全量', stored_at: '2026-12-01T18:30:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'full');
  assert.equal(entries[0]!.result_text, '全量');
});

test('offload stored_at 早于 started_at → 不补（落盘不可能先于调用）', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, truncated, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(argsJson), result_text: '全量', stored_at: '2026-12-01T09:59:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'truncated');
});

test('trace started_at 缺失 → 无法确立先后，保守不补', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [{ name: 'query', input_preview: argsJson, output_preview: truncated }],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(argsJson), result_text: '全量', stored_at: '2026-12-01T10:01:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'truncated');
});

test('args_summary ≤80 无「…」→ 全串相等即可唯一 join', () => {
  const args = { service: 'pay' };
  const argsJson = JSON.stringify(args);
  assert.ok(argsJson.length <= 80, '夹具 args 须在摘要限额内（无截断标记）');
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, truncated, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: argsJson, result_text: '全量', stored_at: '2026-12-01T10:01:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'full');
  assert.equal(entries[0]!.result_text, '全量');
});

test('args_summary 为完整短串但 trace args 更长（仅前缀相同）→ 不相容不补', () => {
  // 完整摘要（无「…」）要求全串相等：'{"a":1}' 不是 '{"a":1,"b":2}' 的合法摘要
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', { a: 1, b: 2 }, truncated, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: '{"a":1}', result_text: '全量', stored_at: '2026-12-01T10:01:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'truncated');
});

test('offload args 前缀不相容 → 不补', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const otherJson = JSON.stringify({ service: 'other', query: '微信', from: 'x', to: 'y' });
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, truncated, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(otherJson), result_text: '全量', stored_at: '2026-12-01T10:01:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'truncated');
});

test('offload 仅补截断条目：trace 已 full 时即便唯一 join 也保持 trace 原结果（形状以 agent 实际所见为准）', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  const traceOut = '{"logs":[{"line":"trace 完整结果"}]}';
  const { entries } = captureLogFixtures({
    traceTools: [traceTool('query', args, traceOut, '2026-12-01T10:00:00Z')],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(argsJson), result_text: 'offload 另一种形状', stored_at: '2026-12-01T10:01:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries[0]!.fidelity, 'full');
  assert.equal(entries[0]!.result_text, traceOut);
});

test('非日志工具过滤：不在 logToolNames 内的工具既不捕获也不计 dropped', () => {
  const { entries, dropped } = captureLogFixtures({
    traceTools: [
      traceTool('search_code', { query: 'x' }, 'code result'),
      traceTool('query', { service: 'pay' }, 'log result'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.tool, 'query');
  assert.equal(dropped.length, 0);
});

test('同键去重：相同 tool+args 的多条观测只保留一条（都为 full 保持首条）', () => {
  const args = { service: 'pay', query: '招行' };
  const { entries } = captureLogFixtures({
    traceTools: [
      traceTool('query', args, '结果一'),
      traceTool('query', args, '结果二'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.result_text, '结果一');
});

test('同键去重 full 优先：首条 truncated + 后条可唯一 join 成 full → 保留 full', () => {
  const args = { service: 'pay', query: '招行', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };
  const argsJson = JSON.stringify(args);
  const truncated = '{"logs":[{"line":"招行…';
  const { entries } = captureLogFixtures({
    traceTools: [
      // 首条缺 started_at → 保守不补，停留 truncated
      { name: 'query', input_preview: argsJson, output_preview: truncated },
      // 后条时间可解析且 offload 唯一命中 → 补成 full
      traceTool('query', args, truncated, '2026-12-01T10:00:00Z'),
    ],
    offloadEntries: [
      { tool: 'query', args_summary: summarize(argsJson), result_text: 'offload 全量', stored_at: '2026-12-01T10:01:00Z' },
    ],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
  assert.equal(entries[0]!.fidelity, 'full');
  assert.equal(entries[0]!.result_text, 'offload 全量');
});

test('fixtureMatchKey：tool + \\n + 键排序稳定 JSON，与键插入顺序无关', () => {
  assert.equal(fixtureMatchKey('query', { a: 2, b: 1 }), 'query\n{"a":2,"b":1}');
  assert.equal(
    fixtureMatchKey('query', { b: 1, a: 2 }),
    fixtureMatchKey('query', { a: 2, b: 1 }),
  );
  // 嵌套对象同样键排序
  assert.equal(
    fixtureMatchKey('query', { x: { b: 1, a: 2 } }),
    fixtureMatchKey('query', { x: { a: 2, b: 1 } }),
  );
  // 数组保序（不排序）
  assert.notEqual(
    fixtureMatchKey('query', { ids: [1, 2] }),
    fixtureMatchKey('query', { ids: [2, 1] }),
  );
  // 不同 tool → 不同键
  assert.notEqual(fixtureMatchKey('query', { a: 1 }), fixtureMatchKey('count', { a: 1 }));
});

test('去重键用稳定 JSON：键顺序不同但语义相同的两条观测视为同键', () => {
  const { entries } = captureLogFixtures({
    traceTools: [
      traceTool('query', '{"service":"pay","query":"招行"}', '结果一'),
      traceTool('query', '{"query":"招行","service":"pay"}', '结果二'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 1);
});

// ———— Task 7：args 默认值规范化（2026-12-10 用户批准设计变更：跨模型 args 形态差异） ————

/** cloud_search 式 schema：字符串/整数/布尔 default 齐全；topic 必填无 default（参照真 server 快照形状）。 */
const NORMALIZE_SCHEMA = {
  type: 'object',
  properties: {
    topic: { type: 'string' },
    query: { type: 'string', default: '*' },
    time: { type: 'string', default: '15m' },
    size: { type: 'integer', default: 30 },
    reverse: { type: 'boolean', default: false },
  },
};

test('规范化：稀疏 args 与写满默认值的 args 归一到同键（缺失键按 schema default 补齐）', () => {
  const sparse = { topic: 'pay-topic', query: '2592373' };
  const filled = { topic: 'pay-topic', query: '2592373', time: '15m', size: 30, reverse: false };
  assert.deepEqual(normalizeArgsWithDefaults(sparse, NORMALIZE_SCHEMA), filled);
  assert.deepEqual(normalizeArgsWithDefaults(filled, NORMALIZE_SCHEMA), filled);
  assert.equal(
    fixtureMatchKey('cloud_search', normalizeArgsWithDefaults(sparse, NORMALIZE_SCHEMA)),
    fixtureMatchKey('cloud_search', normalizeArgsWithDefaults(filled, NORMALIZE_SCHEMA)),
  );
});

test('规范化：显式非默认值不被 default 覆盖（语义不同查询仍不同键，A 方案不引入新数据）', () => {
  const sparse = { topic: 'pay-topic', query: '2592373' };
  const explicit = { topic: 'pay-topic', query: '2592373', time: '1h', size: 30, reverse: false };
  const normalized = normalizeArgsWithDefaults(explicit, NORMALIZE_SCHEMA);
  assert.equal(normalized.time, '1h');
  assert.notEqual(
    fixtureMatchKey('cloud_search', normalized),
    fixtureMatchKey('cloud_search', normalizeArgsWithDefaults(sparse, NORMALIZE_SCHEMA)),
  );
});

test('规范化：显式 null 不被 default 覆盖；default 本身为 null 时缺失键补 null', () => {
  const explicitNull = normalizeArgsWithDefaults({ query: null }, NORMALIZE_SCHEMA);
  assert.equal(explicitNull.query, null); // 显式 null ≠ 缺失，不得被 default '*' 覆盖
  const nullDefault = normalizeArgsWithDefaults({}, { type: 'object', properties: { keyword: { default: null } } });
  assert.deepEqual(nullDefault, { keyword: null });
});

test('规范化：嵌套对象 default 递归补齐（已存在的对象值才递归，显式嵌套值不覆盖）', () => {
  const nestedSchema = {
    type: 'object',
    properties: {
      cloud: {
        type: 'object',
        properties: {
          vendor: { type: 'string', default: 'aliyun' },
          region: { type: 'string', default: 'cn-beijing' },
          query: { type: 'string' },
        },
      },
    },
  };
  assert.deepEqual(
    normalizeArgsWithDefaults({ cloud: { query: 'x' } }, nestedSchema),
    { cloud: { query: 'x', vendor: 'aliyun', region: 'cn-beijing' } },
  );
  // 嵌套显式非默认值同样不覆盖
  assert.deepEqual(
    normalizeArgsWithDefaults({ cloud: { query: 'x', vendor: 'tencent' } }, nestedSchema),
    { cloud: { query: 'x', vendor: 'tencent', region: 'cn-beijing' } },
  );
});

test('规范化：缺失的嵌套对象键不按子级 default 凭空合成（无顶层 default 保持缺失）', () => {
  const nestedSchema = {
    type: 'object',
    properties: { cloud: { type: 'object', properties: { vendor: { default: 'aliyun' } } } },
  };
  // 传不传 cloud 是真实语义差异（双侧对称规范化后仍不同键），不得合成
  assert.deepEqual(normalizeArgsWithDefaults({}, nestedSchema), {});
});

test('规范化：无 schema / 非对象 schema / 无 properties → 原样返回（向后兼容）', () => {
  const args = { a: 1, b: null };
  assert.deepEqual(normalizeArgsWithDefaults(args, undefined), args);
  assert.deepEqual(normalizeArgsWithDefaults(args, null), args);
  assert.deepEqual(normalizeArgsWithDefaults(args, 'not-a-schema'), args);
  assert.deepEqual(normalizeArgsWithDefaults(args, { type: 'object' }), args);
  assert.deepEqual(normalizeArgsWithDefaults(args, { type: 'object', properties: {} }), args);
});

test('规范化：不修改输入 args（fixture 条目存储保持原样，审计口径）', () => {
  const sparse = { topic: 'pay-topic', query: '2592373' };
  normalizeArgsWithDefaults(sparse, NORMALIZE_SCHEMA);
  assert.deepEqual(sparse, { topic: 'pay-topic', query: '2592373' });
  const nested = { cloud: { query: 'x' } };
  normalizeArgsWithDefaults(nested, {
    type: 'object',
    properties: { cloud: { type: 'object', properties: { vendor: { default: 'aliyun' } } } },
  });
  assert.deepEqual(nested, { cloud: { query: 'x' } });
});

// ———— Task 8 Minor：补齐的顶层 default 为对象且有嵌套 properties → 递归补子级 default ————

/** cloud 属性带对象 default（{query:'x'}）且声明嵌套 properties（vendor/region 有子级 default）。 */
const OBJECT_DEFAULT_SCHEMA = {
  type: 'object',
  properties: {
    cloud: {
      type: 'object',
      default: { query: 'x' },
      properties: {
        vendor: { type: 'string', default: 'aliyun' },
        region: { type: 'string', default: 'cn-beijing' },
        query: { type: 'string' },
      },
    },
  },
};

test('规范化：缺失键补的对象 default 按嵌套 properties 递归补子级 default（与已存在对象值同口径）', () => {
  assert.deepEqual(
    normalizeArgsWithDefaults({}, OBJECT_DEFAULT_SCHEMA),
    { cloud: { query: 'x', vendor: 'aliyun', region: 'cn-beijing' } },
  );
  // 两侧同口径：稀疏（缺失 cloud，靠 default 合成）与显式写满的 cloud 归一到同键
  assert.equal(
    fixtureMatchKey('search_both_logs', normalizeArgsWithDefaults({}, OBJECT_DEFAULT_SCHEMA)),
    fixtureMatchKey('search_both_logs', normalizeArgsWithDefaults(
      { cloud: { query: 'x', vendor: 'aliyun', region: 'cn-beijing' } }, OBJECT_DEFAULT_SCHEMA,
    )),
  );
});

test('规范化：对象 default 递归补齐时显式子级值不覆盖（default 内已有值优先于子级 default）', () => {
  const schema = {
    type: 'object',
    properties: {
      cloud: {
        type: 'object',
        default: { vendor: 'tencent' },
        properties: { vendor: { default: 'aliyun' }, region: { default: 'cn-beijing' } },
      },
    },
  };
  // default 自带的 vendor:'tencent' 是显式值，不被子级 default 'aliyun' 覆盖
  assert.deepEqual(
    normalizeArgsWithDefaults({}, schema),
    { cloud: { vendor: 'tencent', region: 'cn-beijing' } },
  );
});

test('规范化：对象 default 递归支持多层嵌套（子级 default 仍为对象时继续补）', () => {
  const schema = {
    type: 'object',
    properties: {
      outer: {
        type: 'object',
        default: {},
        properties: {
          inner: {
            type: 'object',
            default: { a: 1 },
            properties: { a: { type: 'integer' }, b: { default: 2 } },
          },
        },
      },
    },
  };
  assert.deepEqual(normalizeArgsWithDefaults({}, schema), { outer: { inner: { a: 1, b: 2 } } });
});

test('规范化：对象 default 无嵌套 properties → 原样补齐（不递归，向后兼容）', () => {
  const schema = { type: 'object', properties: { cloud: { type: 'object', default: { query: 'x' } } } };
  assert.deepEqual(normalizeArgsWithDefaults({}, schema), { cloud: { query: 'x' } });
});

test('规范化：递归补齐对象 default 不修改 schema 里的 default 原对象（纯函数口径）', () => {
  const schema = {
    type: 'object',
    properties: {
      cloud: {
        type: 'object',
        default: { query: 'x' },
        properties: { vendor: { default: 'aliyun' } },
      },
    },
  };
  const out = normalizeArgsWithDefaults({}, schema);
  assert.deepEqual(out, { cloud: { query: 'x', vendor: 'aliyun' } });
  // schema.default 保持原样，且输出对象与 schema.default 不是同一引用
  assert.deepEqual(schema.properties.cloud.default, { query: 'x' });
  assert.notEqual(out.cloud, schema.properties.cloud.default);
});

test('捕获去重同口径：带 toolSchemas 时稀疏与写满默认值的观测视为同键（args 存储保持原样）', () => {
  const sparse = { topic: 'pay-topic', query: '2592373' };
  const filled = { topic: 'pay-topic', query: '2592373', time: '15m', size: 30, reverse: false };
  const { entries } = captureLogFixtures({
    traceTools: [
      traceTool('cloud_search', sparse, '结果一'),
      traceTool('cloud_search', filled, '结果二'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
    toolSchemas: { cloud_search: NORMALIZE_SCHEMA },
  });
  assert.equal(entries.length, 1);
  // 存储保持首条观测的原始稀疏 args（审计），不被规范化结果替换
  assert.deepEqual(entries[0]!.args, sparse);
  assert.equal(entries[0]!.result_text, '结果一');
});

test('捕获不带 toolSchemas：去重口径不变（稀疏与写满默认值算两条，向后兼容）', () => {
  const sparse = { topic: 'pay-topic', query: '2592373' };
  const filled = { topic: 'pay-topic', query: '2592373', time: '15m', size: 30, reverse: false };
  const { entries } = captureLogFixtures({
    traceTools: [
      traceTool('cloud_search', sparse, '结果一'),
      traceTool('cloud_search', filled, '结果二'),
    ],
    offloadEntries: [],
    logToolNames: LOG_TOOLS,
  });
  assert.equal(entries.length, 2);
});

// ———— Task 2：捕获端点 + fixture 读取（IO 层，mkdtemp 造源数据 + 注入假 schema 抓取，不触网） ————

const SEED_YAML = '- id: case-log\n  question: 微信支付失败，请分析。\n  gold:\n    root_cause: x\n    key_facts: []\n';

/** 假 schema 抓取返回的 inputSchema 快照（形状任意，端点应原样存进 fixture）。 */
const FAKE_SCHEMAS: Record<string, unknown> = {
  query: { type: 'object', properties: { service: { type: 'string', description: '服务名' } } },
  count: { type: 'object' },
};

/** cloud_search 的完整 args（超 80 字符，offload 摘要须截断）。 */
const BIG_ARGS = { topic: 'pay-topic', query: '微信支付失败', from: '2026-12-01T00:00:00Z', to: '2026-12-02T00:00:00Z' };

/**
 * 造捕获环境：题库 + 会话观测目录（manifest + 两个 trace 文件）+ offload 文件。
 * 观测设计：query full / count 坏 args dropped / cloud_search 截断经 offload 唯一 join 补 full /
 * query(其他 args) 截断无 offload 保持 truncated / search_code 非日志过滤 / orphan_tools cloud_count full /
 * 第二个 trace 重复 query 同键去重保持首条。
 */
async function setupCapture(options: {
  injectDirs?: boolean;
  logMcpUrl?: string;
  fetchToolSchemas?: (url: string) => Promise<Record<string, unknown>>;
} = {}) {
  const datasetsDir = await mkdtemp(join(tmpdir(), 'eval-fixtures-ds-'));
  const observabilityDir = await mkdtemp(join(tmpdir(), 'eval-fixtures-obs-'));
  const offloadDir = await mkdtemp(join(tmpdir(), 'eval-fixtures-off-'));
  await writeFile(join(datasetsDir, 'seed.yaml'), SEED_YAML);

  const convDir = join(observabilityDir, 'conversations', '2026-12-01_10-00-00_conv-log');
  await mkdir(join(convDir, 'traces'), { recursive: true });
  const trace1 = {
    steps: [{
      tools: [
        { name: 'query', input_preview: JSON.stringify({ service: 'pay', query: '招行' }), output_preview: '{"logs":["支付失败"]}', started_at: '2026-12-01T10:00:00Z' },
        { name: 'count', input_preview: '{坏 JSON', output_preview: 'x', started_at: '2026-12-01T10:01:00Z' },
        { name: 'cloud_search', input_preview: JSON.stringify(BIG_ARGS), output_preview: '{"logs":["超长被截…', started_at: '2026-12-01T10:05:00Z' },
        { name: 'query', input_preview: JSON.stringify({ service: 'other' }), output_preview: '截断结果…', started_at: '2026-12-01T10:06:00Z' },
        { name: 'search_code', input_preview: '{"query":"x"}', output_preview: 'code', started_at: '2026-12-01T10:07:00Z' },
      ],
    }],
    orphan_tools: [
      { name: 'cloud_count', input_preview: '{"topic":"t"}', output_preview: '0', started_at: '2026-12-01T10:08:00Z' },
    ],
  };
  const trace2 = {
    steps: [{
      tools: [
        // 与 trace1 首条同键（tool+args 相同）：去重保持首条结果
        { name: 'query', input_preview: JSON.stringify({ service: 'pay', query: '招行' }), output_preview: '第二轮结果', started_at: '2026-12-01T11:00:00Z' },
      ],
    }],
  };
  await writeFile(join(convDir, 'traces', '2026-12-01_10-00-00_t1.json'), JSON.stringify(trace1));
  await writeFile(join(convDir, 'traces', '2026-12-01_11-00-00_t2.json'), JSON.stringify(trace2));
  await writeFile(join(convDir, 'manifest.jsonl'), [
    JSON.stringify({ ts: '2026-12-01T10:09:00Z', trace_id: 't1', message_id: 'msg-1', file: 'traces/2026-12-01_10-00-00_t1.json' }),
    JSON.stringify({ ts: '2026-12-01T11:01:00Z', trace_id: 't2', message_id: 'msg-2', file: 'traces/2026-12-01_11-00-00_t2.json' }),
  ].join('\n') + '\n');

  await mkdir(join(offloadDir, 'conv-log'), { recursive: true });
  await writeFile(join(offloadDir, 'conv-log', 'call_1.json'), JSON.stringify({
    tool: 'cloud_search',
    args_summary: summarize(JSON.stringify(BIG_ARGS)),
    result_text: '{"total":123}',
    stored_at: '2026-12-01T10:07:00Z',
  }));

  const injectDirs = options.injectDirs !== false;
  const module = createEvalLabModule({
    config: { projectRoot: '/nonexistent' } as RuntimeConfig,
    datasetsDir,
    ...(injectDirs ? { observabilityDir, offloadDir } : {}),
    ...(options.logMcpUrl !== undefined ? { logMcpUrl: options.logMcpUrl } : {}),
    ...(options.fetchToolSchemas ? { fetchLogToolSchemas: options.fetchToolSchemas } : {}),
  });
  const cleanup = async () => {
    await rm(datasetsDir, { recursive: true, force: true });
    await rm(observabilityDir, { recursive: true, force: true });
    await rm(offloadDir, { recursive: true, force: true });
  };
  return { datasetsDir, routes: module.routes, cleanup };
}

/** 发起捕获 POST 的便捷封装（Hono.request 返回 Response | Promise<Response>，调用方统一 await）。 */
function capturePost(routes: Hono, body: unknown, caseId = 'case-log') {
  return routes.request(`/datasets/seed.yaml/cases/${caseId}/capture-log-fixtures`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('POST 捕获：写 fixtures/<case-id>.json，统计正确，schema 快照来自注入抓取器', async () => {
  const fetchedUrls: string[] = [];
  const { datasetsDir, routes, cleanup } = await setupCapture({
    logMcpUrl: 'http://127.0.0.1:9/mcp',
    fetchToolSchemas: async (url) => { fetchedUrls.push(url); return FAKE_SCHEMAS; },
  });
  try {
    const response = await capturePost(routes, { conversation_id: 'conv-log' });
    assert.equal(response.status, 200);
    const body = await response.json() as { fixtures: { entries: LogFixtureEntry[]; full_count: number; truncated_count: number; dropped_count: number } };
    // full：query(招行) + cloud_search(offload 补全) + cloud_count(orphan)；truncated：query(other)；dropped：count 坏 args
    assert.equal(body.fixtures.full_count, 3);
    assert.equal(body.fixtures.truncated_count, 1);
    assert.equal(body.fixtures.dropped_count, 1);
    assert.equal(body.fixtures.entries.length, 4);
    const cloudSearch = body.fixtures.entries.find((entry) => entry.tool === 'cloud_search');
    assert.equal(cloudSearch?.fidelity, 'full');
    assert.equal(cloudSearch?.result_text, '{"total":123}');
    // 同键去重保持首条（trace1 的结果，而非 trace2 的「第二轮结果」）
    const query = body.fixtures.entries.find((entry) => entry.tool === 'query' && (entry.args as { query?: string }).query === '招行');
    assert.equal(query?.result_text, '{"logs":["支付失败"]}');
    assert.deepEqual(fetchedUrls, ['http://127.0.0.1:9/mcp']);

    // 落盘文件：schema 快照原样、来源会话可审计、captured_at 为 ISO 时刻
    const raw = JSON.parse(await readFile(join(datasetsDir, FIXTURES_DIRNAME, 'case-log.json'), 'utf8')) as LogFixtureFile;
    assert.equal(raw.case_id, 'case-log');
    assert.equal(raw.source_conversation, 'conv-log');
    assert.deepEqual(raw.tool_schemas, FAKE_SCHEMAS);
    assert.ok(!Number.isNaN(new Date(raw.captured_at).getTime()));
    assert.deepEqual(raw.entries, body.fixtures.entries);
    assert.deepEqual(raw.dropped, [{ tool: 'count', reason: 'args 不完整' }]);
    // readFixtureFile 读回与落盘一致（Task 4 消费入口）
    assert.deepEqual(await readFixtureFile(datasetsDir, 'case-log'), raw);
  } finally {
    await cleanup();
  }
});

test('GET log-fixtures：捕获前 null；捕获后读回统计 + captured_at', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture({
    logMcpUrl: 'http://127.0.0.1:9/mcp',
    fetchToolSchemas: async () => FAKE_SCHEMAS,
  });
  try {
    const before = await routes.request('/datasets/seed.yaml/cases/case-log/log-fixtures');
    assert.equal(before.status, 200);
    assert.deepEqual(await before.json(), { fixtures: null });

    assert.equal((await capturePost(routes, { conversation_id: 'conv-log' })).status, 200);
    const after = await routes.request('/datasets/seed.yaml/cases/case-log/log-fixtures');
    assert.equal(after.status, 200);
    const body = await after.json() as { fixtures: { full_count: number; truncated_count: number; dropped_count: number; captured_at: string } };
    assert.equal(body.fixtures.full_count, 3);
    assert.equal(body.fixtures.truncated_count, 1);
    assert.equal(body.fixtures.dropped_count, 1);
    const file = await readFixtureFile(datasetsDir, 'case-log');
    assert.equal(body.fixtures.captured_at, file?.captured_at);
  } finally {
    await cleanup();
  }
});

test('题不存在 → 404（id 不存在 / 题库文件不存在），且不落盘 fixture', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture({
    logMcpUrl: 'http://127.0.0.1:9/mcp',
    fetchToolSchemas: async () => FAKE_SCHEMAS,
  });
  try {
    const missingCase = await capturePost(routes, { conversation_id: 'conv-log' }, 'case-nope');
    assert.equal(missingCase.status, 404);
    const missingFile = await routes.request('/datasets/none.yaml/cases/case-log/capture-log-fixtures', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ conversation_id: 'conv-log' }),
    });
    assert.equal(missingFile.status, 404);
    assert.equal(await readFixtureFile(datasetsDir, 'case-log'), null);
  } finally {
    await cleanup();
  }
});

/** 草稿题 YAML：root_cause 占位「（待人工补」→ parseEvalDataset 归入 skipped 而非 cases。 */
const DRAFT_YAML = '- id: case-draft\n  question: 微信支付失败，请分析。\n  gold:\n    root_cause: （待人工补）线上 badcase conv-log\n    key_facts: []\n';

/** 过期题 YAML：evidence_valid_until 已过期 → 同样归入 skipped。 */
const EXPIRED_YAML = "- id: case-expired\n  question: 旧证据题。\n  gold:\n    root_cause: x\n    key_facts: []\n  evidence_valid_until: '2020-01-01'\n";

test('草稿题捕获成功：存在性校验须含 skipped（badcase 导入占位草稿是建题自动捕获核心链路）', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture();
  try {
    await writeFile(join(datasetsDir, 'seed.yaml'), SEED_YAML + DRAFT_YAML);
    // 前提自检：草稿题确实被归入 skipped（不在 cases），否则本用例没有命中断链路径。
    const listing = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<{ id: string }>; skipped: Array<{ id: string }> };
    assert.ok(listing.skipped.some((item) => item.id === 'case-draft'));
    assert.ok(!listing.cases.some((item) => item.id === 'case-draft'));
    const response = await capturePost(routes, { conversation_id: 'conv-log' }, 'case-draft');
    assert.equal(response.status, 200);
    const body = await response.json() as { fixtures: { full_count: number; truncated_count: number; dropped_count: number } };
    assert.equal(body.fixtures.full_count, 3);
    const file = await readFixtureFile(datasetsDir, 'case-draft');
    assert.equal(file?.case_id, 'case-draft');
    assert.equal(file?.source_conversation, 'conv-log');
  } finally {
    await cleanup();
  }
});

test('过期题捕获成功：与草稿同口径（skipped 全集），fixture 仍可挂载', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture();
  try {
    await writeFile(join(datasetsDir, 'seed.yaml'), SEED_YAML + EXPIRED_YAML);
    const listing = await (await routes.request('/datasets/seed.yaml/cases')).json() as { cases: Array<{ id: string }>; skipped: Array<{ id: string }> };
    assert.ok(listing.skipped.some((item) => item.id === 'case-expired'));
    assert.ok(!listing.cases.some((item) => item.id === 'case-expired'));
    const response = await capturePost(routes, { conversation_id: 'conv-log' }, 'case-expired');
    assert.equal(response.status, 200);
    const file = await readFixtureFile(datasetsDir, 'case-expired');
    assert.equal(file?.case_id, 'case-expired');
  } finally {
    await cleanup();
  }
});

test('observabilityDir/offloadDir 未注入 → 503', async () => {
  const { routes, cleanup } = await setupCapture({ injectDirs: false });
  try {
    const response = await capturePost(routes, { conversation_id: 'conv-log' });
    assert.equal(response.status, 503);
  } finally {
    await cleanup();
  }
});

test('会话观测目录不存在 → 404', async () => {
  const { routes, cleanup } = await setupCapture({
    logMcpUrl: 'http://127.0.0.1:9/mcp',
    fetchToolSchemas: async () => FAKE_SCHEMAS,
  });
  try {
    const response = await capturePost(routes, { conversation_id: 'conv-missing' });
    assert.equal(response.status, 404);
  } finally {
    await cleanup();
  }
});

test('body 缺 conversation_id / 非法 conversation_id（路径穿越）→ 400', async () => {
  const { routes, cleanup } = await setupCapture({
    logMcpUrl: 'http://127.0.0.1:9/mcp',
    fetchToolSchemas: async () => FAKE_SCHEMAS,
  });
  try {
    assert.equal((await capturePost(routes, {})).status, 400);
    assert.equal((await capturePost(routes, { conversation_id: '../evil' })).status, 400);
    assert.equal((await capturePost(routes, { conversation_id: '' })).status, 400);
  } finally {
    await cleanup();
  }
});

test('logMcpUrl 未注入 → tool_schemas 空对象，捕获仍成功（不调用抓取器）', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture({
    fetchToolSchemas: async () => { throw new Error('不应调用抓取器'); },
  });
  try {
    const response = await capturePost(routes, { conversation_id: 'conv-log' });
    assert.equal(response.status, 200);
    const file = await readFixtureFile(datasetsDir, 'case-log');
    assert.deepEqual(file?.tool_schemas, {});
  } finally {
    await cleanup();
  }
});

test('schema 抓取失败 → 500 且不落盘 fixture（不静默降级空 schema）', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture({
    logMcpUrl: 'http://127.0.0.1:9/mcp',
    fetchToolSchemas: async () => { throw new Error('log-mcp 不可达'); },
  });
  try {
    const response = await capturePost(routes, { conversation_id: 'conv-log' });
    assert.equal(response.status, 500);
    assert.equal(await readFixtureFile(datasetsDir, 'case-log'), null);
  } finally {
    await cleanup();
  }
});

test('readFixtureFile：不存在 → null；非法 caseId 抛 BadRequest；GET 非法 id → 400', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture();
  try {
    assert.equal(await readFixtureFile(datasetsDir, 'absent'), null);
    await assert.rejects(() => readFixtureFile(datasetsDir, '../evil'), EvalLabBadRequestError);
    const response = await routes.request('/datasets/seed.yaml/cases/bad%20id!/log-fixtures');
    assert.equal(response.status, 400);
  } finally {
    await cleanup();
  }
});

test('GET 对不存在的题返回 null（fixture 视角，不做题存在性 404）', async () => {
  const { routes, cleanup } = await setupCapture();
  try {
    const response = await routes.request('/datasets/seed.yaml/cases/case-nope/log-fixtures');
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { fixtures: null });
  } finally {
    await cleanup();
  }
});

test('按指定回答捕获，不得借用其他轮的相同参数或回退到整个会话', async () => {
  const { datasetsDir, routes, cleanup } = await setupCapture();
  try {
    const result = await capturePost(routes, { conversation_id: 'conv-log', message_id: 'msg-2' });
    assert.equal(result.status, 200);
    const fixture = await readFixtureFile(datasetsDir, 'case-log');
    assert.equal(fixture?.source_message, 'msg-2');
    assert.deepEqual(fixture?.entries.map(item => item.result_text), ['第二轮结果']);
    assert.equal((await capturePost(routes, { conversation_id: 'conv-log', message_id: 'missing' })).status, 404);
  } finally { await cleanup(); }
});
