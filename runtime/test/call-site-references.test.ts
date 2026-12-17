import assert from 'node:assert/strict';
import test from 'node:test';
import { CallSiteReferences, hasUnresolvedCallSiteReference } from '../src/diagnosis/call-site-references.js';
import type { ObservationEntry } from '../src/diagnosis/observations.js';
import type { Platform } from '../src/diagnosis/source-binding.js';

function fixture(multiEntry=false) {
  const aliases = new CallSiteReferences(true,multiEntry);
  const entries = new Map<string,ObservationEntry>();
  const refs = new Map<Platform,Set<string>>();
  let sequence = 0;
  function page(platform:Platform = 'harmony', path = 'ui/Page.ets', start = 1, end = 5) {
    const id = 'ev-'+(++sequence).toString(16).padStart(16,'0');
    const entry:ObservationEntry = {id,kind:'source',source:'mcp:read_project_file',
      location:path+':'+start,observation_context:{source_platforms:[platform],delivered_end_line:end}};
    const body = {path,start_line:start,end_line:end,
      content:Array.from({length:end-start+1},(_,i)=>(start+i)+': return value;').join('\n')};
    entries.set(id,entry);
    if (!refs.has(platform)) refs.set(platform,new Set());
    refs.get(platform)!.add(id);
    return {id,entry,body,platform};
  }
  const resolve = (text:string) => aliases.resolve(text,refs,id=>entries.get(id));
  return {aliases,entries,refs,page,resolve};
}

test('only numbered delivered source pages create aliases and guidance carries no source body', () => {
  const f = fixture();
  assert.equal(f.aliases.guidance(),'');
  const p = f.page();
  f.aliases.add('harmony',p.body,undefined);
  const invalid = [
    {...p.entry,source:'mcp:search_project_text'}, {...p.entry,source:'mcp:trace_code_path'},
    {...p.entry,id:'ev-fake'}, {...p.entry,location:'ui/Other.ets:1'},
    {...p.entry,observation_context:{source_platforms:['android'],delivered_end_line:5}},
    {...p.entry,observation_context:{source_platforms:['harmony'],delivered_end_line:6}},
  ];
  for (const entry of invalid) f.aliases.add('harmony',p.body,entry);
  for (const body of [null,{}, {...p.body,end_line:10}, {...p.body,content:'return value;'},
    {...p.body,content:p.body.content.replace('2: ','9: ')},
    {...p.body,content:'1: '+ 'x'.repeat(4000)}, {...p.body,path:'../ui/Page.ets'},
    {...p.body,start_line:1.5}, {...p.body,start_line:0}]) f.aliases.add('harmony',body,p.entry);
  assert.equal(f.aliases.guidance(),'');
  f.aliases.add('harmony',p.body,p.entry);
  assert.match(f.aliases.guidance(),/"key":"H1"/);
  assert.match(f.aliases.guidance(),/"range":\[1,5\]/);
  assert.doesNotMatch(f.aliases.guidance(),/return value/);
  assert.equal(f.resolve('引用 [[H1:2-4]]').text,'引用 '+p.id+'（2–4 行）');
});

test('platforms and paths with the same basename remain separate', () => {
  const f = fixture();
  const pages = [f.page(),f.page('android'),f.page('ios'),f.page('harmony','other/Page.ets')];
  for (const p of pages) f.aliases.add(p.platform,p.body,p.entry);
  const result = f.resolve('[[H1:1]] [[A1:2]] [[I1:3]] [[H2:4]]');
  assert.equal(result.count,4);
  for (const p of pages) assert.ok(result.text.includes(p.id));
  f.refs.get('harmony')!.clear();
  f.refs.get('android')!.add(pages[0]!.id);
  assert.equal(f.resolve('[[H1:1]]').count,0);
});

test('Java 与 Objective-C 仅将真实回读的交付行登记为引用', () => {
  for (const path of ['src/Screen.java','src/Screen.m','src/Screen.mm','build.gradle.kts']) {
    const f = fixture();
    const p = f.page('ios',path,10,12);
    f.aliases.add('ios',p.body,p.entry);
    assert.equal(f.resolve('[[I1:10-12]]').count,1,path);
    assert.equal(f.resolve('[[I1:13]]').count,0,path);
  }
});

test('目录按本轮读取给出可还原示例，照抄占位符时要求修正', () => {
  const f = fixture();
  for (const p of [f.page('android','ui/A.kt',10,13),f.page('harmony','ui/A.ets',84,86)]) {
    f.aliases.add(p.platform,p.body,p.entry);
  }
  const guidance = f.aliases.guidance();
  assert.doesNotMatch(guidance,/文件代号/);
  assert.ok(guidance.includes('[[A1:10]]') && guidance.includes('[[H1:84]]'));
  assert.equal(f.resolve(guidance).count,2);
  for (const token of ['[[文件代号:4-4]]','`[[文件代号:行号]]`','[[文件代号：起行-止行]]']) {
    assert.equal(f.resolve(token).count,0);
    assert.ok(hasUnresolvedCallSiteReference(token));
  }
  assert.equal(hasUnresolvedCallSiteReference('`const sample = [[文件代号:1]]`'),false);
});

test('smallest covering page wins and separate pages never cover the gap', () => {
  const f = fixture();
  const pages = [f.page('harmony','ui/Page.ets',1,20),f.page('harmony','ui/Page.ets',5,8),
    f.page('harmony','ui/Page.ets',25,30)];
  for (const p of pages) f.aliases.add('harmony',p.body,p.entry);
  assert.ok(f.resolve('[[H1:5-8]]').text.includes(pages[1]!.id));
  assert.ok(f.resolve('[[H1:4-8]]').text.includes(pages[0]!.id));
  for (const text of ['[[H1:20-25]]','[[H1:21]]','[[H1:31]]','[[H2:1]]','[[H1:8-5]]']) {
    assert.equal(f.resolve(text).text,text);
    assert.ok(hasUnresolvedCallSiteReference(text));
  }
});

test('resolution rechecks active references and observation metadata', () => {
  for (const field of ['missing','source','path','end','platform','refs']) {
    const f = fixture();
    const p = f.page();
    f.aliases.add('harmony',p.body,p.entry);
    if (field==='missing') f.entries.delete(p.id);
    if (field==='source') p.entry.source = 'mcp:search_project_text';
    if (field==='path') p.entry.location = 'other/Page.ets:1';
    if (field==='end') p.entry.observation_context!.delivered_end_line = 6;
    if (field==='platform') p.entry.observation_context!.source_platforms = ['ios'];
    if (field==='refs') f.refs.clear();
    assert.equal(f.resolve('[[H1:1]]').count,0,field);
  }
});

test('file page and substitution budgets are bounded and duplicate reads do not consume pages', () => {
  const f = fixture();
  const p = f.page();
  for (let n=0;n<10;n++) f.aliases.add('harmony',p.body,p.entry);
  for (let n=0;n<8;n++) {
    const next = f.page('harmony','ui/Page.ets',10+n,10+n);
    f.aliases.add('harmony',next.body,next.entry);
  }
  assert.equal(f.resolve('[[H1:16]]').count,1);
  assert.equal(f.resolve('[[H1:17]]').count,0);
  for (let n=1;n<=18;n++) {
    const next = f.page('harmony','ui/Page'+n+'.ets');
    f.aliases.add('harmony',next.body,next.entry);
  }
  assert.equal(f.resolve('[[H18:1]]').count,1);
  assert.equal(f.resolve('[[H19:1]]').count,0);
  const result = f.resolve(Array(49).fill('[[H1:1]]').join(' '));
  assert.equal(result.count,48);
  assert.ok(hasUnresolvedCallSiteReference(result.text));
});

test('literal code examples are preserved and malformed prose markers remain detectable', () => {
  const f = fixture();
  const p = f.page();
  f.aliases.add('harmony',p.body,p.entry);
  for (const literal of ['`const value = [[H1:1]]`','```ts\n[[H1:1]]\n```','~~~\n[[H1:1]]\n~~~']) {
    assert.equal(f.resolve(literal).text,literal);
    assert.equal(hasUnresolvedCallSiteReference(literal),false);
    assert.equal(f.resolve(literal+'\n[[H1:2]]').count,1);
  }
  for (const text of ['[[H1:1','[[H0:1]]','[[H1：1]]','[[H1:0]]','[[ H1:1]]','[[H1:2-1]]']) {
    assert.equal(f.resolve(text).count,0);
    assert.equal(hasUnresolvedCallSiteReference(text),true);
  }
  assert.equal(f.resolve('[[H1:1–2]] [[H1:3—4]]').count,2);
  assert.equal(hasUnresolvedCallSiteReference('[[BRANCH_TABLE]]'),false);
});

test('只在证据列拦截裸代号，不自动把离散行号扩成连续范围',()=>{
  const answer = (value:string,header='逐处读取')=>'| 端 | '+header+' |\n| --- | :---: |\n| 鸿蒙 | '+value+' |';
  for (const text of ['H2:1,5；H3:1','A1:7–9','`I1:4`','H2:1; A1:3',
    'H2:1-3、H1:1-2','A2:2-3， A1:2','H2:1,5,H3:3-5']) {
    assert.ok(hasUnresolvedCallSiteReference(answer(text)));
    assert.equal(hasUnresolvedCallSiteReference(answer(text,'返回码')),false);
    assert.equal(hasUnresolvedCallSiteReference('```md\n'+answer(text)+'\n```'),false);
  }
  for (const text of ['ev-aaaaaaaaaaaaaaaa（1 行）','`return "H2:1"`','示例 H1:1','H1:2 的含义']) {
    assert.equal(hasUnresolvedCallSiteReference(answer(text)),false);
  }
  const f = fixture();
  const p = f.page();
  f.aliases.add('harmony',p.body,p.entry);
  assert.equal(f.resolve(answer('H1:1,5')).count,0);
  assert.equal(hasUnresolvedCallSiteReference(f.resolve(answer('[[H1:1]]；[[H1:5]]')).text),false);
  assert.equal(hasUnresolvedCallSiteReference(answer('已核验')+'\n\n| 错误 | H1:1 |'),false);
});

test('截断页只允许实际交付的完整行，申请范围、跳过行和续读游标均不计入', () => {
  const f = fixture();
  const p = f.page();
  f.aliases.add('harmony',{...p.body,truncated:true,requested_end_line:100,skipped_lines:[6],next_line:7},p.entry);
  assert.equal(f.resolve('[[H1:1-5]]').count,1);
  assert.equal(f.resolve('[[H1:5-6]] [[H1:7]] [[H1:100]]').count,0);
  assert.equal(f.resolve('call[[H1:1]]').text,'call '+p.id+'（1 行）');
});

test('仅含行号代号的行内引用可还原，正文内联示例和代码块保留原样', () => {
  const f = fixture();
  const p = f.page();
  f.aliases.add('harmony',p.body,p.entry);
  const result = f.resolve('call`[[H1:1-2]]`、`[[H1:3]]`');
  assert.equal(result.text,'call '+p.id+'（1–2 行）、'+p.id+'（3 行）');
  assert.equal(result.count,2);
  assert.ok(hasUnresolvedCallSiteReference(f.resolve('`[[H1:9]]`').text));
  assert.ok(hasUnresolvedCallSiteReference(f.resolve('`[[H1:1`').text));
  assert.equal(f.resolve('`[[H1:1]] + 3`').count,0);
});

test('鸿蒙包清单可按实读范围引用，其他配置与平台不扩展',()=>{
  const f = fixture();
  for (const p of [f.page('android','oh-package.json5'), f.page('harmony','cfg/data.json5'),
    f.page('harmony','../oh-package.json5'),f.page('harmony','libs/not-oh-package.json5')]) {
    f.aliases.add(p.platform,p.body,p.entry);
  }
  assert.equal(f.aliases.guidance(),'');
  const p = f.page('harmony','libs/net/oh-package.json5',3,7);
  f.aliases.add('harmony',p.body,p.entry);
  assert.equal(f.resolve('[[H1:3-7]]').count,1);
  assert.equal(f.resolve('[[H1:1-7]]').count,0);
});

test('静态推演仅保留完整且来源可复验的源码，部分页或变更后停止',()=>{
  const f = fixture();
  const pages = [f.page(),f.page('harmony','Api.ets'),f.page('android','Page.kt'),f.page('android','Api.kt')];
  for (const p of pages) f.aliases.add(p.platform,{...p.body,total_lines:5,truncated:false},p.entry);
  const files=f.aliases.completeFiles()!;
  assert.equal(files.length,4);
  const off = new CallSiteReferences();
  for (const p of pages) off.add(p.platform,{...p.body,total_lines:5,truncated:false},p.entry);
  assert.equal(off.completeFiles(),undefined);
  assert.ok(f.aliases.stillCurrent(files,f.refs,id=>f.entries.get(id)));
  f.refs.get('android')!.delete(pages[2]!.id);
  assert.equal(f.aliases.stillCurrent(files,f.refs,id=>f.entries.get(id)),false);
  f.aliases.add('harmony',{...pages[0]!.body,total_lines:6,truncated:false},pages[0]!.entry);
  assert.equal(f.aliases.completeFiles(),undefined);
  assert.equal(f.aliases.stillCurrent(files,f.refs,id=>f.entries.get(id)),false);
  const g=fixture();
  for (const p of pages) g.aliases.add(p.platform,{...p.body,total_lines:5,truncated:false},p.entry);
  g.aliases.add('harmony',{...pages[0]!.body,total_lines:5,truncated:false,
    content:pages[0]!.body.content.replace('value','other')},pages[0]!.entry);
  assert.equal(g.aliases.completeFiles(),undefined);
});

test('多入口目录容纳分页调用文件和对照端，仍只解析当前观测的行',()=>{
  const f=fixture(true);
  for (let i=1;i<=36;i++) {
    const p=f.page(i<=24?'harmony':'android','ui/Entry'+i+(i<=24?'.ets':'.kt'));
    f.aliases.add(p.platform,p.body,p.entry);
  }
  const extra=f.page('harmony','Extra.ets');
  f.aliases.add('harmony',extra.body,extra.entry);
  assert.match(f.aliases.guidance(),/Entry24.ets/);
  assert.match(f.aliases.guidance(),/目录外/);
  assert.equal(f.resolve('[[H24:1-4]] [[A12:4]]').count,2);
  assert.equal(f.resolve('[[H24:6]] [[H25:1]]').count,0);
  f.refs.get('harmony')!.clear();
  assert.equal(f.resolve('[[H24:1]]').count,0);
});

test('多入口短页提示可一次引用连续的导入、声明与实参，不跨页也不改变普通问题',()=>{
  for(const multi of [true,false]) {
    const f=fixture(multi);
    for(const p of [f.page('harmony','Entry.ets',1,4),f.page('harmony','Entry.ets',7,20)]) {
      f.aliases.add(p.platform,p.body,p.entry);
    }
    assert.ok(f.aliases.guidance().includes(multi?'[[H1:1-4]]':'[[H1:1]]'));
    assert.ok(f.aliases.guidance().includes('[[H1:7]]'));
    assert.equal(f.resolve('[[H1:1-7]]').count,0);
  }
});
