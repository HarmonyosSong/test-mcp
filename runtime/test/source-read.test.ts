import assert from 'node:assert/strict';
import test from 'node:test';
import { continueToSearchHit, skippedSearchHit, sourceBatch, unreadRangeConflict } from '../src/diagnosis/source-read.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';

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
