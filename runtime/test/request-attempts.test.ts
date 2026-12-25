import assert from 'node:assert/strict';
import test from 'node:test';
import {validateFinalAnswer} from '../src/diagnosis/final-answer-validator.js';
import {ObservationRegistry} from '../src/diagnosis/observations.js';
import {
  ambiguousAttempts, asksForOneAttempt, comparisonRelation, conflictingReference, matchesRequest, requestNoteSupported, requestTarget, requestTargets,
} from '../src/diagnosis/request-evidence.js';

const incident = '排查线上失败 requestId=op-04';
const first = requestTarget([incident+' attempt=1'])!;
const second = requestTarget([incident+' attempt=2'])!;
const both = incident+' 对比 attempt=1 与 attempt=2 的失败原因';
const triple = requestTarget([incident+' trace_id=flow-9 attempt=2'])!;
const entry = {requestId:'op-04',attempt:2,traceId:'flow-9',branch:'FULL'};

test('更正尝试序号时沿用明确的请求范围，前导零保留，日志与对照不切换目标',()=>{
  assert.equal(first.field,'requestId+attempt');
  assert.equal(triple.field,'requestId+traceId+attempt');
  assert.deepEqual(requestTargets([both]),[first,second]);
  assert.deepEqual(requestTarget([both,'更正，只看 attempt=2。\nERROR attempt=1','继续']),second);
  assert.deepEqual(requestTarget([incident+' attempt=1','更正，不是 attempt=1 而是 attempt=2']),second);
  assert.notDeepEqual(requestTarget([incident+' attempt=02']),second);
  assert.deepEqual(requestTargets([both,'换个问题，attempt=2']),[]);
  assert.deepEqual(requestTargets(['对比线上 requestId=x 和 requestId=y','继续，只看 attempt=2']),[]);
  assert.deepEqual(requestTargets(['更正，attempt=2']),[]);
});

test('目标编号、链路、序号必须同一条记录共现，旧快照与多条记录不得补齐组合',()=>{
  const cases: [Record<string,unknown>[],boolean][] = [
    [[entry],true],[[{_source:entry}],true],[[{msg:'ERROR attempt=2 requestId=op-04 traceId=flow-9'}],true],
    [[{...entry,attempt:20}],false],[[{...entry,attempt:'02'}],false],[[{...entry,attempt:undefined}],false],
    [[{requestId:'op-04',traceId:'flow-9'},{attempt:2}],false],
    [[{requestId:'op-04',traceId:'flow-9',msg:'attempt=2'}],false],
    [[{msg:'requestId=op-04 traceId=flow-9\nattempt=2'}],false],
    [[{events:[{requestId:'op-04',traceId:'flow-9'},{attempt:2}]}],false],
    [[{...entry,attempt:1},{...entry,traceId:'flow-90'}],false],
    [[{...entry,msg:'attempt=1'}],false],
  ];
  for (const [logs,ok] of cases) {
    const registry = new ObservationRegistry({targetRequests:[triple]});
    const result = registry.capture('query',{query:'requestId=op-04 attempt=2'}, {logs});
    assert.doesNotMatch(JSON.stringify(result),/attempt_keys|attempt_markers|request_hashes/);
    assert.doesNotMatch(JSON.stringify(registry.snapshot()),/op-04|flow-9|FULL/);
    const restored = ObservationRegistry.restore(registry.snapshot());
    assert.equal([...restored.entries.values()].some(row=>matchesRequest(row,triple)),ok,JSON.stringify(logs));
  }
  const registry = new ObservationRegistry();
  registry.capture('consult_compass',{}, {status:'completed',conclusion:'requestId=op-04 traceId=flow-9\nattempt=2'});
  assert.ok(!matchesRequest([...registry.entries.values()][0],triple));
  assert.ok(!matchesRequest({kind:'log',source:'mcp:query',location:null,id:'old',
    observation_context:{request_hashes:[second.hash,requestTarget([incident+' traceId=flow-9'])!.hash]}},triple));
});

test('混合组逐条分配重试依据，不能交换引用、复用旧尝试或将对照项写成已支持的主因',()=>{
  const registry = new ObservationRegistry({targetRequests:[first,second]});
  registry.capture('query',{}, {logs:[entry,{...entry,attempt:1,branch:'DENIED'}]});
  const [one,two,group] = [...registry.entries.values()];
  assert.match(one!.location!,/第2行/);
  assert.match(two!.location!,/第1行/);
  assert.ok(matchesRequest(two,second) && matchesRequest(two,triple));
  assert.ok(!matchesRequest(group,first) && !matchesRequest(group,second));
  // 行内交换配对由 conflictingReference 领域函数负责（主终稿校验只查 target 哈希覆盖集合）
  const cr = (a:string,b:string) => conflictingReference('判定：已定位\nattempt=1 '+a+'\nattempt=2 '+b, id=>registry.get(id), false, requestTargets([both]));
  assert.equal(!cr(one!.id,two!.id), true);
  assert.ok(cr(two!.id,one!.id));
  for (const id of [one!.id,group!.id]) {
    assert.equal(validateFinalAnswer('判定：已定位\n现场断网 '+id,registry,{targetRequests:[second]}).ok,false);
  }
  const note = {text:'attempt=1 权限失败',evidence_ids:[one!.id]};
  assert.ok(requestNoteSupported(note,[second],id=>registry.get(id)));
  assert.ok(!requestNoteSupported({...note,status:'supported'},[second],id=>registry.get(id)));
  assert.ok(!requestNoteSupported({...note,text:'attempt=2 失败'},[second],id=>registry.get(id)));
});

test('不同尝试且不同分支才提示冲突，区分组内、跨次查询、明确尝试和仅状态变化',()=>{
  const selected = requestTargets([incident]);
  const before = {...entry,attempt:1,branch:'DENIED'};
  for (const split of [false,true]) {
    const registry = new ObservationRegistry({targetRequests:selected});
    for (const logs of split ? [[before],[entry]] : [[before,entry]]) registry.capture('query',{}, {logs});
    const restored = ObservationRegistry.restore(registry.snapshot());
    assert.equal(ambiguousAttempts(selected,restored.entries.values()),true);
    assert.equal(ambiguousAttempts([second],restored.entries.values()),false);
    assert.equal(ambiguousAttempts(requestTargets(['线上 requestId=op-040']),restored.entries.values()),false);
  }
  for (const row of [{...entry,attempt:1},{...entry,branch:'DENIED',httpCode:500},{...entry,requestId:'other'}]) {
    const registry = new ObservationRegistry({targetRequests:selected});
    registry.capture('query',{}, {logs:[before,row]});
    assert.equal(ambiguousAttempts(selected,registry.entries.values()),false);
  }
  assert.ok(asksForOneAttempt('本次能确定唯一原因吗？'));
  assert.ok(!asksForOneAttempt('这次请对比各自原因'));
});

test('明确指定一次重试时，分组观测不把同编号的其他尝试暴露为当前候选', () => {
  const registry = new ObservationRegistry({targetRequests:[second]});
  registry.capture('query',{}, {logs:[entry,{...entry,attempt:1,branch:'DENIED'}]});
  const rows = [...registry.entries.values()];
  assert.equal(rows.filter(row => matchesRequest(row,second)).length,1);
  assert.equal(rows.filter(row => matchesRequest(row,first)).length,0);

  const scoped = new ObservationRegistry({targetRequests:[second],topicId:'topic-a'});
  const result = scoped.capture('query',{}, {logs:[entry,{...entry,attempt:1,branch:'DENIED'}]}) as {
    evidence_refs:Array<{id:string;location:string}>;
  };
  const attemptRefs = result.evidence_refs.filter(ref=>/\+attempt 第\d+行/.test(ref.location));
  assert.equal(attemptRefs.length,1);
  assert.match(attemptRefs[0]!.location,/第1行/);
  const snapshot = scoped.snapshot();
  const corrected = ObservationRegistry.restore(snapshot,{targetRequests:[first],topicId:'topic-a'});
  assert.equal([...corrected.entries.values()].filter(row=>matchesRequest(row,first)).length,1);
  const switched = ObservationRegistry.restore(snapshot,{targetRequests:[first],topicId:'topic-b'});
  assert.equal([...switched.entries.values()].filter(row=>matchesRequest(row,first)).length,0);
});

test('更正已指定的尝试时仅恢复对应行，跨话题、过期序号和同组其他请求不激活',()=>{
  const registry = new ObservationRegistry({targetRequests:[first],topicId:'a'});
  const logs = [{...entry,attempt:1},entry,{...entry,attempt:3},{...entry,requestId:'other'}];
  const output = registry.capture('query',{}, {logs});
  const snapshot = JSON.parse(JSON.stringify(registry.snapshot()));
  assert.doesNotMatch(JSON.stringify(output),/deferred_attempts|request_hashes|第2行/);
  assert.doesNotMatch(JSON.stringify(snapshot),/op-04|flow-9|FULL|other/);
  const restore = (topicId:string, target=second) => [...ObservationRegistry.restore(snapshot,
    {topicId,targetRequests:[target]}).entries.values()].filter(row=>matchesRequest(row,target));
  const direct = new ObservationRegistry({targetRequests:[second]});
  direct.capture('query',{}, {logs});
  assert.deepEqual(restore('a'),[...direct.entries.values()].filter(row=>matchesRequest(row,second)));
  assert.equal(restore('a').length,1);
  assert.equal(restore('a',requestTarget([incident+' attempt=4'])!).length,0);
  assert.equal(restore('b').length,0);
  assert.equal(restore('a',requestTarget(['线上失败 requestId=other attempt=2'])!).length,0);
});

test('大组最后一行也参与冲突核对，按字段保存有限摘要，排除状态变化',()=>{
  const selected = requestTargets([incident]);
  for (const field of ['branch','reasonCode','error_code','biz-code','httpCode','statusCode']) {
    const logs = Array.from({length:100},(_,i)=>({requestId:'op-04',attempt:i+1,[field]:i===99?2:1}));
    for (const ordered of [logs,[...logs].reverse()]) {
      const registry = new ObservationRegistry({targetRequests:selected});
      registry.capture('query',{}, {logs:ordered});
      const restored = ObservationRegistry.restore(registry.snapshot());
      const group = [...restored.entries.values()].at(-1)!;
      const markers = group.observation_context?.attempt_markers ?? [];
      assert.ok(Array.isArray(markers) && markers.length<=3);
      assert.equal(ambiguousAttempts(selected,[group]),!['httpCode','statusCode'].includes(field),field);
    }
  }
});

test('对照行的尝试序号未知时保留未知，缺失编号也不推断其他请求', () => {
  assert.equal(comparisonRelation('requestId=op-04 attempt=1', [second]), 'same_request_other_attempt');
  assert.equal(comparisonRelation('requestId=op-04', [second]), 'same_request_attempt_unknown');
  assert.equal(comparisonRelation('requestId=op-04 attempt=1 attempt=2', [second]), 'same_request_attempt_unknown');
  assert.equal(comparisonRelation('requestId=op-04 attempt=2', [first, second]), 'additional_match');
  assert.equal(comparisonRelation('attempt=1', [second]), 'comparison_only');
  assert.equal(comparisonRelation(undefined, [second]), 'comparison_only');
});
