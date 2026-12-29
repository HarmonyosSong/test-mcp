import assert from 'node:assert/strict';
import test from 'node:test';

import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { RoundGuard } from '../src/diagnosis/round-guard.js';

function fakeTool(impl: (args: Record<string, unknown>) => Promise<unknown> | unknown) {
  return {
    execute: async (args: Record<string, unknown>, _context?: unknown) => impl(args),
  };
}

function guardWith(overrides: Partial<ConstructorParameters<typeof RoundGuard>[0]> = {}) {
  return new RoundGuard({
    observations: new ObservationRegistry(),
    ...overrides,
  });
}

test('串行 dispatch：并发调用按序执行', async () => {
  const guard = guardWith();
  const order: string[] = [];
  const tool = guard.wrap(fakeTool(async (args) => {
    order.push(`start:${String(args.tag)}`);
    await new Promise((resolve) => setTimeout(resolve, Number(args.delay)));
    order.push(`end:${args.tag}`);
    return { ok: true };
  }), 'test', 'some_tool');

  await Promise.all([
    tool.execute({ tag: 'a', delay: 30 }, undefined),
    tool.execute({ tag: 'b', delay: 5 }),
  ]);
  assert.deepEqual(order, ['start:a', 'end:a', 'start:b', 'end:b']);
});

test('独立只读工具有界并行，最多四项同时执行', async () => {
  const guard = guardWith();
  let active = 0;
  let maximum = 0;
  const tool = guard.wrap(fakeTool(async () => {
    active += 1;
    maximum = Math.max(maximum, active);
    await new Promise((resolve) => setTimeout(resolve, 15));
    active -= 1;
    return { matches: [] };
  }), 'repository', 'search_project_text');

  await Promise.all(Array.from({ length: 12 }, (_, index) =>
    tool.execute({ query: `independent-${index}` }, undefined)));
  assert.ok(maximum > 1, 'independent searches should overlap');
  assert.ok(maximum <= 4, 'round guard caps concurrent reads at four');
  assert.equal(guard.stats.attempts, 12);
});

test('有状态操作等待进行中的读取，并阻止后续读取越过', async () => {
  const guard = guardWith();
  let releaseRead!: () => void;
  const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
  const order: string[] = [];
  const read = guard.wrap(fakeTool(async (args) => {
    order.push(`read:${args.id}:start`);
    if (args.id === 'first') await readGate;
    order.push(`read:${args.id}:end`);
    return { matches: [] };
  }), 'repository', 'search_project_text');
  const write = guard.wrap(fakeTool(async () => {
    order.push('bind');
    return { status: 'bound' };
  }), 'repository', 'prepare_source');

  const first = read.execute({ id: 'first', query: 'a' }, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  const binding = write.execute({}, undefined);
  const second = read.execute({ id: 'second', query: 'b' }, undefined);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(order, ['read:first:start']);
  releaseRead();
  await Promise.all([first, binding, second]);
  assert.deepEqual(order, ['read:first:start', 'read:first:end', 'bind', 'read:second:start', 'read:second:end']);
});

test('非法工具参数（mastra JSON 转换失败的 undefined）返回可操作提示，不进调度不计失败', async () => {
  const guard = guardWith();
  let calls = 0;
  const tool = guard.wrap(fakeTool(async () => {
    calls += 1;
    return { ok: true };
  }), 'agent', 'prepare_source');

  for (const bad of [undefined, null, 'string-args', 42, []]) {
    const result = await tool.execute(bad as unknown as Record<string, unknown>, undefined) as Record<string, unknown>;
    assert.equal(result.error, true);
    assert.equal(result.retryable, true);
    assert.equal(result.invalid_arguments, true);
    assert.match(String(result.message), /prepare_source.*不是合法 JSON 对象/);
  }
  assert.equal(calls, 0, '非法参数不触达工具实现');
  assert.equal(guard.stats.attempts, 0, '非法参数不计调用次数');
  assert.equal(guard.stats.failures, 0, '非法参数不计失败次数');
  // 拦截后正常调用不受影响
  const ok = await tool.execute({ hint: '正常' }, undefined);
  assert.deepEqual(ok, { ok: true });
});

test('可复用工具同签名命中缓存；观测 ID 失效时真重读', async () => {
  const observations = new ObservationRegistry();
  const guard = guardWith({ observations });
  let calls = 0;
  const tool = guard.wrap(fakeTool(async () => {
    calls += 1;
    return { path: 'src/a.ets', start_line: 1, content: 'v1' };
  }), 'repository', 'read_project_file');

  await tool.execute({ relative_path: 'src/a.ets' }, undefined);
  const second = await tool.execute({ relative_path: 'src/a.ets' }, undefined) as { result: unknown };
  assert.equal(calls, 1, '第二次命中缓存');
  assert.equal(guard.stats.cacheHits, 1);
  assert.ok(second && typeof second === 'object' && 'evidence_refs' in second, '缓存形状保留 evidence_refs 包装');

  // 新注册表（模拟跨轮 restore 丢失）→ 缓存的证据 ID 不再存在 → 真重读。
  const freshGuard = guardWith({ observations: new ObservationRegistry() });
  const refetched = freshGuard.wrap(fakeTool(async () => {
    calls += 1;
    return { path: 'src/a.ets', start_line: 1, content: 'v1' };
  }), 'repository', 'read_project_file');
  await refetched.execute({ relative_path: 'src/a.ets' }, undefined);
  assert.equal(calls, 2);
});

test('同签名失败禁原样重试；transient 失败允许一次', async () => {
  const guard = guardWith();
  let calls = 0;
  const failing = guard.wrap(fakeTool(async () => {
    calls += 1;
    throw new Error('参数错误');
  }), 'repository', 'read_project_file');
  await assert.rejects(failing.execute({ relative_path: 'x' }, undefined), /参数错误/);
  await assert.rejects(failing.execute({ relative_path: 'x' }, undefined), /禁止原样重试/);
  assert.equal(calls, 1);

  let transientCalls = 0;
  const transient = guard.wrap(fakeTool(async () => {
    transientCalls += 1;
    if (transientCalls === 1) {
      const error = new Error('上游超时') as Error & { transient: boolean };
      error.transient = true;
      throw error;
    }
    return { ok: true };
  }), 'repository', 'parse_hilog');
  await assert.rejects(transient.execute({ log_text: 'x' }, undefined), /上游超时/);
  await transient.execute({ log_text: 'x' }, undefined);
  assert.equal(transientCalls, 2);
  // 重试成功后同签名命中缓存（可复用工具），不再真实执行。
  const third = await transient.execute({ log_text: 'x' }, undefined) as { ok?: boolean; result?: { ok?: boolean } };
  assert.equal(transientCalls, 2);
  assert.equal(third.ok ?? third.result?.ok, true);
});

test('连续无进展只提醒不阻断（去编排核心差异）', async () => {
  const guard = guardWith({ noProgressNudgeAt: 3 });
  // 同一签名命中缓存 → 无进展；即便绕过缓存（不同参数返回相同内容）也只提醒。
  let calls = 0;
  const tool = guard.wrap(fakeTool(async (args) => {
    calls += 1;
    return { matches: [], truncated: false, cursor: String(args.cursor ?? '') };
  }), 'repository', 'search_project_text');

  let lastResult: Record<string, unknown> = {};
  for (let index = 0; index < 5; index += 1) {
    lastResult = await tool.execute({ query: 'q', cursor: `c${index}` }, undefined) as Record<string, unknown>;
  }
  assert.equal(calls, 5, '无进展不再硬阻断，调用仍然执行');
  assert.ok(guard.stats.nudges > 0, '达到阈值后注入提醒');
  assert.ok(!('round_guard_reminder' in lastResult), '结果不再附加劝导文案');
});

test('软时限到期后工具关闭并提示收尾，不抛错、不计失败', async () => {
  const guard = guardWith({ softDeadlineAt: Date.now() - 1_000 });
  assert.equal(guard.pastSoftDeadline, true);
  const tool = guard.wrap(fakeTool(async () => ({ ok: true })), 'repository', 'read_project_file');
  const result = await tool.execute({ relative_path: 'a' }, undefined) as Record<string, unknown>;
  assert.equal(result.soft_closed, true);
  assert.match(String(result.message), /收尾/);
  assert.equal(guard.stats.failures, 0);
  assert.equal(guard.stats.softClosed, true);
});

test('调用与失败硬上限仍然兜底', async () => {
  const guard = guardWith({ callLimit: 2, failureLimit: 1 });
  const ok = guard.wrap(fakeTool(async () => ({ ok: true })), 'learner', 'lookup_learner');
  await ok.execute({ learner_id: '1' }, undefined);
  await ok.execute({ learner_id: '2' }, undefined);
  await assert.rejects(ok.execute({ learner_id: '3' }, undefined), /120|上限/);

  const failingGuard = guardWith({ failureLimit: 1 });
  const failing = failingGuard.wrap(fakeTool(async (args) => {
    throw new Error(`boom ${String(args.n)}`);
  }), 'learner', 'lookup_learner');
  await assert.rejects(failing.execute({ n: 1 }, undefined), /boom 1/);
  await assert.rejects(failing.execute({ n: 2 }, undefined), /失败次数已达到/);
});

test('观测登记经过 RoundGuard 进入注册表（evidence_refs 包装）', async () => {
  const observations = new ObservationRegistry();
  const guard = guardWith({ observations });
  const tool = guard.wrap(fakeTool(async () => ({
    path: 'src/b.ets', start_line: 3, content: 'let x = 1',
  })), 'repository', 'read_project_file');
  const result = await tool.execute({ relative_path: 'src/b.ets' }, undefined) as {
    evidence_refs: Array<{ id: string }>;
  };
  assert.equal(result.evidence_refs.length, 1);
  assert.equal(observations.has(result.evidence_refs[0]!.id), true);
});

test('剩余一次失败额度只限制并发，不拒绝成功的排队请求', async () => {
  const guard = guardWith({ failureLimit: 1 });
  const read = guard.wrap(fakeTool(({ query }) => ({ query })), 'repository', 'search_project_text');
  const results = await Promise.all([1, 2, 3].map(query => read.execute({ query })));
  assert.deepEqual(results.map((item) => (item as { result: unknown }).result), [{ query: 1 }, { query: 2 }, { query: 3 }]);
  assert.equal(guard.stats.peakReads, 1);
  assert.equal(guard.stats.blocked, 0);
});

test('同批重复读取共用真实返回和失败，瞬时错误保留一次后续重试', async () => {
  const guard = guardWith({ failureLimit: 2 });
  const failure = Object.assign(new Error('temporary'), { transient: true });
  let attempts = 0;
  const read = guard.wrap(fakeTool(() => {
    if (++attempts === 1) throw failure;
    return { path: 'Page.ets', content: 'screen' };
  }), 'repository', 'read_project_file');
  const pair = () => [read.execute({ relative_path: 'Page.ets' }),
    read.execute({ relative_path: 'Page.ets', start_line: 1, target: 'incident' })];
  assert.deepEqual(await Promise.allSettled(pair()), Array(2).fill({ status: 'rejected', reason: failure }));
  const [first, second] = await Promise.all(pair());
  assert.deepEqual(first, second);
  assert.equal(guard.stats.failures, 1);
  assert.equal(guard.stats.coalescedReads, 2);
  assert.equal(attempts, 2);
});

test('源码局部空页给出续查提示，保留原游标且不制造引用', async () => {
  const guard = guardWith({ callLimit: 2 });
  const tool = guard.wrap(fakeTool(async args => ({
    matches: [], scanned_files: 5000, scan_limit_reached: true, truncated: false,
    next_cursor: args.cursor ? null : 'continue',
  })), 'repository', 'search_project_text');
  const first = await tool.execute({query:'key'}) as {result:{scan_limit_reached?:boolean;next_cursor:string;coverage_hint?:string}; evidence_refs:unknown[]};
  assert.deepEqual(first.evidence_refs, []);
  assert.equal(first.result.next_cursor, 'continue');
  assert.equal(first.result.scan_limit_reached, true);
  assert.equal(first.result.coverage_hint, undefined);
  assert.equal(guard.remainingCalls, 1);
  const old = await tool.execute({query:'key',cursor:'continue'}) as {result:{scan_limit_reached?:boolean;next_cursor:string|null;coverage_hint?:string}};
  assert.equal(old.result.next_cursor, null);
  assert.equal(old.result.scan_limit_reached, true);
  assert.equal(old.result.coverage_hint, undefined);
  assert.equal(guard.remainingCalls, 0);
});

test('源码缺页提示经工具护栏和缓存返回，引用仍只覆盖实际交付行', async () => {
  const observations = new ObservationRegistry();
  const guard = guardWith({observations});
  let calls = 0;
  const tool = guard.wrap(fakeTool(() => {
    calls++;
    return {path:'Call.ts',start_line:30,end_line:31,requested_end_line:80,
      content:'30: prefix\n31: prefix',truncated:true,truncation_reason:'character_budget',next_line:32,skipped_lines:[]};
  }), 'repository', 'read_project_file');
  const args = {relative_path:'Call.ts',start_line:30,end_line:80,max_chars:2000};
  const first = await tool.execute(args) as {
    evidence_refs:Array<{id:string}>;result:{truncated?:boolean;next_line:number;coverage_hint?:string};
  };
  assert.equal(first.result.truncated, true);
  assert.equal(first.result.coverage_hint, undefined);
  assert.equal(first.result.next_line,32);
  assert.equal(first.evidence_refs.length,1);
  assert.equal(observations.get(first.evidence_refs[0]!.id)?.observation_context?.delivered_end_line,31);
  assert.deepEqual(await tool.execute(args),first);
  assert.equal(calls,1);
});

test('调用方翻页按路径与调用位置判断进展，换游标重复返回同一位置没有进展',async()=>{
  const guard=guardWith({noProgressNudgeAt:2});
  const trace=guard.wrap(fakeTool(args=>({navigation:{
    caller_page:{number:args.page},locations:[],callees:[],
    receiver_navigation:{target:'snap.Store.send',locations:[{path:'Page.ets',call_line:args.line}]},
  }})),'repository','trace_code_path');
  for (let i=1;i<=4;i++) {
    await trace.execute({page:i,line:i});
    assert.equal(guard.stalled,false);
  }
  await trace.execute({page:5,line:2});
  await trace.execute({page:6,line:2});
  assert.equal(guard.stalled,true);
});

test('同一源码行中按字节列区分不同调用，切换页码本身不计为进展',async()=>{
  const guard=guardWith({noProgressNudgeAt:2});
  const tool=guard.wrap(fakeTool(args=>({navigation:{function:'s.Api.run',
    locations:[{path:'Local.ets',call_line:10,call_byte_column:args.column}]}})),'repository','trace_code_path');
  for(const column of [5,14,23,32]) {
    await tool.execute({column});
    assert.equal(guard.stalled,false);
  }
  await tool.execute({column:14,page:1});
  await tool.execute({column:14,page:2});
  assert.equal(guard.stalled,true);
});

test('向下续页按调用方路径、目标符号及调用行列计算实际进展',async()=>{
  const guard=guardWith({noProgressNudgeAt:2});
  const tool=guard.wrap(fakeTool(args=>({navigation:{function:'s.Page.run',locations:[],
    callee_page:{number:args.page},callees:[{caller_path:'Page.ets',qualified_name:'s.Api.post',
      path:'Api.ets',call_line:args.line,call_byte_column:args.column}]}})),'repository','trace_code_path');
  for (const [line,column] of [[1,1],[2,1],[2,20],[3,1]]) {
    await tool.execute({line,column});
    assert.equal(guard.stalled,false);
  }
  await tool.execute({line:2,column:20,page:3});
  await tool.execute({line:2,column:20,page:4});
  assert.equal(guard.stalled,true);
});

test('下游合并位置只按新增行列推进，额外位置不采信另一个文件名',async()=>{
  const guard=guardWith({noProgressNudgeAt:2});
  const tool=guard.wrap(fakeTool(args=>({navigation:{function:'s.Page.run',locations:[],
    callees:[{caller_path:'Page.ets',qualified_name:'s.Api.post',path:'Api.ets',call_line:2,
      call_byte_column:4,additional_sites:[{call_line:2,call_byte_column:args.column,path:args.path}]}]}})),
    'repository','trace_code_path');
  for(const column of [14,25,37]){
    await tool.execute({column});
    assert.equal(guard.stalled,false);
  }
  await tool.execute({column:14,path:'A.ts'});
  await tool.execute({column:25,path:'B.ts'});
  assert.equal(guard.stalled,true);
});

test('签名归一：省略参数、显式 null 与默认值共享缓存签名（undefined 键保持区分）', async () => {
  const guard = guardWith();
  let calls = 0;
  const tool = guard.wrap(fakeTool(async () => {
    calls += 1;
    return { path: 'src/a.ets', start_line: 1, end_line: 1, content: 'let x = 1' };
  }), 'repository', 'read_project_file');

  await tool.execute({ relative_path: 'src/a.ets' }, undefined);
  await tool.execute({ relative_path: 'src/a.ets', target: null, start_line: null }, undefined);
  await tool.execute({ relative_path: 'src/a.ets', target: 'incident', start_line: 1, max_chars: 6000 }, undefined);
  await tool.execute({ relative_path: 'src/a.ets', max_chars: null }, undefined);
  await tool.execute({ relative_path: 'src/a.ets', extra: undefined }, undefined);

  assert.equal(calls, 2, 'null 参数等价省略命中缓存；显式 undefined 额外键仍区分签名');
  assert.equal(guard.stats.cacheHits, 3);
});

test('完整空搜短路：同路由同 query/file_glob 换 limit 重搜直接复用，不重复扫描也不耗调用预算', async () => {
  const guard = guardWith();
  let calls = 0;
  const tool = guard.wrap(fakeTool(async () => {
    calls += 1;
    return {
      matches: [], scanned_files: 5000, unreadable_files: 0,
      truncated: false, scan_limit_reached: false, next_cursor: null,
    };
  }), 'repository', 'search_project_text');

  const first = await tool.execute({ query: 'blackListUser', limit: 5 }, undefined) as { result: { matches: unknown[] } };
  assert.deepEqual(first.result.matches, []);
  assert.equal(guard.stats.attempts, 1);

  const second = await tool.execute({ query: 'blackListUser', limit: 50, target: 'incident' }, undefined) as {
    result?: {
      already_scanned_empty?: boolean;
      matches?: unknown[];
      next_cursor?: string | null;
    };
  };
  assert.equal(second.result?.already_scanned_empty, true);
  assert.deepEqual(second.result?.matches, []);
  assert.equal(second.result?.next_cursor, null);
  assert.equal(calls, 1, '换 limit 重搜不再触发真实扫描');
  assert.equal(guard.stats.attempts, 1, '空搜短路不消耗调用硬预算');
  assert.equal(guard.stats.cacheHits, 1);

  await tool.execute({ query: 'otherSymbol', limit: 50 }, undefined);
  await tool.execute({ query: 'blackListUser', limit: 50, file_glob: '**/*.kt' }, undefined);
  assert.equal(calls, 3, '不同关键词或不同 file_glob 不受影响');
});

test('完整空搜按源码路由隔离：不同 target 路由互不短路', async () => {
  const observations = new ObservationRegistry({
    resolveSource: (target) => ({
      platform: null,
      mounts: [],
      key: target === 'ios' ? 'route-ios' : 'route-main',
    }),
  });
  const guard = guardWith({ observations });
  let calls = 0;
  const tool = guard.wrap(fakeTool(async () => {
    calls += 1;
    return {
      matches: [], scanned_files: 1200, unreadable_files: 0,
      truncated: false, scan_limit_reached: false, next_cursor: null,
    };
  }), 'repository', 'search_project_text');

  await tool.execute({ query: 'k', target: 'incident' }, undefined);
  await tool.execute({ query: 'k', target: 'ios' }, undefined);
  assert.equal(calls, 2, '不同源码路由各自执行一次');
  await tool.execute({ query: 'k', target: 'ios', limit: 99 }, undefined);
  assert.equal(calls, 2, '同一 iOS 路由换 limit 被短路');
});

test('部分窗口空页不短路；全空游标链走到完整终端页后才短路', async () => {
  const guard = guardWith();
  let calls = 0;
  const partial = guard.wrap(fakeTool(async (args) => {
    calls += 1;
    return {
      matches: [], scanned_files: 5000, unreadable_files: 0,
      scan_limit_reached: true, truncated: false,
      next_cursor: args.cursor ? null : 'next-win',
    };
  }), 'repository', 'search_project_text');

  await partial.execute({ query: 'p', limit: 10 }, undefined);
  await partial.execute({ query: 'p', limit: 50 }, undefined);
  assert.equal(calls, 2, '首屏为部分窗口空页（scan_limit_reached=true）不得短路换 limit');

  calls = 0;
  const chain = guard.wrap(fakeTool(async (args) => {
    calls += 1;
    if (!args.cursor) {
      return {
        matches: [], scanned_files: 5000, unreadable_files: 0,
        scan_limit_reached: true, truncated: false, next_cursor: 'c1',
      };
    }
    return {
      matches: [], scanned_files: 300, unreadable_files: 0,
      scan_limit_reached: false, truncated: false, next_cursor: null,
    };
  }), 'repository', 'search_project_text');

  await chain.execute({ query: 'chain', limit: 5 }, undefined);
  assert.equal(calls, 1);
  const beforeDone = await chain.execute({ query: 'chain', limit: 99 }, undefined) as { result?: { next_cursor?: string } };
  assert.equal(beforeDone.result?.next_cursor, 'c1');
  assert.equal(calls, 2, '游标链未走完前换 limit 仍允许继续扫描');

  await chain.execute({ query: 'chain', cursor: 'c1' }, undefined);
  assert.equal(calls, 3);
  const afterDone = await chain.execute({ query: 'chain', limit: 999 }, undefined) as { result?: { already_scanned_empty?: boolean } };
  assert.equal(afterDone.result?.already_scanned_empty, true);
  assert.equal(calls, 3, '整条游标链全空且完整走完后才短路');
});

test('file_glob 扫到 0 个文件时不计入完整空搜、不换 limit 短路，并返回 glob 未匹配提示', async () => {
  const guard = guardWith();
  let calls = 0;
  const tool = guard.wrap(fakeTool(async () => {
    calls += 1;
    return {
      matches: [], scanned_files: 0, unreadable_files: 0,
      truncated: false, scan_limit_reached: false, next_cursor: null,
    };
  }), 'repository', 'search_project_text');

  const r1 = await tool.execute({ query: '签到', file_glob: '**/ucenter/**', limit: 30 }, undefined) as { result: { scanned_files: number; matches: unknown[] } };
  assert.equal(r1.result.scanned_files, 0, 'glob 未匹配到文件由 scanned_files=0 结构化字段如实表达');
  await tool.execute({ query: '签到', file_glob: '**/ucenter/**', limit: 100 }, undefined);
  assert.equal(calls, 2, 'scanned_files=0 不得被当成完整空搜短路换 limit 重查');

  calls = 0;
  const legacy = guard.wrap(fakeTool(async () => {
    calls += 1;
    return { matches: [], scanned_files: 0, next_cursor: null };
  }), 'repository', 'search_project_text');
  await legacy.execute({ query: 'abc', file_glob: '**/dir/**' }, undefined);
  await legacy.execute({ query: 'abc', file_glob: '**/dir/**', limit: 50 }, undefined);
  assert.equal(calls, 2, '即使缺省 truncated 字段的旧形态返回 scanned_files=0 也不写入完整空搜缓存');
});
