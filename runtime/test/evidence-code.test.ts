import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createClient } from '@libsql/client';
import { createConversationRoutes } from '../src/http/conversations.js';
import {
  getEvidenceCode,
  getToolStepResult,
  summaryMatchesFull,
} from '../src/http/evidence-code.js';
import { ProductStore } from '../src/product/store.js';
import type { ConversationRecord } from '../src/domain/schemas.js';

const EV_READ = 'ev-1111111111111111';
const EV_SEG1 = 'ev-2222222222222222';
const EV_SEG2 = 'ev-3333333333333333';

function numbered(start: number, end: number, tag: string): string {
  const rows: string[] = [];
  for (let n = start; n <= end; n++) rows.push(`${n}: ${tag}_${n}: innerColon`);
  return rows.join('\n');
}

async function makeTraceFixture(tools: Array<Record<string, unknown>>) {
  const root = await mkdtemp(join(tmpdir(), 'ev-code-obs-'));
  const convDir = join(root, 'conversations', '2026-12-28_10-00-00_conv-fixture1');
  await mkdir(join(convDir, 'traces'), { recursive: true });
  const trace = {
    trace_id: 't1',
    steps: [{ step_index: 0, tools }],
    orphan_tools: [],
  };
  await writeFile(join(convDir, 'traces', '2026-12-28_10-00-00_abc.json'), JSON.stringify(trace), 'utf8');
  await writeFile(join(convDir, 'manifest.jsonl'), JSON.stringify({ trace_id: 't1', file: 'traces/2026-12-28_10-00-00_abc.json' }) + '\n', 'utf8');
  return { root, convDir };
}

function toolsFixture() {
  const searchArgs = JSON.stringify({ query: 'beta', extra: 'x'.repeat(700) });
  return [
    {
      name: 'ontology_read',
      input_preview: '{"items":[{"relative_path":"src/B.m"}]}',
      output_preview: JSON.stringify({
        items: [{
          name: 'B',
          relative_path: 'src/B.m',
          start_line: 100,
          end_line: 120,
          ev_id: EV_SEG1,
          ev_ids: [EV_SEG1, EV_SEG2],
          segments: [
            { start_line: 100, end_line: 109, ev_id: EV_SEG1 },
            { start_line: 110, end_line: 120, ev_id: EV_SEG2 },
          ],
          content: `${numbered(100, 109, 'seg1')}\n${numbered(110, 120, 'seg2')}`,
        }],
      }),
    },
    {
      name: 'search_project_text',
      input_preview: JSON.stringify({ query: 'alpha', extra: 'a'.repeat(700) }),
      output_preview: JSON.stringify({ matches: [{ path: 'src/Find.m', line: 7, excerpt: 'alpha hit' }], scanned_files: 99 }),
    },
    {
      name: 'read_project_file',
      input_preview: '{"relative_path":"src/A.ets"}',
      output_preview: JSON.stringify({
        evidence_refs: [{ id: EV_READ, location: 'src/A.ets:10' }],
        result: { path: 'src/A.ets', start_line: 10, end_line: 14, content: numbered(10, 14, 'line') },
      }),
    },
    {
      name: 'search_project_text',
      input_preview: searchArgs,
      output_preview: JSON.stringify({ matches: [{ path: 'src/Beta.m', line: 22, excerpt: 'beta hit' }], scanned_files: 99 }),
    },
  ];
}

function baseConversation(overrides: Partial<ConversationRecord> = {}): ConversationRecord {
  return {
    id: 'conv-fixture1',
    messages: [],
    evidence_state: {
      entries: [
        { id: EV_READ, kind: 'source', source: 'mcp:read_project_file', location: 'src/A.ets:10', source_context: { path: 'A.ets', repository_id: 'repo-a', resolved_commit: 'abcdef1234567890' }, observation_context: { delivered_end_line: 14, file_platform: 'harmony' } },
        { id: EV_SEG2, kind: 'source', source: 'mcp:read_project_file', location: 'src/B.m:110', observation_context: { delivered_end_line: 120 } },
        { id: 'ev-log000000000001', kind: 'log', source: 'mcp:query', location: 'svc/log [3 条]' },
      ],
    },
    ...overrides,
  } as unknown as ConversationRecord;
}

test('getEvidenceCode：从 trace 精确提取 read_project_file 原文并只剥行号前缀，支持分页', async () => {
  const { root } = await makeTraceFixture(toolsFixture());
  try {
    const p1 = await getEvidenceCode({
      conversation: baseConversation(), observabilityDir: root, evId: EV_READ, offset: 0, limit: 20,
    });
    assert.equal(p1.available, true);
    assert.equal(p1.source, 'trace');
    assert.equal(p1.lines.length, 5);
    assert.equal(p1.lines[2], 'line_12: innerColon', '只剥最外层行号前缀，保留代码自身冒号');
    assert.equal(p1.start_line, 10);
    assert.equal(p1.delivered_end_line, 14);
    assert.equal(p1.platform, 'harmony');
    assert.equal(p1.commit, 'abcdef1234567890');

    const p2 = await getEvidenceCode({
      conversation: baseConversation(), observabilityDir: root, evId: EV_READ, offset: 2, limit: 20,
    });
    assert.deepEqual(p2.lines, ['line_12: innerColon', 'line_13: innerColon', 'line_14: innerColon']);
    assert.equal(p2.has_more_before, true);
    assert.equal(p2.has_more_after, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('getEvidenceCode：ontology_read 多段拼接按单个 ev_id 精确切出对应段，返回 related_ev_ids', async () => {
  const { root } = await makeTraceFixture(toolsFixture());
  try {
    const res = await getEvidenceCode({
      conversation: baseConversation(), observabilityDir: root, evId: EV_SEG2,
    });
    assert.equal(res.available, true);
    assert.equal(res.lines.length, 11, '只包含第 2 段 110-120 共 11 行');
    assert.equal(res.lines[0], 'seg2_110: innerColon');
    assert.equal(res.start_line, 110);
    assert.equal(res.end_line, 120);
    assert.deepEqual(res.related_ev_ids, [EV_SEG1, EV_SEG2]);
    assert.ok(res.note?.includes('第 2 段'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('getEvidenceCode：trace 缺失回退本地快照读行段；拒绝 .. 与符号链接越界读取；非源码证据直接拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'ev-code-snap-'));
  try {
    const ws = join(root, 'ws');
    const outside = join(root, 'outside');
    await mkdir(join(ws, 'src'), { recursive: true });
    await mkdir(outside, { recursive: true });
    const wsLines: string[] = [];
    for (let n = 1; n <= 50; n++) wsLines.push(`code line ${n}`);
    await writeFile(join(ws, 'src', 'C.java'), wsLines.join('\n') + '\n', 'utf8');
    await writeFile(join(outside, 'secret.txt'), 'TOP_SECRET_CONTENT_NEVER_LEAK', 'utf8');
    await symlink(join(outside, 'secret.txt'), join(ws, 'src', 'evil.java'));
    await symlink(outside, join(ws, 'outlink'));

    const makeSnapConv = (location: string, evId = 'ev-aaaaaaaaaaaaaaaa'): ConversationRecord => ({
      id: 'conv-snap1',
      workspace_path: ws,
      messages: [],
      evidence_state: {
        entries: [{ id: evId, kind: 'source', source: 'mcp:read_project_file', location, observation_context: { delivered_end_line: location.endsWith(':5') ? 8 : 1 } }],
      },
    } as unknown as ConversationRecord);

    const ok = await getEvidenceCode({ conversation: makeSnapConv('src/C.java:5'), observabilityDir: join(root, 'no-obs'), evId: 'ev-aaaaaaaaaaaaaaaa' });
    assert.equal(ok.available, true);
    assert.equal(ok.source, 'snapshot');
    assert.deepEqual(ok.lines, ['code line 5', 'code line 6', 'code line 7', 'code line 8']);

    for (const loc of ['src/evil.java:1', 'outlink/secret.txt:1', '../../outside/secret.txt:1']) {
      const evId = 'ev-bbbbbbbbbbbbbbbb';
      const res = await getEvidenceCode({ conversation: makeSnapConv(loc, evId), observabilityDir: join(root, 'no-obs'), evId });
      assert.equal(res.available, false, `越界路径必须拒绝: ${loc}`);
      assert.ok(!JSON.stringify(res).includes('TOP_SECRET_CONTENT_NEVER_LEAK'));
    }

    const logConv = {
      ...makeSnapConv('x:1'),
      evidence_state: { entries: [{ id: 'ev-cccccccccccccccc', kind: 'log', source: 'mcp:query', location: 'svc [2 条]' }] },
    } as unknown as ConversationRecord;
    const logRes = await getEvidenceCode({ conversation: logConv, observabilityDir: root, evId: 'ev-cccccccccccccccc' });
    assert.equal(logRes.available, false);
    assert.equal(logRes.kind, 'other');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('getToolStepResult：乱序并发步骤按工具名+参数+结果前缀精确配对完整 JSON，长参数省略号匹配', async () => {
  const tools = toolsFixture();
  const { root } = await makeTraceFixture(tools);
  try {
    const searchTool = tools.filter((t) => t.name === 'search_project_text');
    const sAlpha = searchTool[0]!;
    const sBeta = searchTool[1]!;
    const sum = (s: string) => (s.length <= 500 ? s : `${s.slice(0, 499)}…`);
    const conversation = baseConversation({
      messages: [{
        id: 'm1',
        role: 'assistant',
        content: '',
        created_at: '2026-12-28T10:00:00.000Z',
        status: 'completed',
        steps: [
          {
            id: 'call_beta', tool: 'search_project_text', status: 'completed', summary: '调用 search_project_text',
            arguments_summary: sum(sBeta.input_preview as string),
            result_summary: sum(sBeta.output_preview as string),
            created_at: '2026-12-28T10:00:02.000Z',
          },
          {
            id: 'call_alpha', tool: 'search_project_text', status: 'completed', summary: '调用 search_project_text',
            arguments_summary: sum(sAlpha.input_preview as string),
            result_summary: sum(sAlpha.output_preview as string),
            created_at: '2026-12-28T10:00:01.000Z',
          },
        ],
      } as never],
    });

    const rBeta = await getToolStepResult({ conversation, observabilityDir: root, stepId: 'call_beta' });
    assert.equal(rBeta.available, true);
    assert.equal(rBeta.output_is_json, true);
    assert.deepEqual((rBeta.output as { matches: unknown[] }).matches, [{ path: 'src/Beta.m', line: 22, excerpt: 'beta hit' }]);
    assert.equal((rBeta.input as { query: string }).query, 'beta');

    const rAlpha = await getToolStepResult({ conversation, observabilityDir: root, stepId: 'call_alpha' });
    assert.equal((rAlpha.output as { matches: Array<{ path: string }> }).matches[0]!.path, 'src/Find.m');

    assert.equal(summaryMatchesFull(sBeta.input_preview as string, sBeta.input_preview as string), true);

    const missing = await getToolStepResult({ conversation, observabilityDir: root, stepId: 'call_missing' });
    assert.equal(missing.found_step, false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP 路由：证据代码与工具结果接口返回 JSON，未知会话 404、未知 stepId 404、非源码证据 200 且 available=false', async () => {
  const store = new ProductStore(createClient({ url: ':memory:' }));
  try {
    const tools = toolsFixture();
    const { root } = await makeTraceFixture(tools);
    try {
      const conv = await store.createConversation(baseConversation());
      const routes = createConversationRoutes(store, undefined, undefined, undefined, { observabilityDir: root });
      const r1 = await routes.request(`/conversations/${conv.id}/evidence/${EV_READ}/code`);
      assert.equal(r1.status, 200);
      const body1 = (await r1.json()) as { available: boolean; lines: string[] };
      assert.equal(body1.available, true);
      assert.equal(body1.lines.length, 5);

      const r404 = await routes.request('/conversations/conv-nope/evidence/ev-1111111111111111/code');
      assert.equal(r404.status, 404);

      const rTool = await routes.request(`/conversations/${conv.id}/tool-steps/step-none/result`);
      assert.equal(rTool.status, 404);

      const rLog = await routes.request(`/conversations/${conv.id}/evidence/ev-log000000000001/code`);
      assert.equal(rLog.status, 200);
      const bodyLog = (await rLog.json()) as { available: boolean; kind: string };
      assert.equal(bodyLog.available, false);
      assert.equal(bodyLog.kind, 'other');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } finally {
    await store.close();
  }
});


test('getToolStepResult：失败 span（无 output_preview 但有 error）按参数与 error 精确配对，返回可用错误结果', async () => {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { getToolStepResult } = await import('../src/http/evidence-code.js');
  const root = await mkdtemp(join(tmpdir(), 'ev-code-err-'));
  const convDir = join(root, 'conversations', '2026-12-29_10-00-00_conv-err01');
  await mkdir(join(convDir, 'traces'), { recursive: true });
  const errorMsg = "Error calling tool 'read_project_file': ranges must be ordered, disjoint and start within the file";
  await writeFile(join(convDir, 'traces', 't1.json'), JSON.stringify({
    steps: [{ step_index: 0, tools: [
      { name: 'read_project_file', success: false, started_at: '2026-12-29T10:00:01Z', duration_ms: 12,
        input_preview: '{"relative_path":"A.xml","start_line":60}', error: errorMsg },
    ] }],
  }), 'utf8');
  await writeFile(join(convDir, 'manifest.jsonl'), '{"trace_id":"t1","file":"traces/t1.json"}\n', 'utf8');

  const conversation = {
    id: 'conv-err01',
    messages: [{ role: 'assistant', steps: [{
      id: 'call_failed_1', tool: 'read_project_file', status: 'failed',
      arguments_summary: '{"relative_path":"A.xml","start_line":60}',
      result_summary: JSON.stringify({ name: 'Error', message: errorMsg }),
      created_at: '2026-12-29T10:00:01.010Z',
    }] }],
  } as never;

  const res = await getToolStepResult({ conversation, observabilityDir: root, stepId: 'call_failed_1' });
  assert.equal(res.available, true);
  assert.equal(res.success, false);
  assert.deepEqual(res.output, { name: 'Error', message: errorMsg });
});

test('getToolStepResult：结果含脱敏差异（[REDACTED] vs null）不误杀；被中止无输出的调用给出区分原因', async () => {
  const { mkdtemp, mkdir, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { getToolStepResult } = await import('../src/http/evidence-code.js');
  const root = await mkdtemp(join(tmpdir(), 'ev-code-redact-'));
  const convDir = join(root, 'conversations', '2026-12-29_10-00-00_conv-rd01');
  await mkdir(join(convDir, 'traces'), { recursive: true });
  await writeFile(join(convDir, 'traces', 't1.json'), JSON.stringify({
    steps: [{ step_index: 0, tools: [
      { name: 'lookup_learner', success: true, started_at: '2026-12-29T10:00:01Z', duration_ms: 30,
        input_preview: '{"learner_id":"123"}', output_preview: '{"status":"ok","token":"[REDACTED]"}' },
      { name: 'prepare_source', started_at: '2026-12-29T10:00:05Z',
        input_preview: '{"platform":"android"}' },
    ] }],
  }), 'utf8');
  await writeFile(join(convDir, 'manifest.jsonl'), '{"trace_id":"t1","file":"traces/t1.json"}\n', 'utf8');
  const conversation = {
    id: 'conv-rd01',
    messages: [{ role: 'assistant', steps: [
      { id: 's_learner', tool: 'lookup_learner', status: 'completed',
        arguments_summary: '{"learner_id":"123"}', result_summary: '{"status":"ok","token":null}',
        created_at: '2026-12-29T10:00:01.01Z' },
      { id: 's_abort', tool: 'prepare_source', status: 'completed',
        arguments_summary: '{"platform":"android"}', result_summary: 'Tool execution was aborted while running.',
        created_at: '2026-12-29T10:00:05.01Z' },
    ] }],
  } as never;

  const r1 = await getToolStepResult({ conversation, observabilityDir: root, stepId: 's_learner' });
  assert.equal(r1.available, true);
  assert.deepEqual(r1.output, { status: 'ok', token: '[REDACTED]' });

  const r2 = await getToolStepResult({ conversation, observabilityDir: root, stepId: 's_abort' });
  assert.equal(r2.available, false);
  assert.ok(r2.reason?.includes('中止'), String(r2.reason));
  assert.equal(r2.reason?.includes('观测未开启'), false);
});
