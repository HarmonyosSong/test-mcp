import assert from 'node:assert/strict';
import test from 'node:test';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type { LogFixtureEntry } from '../../runtime/src/eval-lab/log-fixtures.js';
import { startLogMock } from '../src/log-mock.js';
import { conversationMatchesCase, dedupEntriesPreferRich } from '../src/retain-log-fixtures.js';

test('conversationMatchesCase：非 hex 匹配必须同学员编号，防止跨学员日志串入', () => {
  const c = { id: 'case-x', question: '学员编号：241023943632 转班记录查不到' };
  const otherStudent = { id: 'conv-other', user_texts: ['学员编号：999999999999 转班记录查不到'] };
  const sameStudent = { id: 'conv-same', user_texts: ['学员编号：241023943632 转班记录查不到帮忙看下'] };
  assert.equal(conversationMatchesCase(c, otherStudent).match, false);
  assert.equal(conversationMatchesCase(c, sameStudent).match, true);
  assert.equal(conversationMatchesCase(c, { id: 'conv-unrelated-question-text-unrelated', user_texts: ['hello world'] }).match, false);
});

test('dedupEntriesPreferRich：稀疏与带默认值的 args 归同键时优先 full 富日志，且键与 log-mock 回放完全一致', async () => {
  const toolSchemas = {
    cloud_search: {
      type: 'object',
      properties: { query: { type: 'string' }, size: { type: 'integer', default: 20 } },
    },
  };
  const rich = 'L'.repeat(1500);
  const entries: LogFixtureEntry[] = [
    { tool: 'cloud_search', args: { query: 'foo' }, result_text: '{"results":[]}', fidelity: 'full' } as LogFixtureEntry,
    { tool: 'cloud_search', args: { query: 'foo', size: 20 }, result_text: rich, fidelity: 'full' } as LogFixtureEntry,
    { tool: 'cloud_search', args: { query: 'bar' }, result_text: 'short truncated…', fidelity: 'truncated' } as LogFixtureEntry,
  ];
  const deduped = dedupEntriesPreferRich(entries, toolSchemas);
  assert.equal(deduped.length, 2);
  const fooEntry = deduped.find((e) => e.args.query === 'foo' || (e.args as Record<string, unknown>).query === 'foo');
  assert.equal(fooEntry?.result_text, rich);

  const fixture = {
    case_id: 'unit-dedup', source_conversation: 'conv-u', captured_at: new Date().toISOString(),
    tool_schemas: toolSchemas, entries: deduped, dropped: [],
  };
  const mock = await startLogMock(fixture);
  const client = new Client({ name: 'dedup-test', version: '1' });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mock.url)));
    const r1 = await client.callTool({ name: 'cloud_search', arguments: { query: 'foo' } }) as { content: Array<{ text: string }> };
    const r2 = await client.callTool({ name: 'cloud_search', arguments: { query: 'foo', size: 20 } }) as { content: Array<{ text: string }> };
    assert.equal(r1.content[0]!.text, rich);
    assert.equal(r2.content[0]!.text, rich);
    assert.equal(mock.stats().misses, 0);
  } finally {
    await client.close().catch(() => undefined);
    await mock.close();
  }
});
