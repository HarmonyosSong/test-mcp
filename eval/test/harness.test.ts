import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ConversationRecordSchema, type ToolEvent } from '../../runtime/src/domain/schemas.js';
import type { RuntimeConfig } from '../../runtime/src/config.js';
import type { LogFixtureFile } from '../../runtime/src/eval-lab/log-fixtures.js';

import {
  boundPlatformsOf,
  buildRunConfig,
  createSemaphore,
  evidenceListOf,
  extractRunOutcome,
  missingEvidenceCitations,
  parseSseEvents,
  runSingleDiagnosis,
  summarizeSteps,
  type LogMockHandle,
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

test('buildRunConfig：相对 mirrorDir 锚到 projectRoot（runtime 原样保留相对值按 cwd 解析，promptfoo 的 cwd 是 eval/）', () => {
  const base = {
    projectRoot: '/repo',
    dataDir: '/data',
    databaseUrl: 'file:/data/runtime.db',
    knowledgeQueryLog: '/data/kq.jsonl',
    caseArchiveDir: '/data/cases',
    mastraObservabilityDir: '/data/obs',
    mirrorDir: '.data/mirrors',
  } as unknown as RuntimeConfig;
  const config = buildRunConfig(base, '/tmp/scratch-1');
  assert.equal(config.mirrorDir, '/repo/.data/mirrors');
});

test('buildRunConfig：mirrorDir 为空（镜像未启用）保持为空', () => {
  const base = {
    projectRoot: '/repo',
    dataDir: '/data',
    databaseUrl: 'file:/data/runtime.db',
    knowledgeQueryLog: '/data/kq.jsonl',
    caseArchiveDir: '/data/cases',
    mastraObservabilityDir: '/data/obs',
    mirrorDir: '',
  } as unknown as RuntimeConfig;
  const config = buildRunConfig(base, '/tmp/scratch-1');
  assert.equal(config.mirrorDir, '');
});

function fixtureConversation() {
  return ConversationRecordSchema.parse({
    id: 'conv-1',
    platform: 'android',
    version: '7.90.0',
    // 去编排化后终稿 report 恒为 null：真实证据在 evidence_state.entries（2026-12-08 修复口径）。
    evidence_state: {
      entries: [
        { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'source', source: 'mcp:read_project_file', location: 'X.java:10' },
      ],
      registry_version: 1,
    },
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
      },
    ],
  });
}

test('extractRunOutcome：终态报告/verdict/证据/绑定/token 提取', () => {
  const outcome = extractRunOutcome('case-a', fixtureConversation(), 1234);
  assert.equal(outcome.case_id, 'case-a');
  assert.equal(outcome.completed, true);
  assert.equal(outcome.verdict, '已定位');
  assert.deepEqual(outcome.evidence, [{ id: 'ev-aaaaaaaaaaaaaaaa', summary: 'mcp:read_project_file @ X.java:10' }]);
  assert.deepEqual(outcome.binding, { platform: 'android', version: '7.90.0' });
  assert.deepEqual(outcome.tokens, { input: 100, output: 50, cache_read: 30 });
  assert.equal(outcome.elapsed_ms, 1234);
});

test('evidenceListOf：report 恒 null 时从 evidence_state.entries 取证；协查条目 location 为 null 用来源兜底', () => {
  const conversation = ConversationRecordSchema.parse({
    id: 'conv-es',
    evidence_state: {
      entries: [
        { id: 'ev-bbbbbbbbbbbbbbbb', kind: 'source', source: 'mcp:search_project_text', location: 'A.ets:34' },
        { id: 'ev-cccccccccccccccc', kind: 'external', source: 'compass:consult_compass', location: null },
        { id: 'ev-dddddddddddddddd', kind: 'log', source: 'mcp:parse_hilog' },
      ],
      registry_version: 1,
    },
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '判定：已定位\n根因见 ev-bbbbbbbbbbbbbbbb', status: 'completed' },
    ],
  });
  assert.deepEqual(evidenceListOf(conversation), [
    { id: 'ev-bbbbbbbbbbbbbbbb', summary: 'mcp:search_project_text @ A.ets:34' },
    { id: 'ev-cccccccccccccccc', summary: 'compass:consult_compass（external，无位置）' },
    { id: 'ev-dddddddddddddddd', summary: 'mcp:parse_hilog（log，无位置）' },
  ]);
  // 终稿 report 为 null 不影响取证（修复前这里恒为空数组 → judge 从严口径把全部细节判幻觉）。
  const outcome = extractRunOutcome('case-es', conversation, 10);
  assert.equal(outcome.evidence.length, 3);
});

test('evidenceListOf：evidence_state 缺失/畸形 → 空数组不抛错', () => {
  const bare = ConversationRecordSchema.parse({
    id: 'conv-bare',
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '判定：证据不足', status: 'completed' },
    ],
  });
  assert.deepEqual(evidenceListOf(bare), []);
  const malformed = ConversationRecordSchema.parse({
    id: 'conv-bad',
    evidence_state: { entries: '不是数组', registry_version: 1 },
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '判定：证据不足', status: 'completed' },
    ],
  });
  assert.deepEqual(evidenceListOf(malformed), []);
});

test('调查记录存在时，评测证据仅包含本轮已归档观测且绑定本轮范围', () => {
  const conversation = ConversationRecordSchema.parse({
    id: 'conv-scoped', platform: 'ios', version: '10.0',
    evidence_state: { registry_version: 1, entries: [
      { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'source', source: 'mcp:read_project_file', location: 'old.ts:1', source_context: { repository_id: 'app', resolved_commit: 'a'.repeat(40), path: 'old.ts' } },
      { id: 'ev-bbbbbbbbbbbbbbbb', kind: 'source', source: 'mcp:read_project_file', location: 'new.ts:1', source_context: { repository_id: 'app', resolved_commit: 'b'.repeat(40), path: 'new.ts' } },
    ] },
    messages: [
      { id: 'q', role: 'user', content: 'question' },
      { id: 'a', role: 'assistant', content: '判定：已定位\n见 ev-bbbbbbbbbbbbbbbb', status: 'completed', investigation: {
        question_id: 'q', scope: { platform: 'android', version: '11.0', build: null }, verdict: 'located', validation: 'accepted',
        evidence: [{ id: 'ev-bbbbbbbbbbbbbbbb', kind: 'source', source: 'mcp:read_project_file', location: 'new.ts:1', cited: true }],
        gaps: [], facts: [], fact_evidence: [], hypotheses: [], next_checks: [], scope_changed: true,
      } },
    ],
  });
  assert.deepEqual(evidenceListOf(conversation).map(item => item.id), ['ev-bbbbbbbbbbbbbbbb']);
  assert.deepEqual(extractRunOutcome('case-scoped', conversation, 1).binding, { platform: 'android', version: '11.0' });
});

test('missingEvidenceCitations：引用存在→空；引用不存在→列出；ev-user- 不在快照内跳过；去重', () => {
  const known = ['ev-aaaaaaaaaaaaaaaa', 'ev-bbbbbbbbbbbbbbbb'];
  assert.deepEqual(missingEvidenceCitations('结论见 ev-aaaaaaaaaaaaaaaa 与 ev-bbbbbbbbbbbbbbbb', known), []);
  assert.deepEqual(
    missingEvidenceCitations('见 ev-aaaaaaaaaaaaaaaa、ev-ffffffffffffffff、ev-ffffffffffffffff', known),
    ['ev-ffffffffffffffff'],
  );
  // ev-user-<12hex> 是用户文本引用，不进 evidence_state 快照，离线不可核验——不得误判缺失。
  assert.deepEqual(missingEvidenceCitations('用户原话 ev-user-abcdef123456 支撑', known), []);
  assert.deepEqual(missingEvidenceCitations('无引用', known), []);
});

test('extractRunOutcome：协查结果消息追加在终稿之后时，终稿判定不被顶掉', () => {
  // 复刻真机 smoke 时间线：assistant 终稿（含判定标记）→ assistant【服务端协查结果】。
  // followup-analysis.ts 也是以排除协查结果消息的方式找终稿，评测口径必须一致。
  const conversation = ConversationRecordSchema.parse({
    id: 'conv-1',
    platform: 'android',
    version: '7.90.0',
    messages: [
      { role: 'user', content: '问题' },
      {
        role: 'assistant',
        content: '初步分析……\n判定：可能定位\n根因：X',
        status: 'completed',
        input_tokens: 10,
        output_tokens: 5,
      },
      {
        role: 'assistant',
        content: '【服务端协查结果】\n服务端核查结论……',
        status: 'completed',
      },
    ],
  });
  const outcome = extractRunOutcome('case-a', conversation, 100);
  assert.equal(outcome.verdict, '可能定位');
  assert.ok(outcome.report.includes('根因：X'));
  assert.deepEqual(outcome.tokens, { input: 10, output: 5, cache_read: null });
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

test('runSingleDiagnosis：请求走 appPrefix + /api 前缀的真实路由（非裸 /conversations）', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eval-harness-'));
  const evalCase: EvalCase = {
    id: 'case-a',
    question: '问题',
    gold: { root_cause: '根因', key_facts: [] },
  };
  const seen: string[] = [];
  const stubApp = {
    app: {
      request: async (url: string) => {
        seen.push(url);
        // 严格假路由：只有带前缀的真实路径才应答，其余 404——复刻 runtime basePath(appPrefix)+route('/api')。
        if (url === 'http://localhost/xesapp-agent/api/conversations') {
          return new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 });
        }
        if (url === 'http://localhost/xesapp-agent/api/conversations/conv-1/messages') {
          return new Response(
            'event: RUN_ERROR\ndata: {"type":"RUN_ERROR","run_id":"r1","timestamp":"t","error":"模型限流"}\n\n',
          );
        }
        return new Response('not found', { status: 404 });
      },
    },
    store: { close: async () => {} },
  };
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost', appPrefix: '/xesapp-agent' } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k' },
      semaphore: createSemaphore(1),
      tracesDir: directory,
      graceMs: 0,
    }, async () => stubApp as never);
    // 走到 messages 才会拿到模型限流；路径错了会先在创建会话处 404。
    assert.ok(result.error?.includes('模型限流'), `error=${result.error}`);
    assert.deepEqual(seen, [
      'http://localhost/xesapp-agent/api/conversations',
      'http://localhost/xesapp-agent/api/conversations/conv-1/messages',
    ]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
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

test('runSingleDiagnosis：mkdtemp 失败时不抛出、不泄漏信号量 permit', async () => {
  // mkdtemp 在 acquire 之后、try 之内：失败也必须走 catch→finally（release 必达），
  // 否则 permit 泄漏，累计 maxConcurrency 次后整套评测死锁。
  const directory = await mkdtemp(join(tmpdir(), 'eval-harness-'));
  const semaphore = createSemaphore(1);
  const evalCase: EvalCase = {
    id: 'case-a', question: '问题',
    gold: {
      root_cause: '根因', key_facts: [],
      evidence_conflicts: [{ id: 'version-drift', description: '版本来源不同', observation_a: '发布为 7.1', observation_b: '日志为 7.0' }],
    },
  };
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost' } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k' },
      semaphore,
      tracesDir: directory,
      graceMs: 0,
      mkdtempFn: async () => { throw new Error('ENOSPC: no space on device'); },
    }, async () => { throw new Error('不应到达 appFactory'); });
    assert.equal(result.completed, false);
    assert.ok(result.error?.includes('ENOSPC'), `error=${result.error}`);
    // permit 未泄漏：立刻能再 acquire（泄漏则这里永久挂起）
    const reacquired = await Promise.race([
      semaphore.acquire().then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    assert.equal(reacquired, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('runSingleDiagnosis：RUN_FINISHED 后流保持开启（等协查 settle）也立即收尾', async () => {
  // runtime 在 RUN_FINISHED 后若协查在途会保持流开启最长 660s——增量读见终态事件即 cancel，
  // 不得 text() 全量读到流关闭（spec §6.6 拍板：不等 settle）。
  const directory = await mkdtemp(join(tmpdir(), 'eval-harness-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const encode = (text: string) => controller.enqueue(new TextEncoder().encode(text));
      encode('event: RUN_STARTED\ndata: {"type":"RUN_STARTED","run_id":"r1"}\n\n');
      encode('event: RUN_FINISHED\ndata: {"type":"RUN_FINISHED","conversation_id":"conv-1"}\n\n');
      // 故意不关闭：模拟等协查 settle 的挂起流。
    },
  });
  const stubApp = {
    app: {
      request: async (url: string) => url.endsWith('/messages')
        ? new Response(stream)
        : new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 }),
    },
    store: { close: async () => {}, getConversation: async () => fixtureConversation() },
  };
  try {
    const started = Date.now();
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost' } as RuntimeConfig,
      // judge 会被调用：fetcher 抛错 → judge_error 收敛，不影响本测试主旨（不挂起）。
      judge: { baseUrl: 'https://judge.test', apiKey: 'k', retryBackoffMs: [0, 0], fetcher: (async () => { throw new Error('judge 不可达'); }) as unknown as typeof fetch },
      semaphore: createSemaphore(1),
      tracesDir: directory,
      graceMs: 0,
    }, async () => stubApp as never);
    // text() 全量读会挂到 RUN_TIMEOUT（15min）；增量读秒级收尾。
    assert.ok(Date.now() - started < 10_000, `耗时 ${Date.now() - started}ms`);
    assert.equal(result.completed, true);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('metadata：judge 理由与错误详情透传（judge_reason / judge_error）', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eval-harness-'));
  const evalCase: EvalCase = {
    id: 'case-a', question: '问题',
    gold: {
      root_cause: '根因', key_facts: [],
      evidence_conflicts: [{ id: 'version-drift', description: '版本来源不同', observation_a: '发布为 7.1', observation_b: '日志为 7.0' }],
    },
  };
  const stubApp = {
    app: {
      request: async (url: string) => url.endsWith('/messages')
        ? new Response('event: RUN_FINISHED\ndata: {"type":"RUN_FINISHED","conversation_id":"conv-1"}\n\n')
        : new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 }),
    },
    store: { close: async () => {}, getConversation: async () => fixtureConversation() },
  };
  const baseEnv = {
    config: { publicBaseUrl: 'http://localhost' } as RuntimeConfig,
    semaphore: createSemaphore(1),
    tracesDir: directory,
    graceMs: 0,
  };
  const judgeOkPayload = JSON.stringify({
    success: false,
    success_reason: '遗漏关键事实点',
    unsupported_claims: [{ claim: '编造约定值', why: 'gold 无此约定' }],
    evidence_conflicts: [{ conflict_id: 'version-drift', preserved: false, reason: '报告只保留了日志版本' }],
    notes: '',
  });
  try {
    const okRun = await runSingleDiagnosis(evalCase, {
      ...baseEnv,
      judge: {
        baseUrl: 'https://judge.test', apiKey: 'k', retryBackoffMs: [0, 0],
        fetcher: (async () => new Response(JSON.stringify({ choices: [{ message: { content: judgeOkPayload } }] }), { status: 200 })) as unknown as typeof fetch,
      },
    }, async () => stubApp as never);
    assert.equal(okRun.metadata.judge_reason, '遗漏关键事实点');
    assert.equal(okRun.metadata.judge_error, null);
    assert.deepEqual(okRun.metadata.evidence_conflict_ids, ['version-drift']);
    assert.deepEqual(okRun.metadata.evidence_conflicts, [{ conflict_id: 'version-drift', preserved: false, reason: '报告只保留了日志版本' }]);

    const errorRun = await runSingleDiagnosis(evalCase, {
      ...baseEnv,
      judge: {
        baseUrl: 'https://judge.test', apiKey: 'k', retryBackoffMs: [0, 0],
        fetcher: (async () => { throw new Error('judge 不可达'); }) as unknown as typeof fetch,
      },
    }, async () => stubApp as never);
    assert.ok(errorRun.metadata.judge_error?.includes('judge 不可达'), `judge_error=${errorRun.metadata.judge_error}`);
    assert.equal(errorRun.metadata.judge_reason, null);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('runSingleDiagnosis：报告引用不存在的证据编号 → 规则门失败、judge skipped、metadata 带缺失清单', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'eval-harness-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  const conversation = ConversationRecordSchema.parse({
    id: 'conv-1',
    evidence_state: { entries: [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'source', source: 'mcp:read_project_file', location: 'X.java:10' }], registry_version: 1 },
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '判定：已定位\n根因见 ev-ffffffffffffffff', status: 'completed' },
    ],
  });
  const stubApp = {
    app: {
      request: async (url: string) => url.endsWith('/messages')
        ? new Response('event: RUN_FINISHED\ndata: {"type":"RUN_FINISHED","conversation_id":"conv-1"}\n\n')
        : new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 }),
    },
    store: { close: async () => {}, getConversation: async () => conversation },
  };
  let judgeCalled = false;
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost' } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k', fetcher: (async () => { judgeCalled = true; throw new Error('不应调用'); }) as unknown as typeof fetch },
      semaphore: createSemaphore(1),
      tracesDir: directory,
      graceMs: 0,
    }, async () => stubApp as never);
    assert.equal(result.metadata.rule_passed, false);
    assert.ok(result.metadata.rule_failures.some((f) => f.includes('引用了不存在的证据编号') && f.includes('ev-ffffffffffffffff')));
    assert.deepEqual(result.metadata.missing_evidence_citations, ['ev-ffffffffffffffff']);
    assert.equal(result.metadata.judge_status, 'skipped');
    assert.equal(judgeCalled, false);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('boundPlatformsOf：从终稿 steps 提取 prepare_source 绑定史（bound/bound_compare 成功，unresolved 不算，同端先败后成算成功）', () => {
  const conversation = ConversationRecordSchema.parse({
    id: 'conv-multi',
    platform: 'android',
    version: '7.106.0',
    workspace_path: '/snapshots/multi/abc',
    messages: [
      { role: 'user', content: '对比三端' },
      {
        role: 'assistant',
        content: '判定：信息查询\n…',
        status: 'completed',
        steps: [
          { tool: 'prepare_source', status: 'completed', summary: '绑事故端',
            arguments_summary: '{"platform":"android"}', result_summary: '{"status":"bound","platform":"android"}' },
          { tool: 'prepare_source', status: 'completed', summary: '绑对照 ios',
            arguments_summary: '{"platform":"ios"}', result_summary: '{"status":"bound_compare","compare":{"platform":"ios"}}' },
          { tool: 'prepare_source', status: 'completed', summary: '绑 harmony 失败',
            arguments_summary: '{"platform":"harmony"}', result_summary: '{"status":"unresolved","limitation":"未解析出可用快照"}' },
          { tool: 'prepare_source', status: 'completed', summary: '重试 harmony 成功',
            arguments_summary: '{"platform":"harmony"}', result_summary: '{"status":"bound_compare","compare":{"platform":"harmony"}}' },
          { tool: 'read_project_file', status: 'completed', summary: '读码',
            arguments_summary: '{"path":"x"}', result_summary: '…' },
        ],
      },
    ],
  });
  assert.deepEqual(boundPlatformsOf(conversation), ['android', 'harmony', 'ios']);
});

test('boundPlatformsOf：文本解析路径（args 无 platform）由会话主绑定兜底；无绑定为空集', () => {
  const textParsed = ConversationRecordSchema.parse({
    id: 'conv-text',
    platform: 'android',
    version: '7.106.0',
    workspace_path: '/snapshots/multi/def',
    messages: [
      { role: 'user', content: '安卓闪退' },
      { role: 'assistant', content: '判定：已定位\n…', status: 'completed', steps: [
        { tool: 'prepare_source', status: 'completed', summary: '文本解析绑定',
          arguments_summary: '{}', result_summary: '{"status":"bound"}' },
      ] },
    ],
  });
  assert.deepEqual(boundPlatformsOf(textParsed), ['android']);

  const unbound = ConversationRecordSchema.parse({
    id: 'conv-none',
    messages: [
      { role: 'user', content: '问题' },
      { role: 'assistant', content: '判定：证据不足\n…', status: 'completed', steps: [] },
    ],
  });
  assert.deepEqual(boundPlatformsOf(unbound), []);
});

// ---------------------------------------------------------------------------
// 日志 fixture 回放接线（2026-12-10，A 方案精确回放 Task 4）
// ---------------------------------------------------------------------------

/** 最小 fixture 文件（两条 full 条目）：布局与生产一致 <projectRoot>/eval/datasets/fixtures/<caseId>.json。 */
function makeLogFixture(caseId: string): LogFixtureFile {
  return {
    case_id: caseId,
    source_conversation: 'conv-src',
    captured_at: '2026-12-10T00:00:00.000Z',
    tool_schemas: {},
    entries: [
      { tool: 'search_services', args: { keyword: '学而思' }, result_text: '{"services":[]}', fidelity: 'full' },
      { tool: 'count', args: { serviceId: 1116 }, result_text: '{"total":0}', fidelity: 'full' },
    ],
    dropped: [],
  };
}

async function writeFixtureFile(root: string, fixture: LogFixtureFile): Promise<void> {
  const dir = join(root, 'eval', 'datasets', 'fixtures');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${fixture.case_id}.json`), JSON.stringify(fixture), 'utf8');
}

/** 假 mock 工厂：记录入参/close 次数，stats 返回固定计数（单测不起真 HTTP）。 */
function fakeMockFactory() {
  const seen: LogFixtureFile[] = [];
  let closeCount = 0;
  const handle: LogMockHandle = {
    url: 'http://127.0.0.1:9/mcp',
    close: async () => { closeCount += 1; },
    stats: () => ({ hits: 2, misses: 1 }),
  };
  return {
    factory: async (fixture: LogFixtureFile) => { seen.push(fixture); return handle; },
    seen,
    handle,
    closeCount: () => closeCount,
  };
}

/** 终态成功的 stubApp（RUN_FINISHED + 完整会话），并记录 appFactory 收到的 config。 */
function successStubApp() {
  return {
    app: {
      request: async (url: string) => url.endsWith('/messages')
        ? new Response('event: RUN_FINISHED\ndata: {"type":"RUN_FINISHED","conversation_id":"conv-1"}\n\n')
        : new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 }),
    },
    store: { close: async () => {}, getConversation: async () => fixtureConversation() },
  };
}

test('buildRunConfig：logMcpUrlOverride 覆盖 logMcpUrl；缺省保持原值', () => {
  const base = {
    projectRoot: '/repo',
    dataDir: '/data',
    databaseUrl: 'file:/data/runtime.db',
    knowledgeQueryLog: '/data/kq.jsonl',
    caseArchiveDir: '/data/cases',
    mastraObservabilityDir: '/data/obs',
    logMcpUrl: 'http://127.0.0.1:8766/mcp',
  } as unknown as RuntimeConfig;
  assert.equal(buildRunConfig(base, '/tmp/scratch-1').logMcpUrl, 'http://127.0.0.1:8766/mcp');
  assert.equal(
    buildRunConfig(base, '/tmp/scratch-1', 'http://127.0.0.1:54321/mcp').logMcpUrl,
    'http://127.0.0.1:54321/mcp',
  );
});

test('runSingleDiagnosis：有 fixture → 起 mock、logMcpUrl 被覆盖、metadata 记 hits/misses/entries、finally 停 mock', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-harness-fixture-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  await writeFixtureFile(root, makeLogFixture('case-a'));
  const mock = fakeMockFactory();
  let seenConfig: RuntimeConfig | null = null;
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost', projectRoot: root, logMcpUrl: 'http://127.0.0.1:8766/mcp' } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k', retryBackoffMs: [0, 0], fetcher: (async () => { throw new Error('judge 不可达'); }) as unknown as typeof fetch },
      semaphore: createSemaphore(1),
      tracesDir: join(root, 'traces'),
      graceMs: 0,
      logMockFactory: mock.factory,
    }, async (config) => { seenConfig = config; return successStubApp() as never; });
    // mock 工厂收到的是磁盘上的 fixture 文件内容。
    assert.equal(mock.seen.length, 1);
    assert.equal(mock.seen[0]!.case_id, 'case-a');
    // 子进程 runtime 的 logMcpUrl 指向 mock，而非真 log-mcp。
    assert.equal(seenConfig!.logMcpUrl, mock.handle.url);
    // hits/misses 来自 mock.stats()，entries 来自 fixture 条目数。
    assert.deepEqual(result.metadata.log_fixtures, { hits: 2, misses: 1, entries: 2 });
    // 终稿后 mock 被关闭（恰好一次）。
    assert.equal(mock.closeCount(), 1);
    assert.equal(result.completed, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runSingleDiagnosis：无 fixture → 不起 mock、logMcpUrl 不动、log_fixtures=null', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-harness-nofixture-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  const mock = fakeMockFactory();
  let seenConfig: RuntimeConfig | null = null;
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost', projectRoot: root, logMcpUrl: 'http://127.0.0.1:8766/mcp' } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k', retryBackoffMs: [0, 0], fetcher: (async () => { throw new Error('judge 不可达'); }) as unknown as typeof fetch },
      semaphore: createSemaphore(1),
      tracesDir: join(root, 'traces'),
      graceMs: 0,
      logMockFactory: mock.factory,
    }, async (config) => { seenConfig = config; return successStubApp() as never; });
    assert.equal(mock.seen.length, 0);
    assert.equal(mock.closeCount(), 0);
    assert.equal(seenConfig!.logMcpUrl, 'http://127.0.0.1:8766/mcp');
    assert.equal(result.metadata.log_fixtures, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runSingleDiagnosis：mock 启动失败 → 该遍 failed 不抛出、不进 appFactory、不泄漏 permit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-harness-mockfail-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  await writeFixtureFile(root, makeLogFixture('case-a'));
  const semaphore = createSemaphore(1);
  let appFactoryCalled = false;
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost', projectRoot: root } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k' },
      semaphore,
      tracesDir: join(root, 'traces'),
      graceMs: 0,
      logMockFactory: async () => { throw new Error('mock 启动失败：端口占用'); },
    }, async () => { appFactoryCalled = true; throw new Error('不应到达 appFactory'); });
    assert.equal(result.completed, false);
    assert.ok(result.error?.includes('mock 启动失败'), `error=${result.error}`);
    assert.equal(appFactoryCalled, false);
    assert.equal(result.metadata.log_fixtures, null);
    // permit 未泄漏：立刻能再 acquire。
    const reacquired = await Promise.race([
      semaphore.acquire().then(() => true),
      new Promise((resolve) => setTimeout(() => resolve(false), 500)),
    ]);
    assert.equal(reacquired, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runSingleDiagnosis：fixture 文件损坏 → 该遍 failed（不得静默当无 fixture）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-harness-corrupt-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  const dir = join(root, 'eval', 'datasets', 'fixtures');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'case-a.json'), '{坏 JSON', 'utf8');
  const mock = fakeMockFactory();
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost', projectRoot: root } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k' },
      semaphore: createSemaphore(1),
      tracesDir: join(root, 'traces'),
      graceMs: 0,
      logMockFactory: mock.factory,
    }, async () => { throw new Error('不应到达 appFactory'); });
    assert.equal(result.completed, false);
    assert.ok(result.error?.includes('损坏'), `error=${result.error}`);
    assert.equal(mock.seen.length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('runSingleDiagnosis：诊断轮 RUN_ERROR 时 mock 仍被关闭、log_fixtures 仍记录计数', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-harness-runerror-'));
  const evalCase: EvalCase = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };
  await writeFixtureFile(root, makeLogFixture('case-a'));
  const mock = fakeMockFactory();
  const stubApp = {
    app: {
      request: async (url: string) => url.endsWith('/messages')
        ? new Response('event: RUN_ERROR\ndata: {"type":"RUN_ERROR","error":"模型限流"}\n\n')
        : new Response(JSON.stringify({ id: 'conv-1' }), { status: 200 }),
    },
    store: { close: async () => {} },
  };
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config: { publicBaseUrl: 'http://localhost', projectRoot: root } as RuntimeConfig,
      judge: { baseUrl: 'https://judge.test', apiKey: 'k' },
      semaphore: createSemaphore(1),
      tracesDir: join(root, 'traces'),
      graceMs: 0,
      logMockFactory: mock.factory,
    }, async () => stubApp as never);
    assert.equal(result.completed, false);
    assert.equal(mock.closeCount(), 1);
    assert.deepEqual(result.metadata.log_fixtures, { hits: 2, misses: 1, entries: 2 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('同名文件的判分证据带平台和版本，代码块里的示例编号不当正文引用', () => {
  const source = 'mcp:read_project_file';
  const evidence = ['a','b'].map(char => ({
    id: 'ev-' + char.repeat(16), source, kind:'source', location:'Route.ts:1', cited:true,
  }));
  const conversation = ConversationRecordSchema.parse({
    evidence_state:{ entries:evidence },
    messages:[{ id:'a', role:'assistant', content:'判定：信息查询', status:'completed', investigation:{
      question_id:'q', validation:'accepted', verdict:'info_lookup', scope_changed:false,
      scope:{ platform:'android', version:'1', build:null }, evidence,
      platforms:['android','ios'].map((platform, i) => ({
        platform, version:String(i + 1), build:null, evidence_ids:[evidence[i].id],
      })),
      gaps:[], facts:[], fact_evidence:[], hypotheses:[], next_checks:[],
    } }],
  });
  const items = evidenceListOf(conversation);
  assert.match(items[0].summary, /android\/1.*Route.ts/);
  assert.match(items[1].summary, /ios\/2.*Route.ts/);
  assert.deepEqual(missingEvidenceCitations('```\nev-ffffffffffffffff\n```', []), []);
});
