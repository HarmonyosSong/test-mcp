import assert from 'node:assert/strict';
import test from 'node:test';

import {
  captureLogFixtures,
  fixtureMatchKey,
  FIXTURES_DIRNAME,
  type LogFixtureEntry,
} from '../src/eval-lab/log-fixtures.js';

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
