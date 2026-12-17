import assert from 'node:assert/strict';
import test from 'node:test';
import { ObservationRegistry, type ObservationEntry } from '../src/diagnosis/observations.js';
import { RoundGuard } from '../src/diagnosis/round-guard.js';

import { bindingHistoryOf, evidencedPlatformsOf, mentionedPlatforms, sourceRouteOf, summarizeToolArguments } from '../src/diagnosis/source-binding.js';

/** 平台词提取与绑定史（终稿校验与 eval 规则门共用口径）。 */

test('mentionedPlatforms：鸿蒙/iOS/安卓词归一化提取', () => {
  assert.deepEqual([...mentionedPlatforms('鸿蒙和 iOS 上入参怎么给')].sort(), ['harmony', 'ios']);
  assert.deepEqual([...mentionedPlatforms('HarmonyOS 与安卓、android 都闪退')].sort(), ['android', 'harmony']);
  assert.equal(mentionedPlatforms('帮我查下学员信息').size, 0);
  assert.equal(mentionedPlatforms('').size, 0);
});

test('bindingHistoryOf：bound/bound_compare 记成功，unresolved 只记尝试，同端先败后成算成功', () => {
  const steps = [
    { tool: 'prepare_source', arguments_summary: '{"platform":"android"}', result_summary: '{"status":"unresolved","limitation":"version_ambiguous"}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"android","form_factor":"phone"}', result_summary: '{"status":"bound"}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"ios"}', result_summary: '{"status":"bound_compare","compare":{"platform":"ios"}}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"harmony"}', result_summary: '{"status":"unresolved"}' },
    { tool: 'read_project_file', arguments_summary: '{}', result_summary: '…' },
  ];
  const history = bindingHistoryOf(steps);
  assert.deepEqual([...history.attempted].sort(), ['android', 'harmony', 'ios']);
  assert.deepEqual([...history.bound].sort(), ['android', 'ios']);
});

test('prepare_source 长 hint 摘要优先保留平台，绑定史兼容可解析与截断 JSON', () => {
  const summary = summarizeToolArguments('prepare_source', {
    hint: 'x'.repeat(2_000), platform: 'ios', version: '5.2', form_factor: 'phone',
  });
  assert.match(summary, /"platform":"ios"/);
  assert.match(summary, /"version":"5.2"/);
  const history = bindingHistoryOf([{
    tool: 'prepare_source', arguments_summary: summary,
    result_summary: '{"status":"bound_compare","platform":"ios"}',
  }]);
  assert.deepEqual([...history.roundBound], ['ios']);
});

test('bindingHistoryOf 兼容旧事件的单引号和字段顺序', () => {
  const history = bindingHistoryOf([{
    tool: 'prepare_source', arguments_summary: "{'hint':'legacy','platform':'android'}",
    result_summary: "{'platform':'android','status':'bound'}",
  }]);
  assert.deepEqual([...history.roundBound], ['android']);
});

test('bindingHistoryOf：文本解析路径（args 无 platform）由会话主绑定兜底', () => {
  const steps = [
    { tool: 'prepare_source', arguments_summary: '{}', result_summary: '{"status":"bound"}' },
  ];
  const history = bindingHistoryOf(steps, { platform: 'android', workspace_path: '/snapshots/x' });
  assert.deepEqual([...history.bound], ['android']);
  // 会话无绑定时文本路径不算成功
  assert.equal(bindingHistoryOf(steps, { platform: null, workspace_path: null }).bound.size, 0);
});

test('mentionedPlatforms：三端/3端/多端/各端等集合词展开为全三端（不点名也算提及）', () => {
  const all = ['android', 'harmony', 'ios'];
  assert.deepEqual([...mentionedPlatforms('帮我梳理一下详细三端跨续报的逻辑')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('3端入参怎么给')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('多端对比一下实现')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('各端的报名入参差异')].sort(), all);
  // 两端/双端不点名无法确定是哪两端，不展开
  assert.equal(mentionedPlatforms('两端实现有什么差异').size, 0);
  // 显式点名优先且不受集合词干扰
  assert.deepEqual([...mentionedPlatforms('鸿蒙和 iOS 两端')].sort(), ['harmony', 'ios']);
});

// ===== 审计修复 #3：集合词与显式词并集 + 词表扩充 =====

test('mentionedPlatforms：「鸿蒙等多端」并集展开全三端（显式不吞集合词）', () => {
  const all = ['android', 'harmony', 'ios'];
  assert.deepEqual([...mentionedPlatforms('鸿蒙等多端的逻辑')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('iOS、安卓等各端入参差异')].sort(), all);
});

test('mentionedPlatforms：词表扩充——三个端/三平台/全平台/各平台/多平台/所有端/英文/繁体', () => {
  const all = ['android', 'harmony', 'ios'];
  for (const q of ['三个端的实现逻辑', '三平台对比', '全平台入参', '各平台差异', '多平台梳理', '所有端', '全部端', 'three platforms logic', 'all platforms']) {
    assert.deepEqual([...mentionedPlatforms(q)].sort(), all, `q=${q}`);
  }
  assert.deepEqual([...mentionedPlatforms('鴻蒙和蘋果的差異')].sort(), ['harmony', 'ios']);
});

test('逐端比较中各端可以回指点名的两端，开放列举和全端要求仍展开', () => {
  for (const text of ['逐端核实鸿蒙和 Android 的调用链。各端如何组装？','鸿蒙和安卓两端，各平台条件呢？']) {
    assert.deepEqual([...mentionedPlatforms(text)].sort(), ['android','harmony']);
  }
  for (const text of ['逐端核实鸿蒙、安卓等各端','各端都要看，逐端核实鸿蒙和安卓',
    '逐端核实鸿蒙和安卓，各端都要对比，覆盖全平台','逐端核实鸿蒙，各端是否一致？']) {
    assert.deepEqual([...mentionedPlatforms(text)].sort(), ['android','harmony','ios']);
  }
});

test('mentionedPlatforms：「两端/双端」与显式词混用仍不展开', () => {
  assert.deepEqual([...mentionedPlatforms('鸿蒙和 iOS 两端')].sort(), ['harmony', 'ios']);
  assert.equal(mentionedPlatforms('双端差异').size, 0);
});

// ===== 审计修复 #8：绑定史含 compare_sources + roundBound 区分本轮真绑 =====

test('bindingHistoryOf：已挂载 compare_sources 计入可用绑定 bound/attempted', () => {
  const history = bindingHistoryOf([], {
    platform: 'harmony',
    workspace_path: '/snapshots/harmony',
    compare_sources: {
      ios: { platform: 'ios' } as never,
      android: { platform: 'android' } as never,
    },
  });
  assert.deepEqual([...history.bound].sort(), ['android', 'harmony', 'ios']);
  assert.deepEqual([...history.attempted].sort(), ['android', 'harmony', 'ios']);
  // 本轮没调 prepare_source → roundBound 为空（守卫不触发，避免多轮对比误打回）
  assert.equal(history.roundBound.size, 0);
});

test('bindingHistoryOf：roundBound 只记本轮 prepare_source 真绑成功', () => {
  const steps = [
    { tool: 'prepare_source', arguments_summary: '{"platform":"harmony"}', result_summary: '{"status":"bound"}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"android"}', result_summary: '{"status":"bound_compare"}' },
  ];
  const history = bindingHistoryOf(steps, { platform: 'harmony', workspace_path: '/x' });
  assert.deepEqual([...history.roundBound].sort(), ['android', 'harmony']);
  assert.deepEqual([...history.bound].sort(), ['android', 'harmony']);
});

// ===== 审计修复 #2：追问轮继承最近一条含平台词的用户消息 scope =====

import { inheritPlatformScope } from '../src/diagnosis/source-binding.js';

test('inheritPlatformScope：本轮无平台词的追问继承最近含平台词的历史提问', () => {
  // 最近一条是「三端」→ 继承全三端
  assert.deepEqual([...mentionedPlatforms(inheritPlatformScope('继续', ['帮我梳理三端跨续报的逻辑']))].sort(), ['android', 'harmony', 'ios']);
  // 最近一条含平台词优先：harmony 比更早的三端更近 → 继承 harmony
  assert.deepEqual([...mentionedPlatforms(inheritPlatformScope('那另一端呢', ['三端逻辑', '鸿蒙端怎么实现']))].sort(), ['harmony']);
});

test('inheritPlatformScope：本轮已含平台词则用自己的 scope，不继承', () => {
  const prior = ['三端跨报逻辑'];
  assert.deepEqual([...mentionedPlatforms(inheritPlatformScope('只看鸿蒙端', prior))].sort(), ['harmony']);
});

test('inheritPlatformScope：无历史平台词时原样返回', () => {
  assert.equal(inheritPlatformScope('继续', ['查学员信息', '你好']), '继续');
  assert.equal(inheritPlatformScope('三端逻辑', []), '三端逻辑');
});

function mount(repository_id: string, resolved_commit: string, mount_path = '') {
  return { repository_id, resolved_commit, mount_path };
}

function fixture() {
  return {
    platform: 'harmony',
    source_repositories: [mount('shell', 'v1'), mount('component', 'c1', 'pkg')],
    h5_sources: [mount('web', 'w1', 'h5')],
    compare_sources: {
      android: { platform: 'android', bound_at: '2026-01-01', source_repositories: [mount('android', 'a1')] },
      ios: { platform: 'ios', bound_at: '2026-01-02', source_repositories: [mount('ios', 'i1')] },
    },
  };
}

test('取证归属同时核对仓库和提交，保留组件观测，排除其他版本、无归属和非源码观测', () => {
  const scope = fixture();
  const entries = [
    { source: 'mcp:read_project_file', source_context: mount('component', 'c1') },
    { source: 'mcp:search_project_text', source_context: mount('ios', 'i1') },
    { source: 'mcp:parse_hilog', source_context: mount('android', 'a1') },
    { source: 'mcp:read_project_file', source_context: mount('android', 'a0') },
    { source: 'mcp:read_project_file', source_context: { repository_id: 'android' } },
    { source: 'compass:consult_compass' },
    { source: 'mcp:read_project_file' },
  ];
  assert.deepEqual([...evidencedPlatformsOf(entries, scope)].sort(), ['harmony', 'ios']);
});

test('同轮首绑、换绑和新增挂载后，源码缓存和证据使用调用时的同一快照', async () => {
  const scope = fixture();
  scope.source_repositories = [];
  scope.h5_sources = [];
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target) });
  const guard = new RoundGuard({ observations: registry });
  let calls = 0;
  const tool = guard.wrap({
    execute: async ({ relative_path }: { relative_path: string }): Promise<unknown> => {
      calls++;
      if (!scope.source_repositories.length) return { status: 'unbound' };
      return { path: relative_path, start_line: 1, content: 'line ' + calls };
    },
  }, 'repository', 'read_project_file');
  const read = (relative_path: string) =>
    tool.execute({ relative_path }) as Promise<{ evidence_refs: ObservationEntry[]; result: { content: string } }>;
  await read('file');
  await read('file');
  assert.equal(calls, 2);
  assert.equal(registry.size, 0);
  scope.source_repositories = [mount('shell', 'v1')];
  const first = await read('file');
  assert.equal(first.evidence_refs[0]?.source_context?.resolved_commit, 'v1');
  assert.deepEqual(await read('file'), first);
  scope.source_repositories = [mount('shell', 'v2')];
  assert.equal(evidencedPlatformsOf(registry.entries.values(), scope).size, 0);
  const second = await read('file');
  assert.notEqual(first.result.content, second.result.content);
  assert.equal(second.evidence_refs[0]?.source_context?.resolved_commit, 'v2');
  assert.equal((await read('another')).evidence_refs[0]?.source_context?.resolved_commit, 'v2');
  assert.equal((await read('h5/page')).evidence_refs[0]?.source_context?.repository_id, 'shell');
  scope.h5_sources = [mount('web', 'w1', 'h5')];
  const web = await read('h5/page');
  assert.deepEqual(web.evidence_refs[0]?.source_context, { repository_id: 'web', resolved_commit: 'w1', path: 'page' });
  assert.equal(evidencedPlatformsOf(web.evidence_refs, scope).size, 0);
  assert.equal(guard.stats.cacheHits, 1);
});

test('compare 只归属当次路由平台，未绑定及零文件扫描均不算取证，换绑后旧空搜索失效', async () => {
  const scope = fixture();
  const router = {
    bound: () => true,
    resolveSlot: (target: unknown) => target === 'compare' ? { slot: 'android' as const }
      : { slot: target === 'android' || target === 'ios' ? target as 'android' | 'ios' : 'incident' as const },
  };
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target, router) });
  const guard = new RoundGuard({ observations: registry });
  const platforms = () => [...evidencedPlatformsOf(registry.entries.values(), scope, guard.emptySearches, router)];
  const tool = guard.wrap({
    execute: async ({ query }: { query: string; target: string }) =>
      query === 'unbound' ? { status: 'unbound' } : { matches: [], scanned_files: query === 'empty' ? 0 : 3 },
  }, 'repository', 'search_project_text');
  await tool.execute({ target: 'compare', query: 'unbound' });
  await tool.execute({ target: 'compare', query: 'empty' });
  assert.deepEqual(platforms(), []);
  await tool.execute({ target: 'compare', query: 'missing' });
  assert.deepEqual(platforms(), ['android']);
  scope.compare_sources.android.source_repositories = [mount('android', 'a2')];
  assert.deepEqual(platforms(), []);
  await tool.execute({ target: 'compare', query: 'missing' });
  assert.deepEqual(platforms(), ['android']);
  assert.equal(guard.stats.cacheHits, 0);
  registry.capture('read_project_file', { target: 'compare' }, { path: 'a', content: 'abc' });
  assert.equal(registry.snapshot().entries[0]?.source_context?.repository_id, 'android');
});

test('排队中的读取不能被换绑超越，换绑两侧同参请求分别登记证据', async () => {
  const scope = fixture();
  scope.source_repositories = [mount('shell', 'v1')];
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target) });
  const guard = new RoundGuard({ observations: registry });
  const read = guard.wrap({
    execute: async ({ path }: { path: string }): Promise<unknown> => {
      await new Promise(resolve => setImmediate(resolve));
      return { path, content: 'same content' };
    },
  }, 'repository', 'read_project_file');
  const bind = guard.wrap({ execute: async (_args: {}) => {
    scope.source_repositories = [mount('shell', 'v2')];
    return { status: 'bound' };
  } }, 'agent', 'prepare_source');
  const request = (path: string) => read.execute({ path }) as Promise<{ evidence_refs: ObservationEntry[] }>;
  const before = Array.from({ length: 6 }, (_, index) => request(String(index)));
  const change = bind.execute({});
  const after = request('5');
  const entries = (await Promise.all([...before, after])).map(result => result.evidence_refs[0]!);
  await change;
  assert.deepEqual(entries.map(e => e.source_context?.resolved_commit), [...Array(6).fill('v1'), 'v2']);
  assert.equal(registry.size, 7);
  assert.equal(guard.stats.coalescedReads, 0);
});

test('同一仓库和提交跨端共用时，只给实际读过源码的平台记引用，旧记录不猜归属', async () => {
  const { platformReferences } = await import('../src/diagnosis/source-binding.js');
  const { isRelevantObservation } = await import('../src/diagnosis/investigation.js');
  const scope = fixture();
  scope.compare_sources.ios.source_repositories = [mount('shell', 'v1')];
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target) });
  const read = (target: string) => (registry.capture('read_project_file', { target },
    { path: 'Shared.ts', content: 'same content' }) as { evidence_refs: ObservationEntry[] }).evidence_refs[0]!;
  const first = read('harmony');
  assert.deepEqual([...platformReferences([first], scope).keys()], ['harmony']);
  assert.deepEqual([...evidencedPlatformsOf([first], scope)], ['harmony']);
  assert.equal(isRelevantObservation(first, { ...scope, source_repositories:[] }), false);
  assert.equal(platformReferences([{ ...first, observation_context: undefined }], scope).size, 0);
  const second = read('ios');
  assert.equal(first.id, second.id);
  const restored = ObservationRegistry.restore(registry.snapshot());
  assert.deepEqual([...platformReferences(restored.entries.values(), scope).keys()].sort(), ['harmony', 'ios']);
  scope.compare_sources.ios.source_repositories = [mount('shell','v2')];
  assert.deepEqual([...platformReferences(restored.entries.values(), scope).keys()], ['harmony']);
});

test('空页须在同一端同一快照和条件下连续查完，缺页、读取失败或曾命中均不计空搜索', async () => {
  const scope = fixture();
  const registry = new ObservationRegistry({resolveSource: target => sourceRouteOf(scope, target)});
  const guard = new RoundGuard({observations:registry});
  const tool = guard.wrap({
    execute: async ({query,cursor}: {query:string;target:string;file_glob?:string;cursor?:string;limit?:number}) => {
      const last = {matches:[],truncated:false,scan_limit_reached:false,scanned_files:3};
      if (cursor === 'end') return last;
      if (query === 'unknown') return {matches:[]};
      if (query === 'old') return {...last,scan_limit_reached:true};
      const partial = {...last,scan_limit_reached:true,next_cursor:cursor ? 'end' : 'mid'};
      if (query === 'error') return {...partial,unreadable_files:1};
      if (query === 'hit') return {...partial,matches:[{path:'a.ts',line:1,excerpt:'hit'}]};
      if (query === 'truncated') return {...partial,truncated:true};
      return partial;
    },
  }, 'repository','search_project_text');
  const args = {target:'android',query:'needle'};
  for (const query of ['unknown','error','old','hit','truncated']) {
    for (const cursor of [undefined,'mid','end']) await tool.execute({...args,query,cursor});
  }
  await tool.execute(args);
  await tool.execute({...args,cursor:'end'});
  await tool.execute({...args,cursor:'mid'});
  const end = {...args,cursor:'end',file_glob:'**/*'};
  await tool.execute({...end,target:'ios'});
  await tool.execute({...end,query:'other'});
  await tool.execute({...end,file_glob:'*.ts'});
  scope.compare_sources.android.source_repositories = [mount('android','a2')];
  await tool.execute(end);
  assert.equal(guard.emptySearches.size,0);
  await tool.execute(args);
  await tool.execute({...args,cursor:'mid'});
  await tool.execute({...end,limit:4});
  assert.equal(guard.emptySearches.size,1);
});
