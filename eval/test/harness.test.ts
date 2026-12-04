import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ConversationRecordSchema, type ToolEvent } from '../../runtime/src/domain/schemas.js';
import type { RuntimeConfig } from '../../runtime/src/config.js';

import {
  buildRunConfig,
  createSemaphore,
  extractRunOutcome,
  parseSseEvents,
  runSingleDiagnosis,
  summarizeSteps,
} from '../src/harness.js';
import type { EvalCase } from '../src/dataset.js';

/** provider harness（Task 4）：SSE 解析、config 覆盖、终态提取、步骤摘要、信号量、异常不抛出。 */

const SSE_SAMPLE = [
  'event: RUN_STARTED\ndata: {"type":"RUN_STARTED","run_id":"r1","timestamp":"t","conversation_id":"c1"}',
  'event: TEXT_DELTA\ndata: {"type":"TEXT_DELTA","run_id":"r1","timestamp":"t","delta":"片段"}',
  'event: RUN_FINISHED\ndata: {"type":"RUN_FINISHED","run_id":"r1","timestamp":"t","conversation_id":"c1","conversation":{"id":"c1"}}',
  '',
].join('\n\n');

test('parseSseEvents：按块解析事件名与 JSON 载荷', () => {
  const events = parseSseEvents(SSE_SAMPLE);
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((item) => item.event), ['RUN_STARTED', 'TEXT_DELTA', 'RUN_FINISHED']);
  assert.equal(events[2]!.data.conversation_id, 'c1');
});

test('buildRunConfig：覆盖五个会话态目录，快照/镜像/模型配置保持共享', () => {
  const base = {
    dataDir: '/data',
    databaseUrl: 'file:/data/runtime.db',
    knowledgeQueryLog: '/data/kq.jsonl',
    caseArchiveDir: '/data/cases',
    mastraObservabilityDir: '/data/obs',
    snapshotDir: '/data/snapshots',
    mirrorDir: '/data/mirrors',
    modelConfigFile: '/data/model-config.json',
  } as unknown as RuntimeConfig;
  const config = buildRunConfig(base, '/tmp/scratch-1');
  assert.equal(config.dataDir, '/tmp/scratch-1/data');
  assert.equal(config.databaseUrl, 'file:/tmp/scratch-1/data/runtime.db');
  assert.equal(config.knowledgeQueryLog, '/tmp/scratch-1/knowledge-queries.jsonl');
  assert.equal(config.caseArchiveDir, '/tmp/scratch-1/cases');
  assert.equal(config.mastraObservabilityDir, '/tmp/scratch-1/observability');
  assert.equal(config.snapshotDir, '/data/snapshots');
  assert.equal(config.mirrorDir, '/data/mirrors');
  assert.equal(config.modelConfigFile, '/data/model-config.json');
});

function fixtureConversation() {
  return ConversationRecordSchema.parse({
    id: 'conv-1',
    platform: 'android',
    version: '7.90.0',
    messages: [
      { role: 'user', content: '问题' },
      {
        role: 'assistant',
        content: '判定：已定位\n根因：X 类 Y 方法越界',
        status: 'completed',
        steps: [
          { tool: 'query_logs', status: 'completed', summary: '查日志' },
          { tool: 'read_code', status: 'failed', summary: '读代码' },
        ],
        input_tokens: 100,
        output_tokens: 50,
        tool_usage: { cache_read_tokens: 30 },
        report: {
          verdict: 'info_lookup',
          summary: '根因 X',
          issue_category: 'crash',
          confidence: 0.9,
          evidence: [{ id: 'ev-1', kind: 'log', source: 'log-mcp', excerpt: '堆栈摘要', supports: '支持根因X' }],
        },
      },
    ],
  });
}

test('extractRunOutcome：终态报告/verdict/证据/绑定/token 提取', () => {
  const outcome = extractRunOutcome('case-a', fixtureConversation(), 1234);
  assert.equal(outcome.case_id, 'case-a');
  assert.equal(outcome.completed, true);
  assert.equal(outcome.verdict, '已定位');
  assert.deepEqual(outcome.evidence, [{ id: 'ev-1', summary: '支持根因X' }]);
  assert.deepEqual(outcome.binding, { platform: 'android', version: '7.90.0' });
  assert.deepEqual(outcome.tokens, { input: 100, output: 50, cache_read: 30 });
  assert.equal(outcome.elapsed_ms, 1234);
});

test('summarizeSteps：completed→ok，failed/running→不 ok', () => {
  const steps = [
    { tool: 'query_logs', status: 'completed' },
    { tool: 'read_code', status: 'failed' },
    { tool: 'search_knowledge', status: 'running' },
  ] as ToolEvent[];
  assert.deepEqual(summarizeSteps(steps), [
    { tool: 'query_logs', ok: true },
    { tool: 'read_code', ok: false },
    { tool: 'search_knowledge', ok: false },
  ]);
});

test('createSemaphore(1)：第二个 acquire 在第一个释放前不通过', async () => {
  const semaphore = createSemaphore(1);
  const releaseFirst = await semaphore.acquire();
  let secondAcquired = false;
  const second = semaphore.acquire().then((release) => {
    secondAcquired = true;
    return release;
  });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(secondAcquired, false);
  releaseFirst();
  const releaseSecond = await second;
  assert.equal(secondAcquired, true);
  releaseSecond();
});

test('runSingleDiagnosis：RUN_ERROR 时该遍记 failed 不抛出，judge skipped', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eval-harness-'));
  const evalCase: EvalCase = {
    id: 'case-a',
    question: '问题',
    gold: { root_cause: '根因', key_facts: [] },
  };
  const stubApp = {
    app: {
      request: async (url: string) => {
        if (url.endsWith('/messages')) {
          return new Response(
            'event: RUN_ERROR\ndata: {"type":"RUN_ERROR","run_id":"r1","timestamp":"t","error":"模型限流"}\n\n',
          );
        }
        return new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 });
      },
    },
    store: { close: async () => {} },
  };
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost' } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k' },
      semaphore: createSemaphore(1),
      tracesDir: directory,
      graceMs: 0,
    }, async () => stubApp as never);
    assert.equal(result.completed, false);
    assert.ok(result.error?.includes('模型限流'));
    assert.equal(result.metadata.judge_status, 'skipped');
    assert.equal(result.metadata.run_completed, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
