import assert from 'node:assert/strict';
import test from 'node:test';
import { asksForCallers, CallerDiscovery } from '../src/diagnosis/caller-discovery.js';
import type { Platform } from '../src/diagnosis/source-binding.js';

const page = (path:string, text:string, start=1) => {
  const lines = text.split('\n');
  return {path,content:lines.map((line,i)=> (i+start)+': '+line).join('\n'),
    start_line:start,end_line:start+lines.length-1,truncated:false};
};
const hit = (path:string, line:number) => ({
  id:'ev-aaaaaaaaaaaaaaaa',kind:'source',source:'mcp:search_project_text',location:path+':'+line,
  source_context:{path,repository_id:'app',resolved_commit:'abc'},
});
const definition = page('net/Send.ets',"export function sendForm(id:string) { return {keyRef:id}; }");

test('追调用方需要显式意图，受限请求、文案和后续日志不触发', () => {
  assert.ok(asksForCallers('请逐端核实实参来源','keyRef'));
  assert.ok(asksForCallers('追到调用方','/v2/send'));
  assert.equal(asksForCallers('追到调用方','提交'),false);
  for (const text of ['帮忙核实','不查调用链','只看入参来源','业务问题\n日志：调用点']) {
    assert.equal(asksForCallers(text,'keyRef'),false);
  }
});

test('逐端记录导航，重复、截断、歧义和第三跳均跳过', () => {
  const discovery = new CallerDiscovery('keyRef');
  const first = discovery.next('harmony',definition,'a')!;
  assert.equal(first.symbol,'sendForm');
  assert.equal(discovery.next('harmony',definition,'a'),undefined);
  assert.equal(discovery.next('android',definition,'b')?.symbol,'sendForm');
  assert.equal(discovery.next('ios',{...definition,truncated:true},'c'),undefined);
  assert.equal(discovery.next('ios',page('Api.ts','function start(){return {keyRef:1}}\nfunction stop(){return {keyRef:2}}'),'d'),undefined);
  assert.equal(discovery.next('ios',page('Api.ts','function start(){return true} // keyRef'),'e'),undefined);
  const second = discovery.next('harmony',page('Wrapper.ets','function save(x:string){ return sendForm(x) }'),'g',first)!;
  assert.equal(second.symbol,'save');
  assert.equal(discovery.next('harmony',page('Top.ets','function third(x:string){ return save(x) }'),'h',second),undefined);
});

test('Java、Objective-C 与 Kotlin 脚本记录已交付源码范围', () => {
  for (const path of ['src/Screen.java','src/Screen.m','src/Screen.mm','build.gradle.kts']) {
    const discovery = new CallerDiscovery('payload');
    discovery.next('ios',page(path,'return send(payload);'),'read:'+path);
    assert.equal(discovery.covers('ios',path,1),true,path);
    assert.equal(discovery.covers('android',path,1),false,path);
    assert.equal(discovery.covers('ios',path,2),false,path);
  }
});

test('转换与条件包装只提供搜索线索，局部同名绑定和字符串不提供线索', () => {
  for (const [path,code,symbol] of [
    ['Wrapper.ets','export function publish(raw:string) { return sendForm(raw.trim()); }','publish'],
    ['Dispatch.swift','func dispatch(_ raw: String, enabled: Bool) -> Result? {\n if !enabled { return nil }\n return sendForm(raw)\n}','dispatch'],
    ['Bridge.kt','fun publish(raw: String) = sendForm(raw.lowercase())','publish'],
  ]) {
    const discovery = new CallerDiscovery('keyRef');
    const first = discovery.next('harmony',definition,'a')!;
    const next = discovery.next('harmony',page(path!,code!),'b',first)!;
    assert.equal(next.symbol,symbol);
    assert.equal(next.depth,2);
  }
  for (const code of [
    'function confirm(row:Row) {\n const sendForm = (key:string) => ({localOnly:key});\n return sendForm(row.key);\n}',
    'function confirm(sendForm: Handler) { return sendForm(row.key); }',
    'function confirm(row:Row) {\n // return sendForm(row.key);\n}',
    'function confirm(row:Row) {\n const example = "return sendForm(row.key)";\n}',
    'function first(raw:string) { return sendForm(raw.trim()); }\nfunction second(raw:string) { return sendForm(raw); }',
  ]) {
    const discovery = new CallerDiscovery('keyRef');
    const first = discovery.next('harmony',definition,'a')!;
    assert.equal(discovery.next('harmony',page('Call.ets',code),'b',first),undefined,code);
  }
});

test('同一文件只跳过已交付范围，解析相对路径后仅在导入文件内查别名', () => {
  const discovery = new CallerDiscovery('keyRef');
  const first = discovery.next('harmony',definition,'a')!;
  const hits = [hit(definition.path,1),hit(definition.path,91)];
  assert.deepEqual(discovery.candidates('harmony',first,hits,false),[]);
  assert.deepEqual(discovery.candidates('harmony',first,hits,true),[
    {relative_path:definition.path,hitLine:91,start_line:71,end_line:121,max_chars:2000},
  ]);
  assert.deepEqual(discovery.candidates('harmony',first,hits,true),[]);
  const wrong = page('ui/Foo.ets',"import { sendForm as saveNow } from '../other/Send';");
  assert.equal(discovery.next('harmony',wrong,'b',first),undefined);
  const alias = page('ui/Main.ets',"import { sendForm as saveNow } from '../net/Send';");
  const next = discovery.next('harmony',alias,'c',first)!;
  assert.equal(next.local,true);
  assert.equal(next.symbol,'saveNow');
  assert.deepEqual(discovery.candidates('harmony',next,[hit(alias.path,1),hit('Bad.ets',45),hit(alias.path,60)],true)
    .map(window=>window.relative_path),[alias.path]);
});

test('只有当前端正文引用且明确列出两个实参时，才核对来源概括', () => {
  const discovery = new CallerDiscovery('keyRef');
  const h = 'ev-aaaaaaaaaaaaaaaa', a = 'ev-bbbbbbbbbbbbbbbb';
  const first = discovery.next('harmony',definition,'d')!;
  discovery.next('android',definition,'e');
  discovery.next('harmony',page('A.ets','return sendForm(a.first);'),h,first);
  discovery.next('android',page('B.kt','return sendForm(b.second)'),a,first);
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([h])],['android',new Set([a])]]);
  const body = '。a.first '+h+' b.second '+a;
  assert.match(discovery.conflict('两端的实现已逐端核实到请求键名和调用点。安卓没有查到调用点。'+body,refs)!,/未找到/);
  assert.equal(discovery.conflict('两端都已核实请求键名。安卓没有查到调用点。'+body,refs),undefined);
  assert.match(discovery.conflict('两端的实参来源和请求键名都一致'+body,refs)!,/属性名不同/);
  assert.match(discovery.conflict('属性不同，业务值也不同'+body,refs)!,/实际值/);
  assert.equal(discovery.conflict('属性不同，业务值也不同'+body,refs,false),undefined);
  assert.equal(discovery.conflict('两端取值属性不同，不能证明业务值不同'+body,refs),undefined);
  assert.equal(discovery.conflict('两端的源字段一致'+body.replace(a,''),refs),undefined);
});

test('重新读取的引用须覆盖同端同文件实际调用行，搜索命中不能代替', () => {
  const discovery = new CallerDiscovery('keyRef');
  const first = discovery.next('harmony',definition,'d')!;
  const id = 'ev-aaaaaaaaaaaaaaaa', other = 'ev-bbbbbbbbbbbbbbbb';
  discovery.next('harmony',page('Call.ets','return sendForm(row.key);',51),id,first);
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([id,other])]]);
  const check = (end:number,source='mcp:read_project_file') => discovery.conflict(
    '鸿蒙 row.key '+other,refs,true,()=>({id:other,kind:'source',source,location:'Call.ets:1',
      observation_context:{delivered_end_line:end}}));
  assert.match(check(50)!,/不要只引组装处/);
  assert.match(check(52,'mcp:search_project_text')!,/不要只引组装处/);
  assert.equal(check(51),undefined);
});

test('题设代入只使用交付的候选页，保留空格、操作顺序、条件真假与源码编号',()=>{
  const question = '给定 key=" b-C ", ready=false。';
  const d = new CallerDiscovery('/v2/send',question);
  const caller = {symbol:'sendForm',path:'net/Send.ets',depth:1};
  const call = page('Page.ets','if (!this.ready) return\nconst ticket = build(this.key.trim().toLowerCase())',88);
  d.next('harmony',{...call,truncated:true},'incomplete',caller);
  assert.equal(d.inputNote(),'');
  d.next('harmony',call,'first',caller);
  d.next('android',page('Main.kt','fun submit(row: Data) = sendForm(row.key)'),'second',caller);
  const note = d.inputNote();
  assert.match(note,/"line":88,"expression":"!this.ready","input":false,"result":true/);
  assert.match(note,/"line":89,.*"result":"b-c"/);
  assert.match(note,/"id":"second".*"result":" b-C "/);
  assert.doesNotMatch(note,/incomplete/);
});

test('代入跳过重复赋值、未知方法、注释、嵌套表达式和无关输入',()=>{
  for (const [question,code] of [
    ['给定 x="a"，x="b"。','return send(obj.x)'],
    ['给定 x="a"。','return send(obj.x.normalize())'],
    ['给定 x="a"。','// return send(obj.x)'],
    ['给定 x="a"。','return send(other(obj.x))'],
    ['给定 a.x="a"。','return send(obj.x)'],
    ['没有给定值\nx="a"。','return send(obj.x)'],
  ]) {
    const d = new CallerDiscovery('/v2/send',question);
    d.next('harmony',page('Page.ets',code!),'first',{symbol:'send',path:'Send.ets',depth:1});
    assert.equal(d.inputNote(),'');
  }
});

test('同一句概括各端均组装却写某端未组装时要求复核，保留条件或否定表述',()=>{
  const d = new CallerDiscovery('/v2/send','给定 ready=false');
  const refs = new Map<Platform,Set<string>>([['harmony',new Set(['h'])],['android',new Set(['a'])]]);
  const wrong = '两端都从各自回调进入，并都走到了组装函数；但鸿蒙在组装前就被拦截，未走到组装。';
  assert.match(d.conflict(wrong,refs)!,/矛盾概括/);
  for (const text of ['并非'+wrong,'假设'+wrong,'鸿蒙未走到组装，Android 走到组装。','两端都走到了组装，鸿蒙未发送请求。']) {
    assert.equal(d.conflict(text,refs),undefined);
  }
});

test('概括值与两端同输入的表格冲突时，仅核对分别引用并列出的表达式',()=>{
  const d = new CallerDiscovery('/v2/send','给定 key=" abc "。');
  const h = 'ev-aaaaaaaaaaaaaaaa', a = 'ev-bbbbbbbbbbbbbbbb';
  const caller = {symbol:'sendForm',path:'net/Send.ets',depth:1};
  d.next('harmony',page('Page.ets','return sendForm(this.key.trim().toUpperCase())'),h,caller);
  d.next('android',page('Page.kt','fun submit(row: Data) = sendForm(row.key)'),a,caller);
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([h])],['android',new Set([a])]]);
  const rows = '\n|鸿蒙|this.key.trim().toUpperCase()|"ABC"|'+h+'|\n|安卓|row.key|" abc "|'+a+'|';
  assert.match(d.conflict('两端均为 "ABC"'+rows,refs)!,/空格和大小写/);
  assert.equal(d.conflict('两端输入值都是 " abc "'+rows,refs),undefined);
  assert.equal(d.conflict('两端均为 "ABC"'+rows.replace(a,h),refs),undefined);
  assert.equal(d.conflict('两端结果不同'+rows,refs),undefined);
});

test('调用链引用后的明确行号范围必须属于对应的实际交付页',()=>{
  const d = new CallerDiscovery('/drafts/prepare');
  const id = 'ev-1234567890abcdef';
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([id])]]);
  const get = ()=>({...hit('Page.ets',7),id,source:'mcp:read_project_file',
    observation_context:{delivered_end_line:14}});
  for (const label of ['（142–144 条件与 return）','（166–169、9、14 行）','(注册于166–169行)','（第 1 行）','（同页9–15行）']) {
    assert.match(d.conflict(id+label,refs,true,get)!,/只覆盖 Page.ets 第 7 至 14 行/);
  }
  for (const label of ['（9–14 条件与 return）','（142–144 毫秒）','（第 7 至 14 行）','（9、10、14 行）','（第 14 行）',' 另一个文件第 16 行']) {
    assert.equal(d.conflict(id+label,refs,true,get),undefined);
  }
  assert.equal(d.conflict(id+'（第 20 行）',refs,true,()=>hit('Page.ets',7)),undefined);
});

test('组件实参的完整调用表达式需要覆盖调用行的证据，允许同一位置的另一次读取',()=>{
  const discovery = new CallerDiscovery('/draft');
  const first='ev-aaaaaaaaaaaaaaaa', second='ev-bbbbbbbbbbbbbbbb', third='ev-cccccccccccccccc';
  const call = 'this.prepare(this.backup)';
  discovery.next('harmony',page('ui/Form.ets','prepare(key: string) {}'),first);
  discovery.next('harmony',page('ui/Form.ets','  '+call,168),second);
  const refs = new Map<Platform, Set<string>>([['harmony',new Set([first,second,third])]]);
  const get = (id:string)=>({...hit('ui/Form.ets',id===first?1:160),id,source:'mcp:read_project_file',
    observation_context:{delivered_end_line:id===first?26:180}});
  assert.match(discovery.conflict(call+' '+first,refs,true,get)!,/ev-bbbbbbbbbbbbbbbb/);
  assert.equal(discovery.conflict(call+' '+third,refs,true,get),undefined);
  assert.equal(discovery.conflict('this.backup '+first,refs,true,get),undefined);
  discovery.next('harmony',page('ui/Other.ets',call),third);
  assert.equal(discovery.conflict(call+' '+first,refs,true,get),undefined);
});

test('各端都未使用字段的概括须与引用的实际传参一致，保留未执行或假设的调用',()=>{
  const discovery = new CallerDiscovery('/route/plan');
  const id = 'ev-75ca374052ce827a';
  const refs = new Map<Platform,Set<string>>([['harmony',new Set(['ev-aaaaaaaaaaaaaaaa'])],['android',new Set([id])]]);
  discovery.next('android',page('ui/Editor.kt','fun onPlan(row: Route) = plan(row.original)',4),id,
    {symbol:'plan',path:'api/Plan.kt',depth:1});
  const row = '| Android | 无分支，直接调用 | `plan(row.original)` | '+id+' |\n';
  const claim = '两端 `original` 字段均未参与本场景的组装：HarmonyOS 传的是 `display`，Android 传的是 `original`。';
  assert.match(discovery.conflict(row+claim,refs)!,/row.original/);
  assert.equal(discovery.conflict(row+claim.replace('两端','鸿蒙端'),refs),undefined);
  assert.equal(discovery.conflict(row+claim.replace('original','display'),refs),undefined);
  assert.equal(discovery.conflict(row+claim+'？',refs),undefined);
  for (const prefix of ['未执行','假设','未到达','提前返回','若通过校验才','已 return，后面才会',
    '这次没有执行','代码中有调用，但实际未走到','仅当允许时才','是否会','并非']) {
    assert.equal(discovery.conflict(row.replace('无分支',prefix)+claim,refs),undefined);
  }
  assert.equal(discovery.conflict(row.replace('直接调用','不直接调用')+claim,refs),undefined);
  for (const other of ['replan', 'other.plan', 'save']) {
    assert.equal(discovery.conflict(row.replace('plan(',other+'(')+claim,refs),undefined);
  }
  assert.match(discovery.conflict(row.replace('plan(row.original)','plan( row.original )')+claim,refs)!,/row.original/);
  assert.equal(discovery.conflict(row.replace(id,'')+claim,refs),undefined);
});

test('无索引时用完整源码中唯一导出类查上游，第二跳核对相对导入和字段',()=>{
  const full = (path:string,code:string)=>({...page(path,code),total_lines:code.split('\n').length});
  const source = full('api/Api.ts',"export class Api {\n pack(v:string) {return {keyRef:v}}\n}");
  const body = "import {Api as Net} from '../api/Api'\nexport class Model {\n api = new Net()\n save(v:string){this.api.pack(v)}\n}";
  const model = (code=body)=>full('vm/Model.ets',code);
  const discovery = new CallerDiscovery('keyRef');
  const first = discovery.next('harmony',source,'a')!;
  assert.deepEqual(first,{symbol:'Api',path:'api/Api.ts',depth:1,classHint:true});
  for (const wrong of [body.replace('../api/Api','../other/Api'),body.replace('new Net','new Other'),
    body.replace('this.api.pack(v)','noop()'), body.replace('this.api.pack','this.other.pack'),
    body.replace('import {','import type {')]) {
    assert.equal(discovery.next('harmony',model(wrong),'b',first),undefined);
  }
  const second = discovery.next('harmony',model(),'b',first)!;
  assert.deepEqual(second,{symbol:'Model',path:'vm/Model.ets',depth:2,classHint:true});
  assert.equal(discovery.next('harmony',source,'c',second),undefined);
  for (const invalid of [{...source,total_lines:42}, {...source,truncated:true},
    full('api/A.ts',"export class Api { keyRef=1 }\nexport class Second {}"),
    full('api/A.ts',"export class Api {\n  // keyRef\n}"),full('api/A.ts',"class Api { keyRef=1 }")]) {
    assert.equal(new CallerDiscovery('keyRef').next('harmony',invalid,'a'),undefined);
  }
});

test('给定接收者为空时对已读可选链标注短路，跳过歧义输入和间接调用',()=>{
  const note = (given:string,code='this.vm?.submit(this.code)')=>{
    const d = new CallerDiscovery('/v2/send','给定已进入回调，'+given+'。');
    d.next('harmony',page('Page.ets',code,80),'first',{symbol:'Model',path:'Model.ets',depth:2});
    return d.inputNote();
  };
  assert.match(note('vm 为 undefined'),/"line":80,.*"input":"undefined","result":"可选链短路，未调用"/);
  assert.match(note('vm=null','return await this.vm?.submit()'),/"input":"null"/);
  for (const given of ['vm="undefined"','vm=null，vm=other','vm==null','row.vm=null','vm=undefinedValue']) {
    assert.equal(note(given),'');
  }
  for (const code of ['this.vm.submit()','// this.vm?.submit()', 'other.vm?.submit()', 'this.vm.submit?.()']) {
    assert.equal(note('vm=null',code),'');
  }
});

test('已引用的同一可选调用不能既写短路又断言进入方法后返回',()=>{
  const id = 'ev-aaaaaaaaaaaaaaaa';
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([id])]]);
  const check = (claim:string,given='vm 为 undefined',evidence=id)=>{
    const d = new CallerDiscovery('/ticket','给定已进入回调，'+given+'。');
    d.next('harmony',page('Page.ets','this.vm?.preview(this.display)',8),id,
      {symbol:'Model',path:'Model.ets',depth:2});
    return d.conflict('| 鸿蒙 | @Param vm?: Model | this.vm?.preview(this.display) | 到可选链即停止，'+claim+
      ' | 本次未组装，停止在可选链短路 | '+evidence+' |',refs);
  };
  const bad = '调用了 preview 后提前返回';
  assert.match(check(bad)!,/方法没有被调用/);
  assert.equal(check(bad,'vm 为实例'),undefined);
  assert.equal(check(bad,'vm=null','ev-bbbbbbbbbbbbbbbb'),undefined);
  for (const claim of ['未调用 preview','调用了 previewOther','如果调用了 preview 会怎样？',
    '并非调用了 preview 后提前返回','进入了 backup','没有短路，调用了 preview']) {
    assert.equal(check(claim),undefined);
  }
});

test('提前返回端没有本次组装键，区分静态定义、假设与实际结果',()=>{
  const d = new CallerDiscovery('/v2/submit','请按给定输入核实两端是否执行组装');
  const id = 'ev-aaaaaaaaaaaaaaaa';
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([id])],['android',new Set(['ev-bbbbbbbbbbbbbbbb'])]]);
  const row = '| HarmonyOS | 在条件处提前返回 '+id+' | 未组装参数对象 |\n';
  const claim = '两端最终组装出的键名都是 `refKey`。键名相同不代表取值相同。';
  assert.match(d.conflict(row+claim,refs)!,/区分源码中声明的键/);
  for (const text of [row+'两端声明的键名相同。',row+'如果两端最终组装出的键名都是 refKey，则可比较。',
    row+'Android 端实际组装出的键名为 refKey。',row.replace('未组装','已组装')+claim,
    row.replace(id,'ev-bbbbbbbbbbbbbbbb')+claim,row+'并非'+claim]) {
    assert.equal(d.conflict(text,refs),undefined);
  }
});

test('精确调用引用须覆盖该调用行，声明类、导入别名与调用方类分别核实',()=>{
  const d = new CallerDiscovery('/v2/preview');
  const def = 'ev-aaaaaaaaaaaaaaaa', use = 'ev-bbbbbbbbbbbbbbbb';
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([def,use])]]);
  const api = page('net/adapter.ets','export default class Preview {\n  static pack(key: string) {}\n}');
  const caller = page('ui/View.ets',[
    "import Adapter from '../net/adapter'", 'class Page {', '  submit(key: string) {',
    '    return Adapter.pack(key)', '  }', '}',
  ].join('\n'));
  d.next('harmony',api,def);
  d.next('harmony',caller,use);
  const check = (text:string,source='mcp:read_project_file') => d.conflict(text,refs,true,id=>{
    const body = id===def ? api : caller;
    return {id,kind:'source',source,location:body.path+':1',observation_context:{delivered_end_line:body.end_line}};
  });
  const claim = '`Page.pack` 接收形参 `key: string` '+def+'（2 行）';
  assert.match(check(claim)!,/方法归属/);
  for (const name of ['Preview','Adapter','Other']) assert.equal(check(claim.replace('Page',name)),undefined);
  assert.equal(check('并非'+claim),undefined);
  assert.equal(check(claim,'mcp:search_project_text'),undefined);
  assert.match(check('`Adapter.pack(key)` '+use+'（1–3 行）')!,/第 4 行/);
  assert.equal(check('`Adapter.pack(key)` '+use+'（3–4 行）'),undefined);
  assert.equal(check('`Adapter.pack(other)` '+use+'（1–3 行）'),undefined);
  assert.equal(check('`Adapter.pack(key)` '+def+'（1–3 行）'),undefined);
  refs.get('harmony')!.delete(use);
  assert.equal(check(claim),undefined);
});

test('导入原文仅在同端唯一已引页可核对时提示错页',()=>{
  const use = 'ev-aaaaaaaaaaaaaaaa', def = 'ev-bbbbbbbbbbbbbbbb', extra = 'ev-cccccccccccccccc';
  const claim = '`import net.load` '+def+'（2 行）';
  function check(text:string, other='', source='mcp:read_project_file') {
    const d = new CallerDiscovery('/demo');
    const pages = new Map([
      [use,page('View.kt','package ui\nimport net.load')],
      [def,page('Api.kt','package net\nfun load() {}')],
      [extra,page('Extra.kt','package ui\n'+other)],
    ]);
    const refs = new Map<Platform,Set<string>>([['android',new Set(pages.keys())]]);
    for (const [id,p] of pages) d.next('android',p,id);
    return d.conflict(text,refs,true,id=>({id,kind:'source',source:id===use?source:'mcp:read_project_file',
      location:pages.get(id)!.path+':1',observation_context:{delivered_end_line:2}}));
  }
  const answer = use+' | '+claim;
  assert.match(check(answer)!,/导入原文.*ev-aaaaaaaaaaaaaaaa 第 2 行/);
  assert.equal(check(answer+' '+extra,'import net.load'),undefined);
  assert.equal(check(answer,'','mcp:search_project_text'),undefined);
  for (const text of [claim,use+' | 示例 '+claim,answer.replace(def,use),answer.replace('net.load','net.save'),
      answer.replace('` '+def,'`，实际定义 '+def)]) assert.equal(check(text),undefined);
});

test('比较同一 URL 下的单个 data 键，保留值、语法、条件和引用不完整的表述',()=>{
  const h = 'ev-aaaaaaaaaaaaaaaa', a = 'ev-bbbbbbbbbbbbbbbb';
  const claim = '两端最终组装键名不同：鸿蒙用 `userKey` 字段名，Android 用 `"userKey"` 字面键。';
  const kotlin = 'fun load(id: String) = mapOf("url" to "/demo","data" to mapOf("userKey" to id))';
  function check(text:string, code=kotlin) {
    const d = new CallerDiscovery('/demo');
    d.next('harmony',page('Wire.ets',"return {url:'/demo', data:{userKey:id.trim()}}"),h);
    d.next('android',page('Wire.kt',code),a);
    return d.conflict(text,new Map<Platform,Set<string>>([['harmony',new Set([h])],['android',new Set([a])]]),
      true,id=>({id,kind:'source',source:'mcp:read_project_file',location:id===h?'Wire.ets:1':'Wire.kt:1',
        observation_context:{delivered_end_line:1}}));
  }
  const answer = h+' '+a+'\n- '+claim;
  assert.match(check(answer)!,/data 下都写了 userKey/);
  for (const text of [claim,answer.replace(h,''),answer.replace('键名','键值'),answer.replace('键名','键名写法'),
    answer.replace('两端','假设两端'),answer.replace('两端','并非两端'),answer.replace('"userKey"','"UserKey"')]) {
    assert.equal(check(text),undefined);
  }
  for (const code of ['// '+kotlin,kotlin.replace('/demo','/other'),kotlin.replace('data','params'),
      kotlin.replace('userKey','key'),kotlin.replace('to id','to id, "extra" to id')]) {
    assert.equal(check(answer,code),undefined);
  }
});

test('同包导入需要 Kotlin 调用文件和唯一顶层函数所在包一致',()=>{
  const caller = 'ev-aaaaaaaaaaaaaaaa', target = 'ev-bbbbbbbbbbbbbbbb';
  const claim = '`import net.load` 属于同包导入';
  const answer = caller+' '+target+' | '+claim;
  function check(text:string, pkg='ui', decl='fun load() {}') {
    const d = new CallerDiscovery('/demo');
    d.next('android',page('View.kt','package '+pkg+'\nimport net.load'),caller);
    d.next('android',page('Api.kt','package net\n'+decl),target);
    return d.conflict(text,new Map([['android',new Set([caller,target])]]),true,id=>({
      id,kind:'source',source:'mcp:read_project_file',location:id===caller?'View.kt:1':'Api.kt:1',
      observation_context:{delivered_end_line:2}}));
  }
  assert.match(check(answer)!,/package ui.*package net/);
  const prefix=caller+' '+target+' | 方法由同包 `import net.load` 引入';
  assert.match(check(prefix)!,/package ui.*package net/);
  assert.equal(check(prefix,'net'),undefined);
  assert.equal(check(prefix.replace('由同包','并非由同包')),undefined);
  assert.equal(check(answer,'net'),undefined);
  assert.equal(check(answer,'ui','class load'),undefined);
  const comparison = '`package ui`、`import net.load` '+caller+'（2 行），与定义文件 `package net` '+target+'（1 行） 的包一致';
  assert.match(check(comparison)!,/package ui.*package net/);
  for (const text of [comparison.replace('一致','不一致'),comparison.replace('package ui','package other'),
      comparison.replace(caller,''),comparison.replace('与定义','导入路径与定义'), '是否'+comparison,
      comparison.replace('包一致','包一致吗？'), comparison.replace('package net','package ui')]) {
    assert.equal(check(text),undefined);
  }
  for (const text of [claim,answer.replace('属于','不属于'),answer.replace('属于','是否属于'),
    answer.replace('net.load','net.other'),answer.replace(target,''),answer.replace('同包','跨包')]) {
    assert.equal(check(text),undefined);
  }
});

test('逐端表格与概括中的传参冲突需有两份实际调用原文',()=>{
  const h='ev-aaaaaaaaaaaaaaaa',a='ev-bbbbbbbbbbbbbbbb';
  const table = '| HarmonyOS | return Alias.save(key) | '+h+' |\n| Android | send(ref) | '+a+' |\n';
  function check(text:string,source='return Alias.save(key)') {
    const d = new CallerDiscovery('/api/save');
    d.next('harmony',page('Page.ets',source),h);
    d.next('android',page('Page.kt','fun save(ref: String) = send(ref)'),a);
    return d.conflict(text,new Map<Platform,Set<string>>([['harmony',new Set([h])],['android',new Set([a])]]),
      true,id=>({id,kind:'source',source:'mcp:read_project_file',location:id===h?'Page.ets:1':'Page.kt:1',
        observation_context:{delivered_end_line:1}}));
  }
  const answer = table+'实参不同，但两者都忽略 `key` 参数，其他情况未知。';
  assert.match(check(answer)!,/Alias.save.*传入了 key/);
  assert.match(check(table+'两端均未传入 ref。')!,/send.*传入了 ref/);
  for (const text of [answer.replace(h,''),answer.replace(a,''),answer.replace('save(key)','save(x)'),
    table+'若两者都忽略 key 参数。',table+'两端都忽略 other。',table+'下游方法两者都忽略 key 参数。',
    table+'并非两端都忽略 key 参数。']) assert.equal(check(text),undefined);
  assert.equal(check(answer,'// return Alias.save(key)'),undefined);
});

test('只在每个入口都有同一行的实参原文和真实引用时校验分组计数',()=>{
  const d=new CallerDiscovery('/demo');
  const refs=new Set<string>(),entries=new Map<string,string>();
  const rows=['key','ref','ref'].map((arg,i)=>{
    const name='open'+i,id='ev-'+String(i).repeat(16),path=name+'.ets';
    refs.add(id);
    entries.set(id,path);
    d.next('harmony',page(path,'export function '+name+'(key:string,ref:string) {\n  return save('+arg+')\n}'),id);
    return '| '+name+' | save('+arg+') | '+id+' |';
  });
  const text=rows.join('\n')+'\n鸿蒙 3 个入口里有 2 个把 `key` 传给 save，1 个把 `ref` 传给 save。';
  const check=(answer:string)=>d.conflict(answer,new Map([['harmony',refs]]),true,
    id=>({id,kind:'source',source:'mcp:read_project_file',location:entries.get(id)+':1',
      observation_context:{delivered_end_line:3}}));
  assert.match(check(text)!,/传入 key 的有 1 个入口/);
  for (const answer of [text.replace('2 个把','1 个把').replace('1 个把 `ref','2 个把 `ref'),
    text.replace('鸿蒙','假设鸿蒙'),text.replace('鸿蒙','安卓'),text.replace('3 个','4 个'),
    text.replace('save(key)','save(other)'),text.replace(rows[1]!,''),text.replace('把 `ref','把 `other')]) {
    assert.equal(check(answer),undefined);
  }
});

test('声明有未读窗口时检查实际交付范围，缺页和未核实部分不打回',()=>{
  const d=new CallerDiscovery('/demo');
  d.recordCallerWindows([{relative_path:'net/Api.ts',start_line:3,hitLine:6},
    {relative_path:'oh-package.json5',start_line:2,hitLine:2,exportEndLine:5}]);
  const ids=['ev-aaaaaaaaaaaaaaaa','ev-bbbbbbbbbbbbbbbb'];
  function check(text:string,end:number) {
    return d.conflict(text,new Map([['harmony',new Set(ids)]]),true,id=>({
      id,kind:'source',source:'mcp:read_project_file',location:id===ids[0]?'net/Api.ts:3':'oh-package.json5:2',
      observation_context:{delivered_end_line:id===ids[0]?6:end}}));
  }
  const answer='鸿蒙侧还有 2 个静态导航候选窗口未读取。';
  assert.match(check(answer,5)!,/均有对应读取/);
  assert.equal(check(answer,4),undefined);
  assert.equal(check('可能'+answer,5),undefined);
  assert.equal(check('安卓侧还有 2 个候选窗口未读取。',5),undefined);
});

test('独立计算组装行的大小写结果，保留空格，不推断哪个入口传入哪个值',()=>{
  const d = new CallerDiscovery('/demo','两端 user 为 " aB5 "，ref 为 "Z8"。');
  const code = "return { url: '/demo', data: { account: value.toLowerCase() } }";
  d.next('harmony',page('Send.ets',code,31),'first');
  assert.match(d.conversionNote(),/"id":"first","line":31,"key":"account"/);
  assert.match(d.conversionNote(),/"input":" aB5 ","result":" ab5 "/);
  assert.match(d.conversionNote(),/"input":"Z8","result":"z8"/);
  assert.equal(d.inputNote(),'');
  d.next('harmony',page('Other.ets',code),'other');
  assert.equal(d.conversionNote(),'');
  for (const source of [code.replace('/demo','/other'),code.replace('value','obj.value'),
    code.replace('value','flag ? x : value'),'// '+code,code+'\n'+code]) {
    const skip = new CallerDiscovery('/demo','给定 id="aB"。');
    skip.next('harmony',page('Send.ets',source),'first');
    assert.equal(skip.conversionNote(),'');
  }
});

test('只复核带源码引用和题设输入的明确转换声明，放过普通传参、其他端和条件',()=>{
  const id='ev-aaaaaaaaaaaaaaaa';
  const d = new CallerDiscovery('/demo','假设 sku="aX9"。');
  d.next('harmony',page('Send.ts',"return {url:'/demo', data:{test:token.toUpperCase()}}",7),id);
  const refs = new Map<Platform,Set<string>>([['harmony',new Set([id])]]);
  const check = (text:string,source='mcp:read_project_file')=>d.conflict(text,refs,true,()=>({
    id,kind:'source',source,location:'Send.ts:7',observation_context:{delivered_end_line:7}}));
  const claim = '`token.toUpperCase()` 对字符串 "aX9" 的结果为 "aX9"';
  assert.match(check(id+' '+claim)!,/第 7 行.*"AX9"/);
  assert.equal(check(id+' '+claim,'mcp:search_project_text'),undefined);
  for (const text of [claim,id+' '+claim.replace('为 "aX9"','为 "AX9"'),id+' '+claim.replace('token','other'),
    id+' '+claim.replace('aX9','bY8'),id+' 若'+claim,id+' Android '+claim,id+' 并非'+claim,id+' send("aX9")']) {
    assert.equal(check(text),undefined);
  }
});

test('Kotlin 透传仅比较完整、已引的导入和定义，区分引用页与表中实际行号',()=>{
  const use='ev-aaaaaaaaaaaaaaaa',def='ev-bbbbbbbbbbbbbbbb';
  const body='package api\nfun post(id: String) = mapOf("url" to "/demo", "data" to mapOf("key" to id))';
  const row='| send | `post(arg)` | `post("pQr")` | '+use+'（1–3 行） |';
  const answer=row+'\nAndroid 的 key 的取值与入参相同，为字符串 "PQR" '+def;
  function check(text:string,source=body,extra=0) {
    const d = new CallerDiscovery('/demo');
    const main=page('Main.kt','package ui\nimport api.post\nfun send(arg: String) = post(arg)');
    d.next('android',{...main,total_lines:3},use);
    d.next('android',{...page('Net.kt',source),total_lines:2+extra},def);
    const refs=new Map<Platform,Set<string>>([['android',new Set([use,def])]]);
    return d.conflict(text,refs,true,id=>({id,kind:'source',source:'mcp:read_project_file',
      location:id===use?'Main.kt:1':'Net.kt:1',observation_context:{delivered_end_line:id===use?3:2}}));
  }
  assert.match(check(answer)!,/pQr.*原样.*PQR/);
  const wrong='| android | 第 3 行 `import api.post` | '+use+'（1–3 行） '+def+'（1–2 行） |';
  assert.match(check(wrong)!,/import api.post 位于第 2 行/);
  for (const answer of [wrong.replace('第 3','第 2'),wrong.replace(use,''),wrong.replace('android','鸿蒙'),
    wrong.replace('api.post','api.other'),wrong.replace('第 3','错误示例第 3')]) {
    assert.equal(check(answer),undefined);
  }
  assert.equal(check(wrong,body,1),undefined);
  const correct=answer.replace('PQR','pQr');
  assert.match(check(correct.replace('1–3','2'))!,/post\(arg\).*第 3 行/);
  for (const text of [correct,answer.replace(def,''),answer.replace(use,''),answer.replace('Android','如果 Android'),
    correct.replace('1–3','2').replace('| send','| 导入 send'),answer.replace('post(arg)','other(arg)')]) {
    assert.equal(check(text),undefined);
  }
  assert.equal(check(answer,body,1),undefined);
  for (const code of [body.replace('api','net'),body.replace('id))','id.uppercase()))'),body.replace('/demo','/other')]) {
    assert.equal(check(answer,code),undefined);
  }
});

test('逐端核对调用链时区分源码、推演和检索范围',()=>{
  const h='ev-aaaaaaaaaaaaaaaa',a='ev-bbbbbbbbbbbbbbbb';
  const d=new CallerDiscovery('/wire','核对鸿蒙和 Android 调用链');
  d.next('harmony',page('Wire.ets',"return { url: '/wire', data: { code: 'a-' + v } }"),h);
  d.next('android',page('Wire.kt','fun f(v: String) = mapOf("url" to "/wire", "data" to mapOf("code" to v))'),a);
  const refs=new Map<Platform,Set<string>>([['harmony',new Set([h])],['android',new Set([a])]]);
  const check=(text:string,source='mcp:read_project_file')=>d.conflict(text,refs,true,id=>({
    id,kind:'source',source,location:id===h?'Wire.ets:1':'Wire.kt:1',observation_context:{delivered_end_line:1},
  }));
  assert.match(check('替换结果另有 '+h+' 的行级推演')!,/按题设代入/);
  assert.match(check('鸿蒙端能进入的入口只有两个函数。'+h)!,/入口总数/);
  const claim='两端键名差异的原因：鸿蒙 \x60code\x60 对应属性值带前缀，Android \x60code\x60 对应 map 键值 v。';
  assert.match(check(claim+h+' '+a)!,/键名不同/);
  const values='两端请求键名不一致：HarmonyOS code 取值有前缀，安卓 code 为原值。';
  assert.match(check(values+h+' '+a)!,/键名不同/);
  for (const text of ['可能'+values,values.replace('取值','可能取值'),values.replace('安卓 code','安卓 Code'),
    values.replace('键名','键值'),values.replace('取值','对应的值可能')]) {
    assert.equal(check(text+h+' '+a),undefined,text);
  }
  for (const text of ['本轮已核实鸿蒙入口只有两个函数。'+h,'鸿蒙入口是否只有两个函数？'+h,
    '根据 '+h+' 的源码推演','另有 '+h+' 的源码。',claim+h,claim.replace('键名','值')+h+' '+a]) {
    assert.equal(check(text),undefined,text);
  }
  assert.equal(check('另有 '+h+' 的行级推演','mcp:search_project_text'),undefined);
});

test('导入行不能证明组件方法声明，字符串形参和输出键名分开核对',()=>{
  const use='ev-aaaaaaaaaaaaaaaa',def='ev-bbbbbbbbbbbbbbbb';
  const signature='`update` 是组件内声明的中间方法（'+use+'（1 行））。';
  const scalar='两者入参属性名与请求键名均为 `code`。'+def;
  function check(text:string,type='string') {
    const d=new CallerDiscovery('/wire','核对鸿蒙和 Android 调用链');
    d.next('harmony',page('Page.ets',"import { Writer } from './Wire'\nstruct Page {\n  update() { Writer.f('a') }\n}"),use);
    d.next('harmony',{total_lines:5,...page('Wire.ets',"export class Writer {\n  static f(val: "+type+") {\n    return { url: '/wire', data: { code: val.toUpperCase() } }\n  }\n}")},def);
    return d.conflict(text,new Map([['harmony',new Set([use,def])]]),true,id=>({
      id,kind:'source',source:'mcp:read_project_file',location:id===use?'Page.ets:1':'Wire.ets:1',
      observation_context:{delivered_end_line:id===use?4:5}}));
  }
  assert.match(check(signature)!,/方法声明在第 3 行/);
  assert.match(check(scalar)!,/字符串形参 val/);
  assert.equal(check(scalar,'Payload'),undefined);
  for (const line of [signature.replace('1 行','3 行'),signature.replace('update','missing'),signature.replace('是','不是'),
    scalar.replace('均为','是否均为'),scalar.replace('code','other'),scalar.replace(def,'')]) {
    assert.equal(check(line),undefined);
  }
});

test('组件导航不支持全仓排他结论，未读派发实现时不推断回调的必要条件',()=>{
  const discovery=new CallerDiscovery('/demo');
  const refs=new Map<Platform,Set<string>>([['harmony',new Set(['ev-aaaaaaaaaaaaaaaa'])]]);
  const complete='鸿蒙端所有上游入口如下。';
  const timing='只有 done 事件真正派发时才会执行。未读到 EventBus 的派发实现。';
  assert.equal(discovery.conflict(complete,refs),undefined);
  discovery.recordComponentTrace();
  assert.match(discovery.conflict(complete,refs)!,/入口列表/);
  assert.match(discovery.conflict(timing,refs)!,/必要条件/);
  for(const text of ['本次已读源码中核实到的鸿蒙端所有上游入口如下。',
    '鸿蒙端所有入口是否都已覆盖尚无法判断。','仅注册不能证明触发。未读到事件派发实现。',
    '假设只有 done 事件派发才会执行。未见派发实现。','鸿蒙端所有入口均按题设代入一次。']){
    assert.equal(discovery.conflict(text,refs),undefined);
  }
  assert.equal(discovery.conflict(complete,refs,false),undefined);
});

test('保留回调结果的不确定性时仍追踪显式调用链，限制工具时不预查',()=>{
  const lead='逐端核对接口的调用链。不要假设 Promise 在现场的结果。';
  assert.ok(asksForCallers(lead,'/demo/send'));
  for (const restriction of ['不要调用工具。','只看日志。','不追上游。']) {
    assert.ok(!asksForCallers(lead+restriction,'/demo/send'));
  }
  const discovery=new CallerDiscovery('/demo/send',lead);
  discovery.recordComponentTrace();
  const refs=new Map<Platform,Set<string>>([['harmony',new Set(['ev-aaaaaaaaaaaaaaaa'])]]);
  for (const claim of ['所有上游入口（全仓仅 1 个）','上游入口：在全仓库中检索 register，只命中一个位置。']) {
    assert.match(discovery.conflict(claim,refs)!,/全仓入口/);
  }
  assert.equal(discovery.conflict('仅核实一个入口，无法证明全仓只有一个。',refs),undefined);
});

test('明确要求分别引用声明和调用时，按行核对相邻方法及实际交付区间',()=>{
  const id='ev-0123456789abcdef';
  const refs=new Map<Platform,Set<string>>([['harmony',new Set([id])]]);
  const entry={id,kind:'source',source:'mcp:read_project_file',location:'ui/Cart.ets:71',
    observation_context:{delivered_end_line:73}};
  const quote='| 鸿蒙 | `Cart.send(value: string)` | `return Api.pay(value)` | '+id+'（72 行） |';
  for (const requireBoth of [true,false]) {
    const d=new CallerDiscovery('/cart/pay',requireBoth?'逐行引用方法声明与调用行':'逐行引用调用行');
    d.recordComponentTrace();
    d.next('harmony',page('ui/Cart.ets','  send(value: string) {\n    return Api.pay(value)\n  }',71),id);
    const check=(answer:string)=>d.conflict(answer,refs,true,()=>entry);
    assert.equal(Boolean(check(quote)),requireBoth);
    assert.equal(check(quote.replace('72 行','71–72 行')),undefined);
    assert.equal(check(quote+' '+id+'（71 行）'),undefined);
    assert.equal(check(quote.replace('Cart.send','Cart.other')),undefined);
    assert.equal(check(quote.replace('Api.pay','Api.refund')),undefined);
  }
});

test('组件装饰器行与具名方法声明分开核对，只采用同一引用页的唯一签名',()=>{
  const id='ev-aaaaaaaaaaaaaaaa';
  const claim='组件内声明 `forward(value: string)` '+id+'（2 行）';
  const code="import { Api } from './Api'\n@Component\nstruct Form {\n  forward(value: string) {\n  }";
  function check(answer:string,body=code,source='mcp:read_project_file') {
    const d=new CallerDiscovery('/form','核实鸿蒙调用链');
    d.next('harmony',page('Form.ets',body),id);
    return d.conflict(answer,new Map([['harmony',new Set([id])]]),true,()=>({
      id,kind:'source',source,location:'Form.ets:1',
      observation_context:{delivered_end_line:body.split('\n').length}}));
  }
  assert.match(check(claim)!,/声明在第 4 行/);
  assert.match(check(claim.replace('2 行','第 3 行'))!,/声明在第 4 行/);
  for (const answer of [claim.replace('2 行','4 行'),claim.replace('2 行','2–4 行'),
    claim.replace('forward','other'),claim.replace('声明','未声明'), '假设'+claim]) {
    assert.equal(check(answer),undefined);
  }
  assert.equal(check(claim,code+'\n  forward(value: string) {'),undefined);
  assert.equal(check(claim,code,'mcp:search_project_text'),undefined);
});

test('类名只命中一个组件文件头时，按原字符预算继续核对后面的调用',()=>{
  const step={symbol:'Goods',path:'api/Goods.ets',depth:1,classHint:true};
  const sites=[hit('screen/Page.ets',1)];
  const plan=()=>new CallerDiscovery('/items/pay','对照两端调用链');
  assert.deepEqual(plan().candidates('harmony',step,sites,true),[
    {relative_path:'screen/Page.ets',hitLine:1,start_line:1,end_line:200,max_chars:2000},
  ]);
  assert.equal(plan().candidates('harmony',step,[...sites,hit('screen/Second.ets',2)],true)[0]?.end_line,31);
  assert.equal(plan().candidates('harmony',{...step,classHint:false},sites,true)[0]?.end_line,31);
  assert.equal(plan().candidates('harmony',step,[hit('screen/Page.ets',88)],true)[0]?.end_line,118);
});

test('接口的搜索线索无法证明整份快照只在一处组装',()=>{
  const d=new CallerDiscovery('/parcel/track','对照两端调用链');
  const id='ev-aaaaaaaaaaaaaaaa';
  const claim='两端快照中 `/parcel/track` 仅出现在上述组装处，搜索见 [['+id+']]。';
  const check=(s:string,source='mcp:search_project_text')=>d.conflict(s,new Map(),true,
    ()=>({id,kind:'source',source,location:'Page.ets:1'}));
  assert.match(check(claim)!,/搜索命中/);
  for(const text of ['不能断言'+claim,claim.replace('快照','已读快照'),claim.replace('/track','/save'),
    claim.replace('快照','已读方法'),claim.replace('仅出现','出现')]) assert.equal(check(text),undefined);
  assert.equal(check(claim,'mcp:read_project_file'),undefined);
});
