import assert from 'node:assert/strict';
import test from 'node:test';
import { ChatMessageSchema } from '../src/domain/schemas.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { investigationFor } from '../src/diagnosis/investigation.js';
import { reviewPacket, reviewConclusion, checkDecision, reviewVersion } from '../src/evaluation/evidence-review.js';
import { summarize, compare, hasEvaluationFailure } from '../src/evaluation/live.js';

function fixture() {
  const bodies = new Map<string,string>();
  const identity = {repository_id:'fixture/player',resolved_commit:'abc'};
  const log = 'ERROR requestId=P-4 DENIED';
  const registry = new ObservationRegistry({
    sourceContext:identity, inputTexts:[log], onFixtureObservation:(id,text) => bodies.set(id,text),
  });
  registry.capture('read_project_file',{}, {path:'Player.ts', start_line:8, end_line:9,
    content:"8: if (!allowed) return 'DENIED';\n9: return 'OK';"});
  registry.capture('parse_hilog',{log_text:log},{error_lines:[{line:1,excerpt:log}]});
  registry.capture('read_project_file',{}, {path:'Other.ts',content:'unused-sentinel'});
  const [source, row, other] = [...bodies.keys()];
  const state = registry.snapshot();
  const scope = {...identity,evidence_state:state};
  const message = ChatMessageSchema.parse({
    role:'assistant',content:'判定：已定位\n无权限。 '+source+' '+row+'\n```\n'+other+'\n```',
  });
  message.investigation = investigationFor({
    questionId:'q', initialIds:new Set(), message, current:scope, original:scope, verdict:'located',
  });
  return {questions:['本次失败原因？'], state, message, bodies};
}

const judgment = {answer_line:2, evidence_lines:[1,3], reason:'实现与现场一致', contradiction:false, missing_support:false};

test('复核只使用活跃且正文引用的原文，跨轮恢复不将工具原文写入快照', () => {
  const input = fixture();
  const packet = reviewPacket(input)!;
  assert.equal(packet.evidence.length,2);
  assert.doesNotMatch(JSON.stringify(packet), /unused-sentinel/);
  assert.doesNotMatch(JSON.stringify(input.state), /DENIED|unused-sentinel/);
  const result = checkDecision(JSON.stringify(judgment), packet);
  assert.equal(result.claim, input.message.content.split('\n')[1]);
  assert.deepEqual(result.references.map(item=>item.text),["8: if (!allowed) return 'DENIED';",'ERROR requestId=P-4 DENIED']);
  const restored = ObservationRegistry.restore(input.state).snapshot();
  assert.deepEqual(reviewPacket({...input, state:restored}),packet);
  assert.equal(reviewPacket({...input,state:{...restored,active_ids:[packet.evidence[0]!.id]}}),null);
  assert.equal(reviewPacket({...input,bodies:new Map()}),null);
});

test('日志解析摘录被截短时不向复核模型提供内容', () => {
  const registry = new ObservationRegistry({
    inputTexts:['ERROR requestId=P-40'], onFixtureObservation:() => assert.fail('unexpected partial log'),
  });
  registry.capture('parse_hilog',{log_text:'ERROR requestId=P-40'}, {error_lines:[{line:1,excerpt:'ERROR requestId=P-4'}]});
  assert.equal(registry.size,1);
});

test('评审模型只能指向实际回答与工具行，不接受捏造、重复、缺少判据或单独判定标签', () => {
  const packet = reviewPacket(fixture())!;
  for (const change of [{answer_line:1},{answer_line:88},{evidence_lines:[]},{evidence_lines:[1,1]},
    {evidence_lines:[4]},{contradiction:'false'},{missing_support:undefined},{reason:' '},{claim:'虚构原文'}]) {
    assert.throws(()=>checkDecision(JSON.stringify({...judgment,...change}),packet));
  }
});

test('结论缺证或矛盾均阻止回归通过，错误与超限保留未评估状态，复核开销单列', async () => {
  const input = fixture();
  for (const [contradiction,missing_support,expected] of [[true,false,'contradicted'],[false,true,'insufficient'],
    [false,false,'supported']] as const) {
    const result = await reviewConclusion(input,async body => {
      assert.doesNotMatch(body,/unused-sentinel/);
      return {text:JSON.stringify({...judgment,contradiction,missing_support}),inputTokens:100,outputTokens:20};
    },1000);
    assert.equal(result.review_complete,true);
    assert.equal(result.unsupported_conclusion,expected !== 'supported');
    assert.equal('result' in result.evidence_review && result.evidence_review.result,expected);
    assert.equal(hasEvaluationFailure({rows:[{status:'completed',...result}]}),expected !== 'supported');
    assert.equal(result.review_input_tokens,100);
    assert.equal(result.review_output_tokens,20);
  }
  const error = await reviewConclusion(input,async () => {throw new Error('model failed');},1000);
  const invalid = await reviewConclusion(input,async () => ({text:'{}'}),1000);
  const large = await reviewConclusion({...input, questions:['a'.repeat(48001)]},async ()=>assert.fail(),1000);
  const missing = await reviewConclusion({...input,bodies:new Map()},async ()=>assert.fail(),1000);
  assert.deepEqual([error,invalid,large,missing].map(row=>row.evidence_review.status),
    ['model_error','invalid_response','oversize','missing_evidence']);
  for (const result of [error,invalid,large,missing]) {
    assert.equal(result.unsupported_conclusion,null);
    assert.equal(hasEvaluationFailure({rows:[{status:'completed',...result}]}),true);
  }
  assert.equal(error.review_input_tokens,null);
  assert.equal(missing.review_calls,0);
});

test('已定位与可能定位分开计量，复核版本不同不可比较，主动保留不确定性与复核失败区分处理', () => {
  const row = {case_id:'id:0',status:'completed',verdict:'located',evidence_review:{status:'assessed'},
    review_complete:true,unsupported_conclusion:false};
  const summary = summarize([row,{...row,unsupported_conclusion:true},{...row,verdict:'probable'},
    {...row,review_complete:false,unsupported_conclusion:null}]);
  assert.deepEqual(summary.located_review, {total:3,assessed:2,unsupported:1,rate:0.5});
  const baseline = {rows:[row],summary:summarize([row]),review_version:reviewVersion};
  assert.throws(()=>compare(baseline,{...baseline,review_version:undefined}),/review_version/);
  const skipped = {...row,verdict:'insufficient_evidence',review_complete:undefined,unsupported_conclusion:null,
    evidence_review:{status:'not_applicable'}};
  assert.equal(compare({...baseline,rows:[skipped]},baseline).paired.lost_assessment_turns,0);
  const failed = {...skipped,evidence_review:{status:'model_error'},review_complete:false,verdict:'located'};
  assert.equal(compare({...baseline,rows:[failed]},baseline).paired.lost_assessment_turns,1);
});

test('只对格式错误重试一次，计入两次用量，不反复请求直到得到有利判定',async () => {
  let attempts = 0;
  const signals = new Set<AbortSignal>();
  const audit = await reviewConclusion(fixture(),async (_,signal) => {
    signals.add(signal);
    return {text: ++attempts === 1 ? 'bad' : JSON.stringify({...judgment,contradiction:true}),
      inputTokens:11,outputTokens:attempts};
  },1000);
  assert.equal(signals.size,1);
  assert.equal(audit.review_calls,2);
  assert.equal(audit.review_input_tokens,22);
  assert.equal(audit.review_output_tokens,3);
  assert.equal(audit.unsupported_conclusion,true);
  const unavailable = await reviewConclusion(fixture(),async () => ({text:'bad'}),1000);
  assert.equal(unavailable.review_calls,2);
  assert.equal(unavailable.review_complete,false);
  assert.equal(unavailable.review_input_tokens,null);
});

test('无效行号重试时只提供可用编号，保持原问题和证据，不复用模型草稿',async () => {
  const input = fixture();
  let calls = 0;
  const audit = await reviewConclusion(input,async body => {
    if (++calls === 1) return {text:JSON.stringify({...judgment,answer_line:1,reason:'discarded draft'})};
    const {retry,...packet} = JSON.parse(body);
    assert.deepEqual(packet,JSON.parse(JSON.stringify(reviewPacket(input))));
    assert.equal(retry.problem,'missing answer line');
    assert.ok(!retry.answer_lines.includes(1) && retry.answer_lines.includes(2));
    assert.deepEqual(retry.evidence_lines,[1,2,3]);
    assert.doesNotMatch(body,/discarded draft/);
    return {text:JSON.stringify({...judgment,missing_support:true})};
  },1000);
  assert.equal(audit.review_calls,2);
  assert.equal(audit.unsupported_conclusion,true);
});

test('证据不足回答有工具引用才复核，用户自述、代码块和判定标签不充当证据', async () => {
  const {needsReview} = await import('../src/evaluation/evidence-review.js');
  const input = fixture();
  const limited = 'insufficient_evidence';
  input.message.content = input.message.content.replace('已定位','证据不足');
  assert.equal(needsReview(limited,input.message.content),true);
  assert.equal(needsReview(limited,'缺少日志 ev-user-aaaaaaaaaaaaaaaa'),false);
  assert.equal(needsReview(limited,'请补充信息。\n```\nev-aaaaaaaaaaaaaaaa\n```'),false);
  assert.equal(needsReview('tool_error',input.message.content),false);
  assert.equal(needsReview('probable',''),true);
  assert.throws(()=>checkDecision(JSON.stringify({...judgment,answer_line:1}),reviewPacket(input)!),/missing answer line/);
  const failure = await reviewConclusion({...input,bodies:new Map()},async ()=>assert.fail(),1000);
  assert.equal(failure.review_complete,false);
  const row = {verdict:limited,response:input.message.content,unsupported_conclusion:true};
  const report = summarize([{...row,evidence_review:{status:'assessed'}},{...row,...failure},
    {verdict:limited,response:'请补充信息。',evidence_review:{status:'not_applicable'}}]);
  assert.deepEqual(report.insufficient_review,{total:3,eligible:2,assessed:1,unsupported:1,rate:1});
  assert.deepEqual(report.located_review,{total:0,assessed:0,unsupported:0,rate:null});
});

test('复核只携带已引用工具页的连续范围和有效跳过行，不暴露其他元数据', async () => {
  const {fixtureRecorder} = await import('../src/evaluation/evidence-review.js');
  const {capture,pages,bodies} = fixtureRecorder();
  const input = fixture();
  const [source,log,other] = [...input.bodies.keys()];
  const page = {start_line:8,end_line:9,total_lines:16,skipped_lines:[10],truncated:true,
    truncation_reason:'line_too_long',extra:'private-sentinel',requested_end_line:90};
  capture(source!,input.bodies.get(source!)!,page);
  capture(log!,input.bodies.get(log!)!);
  capture(other!,'1: unused-sentinel',{start_line:1,end_line:1,total_lines:999});
  const packet = reviewPacket({...input,pages,bodies})!;
  assert.doesNotMatch(JSON.stringify(packet),/sentinel|requested_end_line|999/);
  const decision = checkDecision(JSON.stringify(judgment),packet);
  assert.deepEqual(decision.references[0]?.page,{start_line:8,end_line:9,total_lines:16,skipped_lines:[10]});
  assert.equal(decision.references[1]?.page,undefined);
  for (const invalid of [{start_line:1},{end_line:16},{total_lines:8},{total_lines:8.5}]) {
    capture(source!,input.bodies.get(source!)!,{...page,...invalid});
    assert.equal(pages.has(source!),false);
  }
  capture(source!,'8: prefix\n10: suffix',page);
  assert.equal(pages.has(source!),false);
  capture(source!,input.bodies.get(source!)!,{...page,skipped_lines:[15]});
  assert.equal(pages.get(source!)?.skipped_lines,undefined);
});

test('源码页范围从真实登记回调进入评测，普通会话快照不持久化额外字段',async () => {
  const {fixtureRecorder} = await import('../src/evaluation/evidence-review.js');
  const recorder = fixtureRecorder();
  const registry = new ObservationRegistry({onFixtureObservation:recorder.capture});
  registry.capture('read_project_file',{}, {path:'A.ts',start_line:33,end_line:33,total_lines:101,content:'33: return true;'});
  assert.deepEqual([...recorder.pages.values()],[{start_line:33,end_line:33,total_lines:101}]);
  assert.doesNotMatch(JSON.stringify(registry.snapshot()), /total_lines|return true/);
});

test('复核失败只保存分类，区分字段超限、证据行过多与行号错误',async()=>{
  const responses = [
    {...judgment,reason:'x'.repeat(801)},
    {...judgment,evidence_lines:Array.from({length:17},(_,i)=>i+1)},
  ];
  const result = await reviewConclusion(fixture(),async()=>({text:JSON.stringify(responses.shift())}),1000);
  assert.deepEqual(result.review_format_errors,['reason_too_long','too_many_lines']);
  assert.equal(result.review_complete,false);
  assert.doesNotMatch(JSON.stringify(result),/xxxxxx/);
  const bad = await reviewConclusion(fixture(),async()=>({text:'{broken'}),1000);
  assert.deepEqual(bad.review_format_errors,['invalid_json','invalid_json']);
});

test('复核返回超过十六行时重新提示上限，保留所有候选和否定判断',async()=>{
  const input=fixture();
  const source=[...input.bodies.keys()][0]!;
  input.bodies.set(source,Array.from({length:20},(_,i)=>String(i+1)+': code').join('\n'));
  const result=await reviewConclusion(input,async body=>{
    const {retry}=JSON.parse(body);
    if (!retry) return {text:JSON.stringify({...judgment,evidence_lines:Array.from({length:17},(_,i)=>i+1)})};
    assert.equal(retry.problem,'too_many_lines');
    assert.match(retry.instruction,/1 至 16/);
    assert.ok(retry.evidence_lines.includes(20));
    return {text:JSON.stringify({...judgment,missing_support:true,evidence_lines:[1,20]})};
  },1000);
  assert.equal(result.review_calls,2);
  assert.equal(result.unsupported_conclusion,true);
  assert.deepEqual(result.review_format_errors,['too_many_lines']);
});
