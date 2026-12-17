import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { stringFlowTable } from '../src/diagnosis/string-flow.js';
import type { CompleteCallFile } from '../src/diagnosis/call-site-references.js';

function example(name='caller-budget',index=0) {
  const fixture = JSON.parse(readFileSync(new URL('../src/evaluation/datasets/'+name+'.jsonl',import.meta.url),'utf8')
    .trim().split('\n')[index]!);
  const question:string = fixture.prompts[0];
  const url:string = question.match(/\x60(\/[^\x60]+)\x60/)![1]!;
  const reads:CompleteCallFile[] = [];
  for (const platform of ['harmony','android'] as const) {
    for (const [path,text] of Object.entries<string>(fixture.platform_files[platform])) {
      if (path==='ui/External.ets') continue;
      const code=text.trimEnd();
      reads.push({platform,path,code,end:code.split('\n').length,id:'ev-'+(reads.length+1).toString(16).padStart(16,'0')});
    }
  }
  const render = (path='',before='',after='')=>stringFlowTable(question,url,reads.map(file=>{
    if (path!==file.path) return file;
    assert.ok(file.code.includes(before));
    const code=file.code.replace(before,after);
    return {...file,code,end:code.split('\n').length};
  }));
  return {question,url,reads,render};
}

test('各入口独立代入，保留前缀、后缀和来源字段，使用实际读取引用',()=>{
  const {render,reads} = example();
  const table = render()!;
  assert.equal(table.split('\n').filter(s=>s.startsWith('| 鸿蒙')).length,5);
  for (const pattern of [/RecentPage.open.*spare.*'P-' \+ spare.*"P-B2"/,/DetailPage.open.*primary.*"A7-V"/,
    /PinnedPage.open.*spare.*"B2-N"/,/BooksPage.open.*"B2"/,/ArchivePage.open.*"A7"/,
    /Android.*spare.*pack\(spare\).*"b2"/,/ShelfBody as Shelf/]) assert.match(table,pattern);
  for (const file of reads) assert.ok(table.includes(file.id));
  assert.match(render('ui/DetailPage.ets',"primary + '-v'","(primary + '  ' + spare).trim()")!,/DetailPage.open.*"A7  B2"/);
  assert.match(render('ui/Home.kt','pack(spare)','pack(("A-" + primary).uppercase())')!,/Android.*"a-a7"/);
});

test('两跳默认导入按字段构造解析，区分入口和下一跳同名变量',()=>{
  const {render} = example('default-imports');
  assert.match(render()!,/ShelfPage.onPreview.*"  rQ-2  ".*Catalog.show.*text.trim\(\).*ShelfRequest.encode.*"RQ-2"/);
  assert.match(render('logic/bridge.ets','text.trim()',"'p-' + text.trim()")!,/"P-RQ-2"/);
  assert.equal(render('logic/bridge.ets','text.trim()','alias.trim()'),undefined);
  assert.equal(render('logic/bridge.ets','new Codec()','makeCodec()'),undefined);
  assert.equal(render('logic/bridge.ets','this.encoder.encode','this.encoder?.encode'),undefined);
  assert.equal(render('logic/bridge.ets','return this.encoder','this.encoder = new Codec(); return this.encoder'),undefined);
});

test('动态调用、导出歧义、变量遮蔽、错误映射及 Android 同名函数不产生推演表',()=>{
  const {render} = example();
  for (const [path,before,after] of [
    ['ui/RecentPage.ets','return Adapter5','if (spare) return null; return Adapter5'],
    ['ui/RecentPage.ets','return Adapter5','spare = primary; return Adapter5'],
    ['ui/RecentPage.ets','primary: string','Adapter5: string'],
    ['ui/RecentPage.ets','Adapter5.pack','Adapter5.other'],
    ['ui/RecentPage.ets','@reading/local','@outside/other'],
    ['ui/RecentPage.ets','import {','import type {'],
    ['ui/RecentPage.ets',"'P-' + spare","'P-' + 1"],
    ['ui/RecentPage.ets',"'P-' + spare","'P-' + spare.replace('x','')"],
    ['lib/core.ets','static pack','pack'],
    ['lib/core.ets','export class','export declare class'],
    ['lib/core.ets','static pack','private static pack'],
    ['lib/core.ets','static pack','static pack?'],
    ['ui/RecentPage.ets','class RecentPage','abstract class RecentPage'],
    ['lib/core.ets','id.trim()','other.trim()'],
    ['lib/core.ets','/library/open','/elsewhere'],
    ['lib/core.ets','data:{','data:{extra:id,'],
    ['lib/Index.ets','ShelfBody as Shelf','ShelfBody as Shelf, Other as Shelf'],
    ['lib/Index.ets','export {','export type {'],
    ['lib/Index.ets','./core','../core'],
    ['lib/oh-package.json5','Index.ets','Other.ets'],
    ['oh-package.json5','overrides:',"overrides:{},overrides:"],
    ['api/Body.kt','package api','package other'],
    ['api/Body.kt','id.lowercase()','id.toLowerCase()'],
    ['ui/Home.kt','pack(spare)','pack(if (true) spare else primary)'],
    ['ui/Home.kt','pack(spare)','pack(spare) + extra'],
    ['ui/Home.kt','pack(spare)','pack("$spare")'],
  ]) assert.equal(render(path,before,after),undefined,path+' '+after);
});

test('给定空串与未知输入分开，拒绝重复赋值、超范围源码、未读入口依赖和提前返回',()=>{
  const {question,url,reads} = example('caller-budget',2);
  assert.match(stringFlowTable(question.replace('"B2"','""'),url,reads)!,/WatchPage.open.*spare.*"".*"-N"/);
  for (const q of [question+'，spare 为 "D"',question.replace('"B2"','null'),question.replace('spare','unknown'),
    question.replace('"B2"','"B2" + "A"'),question+'\n新输入',question.replace('"a7"','"中文"')]) {
    assert.equal(stringFlowTable(q,url,reads),undefined,q);
  }
  for (const path of ['oh-package.json5','lib/Index.ets','lib/core.ets','lib/oh-package.json5','api/Body.kt','ui/Home.kt']) {
    assert.equal(stringFlowTable(question,url,reads.filter(r=>r.path!==path)),undefined);
  }
  assert.equal(stringFlowTable(question,url,[...reads,reads[0]!]),undefined);
  assert.equal(stringFlowTable(question,url,reads.map(r=>({...r,end:r.end+1}))),undefined);
  assert.equal(example('default-imports',2).render(),undefined);
});

test('逐入口草稿根据完整双端文件计算命名空间、双跳和包入口，拒绝缺页与对象回调', async()=>{
  const {entryValueNote}=await import('../src/diagnosis/string-flow.js');
  for (const [index,results] of [[0,['ra9','qt2']],[2,['p.qT2']],[3,Array.from({length:7},(_,i)=>
      [0,3,6].includes(i)?'Ra9.ok':'qT2.ok')]] as const) {
    const {question,url,reads}=example('namespace-callers',index);
    const note=entryValueNote(question,url,reads);
    assert.ok(note);
    const data=JSON.parse(note.split('\n').at(-1)!);
    assert.deepEqual(data.harmony.map((r:{result:string})=>r.result),results);
    assert.equal(data.android[0].result,index===0?'qT2':'Ra9');
    assert.equal(entryValueNote(question,url,reads.slice(1)),undefined);
    assert.equal(entryValueNote(question,url,reads.slice(0,-1)),undefined);
    assert.equal(entryValueNote(question+'如果没有进入回调？',url,reads),undefined);
    assert.equal(entryValueNote(question,url,reads.map(f=>({...f,end:0}))),undefined);
    for (const replacement of ['namespace','export declare namespace','export namespace Other.']) {
      const edited=reads.map(f=>({...f,code:f.code.replace('export namespace',replacement)}));
      assert.equal(entryValueNote(question,url,edited),undefined);
    }
    const hidden=reads.map(f=>({...f,code:f.code.replace('  export function','  function')}));
    assert.equal(entryValueNote(question,url,hidden),undefined);
  }
  const {question,url,reads}=example('namespace-callers',1);
  assert.equal(entryValueNote(question.replace('进入一次对象回调','进入'),url,reads),undefined);
});

test('逐入口复核直接继承和包导出的静态方法，拒绝覆盖、歧义、动态初始化和无关页',async()=>{
  const {entryValueNote}=await import('../src/diagnosis/string-flow.js');
  for(const [index,results] of [[0,['ua5','ex7']],[1,['k-eX7','k-Ua5']]] as const){
    const {question,url,reads}=example('inherited-callers',index);
    const draft=entryValueNote(question,url,reads);
    assert.ok(draft);
    assert.deepEqual(JSON.parse(draft.split('\n').at(-1)!).harmony.map((v:{result:string})=>v.result),results);
    assert.equal(stringFlowTable(question,url,reads),undefined);
    for(const replacement of ['static record() {}','static x=0','static [key]() {}','static {}','get record() { return 3 }']){
      const changed=reads.map(f=>({...f,code:f.code.replace('static idle() { return 0 }',replacement)}));
      assert.equal(entryValueNote(question,url,changed),undefined);
    }
    for(const replacement of ['extends Another','extends factory(Core)','extends Core<number>']){
      const changed=reads.map(f=>({...f,code:f.code.replace('extends Core',replacement)}));
      assert.equal(entryValueNote(question,url,changed),undefined);
    }
    assert.equal(entryValueNote(question,url,reads.filter(f=>!f.path.endsWith('Child.ets'))),undefined);
  }
  for(const index of [2,3]){
    const {question,url,reads}=example('inherited-callers',index);
    assert.equal(entryValueNote(question,url,reads),undefined);
  }
});
