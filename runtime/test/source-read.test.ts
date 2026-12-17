import assert from 'node:assert/strict';
import test from 'node:test';
import { continueToSearchHit, skippedSearchHit, sourceBatch, sourceReadHint, unreadRangeConflict } from '../src/diagnosis/source-read.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { GraphReadBudget } from '../src/diagnosis/graph-callers.js';
import { CallSiteReferences } from '../src/diagnosis/call-site-references.js';

const request={relative_path:'ui/App.ets',start_line:1,end_line:1,additional_ranges:[{start_line:50,end_line:51}]};
const later={path:request.relative_path,start_line:50,end_line:51,requested_end_line:51,total_lines:51,
  truncated:false,skipped_lines:[],content:'50: onClick() {\n51:   this.send()'};
const multiple={...later,start_line:1,end_line:1,requested_end_line:1,content:'1: import x',additional_pages:[later]};

test('同文件分段逐段登记和引用，空白范围不能作为连续源码',()=>{
  const registry=new ObservationRegistry({resolveSource:()=>({key:'test',platform:'harmony',
    mounts:[{repository_id:'r',resolved_commit:'snapshot',mount_path:''}]})});
  registry.capture('read_project_file',request,multiple);
  const restored=ObservationRegistry.restore(registry.snapshot());
  const entries=[...restored.entries.values()];
  assert.deepEqual(entries.map(e=>[e.location,e.observation_context?.delivered_end_line]),
    [['ui/App.ets:1',1],['ui/App.ets:50',51]]);
  const refs=new Map([['harmony' as const,new Set(entries.map(e=>e.id))]]);
  const get=(id:string)=>restored.get(id);
  const references=new CallSiteReferences(true,true);
  sourceBatch(request,multiple)!.forEach((part,i)=>references.add('harmony',part,entries[i]));
  assert.equal(references.completeFiles(),undefined);
  assert.equal(references.resolve('[[H1:1]] [[H1:50-51]]',refs,get).count,2);
  assert.equal(references.resolve('[[H1:1-51]] [[H1:15]]',refs,get).count,0);
  assert.match(unreadRangeConflict('App.ets 第 2-49 行全是注释',refs,get)!,/不能确认/);
});

test('分段响应与请求、快照路径、实际行号或合计预算不符时整批拒绝',()=>{
  for (const change of [{path:'Other.ets'},{line:1},{total_lines:52},{end_line:50},{start_line:49},
    {skipped_lines:[50]},{content:'50: x\n52: y'},{next_line:51},{truncated:true},{additional_pages:[later]}]) {
    const registry=new ObservationRegistry();
    registry.capture('read_project_file',request,{...multiple,additional_pages:[{...later,...change}]});
    assert.equal(registry.entries.size,0);
  }
  assert.equal(sourceBatch(request,{...multiple,additional_pages:[]}),undefined);
  assert.equal(sourceBatch({...request,additional_ranges:[{...request.additional_ranges[0],path:'other'}]},multiple),undefined);
  assert.equal(sourceBatch({...request,max_chars:multiple.content.length+later.content.length+1},multiple),undefined);
  assert.equal(sourceBatch({...request,additional_ranges:[{start_line:50,end_line:500}]},
    {...multiple,additional_pages:[{...later,requested_end_line:500}]}),undefined);
  const budget=new GraphReadBudget(true);
  for (let i=0;i<5;i++) budget.charge({content:'x'.repeat(3995),truncated:false},true);
  budget.charge(multiple,true);
  assert.equal(budget.admit(40,false),false);
});

const args = {target:'ios',relative_path:'Call.ts',start_line:30,end_line:80,max_chars:2000};
const page = {path:'Call.ts',start_line:30,end_line:31,requested_end_line:80,
  content:'30: prefix\n31: prefix',truncated:true,truncation_reason:'character_budget',next_line:32,skipped_lines:[]};

test('续读必须向前且命中仍在原始请求范围内，保持平台路径与预算', () => {
  assert.deepEqual(continueToSearchHit(args,page,50),{...args,start_line:32});
  assert.deepEqual(continueToSearchHit(args,{...page,truncation_reason:'line_range_limit'},50),{...args,start_line:32});
  for (const hit of [undefined,0,29,30,31,81,NaN,50.5]) assert.equal(continueToSearchHit(args,page,hit),undefined);
  for (const change of [
    {path:'Other.ts'},{start_line:29},{end_line:29},{requested_end_line:90},
    {truncated:false},{next_line:31},{next_line:33},{next_line:'32'},
    {skipped_lines:[32]},{skipped_lines:undefined},{truncation_reason:'line_too_long'},
    {content:'30: prefix\n32: prefix'},{content:'30: prefix'},
  ]) assert.equal(continueToSearchHit(args,{...page,...change},50),undefined);
  assert.equal(continueToSearchHit({...args,start_line:undefined},page,50),undefined);
});

test('缺页提示区分可续读、超长行与不可信游标，完整范围不误报', () => {
  assert.match(sourceReadHint(page)!,/start_line 设为 next_line/);
  assert.match(sourceReadHint({...page,truncation_reason:'line_too_long'})!,/越过这些行/);
  assert.match(sourceReadHint({...page,truncation_reason:'line_too_long'})!,/不能从缺页推断/);
  assert.match(sourceReadHint({...page,truncation_reason:'line_too_long'})!,/勿将更窄的行范围当成解决方式/);
  assert.match(sourceReadHint({...page,truncation_reason:'line_too_long'})!,/实际交付的起止行/);
  assert.match(sourceReadHint({...page,next_line:31})!,/续读位置无法确认/);
  assert.equal(sourceReadHint({...page,truncated:false,has_more_in_file:true}),undefined);
  assert.equal(sourceReadHint(null),undefined);
});

test('仅确认原路径原范围明确跳过的命中行，空观测页仍可记录缺口', () => {
  const skipped = {...page,end_line:29,content:'',next_line:51,truncation_reason:'line_too_long',skipped_lines:[50]};
  assert.equal(skippedSearchHit(args,skipped,50),true);
  assert.equal(skippedSearchHit(args,skipped,49),false);
  assert.equal(skippedSearchHit(args,{...skipped,path:'Other.ts'},50),false);
  assert.equal(skippedSearchHit(args,{...skipped,truncated:false},50),false);
  assert.equal(skippedSearchHit(args,{...skipped,requested_end_line:90},50),false);
});

test('只核对直接标注的简单字符串长度，避开转义、字符集、问句和反例',async () => {
  const {sourceClaimConflict} = await import('../src/diagnosis/source-read.js');
  assert.match(sourceClaimConflict('| Android | `"groupId"` | 字符串（非空，5 字符） |')!,/7 个字符/);
  assert.match(sourceClaimConflict("'alias' (4个字符)")!,/5 个字符/);
  for (const text of ['"alias"（5 字符）','"a*b"（3 字符）','"a\\t"（3 字符）','"简体"（6 字符）','"alias"（4 字符）？','反例 "abc"（4 字符）']) {
    assert.equal(sourceClaimConflict(text),undefined);
  }
});

test('同路径多端都跳过的行不能被说成赋值实现，允许索取和保留判断',async () => {
  const {sourceClaimConflict} = await import('../src/diagnosis/source-read.js');
  const skipped = ['android','ios'].map(platform=>({platform,path:'forms/Request.ts',line:50}));
  const claim = '真正包含 `displayAlias` 逻辑的第 50 行是单行超长行';
  assert.match(sourceClaimConflict(claim,skipped)!,/第 50 行/);
  assert.match(sourceClaimConflict('取值逻辑只可能在第 50 行',skipped)!,/注释/);
  assert.equal(sourceClaimConflict(claim,skipped.slice(0,1)),undefined);
  for (const text of ['请提供包含赋值的第 50 行','第 50 行被跳过，尚无法确认是否含有逻辑',
    '不能说取值逻辑只可能在第 50 行','取值逻辑只可能在第 51 行','Other.ts '+claim]) {
    assert.equal(sourceClaimConflict(text,skipped),undefined);
  }
});

test('禁止断言两个已读页之间整段未读行的内容，保留歧义和后续补读',async()=>{
  const {unreadRangeConflict} = await import('../src/diagnosis/source-read.js');
  const pages = new Map([['first',[1,26]],['last',[148,180]],['middle',[27,147]]]);
  const lookup = (id:string)=>({source:'mcp:read_project_file',location:'ui/Editor.ets:'+pages.get(id)![0],
    observation_context:{delivered_end_line:pages.get(id)![1]}});
  const ids = new Set(['first','last']);
  const refs = new Map([['harmony',ids]]);
  const claim = '`Editor.ets` 第 27–147 行仅含 Text 列表。';
  assert.match(unreadRangeConflict(claim,refs,lookup)!,/实际读取页之间/);
  assert.equal(unreadRangeConflict(claim.replace('仅含','是否仅含'),refs,lookup),undefined);
  refs.set('ios',ids);
  assert.equal(unreadRangeConflict(claim,refs,lookup),undefined);
  refs.delete('ios');
  ids.add('middle');
  assert.equal(unreadRangeConflict(claim,refs,lookup),undefined);
});
