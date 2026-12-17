/**
 * 日志 fixture 回放全链路集成验证（2026-12-10，Task 4 Step 5）。
 *
 * 真 createRuntimeApp + 真 startLogMock 走一遍 runSingleDiagnosis：
 * - fixture 临时构造落盘 <projectRoot>/eval/datasets/fixtures/，harness 默认工厂起 mock；
 * - 模型用脚本化 stub（globalThis.fetch 拦截 /chat/completions，先例见
 *   runtime/test/version-source-integration.test.ts）：第一轮发 search_services 工具调用
 *   （args 与 fixture 精确一致），收到工具结果后出终稿——不烧真模型、确定性命中；
 * - 断言 runtime 的 @mastra/mcp MCPClient 与 mock 真握手、日志工具调用打到 mock（hits>0）、
 *   config.logMcpUrl 被覆盖、终稿后 mock 被关闭。
 * 非模型请求（含 mock 的 127.0.0.1 HTTP）一律透传真 fetch。
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createRuntimeApp, type RuntimeApp } from '../../runtime/src/app.js';
import type { RuntimeConfig } from '../../runtime/src/config.js';
import { loadTestConfig } from '../../runtime/test/auth-helpers.js';
import type { LogFixtureFile } from '../../runtime/src/eval-lab/log-fixtures.js';

import { createSemaphore, runSingleDiagnosis, type LogMockHandle } from '../src/harness.js';
import { startLogMock } from '../src/log-mock.js';
import type { EvalCase } from '../src/dataset.js';

/** SSE 应答：把若干 chunk 对象串成 openai-compatible 流格式。 */
function sseResponse(chunks: Array<Record<string, unknown>>): Response {
  const body = `${chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join('')}data: [DONE]\n\n`;
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

function chunk(delta: Record<string, unknown>, finishReason: string | null): Record<string, unknown> {
  return {
    id: 'chatcmpl-fixture',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'fixture',
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  };
}

test('日志 fixture 回放集成：真 runtime 的 @mastra/mcp 客户端与 mock 握手，日志工具命中 fixture（hits>0）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'eval-log-replay-integration-'));
  const caseId = 'case-log-replay';
  // 临时构造 fixture：一条 full 的 search_services 观测（args 与模型 stub 的调用精确一致）。
  const fixture: LogFixtureFile = {
    case_id: caseId,
    source_conversation: 'conv-src',
    captured_at: '2026-12-10T00:00:00.000Z',
    tool_schemas: {
      search_services: { type: 'object', properties: { keyword: { type: 'string', description: '服务名关键词' } }, required: ['keyword'] },
    },
    entries: [
      {
        tool: 'search_services',
        args: { keyword: '学而思' },
        result_text: '{"source":"logcenter","result_type":"found","services":[{"id":1116,"name":"学而思"}]}',
        fidelity: 'full',
      },
    ],
    dropped: [],
  };
  const fixturesDir = join(root, 'eval', 'datasets', 'fixtures');
  await mkdir(fixturesDir, { recursive: true });
  await writeFile(join(fixturesDir, `${caseId}.json`), `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');

  // 模型 stub：无工具结果 → 发 search_services 调用；已有工具结果 → 出终稿（证据不足，无引用/协查声称）。
  const previousFetch = globalThis.fetch;
  let modelCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url.includes('/chat/completions')) {
      modelCalls += 1;
      const rawBody = typeof init?.body === 'string'
        ? init.body
        : input instanceof Request ? await input.clone().text() : '{}';
      const messages = (JSON.parse(rawBody) as { messages?: Array<{ role?: string }> }).messages ?? [];
      if (!messages.some((message) => message.role === 'tool')) {
        return sseResponse([
          chunk({
            role: 'assistant',
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'search_services', arguments: JSON.stringify({ keyword: '学而思' }) },
            }],
          }, null),
          chunk({}, 'tool_calls'),
        ]);
      }
      return sseResponse([
        chunk({ role: 'assistant', content: '判定：证据不足\n日志服务查询已完成，未发现与问题直接相关的记录，现有证据无法定位根因。' }, null),
        chunk({}, 'stop'),
      ]);
    }
    // 其余请求（mock 的 streamable HTTP、可能的其它探测）透传真 fetch。
    return previousFetch(input as RequestInfo, init);
  }) as typeof fetch;

  // 真 log-mcp 地址给一个死端口：若覆盖未生效，日志工具面会挂载失败，hits 断言必然露馅。
  const config = loadTestConfig(root, {
    HARMONY_AGENT_RUN_MODE: 'local',
    HARMONY_MASTRA_DATA_DIR: undefined,
    HARMONY_AGENT_DATA_ROOT: join(root, 'data'),
    HARMONY_MASTRA_PROJECT_ROOT: root,
    // knowledge stdio 用 false 命令快速失败（optional 能力，不可用不阻断诊断轮）。
    HARMONY_MASTRA_MCP_COMMAND: 'false',
    HARMONY_AGENT_MODEL_CONFIG_FILE: join(root, 'model-config.json'),
    HARMONY_AGENT_VERSION_REGISTRY_ROOT: join(root, 'version-registry'),
    LOG_MCP_URL: 'http://127.0.0.1:1/mcp',
  });
  await writeFile(config.modelConfigFile, JSON.stringify({
    provider: 'custom',
    model_name: 'fixture',
    base_url: 'https://model.example.test/v1',
    api_key: 'fixture-key',
    compatibility_mode: 'standard',
  }));

  // 包一层真 startLogMock：拿到句柄直接断言 stats/close（harness 默认工厂路径本身由单测覆盖）。
  // 闭包内赋值用 holder 对象承接（直接 let 会被 TS 控制流收窄成 null/never）。
  const captured: {
    handle: (LogMockHandle & { closeCalls: number }) | null;
    seenConfig: RuntimeConfig | null;
    runtime: RuntimeApp | null;
  } = { handle: null, seenConfig: null, runtime: null };
  const evalCase: EvalCase = {
    id: caseId,
    question: '帮我查一下学而思相关的日志服务有哪些',
    gold: { root_cause: '无', key_facts: [], verdict: '证据不足' },
  };
  try {
    const result = await runSingleDiagnosis(evalCase, {
      config,
      judge: {
        baseUrl: 'https://judge.test',
        apiKey: 'k',
        retryBackoffMs: [0, 0],
        fetcher: (async () => { throw new Error('集成测试不调 judge'); }) as unknown as typeof fetch,
      },
      semaphore: createSemaphore(1),
      tracesDir: join(root, 'traces'),
      graceMs: 0,
      logMockFactory: async (file) => {
        const started = await startLogMock(file);
        const wrapped = {
          ...started,
          closeCalls: 0,
          close: async () => { wrapped.closeCalls += 1; await started.close(); },
        };
        captured.handle = wrapped;
        return wrapped;
      },
    }, async (runConfig) => {
      captured.seenConfig = runConfig;
      captured.runtime = await createRuntimeApp(runConfig);
      return captured.runtime;
    });

    const handle = captured.handle;
    assert.ok(handle, 'mock 应被启动');
    // 1) config.logMcpUrl 被覆盖为 mock 地址（而非死端口基值）。
    assert.equal(captured.seenConfig!.logMcpUrl, handle.url);
    // 2) runtime 的 @mastra/mcp 客户端真握手且工具调用打到 mock：精确命中 fixture。
    assert.ok(modelCalls >= 2, `模型应至少两轮（工具调用+终稿），实际 ${modelCalls}`);
    assert.equal(handle.stats().hits, 1, `hits=${handle.stats().hits} misses=${handle.stats().misses}`);
    assert.equal(handle.stats().misses, 0);
    // 3) metadata 记录回放观测。
    assert.deepEqual(result.metadata.log_fixtures, {
      hits: 1,
      misses: 0,
      entries: 1,
      diagnostics: {
        hit_kinds: { log_records: 0, aggregate: 0, metadata: 1, empty: 0, incomplete: 0, unknown: 0 },
        miss_kinds: { truncated_entry: 0, unrecorded_query: 0, unrecorded_tool: 0 },
      },
    });
    // 4) 终稿后 mock 被关闭（恰好一次）。
    assert.equal(handle.closeCalls, 1);
    // 5) 全链路本身跑通：终稿完成、verdict 正确。
    assert.equal(result.completed, true, `error=${result.error}`);
    assert.equal(result.verdict, '证据不足');
  } finally {
    globalThis.fetch = previousFetch;
    const runtime = captured.runtime;
    if (runtime) {
      await runtime.mastra.getStorage()?.close().catch(() => undefined);
      await runtime.store.close().catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true });
  }
});
