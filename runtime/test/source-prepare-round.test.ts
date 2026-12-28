import assert from 'node:assert/strict';
import test from 'node:test';

import { createClient } from '@libsql/client';

import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import { runDiagnosisRound, type RunDiagnosisRoundOptions } from '../src/diagnosis/run-round.js';
import type { ConversationRecord } from '../src/domain/schemas.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { ProductStore } from '../src/product/store.js';

function completedEvent() {
  return {
    type: 'completed' as const,
    text: '判定：信息查询\n测试结论',
    report: null,
    evidence_state: {},
    messages_state: [],
    input_tokens: null,
    output_tokens: null,
    context_tokens: null,
    context_cache_read_tokens: null,
    tool_usage: {},
  };
}

function binding(workspacePath = '/fixture/workspace'): Partial<ConversationRecord> {
  return {
    workspace_path: workspacePath,
    repository_id: 'repo-shell',
    repository_name: 'repo-shell',
    requested_ref: '7.105.0',
    resolved_commit: 'a'.repeat(40),
    platform: 'harmony',
    product_line: 'xueersi',
    version: '7.105.0',
    form_factor: null,
    build: null,
    source_repositories: [{
      repository_id: 'repo-shell', repository_name: 'repo-shell',
      requested_ref: '7.105.0', resolved_commit: 'a'.repeat(40),
      role: 'shell', mount_path: '',
    }],
    source_completeness: 'complete',
    source_limitations: [],
  };
}

function repositorySession(toolsets: Record<string, unknown>) {
  return {
    client: { async disconnect() {} },
    toolsets: { repository: toolsets },
  };
}

async function makeStore(): Promise<ProductStore> {
  return new ProductStore(createClient({ url: ':memory:' }));
}

test('实验运行器契约：传入 createConversationSource 时暴露 prepare_source，初始绑定失败可由模型重试恢复', async () => {
  const store = await makeStore();
  try {
    const conversation = await store.createConversation({ ...binding(), title: 'prepare regression' });
    let providerCalls = 0;
    const readCalls: Array<Record<string, unknown>> = [];
    const capabilities = {
      async createRepositorySession() {
        providerCalls += 1;
        if (providerCalls === 1) throw new Error('repository MCP cold start timeout');
        return repositorySession({
          read_project_file: {
            execute: async (args: Record<string, unknown>) => {
              readCalls.push(args);
              return { path: 'src/a.ts', start_line: 1, end_line: 1, content: 'const a = 1;' };
            },
          },
          search_code_symbols: { execute: async () => ({ navigation: { rows: [] } }) },
        });
      },
      async createLogSession() { return null; },
      async createCodeIndexSession() { return null; },
    } as unknown as CapabilityMcp;
    let prepareOffered = false;
    let recoveredRead: unknown = null;
    const diagnosisAgent = {
      async *stream({ toolsets }: {
        toolsets: {
          round?: Record<string, { execute: (args: unknown, ctx: unknown) => Promise<unknown> }>;
          repository?: Record<string, { execute: (args: unknown, ctx: unknown) => Promise<unknown> }>;
        };
      }) {
        prepareOffered = Boolean(toolsets.round?.prepare_source);
        assert.ok(toolsets.repository?.read_project_file);
        for (const name of ['search_code_symbols', 'get_code_outline', 'trace_code_path']) {
          assert.ok(toolsets.repository?.[name], `${name} should be exposed with codeNavigationEnabled`);
        }
        await toolsets.round!.prepare_source!.execute({}, {});
        recoveredRead = await toolsets.repository!.read_project_file!.execute({ relative_path: 'src/a.ts' }, {});
        yield completedEvent();
      },
    } as unknown as DiagnosisAgent;
    const createConversationSource: NonNullable<RunDiagnosisRoundOptions['createConversationSource']> =
      async () => ({ ...binding() } as never);
    const result = await runDiagnosisRound({
      store,
      diagnosisAgent,
      capabilities,
      modelConfiguration: { enabled: true } as ModelConfiguration,
      conversation,
      content: '请阅读当前仓库快照',
      options: {
        createConversationSource,
        codeNavigationEnabled: true,
        codeCatalogEnabled: false,
      },
    });
    assert.equal(result.terminal, 'completed');
    assert.equal(prepareOffered, true, 'prepare_source 必须随 createConversationSource 暴露');
    assert.equal(providerCalls, 2, '初始失败一次，prepare_source 重试绑定一次');
    assert.deepEqual(readCalls, [{ relative_path: 'src/a.ts' }]);
    assert.equal((recoveredRead as { path?: string }).path, 'src/a.ts');
  } finally {
    await store.close();
  }
});

test('回归：旧实验运行器未传 createConversationSource 时不暴露 prepare_source', async () => {
  const store = await makeStore();
  try {
    const conversation = await store.createConversation({ ...binding(), title: 'legacy runner shape' });
    const capabilities = {
      async createRepositorySession() {
        return repositorySession({
          read_project_file: { execute: async () => ({ status: 'unbound' }) },
        });
      },
      async createLogSession() { return null; },
      async createCodeIndexSession() { return null; },
    } as unknown as CapabilityMcp;
    let prepareOffered = true;
    const diagnosisAgent = {
      async *stream({ toolsets }: { toolsets: { round?: Record<string, unknown> } }) {
        prepareOffered = Boolean(toolsets.round?.prepare_source);
        yield completedEvent();
      },
    } as unknown as DiagnosisAgent;
    await runDiagnosisRound({
      store,
      diagnosisAgent,
      capabilities,
      modelConfiguration: { enabled: true } as ModelConfiguration,
      conversation,
      content: '请阅读当前仓库快照',
      options: { codeCatalogEnabled: false },
    });
    assert.equal(prepareOffered, false);
  } finally {
    await store.close();
  }
});

test('onFixtureRejection 从 runDiagnosisRound options 透传至 agent.stream 入参并可被回调', async () => {
  const store = await makeStore();
  try {
    const conversation = await store.createConversation({ ...binding(), title: 'rejection callback wiring' });
    const capabilities = {
      async createRepositorySession() { return repositorySession({}); },
      async createLogSession() { return null; },
      async createCodeIndexSession() { return null; },
    } as unknown as CapabilityMcp;
    let seenInputCallback: unknown;
    const diagnosisAgent = {
      async *stream(input: { onFixtureRejection?: (feedback: string) => void }) {
        seenInputCallback = input.onFixtureRejection;
        input.onFixtureRejection?.('回答引用了不存在的观测 ID：ev-00000000000000ff');
        yield completedEvent();
      },
    } as unknown as DiagnosisAgent;
    const received: string[] = [];
    await runDiagnosisRound({
      store,
      diagnosisAgent,
      capabilities,
      modelConfiguration: { enabled: true } as ModelConfiguration,
      conversation,
      content: '测试打回回调接线',
      options: {
        createConversationSource: async () => ({ ...binding() } as never),
        onFixtureRejection: (feedback: string) => { received.push(feedback); },
      },
    });
    assert.equal(typeof seenInputCallback, 'function', 'stream 入参收到 onFixtureRejection 函数');
    assert.deepEqual(received, ['回答引用了不存在的观测 ID：ev-00000000000000ff']);
  } finally {
    await store.close();
  }
});
