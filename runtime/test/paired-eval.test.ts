import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { pairedSummary } from '../src/evaluation/paired.js';

const raw = JSON.stringify({id:'case',prompts:['first','second'],expected:[
  {verdict:'insufficient_evidence'}, {verdict:'located',required_terms:['term']},
]});
const row = {
  case_id:'case:0',input:'first',verdict:'located',expected_verdict_pass:false,
  evidence_review:{status:'assessed',result:'supported'},review_complete:true,
  status:'completed',unsupported_conclusion:false,elapsed_ms:100,input_tokens:100,output_tokens:50,
};
const followup = {...row,case_id:'case:1',input:'second',expected_verdict_pass:true,
  elapsed_ms:200,required_terms_pass:true};
const run = {
  model:{model_name:'fixture'},review_version:'v1',complete:true,expected_turns:2,
  dataset_sha256:createHash('sha256').update(raw).digest('hex'),rows:[row,followup],
};

test('同一题库的正向判断必须有证据复核，题目要求与复核缺失独立呈现',()=>{
  const current = {...run,rows:[
    {...row,verdict:'insufficient_evidence',expected_verdict_pass:true,unsupported_conclusion:null,
      evidence_review:{status:'not_applicable'}},
    {...followup,evidence_review:{status:'missing_evidence'},review_complete:false,unsupported_conclusion:null},
  ]};
  const report = pairedSummary(raw,run,current);
  assert.equal(report.legacy.located_without_basis,1);
  assert.equal(report.candidate.located_without_basis,0);
  assert.equal(report.candidate.hard_passed,2);
  assert.equal(report.candidate.passed,1);
  assert.equal(report.candidate.reviewed,0);
  assert.equal(report.candidate.unsupported,0);
  assert.equal(report.candidate.missing,1);
  assert.deepEqual(report.candidate.log_citations,{required:0,passed:0});
  assert.equal(report.improved,1);
  assert.equal(report.regressed,1);
  assert.equal(report.candidate.tokens_per_pass,300);
  assert.equal(report.candidate.median_ms,150);
  assert.equal(report.candidate.p90_ms,200);
});

test('只以题目要求的原始日志或文件为分母，缺少评分不能当作引用齐全',()=>{
  const dataset = JSON.stringify({id:'case',files:{'A.ts':'return 1;'},prompts:['first\nERROR fail','second'],
    expected:[{required_log_lines:['ERROR fail'],required_sources:['A.ts']},{required_sources:['A.ts']}]});
  const input = {...run,dataset_sha256:createHash('sha256').update(dataset).digest('hex'),
    rows:[{...row,input:'first\nERROR fail',log_line_coverage_pass:false,source_coverage_pass:true},followup]};
  const report = pairedSummary(dataset,input,input);
  assert.deepEqual(report.candidate.source_citations,{required:2,passed:1});
  assert.deepEqual(report.candidate.log_citations,{required:1,passed:0});
});

test('对照不能接受未完成、缺题、替换提问、判定分数矛盾或不同复核版本',()=>{
  for (const changes of [{complete:false},{review_version:'v2'},{expected_turns:1},
    {rows:[row]},{rows:[row,{...followup,input:'changed'}]},{rows:[row,{...followup,expected_verdict_pass:false}]}]) {
    assert.throws(()=>pairedSummary(raw,run,{...run,...changes}));
  }
  assert.throws(()=>pairedSummary(raw+'\n',run,run));
  const report = pairedSummary(raw,run,{...run,rows:[row,{...followup,required_terms_pass:undefined,input_tokens:null}]});
  assert.equal(report.candidate.passed,0);
  assert.equal(report.candidate.input_tokens,null);
  assert.equal(report.candidate.tokens_per_pass,null);
  assert.deepEqual(report.pairs[1]!.candidate.missing,['required_terms']);
});

test('有引用的证据不足回答须完成复核，误断和缺评均影响配对结果，正向分母保持独立',async ()=>{
  const {reviewVersion} = await import('../src/evaluation/evidence-review.js');
  const limited = {...row,verdict:'insufficient_evidence',expected_verdict_pass:true,response:'缺少日志 ev-aaaaaaaaaaaaaaaa'};
  const baseline = {...run,review_version:reviewVersion,rows:[limited,followup]};
  for (const unsupported of [false,true]) {
    const changed = {...limited,review_complete:unsupported,unsupported_conclusion:unsupported || null,
      evidence_review:unsupported ? {status:'assessed',result:'insufficient'} : {status:'not_applicable'}};
    const report = pairedSummary(raw,baseline,{...baseline,rows:[changed,followup]});
    assert.equal(report.legacy.limited_reviewed,1);
    assert.equal(report.candidate.limited_reviewed,Number(unsupported));
    assert.equal(report.candidate.limited_unsupported,Number(unsupported));
    assert.equal(report.candidate.reviewed,1);
    assert.equal(report.candidate.unsupported,0);
    assert.equal(report.candidate.passed,1);
    assert.equal(report.regressed,1);
  }
});

test('跨端指定行单独计分，每轮多次成功追踪只计一轮，未记录的工具次数保留未知',()=>{
  const dataset = JSON.stringify({id:'case',platform_files:{harmony:{'A.ets':'fn()'},android:{'A.kt':'fn()'}},
    prompts:['first','second'],expected:[{required_platform_lines:[{platform:'harmony',path:'A.ets',line:1}]},{}]});
  const trace = {tool:'trace_code_path',status:'completed'};
  const input = {...run,dataset_sha256:createHash('sha256').update(dataset).digest('hex'),
    rows:[{...row,platform_line_coverage_pass:true,attempted:4,steps:[trace,trace]},
      {...followup,attempted:3,steps:[{...trace,status:'failed'}]}]};
  const report = pairedSummary(dataset,input,input);
  assert.deepEqual(report.candidate.platform_line_citations,{required:1,passed:1});
  assert.equal(report.candidate.trace_turns,1);
  assert.equal(report.candidate.tool_attempts,7);
  const missing = pairedSummary(raw,run,run);
  assert.equal(missing.candidate.trace_turns,null);
  assert.equal(missing.candidate.tool_attempts,null);
});
