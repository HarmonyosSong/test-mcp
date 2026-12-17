import assert from 'node:assert/strict';
import test from 'node:test';
import { matchesRequest, requestTarget } from '../src/diagnosis/request-evidence.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';

const primary = '排查线上失败 requestId=R-977。';
const request = requestTarget([primary])!;

test('从原问题和更正中选择唯一目标，跟随追问，不让粘贴的错误行切换目标', () => {
  assert.ok(request);
  assert.deepEqual(requestTarget([primary+'\nERROR requestId=WRONG','继续，能结案吗？']),request);
  assert.deepEqual(requestTarget(['更正，本次 request_id：R-977的根因是什么？']),request);
  assert.notDeepEqual(requestTarget([primary,'更正，本次失败 requestId=r-977']),request);
  for (const next of ['只问实现，失败分支是什么？','换个问题，白屏', '对比线上 requestId=A 和 requestId=B',
    '线上 requestId=A, requestId=B', 'ERROR requestId=B 失败', '线上报错 requestId=null']) {
    assert.equal(requestTarget([primary,next]),undefined,next);
  }
});

test('只认日志返回记录，精确匹配同名字段；不以查询入参、相似串或源码字面量证明现场', () => {
  for (const [row,ok] of [
    [{request_id:'R-977'},true], [{traceId:'R-977'},false], [{requestId:'R-9770'},false],
    [{requestId:'r-977'},false], [{msg:'ERROR requestId=R-977.o'},false],
    [{msg:'ERROR requestId=R-977, denied'},true], [{msg:'ERROR requestId=R-977+4'},false],
    [{msg:'ERROR other_requestId=R-977'},false], [{msg:'failed'},false],
  ] as const) {
    const registry = new ObservationRegistry();
    const result = registry.capture('query',{query:'requestId=R-977'},{logs:[row]});
    const [entry] = registry.entries.values();
    assert.ok(entry);
    assert.equal(matchesRequest(entry,request),ok,JSON.stringify(row));
    assert.doesNotMatch(JSON.stringify(result),/request_hashes/);
    assert.doesNotMatch(JSON.stringify(registry.snapshot()),/R-977/);
    assert.equal(validateFinalAnswer('判定：已定位\n失败 '+entry.id,registry,{question:primary}).ok,ok);
  }
  const registry = new ObservationRegistry();
  registry.capture('read_project_file',{}, {path:'Player.ts',start_line:1,content:'requestId=R-977'});
  const [source] = registry.entries.values();
  assert.equal(matchesRequest(source,request),false);
  assert.equal(validateFinalAnswer('判定：已定位\n见 '+source!.id,registry,{question:primary}).ok,false);
});

test('截断日志行、只传前缀和伪造解析结果不能把相似请求归为同一次', () => {
  const original = 'ERROR requestId=R-9770';
  const prefix = original.slice(0,-1);
  for (const [input,excerpt] of [[original,prefix],[prefix,prefix],[original,'ERROR requestId=R-977 denied']]) {
    const registry = new ObservationRegistry({inputTexts:[primary+'\n'+original]});
    registry.capture('parse_hilog',{log_text:input},{error_lines:[{line:1,excerpt}]});
    assert.equal([...registry.entries.values()].some(entry=>matchesRequest(entry,request)),false);
  }
});

test('混合结果单独标注目标行，恢复快照后不混用整个分组或同值的另一种编号', () => {
  const targetRequest = requestTarget(['现场故障 traceId=T-99']);
  assert.ok(targetRequest);
  const registry = new ObservationRegistry({targetRequests:[targetRequest]});
  const logs = Array.from({length:100},(_,i)=>({traceId:'T-'+i}));
  registry.capture('search_both_logs',{}, {logcenter:{logs},cloud:{logs:[{requestId:'T-99'}]}});
  const restored = ObservationRegistry.restore(registry.snapshot());
  const [center,group,cloud] = restored.entries.values();
  assert.ok(matchesRequest(center,targetRequest));
  assert.match(center!.location!,/第100行/);
  assert.ok(!matchesRequest(group,targetRequest));
  assert.ok(!matchesRequest(cloud,targetRequest));
  assert.ok(!matchesRequest(group,requestTarget(['现场故障 traceId=T-1'])!));
});

test('多次尝试按提问顺序选择，后续更正可收窄范围，不自动合并两种 ID', async () => {
  const {requestTargets,suppliedLogBlock} = await import('../src/diagnosis/request-evidence.js');
  const q = '对比线上 requestId=R-977 与重试 requestId=R-9770';
  const other = requestTarget(['排查线上失败 requestId=R-9770'])!;
  assert.deepEqual(requestTargets([q,'继续']),[request,other]);
  assert.deepEqual(requestTargets([q,'继续，只看 requestId=R-9770']),[other]);
  assert.deepEqual(requestTargets([q,'更正，不是 requestId=R-977，而是 requestId=R-9770']),[other]);
  assert.deepEqual(requestTargets(['对比线上 requestId=R-977 与 traceId=R-9770']),[]);
  const lines = 'INFO requestId=R-9770 SENT\nERROR requestId=R-977 DENIED';
  assert.equal(suppliedLogBlock(q+'\n'+lines,[request,other]),lines);
  assert.equal(suppliedLogBlock('不要调用工具。'+q+'\n'+lines,[request,other]),undefined);
});

test('正向判定必须逐次有据，交换两行引用即使两个 ID 都真实也要退回', async () => {
  const {requestTargets} = await import('../src/diagnosis/request-evidence.js');
  const question = '对比线上 requestId=R-977 与重试 requestId=R-9770';
  const targetRequests = requestTargets([question]);
  const registry = new ObservationRegistry({targetRequests});
  const logs = [{requestId:'R-9770',msg:'SENT'}, {requestId:'R-977',msg:'DENIED'}, {msg:'unknown'}];
  registry.capture('query',{}, {logs});
  const [a,b,group] = registry.entries.values();
  assert.match(a!.location!,/第2行/);
  assert.match(b!.location!,/第1行/);
  const partial = '判定：已定位\nrequestId=R-977 '+a!.id;
  assert.equal(validateFinalAnswer(partial+' '+group!.id,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(partial+'\nrequestId=R-9770 '+b!.id,registry,{question}).ok,true);
  const swapped = '判定：已定位\nrequestId=R-977 '+b!.id+'\nrequestId=R-9770 '+a!.id;
  assert.equal(validateFinalAnswer(swapped,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(swapped.replace('已定位','证据不足'),registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(partial+' '+b!.id,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(swapped.replace('R-977 ','R-977 不是网络问题 '),registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(partial+'，另一次请求仅供对照 '+b!.id,registry,{question}).ok,true);
  assert.equal(validateFinalAnswer('判定：证据不足\n'+a!.id+'，重试没有记录。',registry,{question}).ok,true);
});

test('问远端处理结果时，正文承认无法确认就不能按已定位放出', () => {
  const registry = new ObservationRegistry();
  registry.capture('query',{}, {logs:[{requestId:'R-977',msg:'SENT'}]});
  const [entry] = registry.entries.values();
  const question = '继续，requestId=R-977 能否断言服务端已创建订单？';
  const body = '判定：已定位\n无法断言服务端已创建订单。'+entry!.id;
  assert.equal(validateFinalAnswer(body,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(body.replace('已定位','证据不足'),registry,{question}).ok,true);
  assert.equal(validateFinalAnswer(body,registry,{question:primary}).ok,true);
});

test('预读只接受单一明确的仓库相对路径，忽略日志中的路径与其他版本', async () => {
  const {requestedSourcePath} = await import('../src/diagnosis/request-evidence.js');
  assert.equal(requestedSourcePath('请分别核对 src/submit.ts 的分支。\nERROR unrelated.ts'),'src/submit.ts');
  for (const lead of ['请读 /src/submit.ts','请读 ../src/submit.ts','请读 a.ts 和 b.ts','请勿读 a.ts',
    '请读 4.1.0 的 a.ts','看 https://example.com/a.ts','只看日志\nERROR a.ts']) {
    assert.equal(requestedSourcePath(lead),undefined,lead);
  }
});

test('字面分支条件必须能在本轮完整引用的源码中找到，未完整交付的文件不做反向推断', () => {
  for (const partial of [false,true]) {
    const registry = new ObservationRegistry({targetRequests:[request]});
    registry.capture('read_project_file',{}, {
      path:'Player.ts',start_line:1,end_line:1,total_lines:partial ? 2 : 1,
      content:'1: if (!online) return "NET_DOWN";',truncated:false,
    });
    registry.capture('query',{}, {logs:[{requestId:'R-977',msg:'NET_DOWN'}]});
    const refs = [...registry.entries.keys()].join(' ');
    const check = (claim:string) => validateFinalAnswer('判定：已定位\n'+claim+' '+refs,registry,{question:primary});
    assert.equal(check('命中 `!online`').ok,true);
    assert.equal(check('命中 `!isNetworkAvailable`').ok,partial);
    assert.equal(check('命中 `if (!Online)`').ok,partial);
    assert.equal(check('不是 `!offline`，而是 `!online`').ok,true);
    assert.doesNotMatch(JSON.stringify(registry.snapshot()),/online/);
    assert.equal(ObservationRegistry.restore(registry.snapshot()).sourceIdentifiers([...registry.entries.keys()][0]!),undefined);
  }
});

test('用户禁止自动查证时跳过粘贴日志和文件预读', async () => {
  const {suppliedLogBlock,requestedSourcePath} = await import('../src/diagnosis/request-evidence.js');
  for (const veto of ['别帮我查','请勿使用工具','不要再自动调用工具','不用读文件','禁止解析']) {
    const question = veto+'。排查线上 requestId=R-977，请核对 Player.ts 。\nERROR requestId=R-977 NET_DOWN';
    assert.equal(suppliedLogBlock(question,[request]),undefined,veto);
    assert.equal(requestedSourcePath(question),undefined,veto);
  }
});

test('不一定触发某分支的解释不算确定性复现', () => {
  const registry = new ObservationRegistry();
  registry.capture('read_project_file',{}, {path:'Player.ts',content:'if (!online) return;'});
  const [id] = registry.entries.keys();
  const question = '本地最小复现，为什么有时会返回？';
  const text = '判定：信息查询\n该输入不一定触发返回分支 '+id;
  assert.equal(validateFinalAnswer(text,registry,{question}).ok,true);
  assert.equal(validateFinalAnswer(text.replace('不一定','一定'),registry,{question}).ok,false);
});

const pairedQuestion = '线上故障 requestId=R-977，trace_id=T-4，请定位直接原因。';
const pairedTarget = requestTarget([pairedQuestion])!;

test('同次请求双编号按字段配对，保留大小写与追问范围，不把跨类型对比作为同一次请求', () => {
  assert.equal(pairedTarget.field, 'requestId+traceId');
  assert.deepEqual(requestTarget(['排查线上 TRACE-ID=T-4, request_id=R-977', '继续，能关单吗']), pairedTarget);
  assert.notDeepEqual(requestTarget(['故障 traceId=T-4 requestId=r-977']), pairedTarget);
  assert.notDeepEqual(requestTarget(['故障 requestId=T-4 traceId=R-977']), pairedTarget);
  assert.equal(requestTarget(['分别排查线上 requestId=R-977 和 traceId=T-4']), undefined);
  assert.equal(requestTarget(['排查线上 requestId=R-977 或 traceId=T-4']), undefined);
});

test('两条不同记录各命中一个编号不能拼接，日志与协查必须保留记录边界', async () => {
  const {requestNoteSupported} = await import('../src/diagnosis/request-evidence.js');
  const cases: Array<[Record<string, unknown>[],boolean]> = [
    [[{requestId:'R-977', traceId:'T-4'}],true],
    [[{trace_id:'T-4', 'request-id':'R-977'}],true],
    [[{msg:'ERROR requestId=R-977 trace_id=T-4'}],true],
    [[{msg:'ERROR requestId=R-977\nERROR traceId=T-4'}],false],
    [[{events:[{requestId:'R-977'},{traceId:'T-4'}]}],false],
    [[{requestId:'R-977', traceId:'T-40'}, {requestId:'R-9770',traceId:'T-4'}],false],
    [[{requestId:'R-977'}, {traceId:'T-4'}],false],
    [[{requestId:'R-977', traceId:'T-4', msg:'requestId=R-9770'}],false],
    [[{requestId:'R-9770',traceId:'T-4'},{requestId:'R-977', traceId:'T-4'}],true],
  ];
  for (const [logs, ok] of cases) {
    const registry = new ObservationRegistry({targetRequests:[pairedTarget]});
    const tool = registry.capture('query',{query:pairedQuestion},{logs});
    assert.doesNotMatch(JSON.stringify(tool),/request_hashes/);
    assert.doesNotMatch(JSON.stringify(registry.snapshot()),/R-977|T-4/);
    const restored = ObservationRegistry.restore(registry.snapshot());
    const ids = [...restored.entries.keys()];
    assert.equal(ids.some(id => matchesRequest(restored.get(id),pairedTarget)),ok,JSON.stringify(logs));
    for (const label of ['已定位','可能定位']) {
      assert.equal(validateFinalAnswer('判定：'+label+'\n现场记录 '+ids.join(' '),restored,{question:pairedQuestion}).ok,ok);
    }
    const item = {text:'requestId=R-977、traceId=T-4 的原因',evidence_ids:ids};
    assert.equal(requestNoteSupported(item,[pairedTarget],id => restored.get(id)), ok);
    assert.equal(requestNoteSupported({...item,status:'supported',text:'权限问题'},[pairedTarget],id => restored.get(id)), ok);
    assert.equal(requestNoteSupported({...item,status:'pending'},[pairedTarget],id => restored.get(id)), true);
  }
  for (const separator of [' ', '\n']) {
    const registry = new ObservationRegistry();
    registry.capture('consult_compass',{}, {status:'completed',conclusion:'requestId=R-977'+separator+'traceId=T-4'});
    assert.equal(matchesRequest([...registry.entries.values()][0], pairedTarget), separator === ' ');
  }
});

test('混合日志精确引用两编号同时匹配的行，旧分组与单编号引用不自动升级', () => {
  const registry = new ObservationRegistry({targetRequests:[pairedTarget]});
  const logs = [{requestId:'R-977', traceId:'T-40'}, {requestId:'R-977', traceId:'T-4'}];
  registry.capture('query',{}, {logs});
  const [selected,group] = registry.entries.values();
  assert.match(selected!.location!, /第2行/);
  assert.equal(matchesRequest(selected,pairedTarget),true);
  assert.equal(matchesRequest(group,pairedTarget),false);
  assert.equal(matchesRequest(group,request),true);
  const legacy = {...selected!,observation_context:{request_hashes:[request.hash,requestTarget(['现场 traceId=T-4'])!.hash]}};
  assert.equal(matchesRequest(legacy,pairedTarget),false);
  assert.equal(matchesRequest({...selected!, observation_context:{...selected!.observation_context,truncated:true}},pairedTarget),false);
});

test('双编号即使全文引用正确，结论所在行的错误引用也须纠正，保留有据的反例', async () => {
  const {requestNoteSupported} = await import('../src/diagnosis/request-evidence.js');
  const registry = new ObservationRegistry({targetRequests:[pairedTarget]});
  for (const traceId of ['T-4','T-40']) {
    registry.capture('dsl_search',{}, {hits:[{_source:{requestId:'R-977',traceId}}]});
  }
  const [right, wrong] = [...registry.entries.keys()];
  const check = (id:string) => validateFinalAnswer('判定：已定位\nrequestId=R-977 traceId=T-4 被拦截 '+id+'\n附录 '+right,registry,{question:pairedQuestion});
  assert.ok(check(right!).ok);
  assert.equal(check(wrong!).ok,false);
  const other = {text:'requestId=R-977 traceId=T-40 被拦截', evidence_ids:[wrong!]};
  assert.ok(requestNoteSupported(other,[pairedTarget],id => registry.get(id)));
  assert.equal(requestNoteSupported({...other,status:'supported'},[pairedTarget],id => registry.get(id)),false);
});

test('没有日志时只预读首行明确要求读取的唯一文件，排除示例与限制条件',async () => {
  const {directSourceRead} = await import('../src/diagnosis/request-evidence.js');
  assert.equal(directSourceRead('请读取 src/Entry.ts 后解释原因。'), 'src/Entry.ts');
  for (const q of ['请读 src/Entry.ts 和 B.ts','请读 ../Entry.ts','不要读取 Entry.ts','请读源码。\nERROR Entry.ts',
    '只根据描述，读 Entry.ts 能定位吗','请读当前版本 Entry.ts','举例，读取 Entry.ts','只看日志，请读 Entry.ts']) {
    assert.equal(directSourceRead(q),undefined,q);
  }
});
