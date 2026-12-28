import assert from 'node:assert/strict';
import test from 'node:test';

import { ObservationRegistry, type ObservationEntry } from '../src/diagnosis/observations.js';
import { RoundGuard } from '../src/diagnosis/round-guard.js';
import { sourceRouteOf, evidencedPlatformsOf } from '../src/diagnosis/source-binding.js';

import { createLazySourceToolset, LazySourceHolder } from '../src/capabilities/lazy-source.js';

type FakeTool = { execute: (args: Record<string, unknown>, context: unknown) => Promise<unknown> };

function fakeProvider(log: string[], tools: Record<string, FakeTool> = {}) {
  return {
    async createRepositorySession(_conversationId: string, snapshotPath: string) {
      log.push(`bind:${snapshotPath}`);
      return {
        client: { async disconnect() { log.push(`disconnect:${snapshotPath}`); } },
        toolsets: {
          repository: {
            // 返回内容带快照路径：路由断言能区分命中了哪个槽位的会话。
            read_project_file: { execute: async () => ({ path: 'src/a.ets', start_line: 1, end_line: 3, content: snapshotPath }) },
            search_project_text: { execute: async () => ({ matches: [], truncated: false }) },
            ...tools,
          },
        },
      } as never;
    },
  };
}

function toolAt(toolset: ReturnType<typeof createLazySourceToolset>, name: string) {
  return (toolset.repository as Record<string, { execute: (args: Record<string, unknown>, ctx?: unknown) => Promise<unknown> }>)[name]!;
}

test('未绑定时代理工具返回 unbound 软提示而不是抛错', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  const result = await toolAt(toolset, 'read_project_file').execute({ relative_path: 'src/a.ets' });
  assert.deepEqual(result, {
    status: 'unbound',
    limitation: (result as { limitation: string }).limitation,
  });
  assert.match((result as { limitation: string }).limitation, /prepare_source/);
});

test('parse_hilog 未绑定时的提示引导直接阅读粘贴日志', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  const result = await toolAt(toolset, 'parse_hilog').execute({ log_text: 'ERROR ...' }) as { limitation: string };
  assert.match(result.limitation, /直接阅读/);
});

test('bind 后轮内立即可用：代理转发到真实会话工具', async () => {
  const log: string[] = [];
  const holder = new LazySourceHolder(fakeProvider(log), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/abc');
  const result = await toolAt(toolset, 'read_project_file').execute({ relative_path: 'src/a.ets' });
  assert.deepEqual(log, ['bind:/snapshots/abc']);
  assert.deepEqual(result, { path: 'src/a.ets', start_line: 1, end_line: 3, content: '/snapshots/abc' });
});

test('rebind 关闭旧会话再开新会话；close 幂等', async () => {
  const log: string[] = [];
  const holder = new LazySourceHolder(fakeProvider(log), 'conv-1');
  await holder.bind('/snapshots/old');
  await holder.bind('/snapshots/new');
  assert.deepEqual(log, ['bind:/snapshots/old', 'disconnect:/snapshots/old', 'bind:/snapshots/new']);
  await holder.close();
  await holder.close();
  assert.deepEqual(log.slice(3), ['disconnect:/snapshots/new']);
  assert.equal(holder.bound(), false);
});

test('未配置代码索引时不暴露三个导航代理工具，文本与读取工具保留', () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const tools = createLazySourceToolset(holder, { includeCodeNavigation: false }).repository as Record<string, unknown>;
  for (const name of ['search_code_symbols', 'get_code_outline', 'trace_code_path']) {
    assert.equal(Object.hasOwn(tools, name), false);
  }
  for (const name of ['read_project_file', 'search_project_text', 'list_project_files', 'parse_hilog', 'load_business_context']) {
    assert.equal(Object.hasOwn(tools, name), true);
  }
  const defaults = createLazySourceToolset(holder).repository as Record<string, unknown>;
  for (const name of ['search_code_symbols', 'get_code_outline', 'trace_code_path']) {
    assert.equal(Object.hasOwn(defaults, name), true);
  }
});

test('已绑定但会话缺少导航工具时返回 unavailable 并引导回退文本搜索', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/abc');
  const result = await toolAt(toolset, 'search_code_symbols').execute({ query: 'Foo' }) as { status: string; limitation: string };
  assert.equal(result.status, 'unavailable');
  assert.match(result.limitation, /search_project_text/);
});

test('多平台槽位：各端各绑一次互不顶掉，target 传平台名直接路由', async () => {
  const log: string[] = [];
  const holder = new LazySourceHolder(fakeProvider(log), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/harmony', 'incident', 'harmony');
  await holder.bind('/snapshots/ios', 'ios');
  await holder.bind('/snapshots/android', 'android');
  // 三端都在：绑第三端没有顶掉第二端
  assert.deepEqual(log, ['bind:/snapshots/harmony', 'bind:/snapshots/ios', 'bind:/snapshots/android']);
  assert.equal(holder.bound('ios'), true);
  assert.equal(holder.bound('android'), true);

  const read = toolAt(toolset, 'read_project_file');
  const ios = await read.execute({ relative_path: 'a', target: 'ios' }) as { content: string };
  const android = await read.execute({ relative_path: 'a', target: 'android' }) as { content: string };
  const main = await read.execute({ relative_path: 'a' }) as { content: string };
  assert.equal(ios.content, '/snapshots/ios');
  assert.equal(android.content, '/snapshots/android');
  assert.equal(main.content, '/snapshots/harmony');
});

test('平台名等于主绑定平台时路由主槽', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/harmony', 'incident', 'harmony');
  const result = await toolAt(toolset, 'read_project_file').execute({ relative_path: 'a', target: 'harmony' }) as { content: string };
  assert.equal(result.content, '/snapshots/harmony');
});

test('未绑定平台明确报错：绝不静默回落事故端', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/harmony', 'incident', 'harmony');
  const result = await toolAt(toolset, 'read_project_file').execute({ relative_path: 'a', target: 'ios' }) as { status: string; limitation: string };
  assert.equal(result.status, 'unbound');
  assert.match(result.limitation, /iOS/);
  assert.match(result.limitation, /prepare_source/);
});

test('compare 别名指向最近绑定的对照平台；换绑后跟随', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/harmony', 'incident', 'harmony');
  const read = toolAt(toolset, 'read_project_file');

  // 无对照绑定时 compare 返回对照专属提示
  const none = await read.execute({ relative_path: 'a', target: 'compare' }) as { status: string; limitation: string };
  assert.equal(none.status, 'unbound');
  assert.match(none.limitation, /对照/);

  await holder.bind('/snapshots/ios', 'ios');
  const first = await read.execute({ relative_path: 'a', target: 'compare' }) as { content: string };
  assert.equal(first.content, '/snapshots/ios');

  await holder.bind('/snapshots/android', 'android');
  const second = await read.execute({ relative_path: 'a', target: 'compare' }) as { content: string };
  assert.equal(second.content, '/snapshots/android');
});

test('release 关闭指定槽位；别名指向被释放槽位时清空', async () => {
  const log: string[] = [];
  const holder = new LazySourceHolder(fakeProvider(log), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/harmony', 'incident', 'harmony');
  await holder.bind('/snapshots/ios', 'ios');
  await holder.release('ios');
  assert.equal(holder.bound('ios'), false);
  assert.equal(holder.bound('incident'), true);
  assert.deepEqual(log.slice(2), ['disconnect:/snapshots/ios']);
  // 别名曾指向 ios，释放后 compare 回到未绑定提示
  const result = await toolAt(toolset, 'read_project_file').execute({ relative_path: 'a', target: 'compare' }) as { status: string };
  assert.equal(result.status, 'unbound');
});

test('target 是路由参数：下发给真实工具前被剥离', async () => {
  const seen: Array<Record<string, unknown>> = [];
  const holder = new LazySourceHolder(fakeProvider([], {
    search_project_text: {
      execute: async (args) => {
        seen.push(args);
        return { matches: [] };
      },
    },
  }), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  await holder.bind('/snapshots/ios', 'ios');
  await toolAt(toolset, 'search_project_text').execute({ query: 'kuabao', target: 'ios', limit: 5 });
  assert.deepEqual(seen, [{ query: 'kuabao', limit: 5 }]);
});

test('平台槽换绑只关同槽旧会话；close 动态关全部槽位', async () => {
  const log: string[] = [];
  const holder = new LazySourceHolder(fakeProvider(log), 'conv-1');
  await holder.bind('/snapshots/harmony', 'incident', 'harmony');
  await holder.bind('/snapshots/ios-old', 'ios');
  await holder.bind('/snapshots/ios-new', 'ios');
  await holder.bind('/snapshots/android', 'android');
  assert.deepEqual(log, [
    'bind:/snapshots/harmony',
    'bind:/snapshots/ios-old',
    'disconnect:/snapshots/ios-old',
    'bind:/snapshots/ios-new',
    'bind:/snapshots/android',
  ]);
  await holder.close();
  assert.deepEqual(log.slice(5).sort(), [
    'disconnect:/snapshots/android',
    'disconnect:/snapshots/harmony',
    'disconnect:/snapshots/ios-new',
  ]);
  assert.equal(holder.bound('incident'), false);
  assert.equal(holder.bound('ios'), false);
  assert.equal(holder.bound('android'), false);
});

test('parse_hilog 不支持 target 路由（只面向事故端粘贴日志）', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-1');
  const toolset = createLazySourceToolset(holder);
  // 事故端未绑定、平台槽已绑定：parse_hilog 仍只看事故端
  await holder.bind('/snapshots/ios', 'ios');
  const result = await toolAt(toolset, 'parse_hilog').execute({ log_text: 'ERROR ...' }) as { status: string };
  assert.equal(result.status, 'unbound');
});

test('同轮 compare 切换真实槽位后，旧端的成功与失败缓存均不影响新端', async () => {
  const holder = new LazySourceHolder(fakeProvider([]), 'conv-compare');
  const scope = {
    platform: 'harmony',
    source_repositories: [{ repository_id: 'main', resolved_commit: 'h1', mount_path: '' }],
    compare_sources: {
      ios: { platform: 'ios', bound_at: '2026-01-01', workspace_path: '/ios', repository_id: 'ios', resolved_commit: 'i1' },
      android: { platform: 'android', bound_at: '2026-01-01', workspace_path: '/android', repository_id: 'android', resolved_commit: 'a1' },
    },
  };
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target, holder) });
  const guard = new RoundGuard({ observations: registry });
  const proxy = toolAt(createLazySourceToolset(holder), 'read_project_file');
  const read = guard.wrap(proxy, 'repository', 'read_project_file');
  const args = { relative_path: 'src/a.ets', target: 'compare' };
  const execute = () => read.execute(args) as Promise<{ result: { content: string }; evidence_refs: ObservationEntry[] }>;
  let attempts = 0;
  const search = guard.wrap({ execute: async (_args: Record<string, string>) => {
    if (!attempts++) throw new Error('missing file');
    return { matches: [], scanned_files: 2 };
  } }, 'repository', 'search_project_text');
  const query = { query: 'needle', target: 'compare' };
  try {
    await holder.bind('/main', 'incident', 'harmony');
    await holder.bind('/ios', 'ios');
    await holder.bind('/android', 'android');
    const first = await execute();
    assert.equal(first.result.content, '/android');
    assert.equal(first.evidence_refs[0]?.source_context?.resolved_commit, 'a1');
    assert.deepEqual([...evidencedPlatformsOf(registry.entries.values(), scope, guard.emptySearches, holder)], ['android']);
    await assert.rejects(search.execute(query), /missing file/);
    await assert.rejects(search.execute(query), /禁止原样重试/);
    await holder.bind('/ios', 'ios');
    const second = await execute();
    assert.equal(second.result.content, '/ios');
    assert.equal(second.evidence_refs[0]?.source_context?.resolved_commit, 'i1');
    await search.execute(query);
    assert.equal(attempts, 2);
    await holder.release('ios');
    assert.equal((await read.execute(args) as { status: string }).status, 'unbound');
    assert.equal(guard.stats.cacheHits, 0);
  } finally {
    await holder.close();
  }
});

test('懒代理剥离可选字段 null 避免底层 Python 非空标量校验报错', async () => {
  let received: Record<string, unknown> | null = null;
  const holder = {
    resolveSlot: () => ({ slot: 'incident' as const }),
    bound: () => true,
    findTool: () => ({
      execute: async (args: Record<string, unknown>) => { received = args; return { ok: true }; },
    }),
  };
  const tools = createLazySourceToolset(holder as never).repository as Record<string, { execute: (a: unknown, c?: unknown) => Promise<unknown> }>;
  await tools.read_project_file!.execute({ relative_path: 'A.ets', additional_ranges: null, max_chars: null, target: 'incident' });
  assert.deepEqual(received, { relative_path: 'A.ets' });
  await tools.search_project_text!.execute({ query: 'foo', file_glob: null, limit: null, cursor: null });
  assert.deepEqual(received, { query: 'foo' });
});
