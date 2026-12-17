import assert from 'node:assert/strict';
import test from 'node:test';
import {CallerReadPlan, GraphReadBudget, graphCallerPages, graphEnclosingFunction, graphHasGaps} from '../src/diagnosis/graph-callers.js';
const wrap = (navigation:unknown, snapshot_id='snap')=>({snapshot_id,adapter_truncated:false,navigation});
test('多入口推演要求读取计划包含已报告的调用文件，受限导航只作线索',()=>{
  const nav={locations:[],import_navigation:{locations:[{path:'A.ets'},{path:'B.ets'}]}};
  assert.equal(graphHasGaps(wrap(nav),new Set(['A.ets'])),true);
  assert.equal(graphHasGaps(wrap(nav),new Set(['A.ets','B.ets'])),false);
  assert.equal(graphHasGaps(wrap(nav)),false);
  for (const marker of [{scan:{limited:true}},{scan:{parse_errors:1}},{has_more:true},
    {receiver_navigation:{limited:true}},{method_navigation:{limited:true}}]) {
    assert.equal(graphHasGaps(wrap({...nav,...marker})),true);
  }
});
test('原生语言调用候选保留分派与父类型缺口，并且必须连接到被查询符号',()=>{
  const target='snap.mod.Screen.start';
  const caller={path:'src/Screen.java',start_line:10,end_line:20,call_line:14,
    qualified_name:'snap.mod.Screen$Anonymous1.completed',callee:target,name:'completed',hop:1,
    binding:'java_anonymous_enclosing',resolution:'lexical_candidate',
    dispatch:'virtual_candidate',supertype_resolution:'unknown'};
  const unrelated={...caller,qualified_name:'snap.other.Fake.run',callee:'snap.other.Other.start'};
  const pages=graphCallerPages(wrap({locations:[caller,unrelated]}),'snap',target);
  assert.equal(pages.length,1);
  assert.equal(pages[0]!.relative_path,'src/Screen.java');
  assert.equal(pages[0]!.nativeCallCandidate,true);
  assert.equal(pages[0]!.virtualDispatchCandidate,true);
  assert.equal(pages[0]!.unknownSupertype,true);
});
const outline = {file_path:'Api.ets',cols:['name','label','lines','qn'],rows:[
  ['send','Function','2-8','snap.Api.send'],['Fake','Class','1-20','snap.Api.Fake'],
]};
test('AST 定位使用交付行号、文件、可调用标签和最小包含范围',()=>{
  assert.equal(graphEnclosingFunction(wrap(outline),'Api.ets','4: return "/api"','/api')?.symbol,'snap.Api.send');
  for (const [path,code] of [['Other.ets','4: "/api"'],['Api.ets','40: "/api"'],['Api.ets','"/api"']]) {
    assert.equal(graphEnclosingFunction(wrap(outline),path!,code!,'/api'),undefined);
  }
  assert.equal(graphEnclosingFunction({...wrap(outline),adapter_truncated:true},'Api.ets','4: "/api"','/api'),undefined);
  assert.equal(graphEnclosingFunction(wrap({...outline,rows:[...outline.rows,['other','Function','2-8','snap.other']]}),
    'Api.ets','4: "/api"','/api'),undefined);
  for (const lines of ['8-2','1-999999999999999999999']) {
    assert.equal(graphEnclosingFunction(wrap({...outline,rows:[['send','Function',lines,'snap.send']]}),
      'Api.ets','4: "/api"','/api'),undefined);
  }
  assert.equal(graphEnclosingFunction(wrap(outline,''),'Api.ets','4: "/api"','/api'),undefined);
});
test('图路径必须属于同一索引，拒绝越界与畸形位置，读取范围有界并去重',()=>{
  const location = {path:'ui/Confirm.ets',start_line:50,end_line:500,qualified_name:'snap.ui.confirm'};
  const valid = wrap({locations:[location,location]});
  assert.deepEqual(graphCallerPages(valid,'snap'),[{relative_path:location.path,start_line:30,end_line:110,max_chars:4000,hitLine:50}]);
  assert.deepEqual(graphCallerPages({result:valid},'snap'),graphCallerPages(valid,'snap'));
  assert.deepEqual(graphCallerPages(valid,'other'),[]);
  for (const change of [{path:'../Bad.ets'},{path:'/Bad.ets'},{path:'ui\\Bad.ets'},{path:'secret.json'},
    {start_line:0},{start_line:1.5},{end_line:2},{qualified_name:'other.confirm'}]) {
    assert.deepEqual(graphCallerPages(wrap({locations:[{...location,...change}]}),'snap'),[]);
  }
  assert.deepEqual(graphCallerPages({...valid,adapter_truncated:true},'snap'),[]);
});

test('同文件不同调用方的读取窗口各自保留，总数最多六页',()=>{
  const locations = Array.from({length:8},(_,i)=>({path:'ui/Confirm.ets',start_line:i*200+1,
    end_line:i*200+10,qualified_name:'snap.ui.confirm'+i}));
  const pages = graphCallerPages(wrap({locations:[locations[0],...locations]}),'snap');
  assert.equal(pages.length,6);
  assert.deepEqual(pages.map(page=>page.hitLine),[1,201,401,601,801,1001]);
});

const importedRow = {path:'ui/Confirm.ets',start_line:20,end_line:520,call_line:500,
  import_line:1,import_end_line:12,name:'confirm',local:'sendJob'};
const imported = (row:Record<string,unknown>=importedRow,target='snap.net.enqueue') => wrap({
  locations:[],import_navigation:{target,locations:[row]},
});
test('补充导航保留独立来源，分别读取远距离调用与多行导入',()=>{
  assert.deepEqual(graphCallerPages(imported(),'snap','snap.net.enqueue'),[
    {relative_path:'ui/Confirm.ets',start_line:480,end_line:530,max_chars:4000,hitLine:500},
    {relative_path:'ui/Confirm.ets',start_line:1,end_line:16,max_chars:4000,hitLine:1},
  ]);
  const nearby = {...importedRow,call_line:25};
  assert.equal(graphCallerPages(imported(nearby),'snap','snap.net.enqueue').length,2);
  assert.equal(graphCallerPages(imported({...nearby,import_line:10}),'snap','snap.net.enqueue').length,1);
  assert.deepEqual(graphCallerPages(imported(importedRow,'other.enqueue'),'snap','snap.net.enqueue'),[]);
});
test('补充导航拒绝越界路径、畸形行号、过长导入和错误快照',()=>{
  for (const change of [{path:'../x.ets'},{path:'C:/x.ets'},{path:'ui\u0000/x.ets'},
    {call_line:19},{call_line:521},{call_line:1.5},{import_line:0},{import_end_line:0},
    {import_end_line:52},{import_line:'1'},{start_line:NaN},{end_line:Number.MAX_SAFE_INTEGER}]) {
    assert.deepEqual(graphCallerPages(imported({...importedRow,...change}),'snap','snap.net.enqueue'),[],JSON.stringify(change));
  }
});
test('补充窗口先读取并去重，总预算仍为六页',()=>{
  const navigation = {locations:Array.from({length:8},(_,i)=>({path:`native/${i}.ets`,
    start_line:1,end_line:10,qualified_name:'snap.native.'+i})),
    import_navigation:{target:'snap.net.enqueue',locations:[importedRow,importedRow]}};
  const pages = graphCallerPages(wrap(navigation),'snap','snap.net.enqueue');
  assert.equal(pages.length,6);
  assert.deepEqual(pages.slice(0,2),graphCallerPages(imported(),'snap','snap.net.enqueue'));
  assert.equal(pages[2]!.relative_path,'native/0.ets');
});

test('补充结果必须匹配本次查询的完整符号，保留模块扩展名推断提示',()=>{
  const candidate = imported({...importedRow,resolution:'js_to_ts_candidate'});
  assert.deepEqual(graphCallerPages(candidate,'snap','snap.other.enqueue'),[]);
  assert.deepEqual(graphCallerPages(candidate,'snap'),[]);
  const pages = graphCallerPages(candidate,'snap','snap.net.enqueue');
  assert.equal(pages.length,2);
  assert.ok(pages.every(page=>page.jsToTs));
});

test('ArkUI 回调注册、调用和导入相距较远时分别读取，并拒绝错误的事件行',()=>{
  const row = {...importedRow,struct_name:'Confirm',event:'onClick',event_line:100};
  const pages = graphCallerPages(imported(row),'snap','snap.net.enqueue');
  assert.deepEqual(pages.map(p=>p.hitLine),[500,100,1]);
  assert.ok(pages.every(p=>p.eventCallback));
  const nearby = graphCallerPages(imported({...row,event_line:490}),'snap','snap.net.enqueue');
  assert.deepEqual(nearby.map(p=>p.hitLine),[500,1]);
  for (const change of [{event_line:19},{event_line:501},{event_line:'100'},
    {event:'bad'},{event:undefined},{path:'Confirm.ts'}]) {
    assert.deepEqual(graphCallerPages(imported({...row,...change}),'snap','snap.net.enqueue'),[]);
  }
});

test('六页预算优先覆盖尚未安排的调用行，仍保留有余量的相邻窗口',()=>{
  const calls = [42,56,223,262,277,356].map((call_line,i)=>({
    ...importedRow,call_line,path:i<2?'Playback.ets':'Setting.ets',import_end_line:1,
  }));
  const trace = (locations:unknown[]) => wrap({
    locations:[],import_navigation:{target:'snap.enqueue',locations},
  });
  const pages = graphCallerPages(trace(calls),'snap','snap.enqueue');
  assert.equal(pages.length,6);
  assert.ok(pages.some(p=>p.hitLine===356));
  assert.ok(calls.every(row=>pages.some(page=>page.relative_path===row.path &&
    page.start_line<=row.call_line && row.call_line<=page.end_line)));
  assert.ok(graphCallerPages(trace(calls.slice(0,2)),'snap','snap.enqueue')
    .some(page=>page.hitLine===56));
});

test('仅为回调内未覆盖的提前返回补读，畸形分支不影响有效调用和导入',()=>{
  const row = {...importedRow,event:'onClick',event_line:100};
  const pages = (guard_spans:unknown,base:Record<string,unknown>=row) =>
    graphCallerPages(imported({...base,guard_spans}),'snap','snap.net.enqueue');
  const guard = {start_line:180,end_line:185};
  const valid = pages([guard,{start_line:102,end_line:105},{start_line:481,end_line:482}]);
  assert.deepEqual(valid.map(p=>p.hitLine),[500,100,1,185]);
  assert.ok(valid[3]!.start_line<=180 && valid[3]!.end_line>=185);
  assert.deepEqual(pages([guard],importedRow).map(p=>p.hitLine),[500,1]);
  for (const bad of [null,{},[guard,guard,guard,guard],[{start_line:99,end_line:101}],
    [{start_line:450,end_line:501}],[{start_line:104,end_line:146}],
    [{start_line:200,end_line:190}],[{start_line:'180',end_line:185}],[null]]) {
    assert.deepEqual(pages(bad).map(p=>p.hitLine),[500,100,1]);
  }
});

test('调用前的语句限定在当前组件回调里，越界或超长只报缺口',()=>{
  const row={...importedRow,struct_name:'Confirm',event:'onClick',event_line:100};
  const pages=(argument_spans:unknown)=>graphCallerPages(imported({...row,argument_spans}),'snap','snap.net.enqueue');
  const first={start_line:151,end_line:153};
  const last={start_line:240,end_line:247};
  const valid=pages([first,last]);
  assert.deepEqual(valid.map(page=>page.hitLine),[500,100,1,20,153,247]);
  assert.ok(valid.every(page=>page.argumentContext && !page.partialArgumentContext));
  const ranges=(count:number,size:number)=>Array.from({length:count},(_,i)=>({
    start_line:110+i*10,end_line:109+i*10+size,
  }));
  assert.ok(pages(ranges(6,4)).every(page=>!page.partialArgumentContext));
  for(const bad of [[last,first],[first,first],[first,last,last,last],null,[],
    ranges(7,1),ranges(5,5),
    [{start_line:99,end_line:100}],[{start_line:499,end_line:501}],
    [{start_line:240,end_line:248}],[{start_line:'200',end_line:202}]]) {
    const reads=pages(bad);
    assert.deepEqual(reads.map(page=>page.hitLine),[500,100,1,20]);
    assert.ok(reads.every(page=>page.partialArgumentContext));
  }
});

test('少量组件调用优先读到方法末行，读取提示不能覆盖范围或导入校验',()=>{
  const row={...importedRow,struct_name:'Confirm',start_line:120,end_line:519,
    argument_spans:[{start_line:220,end_line:220}],argument_body_fits:true};
  const pages=(change:Record<string,unknown>)=>graphCallerPages(imported({...row,...change}),
    'snap','snap.net.enqueue','net/Queue.ets','所有入口','harmony','enumerate');
  assert.deepEqual(pages({}).map(p=>[p.start_line,p.end_line,p.hitLine]),[[120,519,519],[1,16,1]]);
  for (const bad of [{end_line:520},{argument_body_fits:1},{argument_spans:[null]},
    {argument_body_fits:undefined},{event:'onClick',event_line:135}]) {
    const reads=pages(bad);
    assert.ok(reads.some(p=>p.hitLine===500) && reads.some(p=>p.hitLine===1));
    assert.ok(!reads.some(p=>p.start_line<=120 && p.end_line>=500));
  }
});

const methodSite = {path:'Page.ets',struct_name:'Editor',name:'save',start_line:80,end_line:210,
  callee:'prepare',callee_line:10,call_line:200,hop:1};
const fromButton = {path:'Page.ets',struct_name:'Editor',name:'build',start_line:301,end_line:602,
  callee:'save',callee_line:80,call_line:600,event:'onClick',event_line:350,hop:2,
  guard_spans:[{start_line:403,end_line:405}]};
const methodTrace = (locations:unknown[], target='snap.Page.Editor.prepare') =>
  wrap({locations:[],method_navigation:{target,locations}});

test('组件实例调用只追同快照、同大纲文件、同属主和相连的两跳',()=>{
  const symbol = 'snap.Page.Editor.prepare';
  const pages = (locations:unknown[])=>graphCallerPages(methodTrace(locations),'snap',symbol,'Page.ets');
  assert.deepEqual(pages([methodSite,fromButton]).map(p=>p.hitLine),[200,600,350,80,405]);
  assert.deepEqual(pages([fromButton]),[]);
  assert.deepEqual(graphCallerPages(methodTrace([methodSite]),'snap',symbol,'Wrong.ets'),[]);
  assert.deepEqual(graphCallerPages(methodTrace([methodSite]),'snap','snap.Page.Other.prepare','Page.ets'),[]);
  for (const change of [{callee_line:81},{callee:'other'},{path:'Other.ets'},{struct_name:'Other'},
    {call_line:603},{event_line:12},{hop:3}]) {
    assert.deepEqual(pages([methodSite,{...fromButton,...change}]).map(p=>p.hitLine),[200]);
  }
  for (const change of [{name:'a.b'},{callee:'wrong'},{struct_name:'Wrong'},{path:'Page.ts'},
    {call_line:0},{end_line:100},{start_line:0},{callee_line:'10'}]) {
    assert.deepEqual(pages([{...methodSite,...change}]),[]);
  }
});

test('相对导入与 this 方法串联时保留调用、导入、方法签名、回调和条件，仍限制六页',()=>{
  const target = 'snap.net.pack';
  const parent = {...methodSite,import_line:1,import_end_line:1};
  const trace = (site:unknown) => wrap({
    locations:[],import_navigation:{target,locations:[parent]},
    method_navigation:{target,locations:[site]},
  });
  const pages = graphCallerPages(trace(fromButton),'snap',target,'net.ets');
  assert.deepEqual(pages.map(p=>p.hitLine),[200,1,600,350,80,405]);
  assert.equal(graphCallerPages(trace({...fromButton,path:'Wrong.ets'}),'snap',target,'net.ets').length,2);
});

const receiverRow = {path:'ui/Editor.ets',hop:1,struct_name:'Editor',name:'build',receiver:'vm',
  local:'Service',binding:'declared_type',start_line:100,end_line:350,call_line:320,
  import_line:1,import_end_line:1,field_line:52,field_end_line:52,event:'onClick',event_line:205};
const receiverTrace = (row:Record<string,unknown>,extra:Record<string,unknown>={}) => wrap({
  locations:[],receiver_navigation:{target:'snap.net.Store.reserve',target_path:'net/Store.ets',
    target_class:'Store',method:'reserve',locations:[row],...extra},
});
const receiverPages = (row:Record<string,unknown>,extra?:Record<string,unknown>)=>
  graphCallerPages(receiverTrace(row,extra),'snap','snap.net.Store.reserve','net/Store.ets','','harmony');

test('跨对象追踪回读字段、实际调用、类导入及远处重新赋值，保留绑定方式',()=>{
  const pages = receiverPages(receiverRow);
  assert.deepEqual(pages.map(p=>p.hitLine),[320,205,1,52]);
  assert.ok(pages.every(p=>p.receiverBinding==='declared_type' && p.eventCallback));
  const injected = {...receiverRow,binding:'reassigned_type',assignment_lines:[72,93]};
  assert.deepEqual(receiverPages(injected).map(p=>p.hitLine),[320,205,1,52,72,93]);
  const near = receiverPages({...receiverRow,field_line:15,field_end_line:16,binding:'constructor'});
  assert.equal(near.length,3);
  assert.ok(near.some(p=>p.start_line===1 && p.end_line>=16 && p.receiverBinding==='constructor'));
});

test('跨对象位置须匹配当前大纲文件、类与方法，拒绝伪造路径及异常行号',()=>{
  for (const extra of [{target_path:'other/Store.ets'},{target:'other.net.Store.reserve'},
    {target_class:'Other'},{method:'other'},{locations:Array(7).fill(receiverRow)}]) {
    assert.deepEqual(receiverPages(receiverRow,extra),[]);
  }
  for (const change of [{receiver:'a.b'},{local:''},{struct_name:'Bad.Name'},{field_line:0},
    {field_line:51.5},{field_end_line:99},{binding:'unknown'},{hop:2},{path:'../Editor.ets'},
    {binding:'reassigned_type',assignment_lines:[0]},{binding:'reassigned_type',assignment_lines:[1,2,3]}]) {
    assert.deepEqual(receiverPages({...receiverRow,...change}),[]);
  }
});

test('内置索引对长方法优先读调用行，补读签名并拒绝越界坐标',()=>{
  const row = {path:'ui/Editor.ts',qualified_name:'snap.editor.run',start_line:30,end_line:500,call_line:420};
  const pages = (call_line:unknown)=>graphCallerPages(wrap({locations:[{...row,call_line}]}),'snap');
  assert.deepEqual(pages(420).map(p=>[p.start_line,p.end_line,p.hitLine]),[[400,480,420],[28,35,30]]);
  for (const line of [null,29,501,33.2,'420',Number.MAX_SAFE_INTEGER]) assert.deepEqual(pages(line),[]);
  assert.deepEqual(pages(31).map(p=>p.hitLine),[31]);
});

test('有提前返回的中等长度回调连续读取，保留调用作为预算截断时的续读目标',()=>{
  const row = {...importedRow,event:'onClick',event_line:91,call_line:219,
    guard_spans:[{start_line:142,end_line:145}]};
  const pages = graphCallerPages(imported(row),'snap','snap.net.enqueue');
  assert.deepEqual(pages.map(p=>p.hitLine),[219,1]);
  assert.equal(pages[0]!.start_line,87);
  assert.equal(pages[0]!.end_line,227);
  assert.equal(pages[0]!.max_chars,4000);
  const far = graphCallerPages(imported({...row,call_line:300}),'snap','snap.net.enqueue');
  assert.deepEqual(far.map(p=>p.hitLine),[300,91,1,145]);
  const invalid = graphCallerPages(imported({...row,guard_spans:[{start_line:0,end_line:1}]}),'snap','snap.net.enqueue');
  assert.deepEqual(invalid.map(p=>p.hitLine),[219,91,1]);
});

test('静态方法按导入类和目标文件回读，箭头回调与页面事件分别保留',()=>{
  const target = 'snap.api.Api.post';
  const row = {...importedRow,binding:'static_method',imported:'Api',method:'post',
    hop:1,target_path:'net/Api.ets',callback_line:100};
  const pages = (change:Record<string,unknown>)=>
    graphCallerPages(imported({...row,...change},target),'snap',target,'net/Api.ets');
  assert.deepEqual(pages({}).map(p=>p.hitLine),[500,100,1]);
  assert.ok(pages({}).every(p=>p.arrowCallback && !p.eventCallback));
  for (const event of ['onPageBegin','onPageEnd']) {
    const events = pages({event,event_line:95,callback_line:undefined});
    assert.deepEqual(events.map(p=>p.hitLine),[500,95,1]);
    assert.ok(events.every(p=>p.eventCallback && !p.arrowCallback));
  }
  for (const change of [{callback_line:19},{callback_line:501},{callback_line:'100'},
    {method:'other'},{imported:'Other'},{target_path:'other/Api.ets'},{hop:2},
    {event:'onClick',event_line:100}]) assert.deepEqual(pages(change),[]);
});

test('跨文件静态调用的第二跳必须能接到本次查询的第一跳',()=>{
  const target = 'snap.api.Api.post';
  const first = {...importedRow,binding:'static_method',imported:'Api',method:'post',
    hop:1,target_path:'net/Api.ets',class_name:'Proxy'};
  const second = {...first,hop:2,target_path:first.path,path:'View.ets',imported:'Proxy',method:first.name};
  const pages = (change:Record<string,unknown>)=>graphCallerPages(wrap({locations:[],
    import_navigation:{target,locations:[first,{...second,...change}]}}),'snap',target,'net/Api.ets');
  assert.ok(pages({}).some(p=>p.relative_path==='View.ets'));
  for (const change of [{target_path:'Wrong.ets'},{imported:'Other'},{method:'other'}]) {
    assert.ok(pages(change).every(p=>p.relative_path===first.path));
  }
});

test('跨对象第二跳只接到已核实的第一跳，保留可选接收者与回调条件',()=>{
  const first = {path:'vm/Player.ets',hop:1,class_name:'Player',name:'play',receiver:'source',
    local:'Store',binding:'reassigned_type',assignment_lines:[24],start_line:115,end_line:117,
    call_line:116,import_line:2,import_end_line:2,field_line:19,field_end_line:19};
  const second = {...receiverRow,hop:2,target_path:first.path,imported:'Player',method:'play',
    callee_line:115,optional_receiver:true,event:undefined,event_line:undefined,callback_line:206,
    binding:'reassigned_type',assignment_lines:[144]};
  const pages = (parent:Record<string,unknown>,child:Record<string,unknown>)=>
    receiverPages(first,{locations:[{...first,...parent},{...second,...child}]});
  const valid = pages({},{});
  assert.ok(valid.length<=6);
  assert.ok([2,19,24,115,116].every(n=>valid.some(p=>p.relative_path===first.path &&
    p.start_line<=n && p.end_line>=n)));
  const entry = valid.filter(p=>p.relative_path===second.path);
  assert.ok(entry.some(p=>p.hitLine===320));
  assert.ok(entry.some(p=>p.hitLine===206));
  assert.ok(entry.every(p=>p.optionalReceiver && p.arrowCallback && p.secondReceiverHop));
  for (const change of [{callee_line:116},{target_path:'wrong.ets'},{imported:'Other'},
    {method:'other'},{optional_receiver:'true'},{hop:3},{callback_line:321}]) {
    assert.ok(pages({},change).every(p=>p.relative_path!==second.path));
  }
  for (const change of [{callback_line:115},{event:'onClick',event_line:115},
    {start_line:114},{end_line:115},{import_line:0},{field_line:-1},{class_name:'Other'},
    {path:'wrong.ets'},{binding:'unknown'},{end_line:'117'}]) {
    assert.ok(pages(change,{}).every(p=>p.relative_path!==second.path));
  }
  assert.deepEqual(receiverPages(second),[]);
});

test('默认导入回读目标文件中的导出声明，校验本地别名、所属类和行号',()=>{
  const row = {...receiverRow,import_kind:'default',imported:'Store',target_path:'net/Store.ets',
    export_line:14,export_end_line:15};
  const pages = receiverPages(row);
  assert.ok(pages.every(page=>page.defaultImport));
  assert.ok(pages.some(page=>page.relative_path==='net/Store.ets' && page.hitLine===14 && page.end_line>=15));
  assert.ok(pages.some(page=>page.relative_path===row.path && page.hitLine===1));
  for (const change of [{target_path:undefined},{target_path:'../net/Store.ets'},{imported:'Wrong'},
    {import_kind:'other'},{export_line:0},{export_line:'14'},{export_end_line:13},
    {export_end_line:31},{export_end_line:Number.MAX_SAFE_INTEGER}]) {
    assert.deepEqual(receiverPages({...row,...change}),[]);
  }
});

test('默认导入静态方法的第二跳要求首跳有效，共用导出声明只回读一次',()=>{
  const target = 'snap.api.Api.post';
  const first = {...importedRow,binding:'static_method',import_kind:'default',imported:'Api',
    export_line:8,export_end_line:8,method:'post',hop:1,target_path:'net/Api.ets',class_name:'Proxy'};
  const second = {...first,hop:2,target_path:first.path,path:'View.ets',imported:'Proxy',method:first.name};
  const pages = (parent:Record<string,unknown>)=>graphCallerPages(wrap({locations:[],
    import_navigation:{target,locations:[parent,parent,second]}}),'snap',target,'net/Api.ets');
  const result = pages(first);
  assert.equal(result.filter(p=>p.relative_path==='net/Api.ets').length,1);
  assert.ok(result.some(p=>p.relative_path==='View.ets'));
  assert.ok(result.length<=6);
  assert.deepEqual(pages({...first,export_line:0}),[]);
});

const route = {package:'@lib/cards',public_name:'Pay',manifest:'libs/cards/oh-package.json5',
  overrides_line:4,override_line:9,name_line:5,main_line:2,entry:'libs/cards/Index.ets',
  reexport_line:10,reexport_end_line:12};
const packageRow = {...importedRow,imported:'Billing',method:'submit',name:'onConfirm',hop:1,
  binding:'static_method',target_path:'libs/cards/src/Engine.ets',package_route:route};
const packagePages = (rows:Record<string,unknown>[],question='',mode:'adaptive'|'fixed'='fixed')=>{
  const target = 'snap.module.Billing.submit';
  return graphCallerPages(wrap({locations:[],import_navigation:{target,locations:rows}}),
    'snap',target,packageRow.target_path,question,'harmony',mode);
};

test('本地包优先完整回读根映射、模块清单和入口转导出，共用窗口不重复',()=>{
  const pages = packagePages([packageRow,packageRow]);
  assert.ok(pages.every(p=>p.packageImport));
  assert.deepEqual(pages.filter(p=>p.exportEndLine).map(p=>[p.relative_path,p.hitLine,p.exportEndLine]),[
    ['oh-package.json5',4,9], [route.manifest,2,5], [route.entry,10,12],
  ]);
  assert.equal(pages.length,5);
  const distant = packagePages([{...packageRow,package_route:{...route,override_line:95}}]);
  assert.deepEqual(distant.filter(p=>p.relative_path==='oh-package.json5').map(p=>p.hitLine),[95,4]);
  const guards = packagePages([{...packageRow,struct_name:'Confirm',
    guard_spans:[{start_line:74,end_line:77},{start_line:105,end_line:106}]}]);
  assert.equal(guards.length,6);
  assert.ok(guards.some(p=>p.start_line<=74 && p.end_line>=106 && p.hitLine===106));
});

test('包导入拒绝未知配置文件、跨模块路径、错误类、伪造行和孤立第二跳',()=>{
  const target = 'snap.module.Billing.submit';
  for (const platform of ['android','ios',undefined]) {
    assert.deepEqual(graphCallerPages(imported(packageRow,target),'snap',target,packageRow.target_path,'',platform),[]);
  }
  for (const change of [{manifest:'oh-package.json5'}, {manifest:'libs/cards/data.json5'},
    {manifest:'../libs/cards/oh-package.json5'},{manifest:'libs/other/oh-package.json5'},
    {entry:'libs/cards/../Index.ets'},{entry:'libs/cards/Index.json5'},
    {entry:'libs/cards2/Index.ets'},{entry:packageRow.target_path},{package:'../bad'},
    {name_line:0},{main_line:'2'},{main_line:90},{override_line:3},{overrides_line:0},
    {reexport_line:15},{reexport_end_line:100},{public_name:'bad.alias'}]) {
    assert.deepEqual(packagePages([{...packageRow,package_route:{...route,...change}}]),[]);
  }
  for (const change of [{hop:2},{hop:3},{method:'other'},{method:{toString:null}},{imported:'Other'},
    {import_kind:'default'},{target_path:'libs/cards/other.ets'},{path:'data.json5'}]) {
    assert.deepEqual(packagePages([{...packageRow,...change}]),[]);
  }
});

test('题目中的完整页面和方法名优先，字符串值和后续日志不改变排序',()=>{
  const rows = ['Archive','Cart','Checkout','Finish'].map((name,i)=>({...packageRow,
    path:'ui/'+name+'.ets',name:'submit'+i}));
  const first = (question:string)=>{
    const pages = packagePages(rows,question);
    assert.ok(pages.length<=6);
    return pages[0]!.relative_path;
  };
  assert.equal(first('追踪 Checkout.submit2 的调用链'),'ui/Checkout.ets');
  assert.equal(first('从 submit3 方法查调用链'),'ui/Finish.ets');
  assert.equal(first('取值为 "Checkout"\n日志里提到 Finish'),'ui/Archive.ets');
  assert.equal(first('用 CheckoutExtra 或 submit30 对照'),'ui/Archive.ets');
  assert.equal(first('某文件 ../other.ts'),'ui/Archive.ets');
});

test('跨对象及顶层函数均需要核实本地转导出',()=>{
  const target = 'snap.cards.submit';
  const row = {...packageRow,imported:'submit',binding:undefined,method:undefined};
  const pages = graphCallerPages(imported(row,target),'snap',target,row.target_path,'','harmony');
  assert.ok(pages.some(p=>p.relative_path===route.entry));
  const receiver = {...receiverRow,imported:'Store',method:'reserve',target_path:'net/Store.ets',
    package_route:{...route,entry:'net/Index.ets',manifest:'net/oh-package.json5'},
    event:undefined,event_line:undefined};
  assert.ok(receiverPages(receiver).some(p=>p.relative_path==='net/Index.ets'));
  assert.deepEqual(receiverPages({...receiver,method:'other'}),[]);
});

test('短页释放的额度可分给有实际调用位置的候选，原生位置和超长列表仍有界',()=>{
  const rows = Array.from({length:7},(_,i)=>({...packageRow,path:'ui/Form'+i+'.ets'}));
  const pages = (n:number)=>packagePages(rows.slice(0,n),'','adaptive');
  assert.deepEqual(pages(4).slice(0,6),packagePages(rows.slice(0,4)));
  assert.equal(pages(4).length,11);
  assert.equal(pages(6).length,12);
  assert.equal(pages(7).length,6);
  assert.deepEqual(pages(4).filter(p=>p.exportEndLine).map(p=>p.relative_path),
    ['oh-package.json5',route.manifest,route.entry]);
  assert.equal(packagePages([rows[0]!,rows[0]!,rows[1]!],'','adaptive').length,7);
  const locations = rows.map(row=>({...row,qualified_name:'snap.fn'}));
  assert.equal(graphCallerPages(wrap({locations}),'snap',undefined,undefined,'','harmony','adaptive').length,6);
});

test('明确指定入口时少读其他页面，跨页问题、多个入口或输入字符串不缩小范围',()=>{
  const rows = ['Cart','Checkout','Orders'].map((name,i)=>({...packageRow,
    path:'ui/'+name+'.ets',name:'confirm'+i}));
  const callers = (q:string)=>[...new Set(packagePages(rows,q,'adaptive').filter(p=>!p.exportEndLine)
    .map(p=>p.relative_path))];
  assert.deepEqual(callers('追踪 Checkout.confirm1'),['ui/Checkout.ets']);
  assert.deepEqual(callers('追踪 Checkout'),['ui/Checkout.ets']);
  for (const q of ['Checkout 与 Cart 对照','追踪所有入口，包括 Checkout','值为 "Checkout"','核对 confirm1']) {
    assert.equal(callers(q).length,3,q);
  }
  const nearby = {...packageRow,struct_name:'Confirm',guard_spans:[{start_line:470,end_line:471}]};
  const guards = packagePages([nearby],'','adaptive');
  assert.equal(guards.length,5);
  assert.ok(guards.some(p=>p.start_line<=470 && p.hitLine===500));
});

test('新增读取需要至少一页剩余字符、正常进展和后续工具额度，失败或截断即停止扩展',()=>{
  const page = (n:number)=>({content:'x'.repeat(n),truncated:false});
  const used = (size:number)=>{
    const budget = new GraphReadBudget();
    for (let i=0;i<6;i++) budget.charge(page(size),true);
    return budget;
  };
  assert.equal(used(4000).admit(100,false),false);
  const almost = used(3300);
  assert.equal(almost.admit(100,false),true);
  assert.equal(almost.admit(100,false),false);
  almost.charge(page(201),true);
  assert.equal(almost.admit(100,false),false);
  assert.equal(used(1).admit(4,false),false);
  assert.equal(used(1).admit(6,true),false);
  const short = used(12);
  for (let i=0;i<6;i++) {
    assert.ok(short.admit(20-i,false));
    short.charge(page(100),true);
  }
  assert.equal(short.admit(20,false),false);
  for (const result of [undefined,{},page(0),page(4001),{...page(20),truncated:true},page(1)]) {
    const budget = used(50);
    budget.charge(result,!(result && 'content' in result && result.content==='x'));
    assert.equal(budget.admit(90,false),false);
  }
});

const factoryRow = {path:'ui/Editor.ets',hop:1,class_name:'Editor',name:'send',local:'Service',
  binding:'factory_return',target_path:'net/Store.ets',imported:'Store',method:'reserve',
  start_line:100,end_line:350,receiver_line:318,call_line:320,import_line:1,import_end_line:2,
  factory:'shared',export_line:14,export_end_line:15,factory_line:76,factory_end_line:84};

test('静态工厂回读调用表达式、远处导入、完整方法声明和默认导出',()=>{
  const pages = receiverPages({...factoryRow,import_kind:'default',export_line:14,export_end_line:15});
  assert.deepEqual(pages.map(p=>[p.relative_path,p.hitLine,p.exportEndLine]),[
    ['ui/Editor.ets',320,undefined],['ui/Editor.ets',1,undefined],
    ['net/Store.ets',76,84],['net/Store.ets',14,15],
  ]);
  assert.ok(pages.every(p=>p.defaultImport && p.receiverBinding==='factory_return'));
  assert.ok(pages[0]!.start_line<=318 && pages[0]!.end_line>=320);
  assert.equal(pages[2]!.end_line,84);
  const sameLine = receiverPages({...factoryRow,import_kind:'default',export_line:1,export_end_line:1,
    factory_line:1,factory_end_line:8});
  assert.deepEqual(sameLine.filter(p=>p.defaultImport && p.exportEndLine).map(p=>p.exportEndLine),[8]);
});

test('静态工厂拒绝目标错配、非法跨度及混入字段的候选',()=>{
  for (const change of [{target_path:'other.ets'},{target_path:'../other.ets'},{path:'Editor.kt'},
    {method:'send'},{imported:'Other'},{local:'a.b'},{factory:'get()'},{factory:undefined},
    {export_line:0},{export_end_line:77},{export_end_line:32},{export_line:undefined},{factory_line:'76'},{factory_end_line:75},{factory_end_line:117},{receiver_line:304},
    {receiver_line:321},{receiver_line:319.5},{class_name:'Bad.class'},{struct_name:'Editor'},
    {optional_receiver:true},{field_line:3},{field_end_line:4},{receiver:'vm'},{assignment_lines:[5]}]) {
    assert.deepEqual(receiverPages({...factoryRow,...change}),[],JSON.stringify(change));
  }
});

test('两层工厂调用必须接到同一个中间类的方法，回调不继续上溯',()=>{
  const next = {...factoryRow,hop:2,path:'Page.ts',class_name:undefined,target_path:factoryRow.path,
    imported:'Editor',local:'E',method:'send',callee_line:100,name:'open',factory:'active',
    start_line:3,end_line:5,receiver_line:4,call_line:4,export_line:28,export_end_line:28,factory_line:30,factory_end_line:32};
  const pages = (parent={},child={})=>graphCallerPages(receiverTrace(factoryRow,{locations:[
    {...factoryRow,...parent},{...next,...child},
  ]}),'snap','snap.net.Store.reserve','net/Store.ets','','harmony','adaptive');
  assert.equal(pages().length,7);
  assert.ok(pages().some(p=>p.relative_path===next.path && p.secondReceiverHop));
  assert.ok(pages().some(p=>p.relative_path===factoryRow.path && p.hitLine===28 && p.exportEndLine===32));
  assert.deepEqual(receiverPages(next),[]);
  for (const change of [{callback_line:110},{factory_line:0},{class_name:'Wrong'}]) {
    assert.ok(pages(change).every(p=>p.relative_path!==next.path));
  }
  for (const change of [{callee_line:101},{imported:'Wrong'},{method:'other'},{target_path:'Bad.ets'}]) {
    assert.ok(pages({},change).every(p=>p.relative_path!==next.path));
  }
});

test('星号转导出要求原名一致，保留不完整标记并阻止自动填表',()=>{
  const star = {...route,public_name:'Billing',reexport_kind:'star',unresolved_stars:2};
  const row = {...packageRow,package_route:star};
  const pages = packagePages([row]);
  assert.ok(pages.length && pages.every(p=>p.starImport && p.partialStar));
  const entry = pages.find(p=>p.relative_path===route.entry)!;
  assert.deepEqual([entry.start_line,entry.end_line,entry.hitLine,entry.exportEndLine],[6,16,10,12]);
  for (const unresolved_stars of [0,2]) {
    const candidate = {...row,package_route:{...star,unresolved_stars}};
    assert.ok(graphHasGaps(wrap({locations:[],import_navigation:{locations:[candidate]}})));
    assert.ok(packagePages([candidate]).every(p=>p.starImport && p.partialStar===(unresolved_stars>0)));
  }
  for (const change of [{public_name:'Pay'},{unresolved_stars:-1},{unresolved_stars:'2'},
    {unresolved_stars:12},{reexport_kind:'unknown'},{reexport_kind:undefined},{unresolved_stars:undefined}]) {
    assert.deepEqual(packagePages([{...row,package_route:{...star,...change}}]),[]);
  }
  const explicit = packagePages([packageRow],'核对具名与星号转导出').find(p=>p.relative_path===route.entry)!;
  assert.equal(explicit.start_line,1);
  assert.equal(explicit.exportEndLine,12);
  assert.equal(explicit.starImport,undefined);
});

test('嵌套箭头回调按源码顺序检查注册行，分别回读远处注册位置',()=>{
  const row = {...factoryRow,callback_line:310,outer_callback_lines:[110,220]};
  const pages = receiverPages(row);
  assert.ok(pages.length && pages.every(p=>p.nestedCallback && p.arrowCallback));
  assert.ok([110,220,310,320].every(n=>pages.some(p=>p.relative_path===row.path &&
    p.start_line<=n && p.end_line>=n)));
  for (const change of [{callback_line:undefined},{callback_line:321},{outer_callback_lines:[]},
    ...[[99],[140,220,230],[310],[190,190],[220,210],['110'],[150.5]].map(outer_callback_lines=>({outer_callback_lines}))]) {
    assert.deepEqual(receiverPages({...row,...change}),[]);
  }
});

test('明确点名鸿蒙调用文件时区分同名页面，指定路径本身不能引入读取',()=>{
  const lead = '逐端核对鸿蒙和 Android 接口 `/demo/query` 的调用链，鸿蒙调用方 ';
  const rows = ['products/a/Page.ets','products/b/Page.ets'].map(path=>({...packageRow,path}));
  const files = (q:string)=>[...new Set(packagePages(rows,q,'adaptive')
    .filter(p=>!p.exportEndLine).map(p=>p.relative_path))];
  assert.deepEqual(files(lead+'products/b/Page.ets。'),['products/b/Page.ets']);
  for (const q of [lead+'products/c/Page.ets。',lead+'products/b/Page.ets。核对所有入口',
    lead+'../b/Page.ets',lead+'products/b/Page.ets，不要自动读取',lead+'\nproducts/b/Page.ets']) {
    assert.deepEqual(files(q),rows.map(r=>r.path));
  }
});

const pageTarget='snap.module.Billing.submit';
function callerBatch(question='核对所有入口') {
  return new CallerReadPlan('snap',pageTarget,packageRow.target_path,question);
}
function tracePage(number:number,next_cursor?:string) {
  const locations=Array.from({length:6},(_,i)=>({...packageRow,path:'Entry'+number+i+'.ets'}));
  return {function:pageTarget,locations:[],import_navigation:{target:pageTarget,locations},
    caller_page:{number,direct_only:true,scan_incomplete:false,next_cursor}};
}
test('分页沿用一份图回读预算，跨页复用清单，超出短页上限停止',()=>{
  const batch=callerBatch();
  const token='a'.repeat(32),next='b'.repeat(32);
  assert.equal(batch.append(wrap(tracePage(1,token))),token);
  assert.equal(batch.windows.length,15);
  assert.equal(batch.append(wrap(tracePage(2,next)),token),undefined);
  assert.equal(batch.incomplete,true);
  assert.equal(batch.windows.length,24);
  for(const path of ['oh-package.json5',route.manifest,route.entry]) {
    assert.equal(batch.windows.filter(p=>p.relative_path===path).length,1);
  }
  for(let i=0;i<24;i++){
    if(i>=6) assert.equal(batch.budget.admit(100,false),true);
    batch.budget.charge({content:'x',truncated:false},true);
  }
  assert.equal(batch.budget.admit(100,false),false);
  const full=callerBatch().budget;
  for(let i=0;i<6;i++)full.charge({content:'x'.repeat(4000),truncated:false},true);
  assert.equal(full.admit(100,false),false);
});

test('后续调用方必须来自原快照、原目标、同一组且按页递增，错误页保留已读线索',()=>{
  const token='a'.repeat(32);
  const page=tracePage(2);
  for(const invalid of [wrap(page,'other'),wrap({...page,function:'snap.bad'}),wrap(tracePage(3)),
      wrap({...page,import_navigation:{...page.import_navigation,target:'snap.bad'}}),
      wrap({...page,import_navigation:{...page.import_navigation,locations:[{...packageRow,hop:2}]}}),
      wrap({...page,caller_page:undefined}),{...wrap(page),adapter_truncated:true},undefined]) {
    const batch=callerBatch();
    assert.equal(batch.append(wrap(tracePage(1,token))),token);
    const retained=batch.windows.slice();
    assert.equal(batch.append(invalid,token),undefined);
    assert.ok(batch.incomplete);
    assert.deepEqual(batch.windows,retained);
  }
  for(const question of ['仅问某个入口','核对调用链\n所有入口','核对所有输入和其他参数的调用链','输入为“所有入口”']) {
    assert.equal(callerBatch(question).append(wrap(tracePage(1,token))),undefined);
  }
  for(const malformed of ['invalid','', 'A'.repeat(32)]) {
    assert.equal(callerBatch().append(wrap(tracePage(1,malformed))),undefined);
  }
  const batch=callerBatch();
  assert.equal(batch.append(wrap(tracePage(1,token))),token);
  assert.equal(batch.append(wrap(tracePage(2,token)),'c'.repeat(32)),undefined);
  assert.ok(batch.incomplete);
});

test('同一游标只跟随一次，分页不会绕过调用点和路径验证',()=>{
  const token='c'.repeat(32),batch=callerBatch();
  assert.equal(batch.append(wrap(tracePage(1,token))),token);
  const second=tracePage(2,token);
  second.import_navigation.locations.splice(1);
  second.import_navigation.locations[0]!.path='../Wrong.ets';
  assert.equal(batch.append(wrap(second),token),undefined);
  assert.ok(batch.incomplete && !batch.windows.some(p=>p.relative_path.includes('Wrong')));
  const repeated=callerBatch();
  repeated.append(wrap(tracePage(1,token)));
  const loop=tracePage(2,token);
  loop.import_navigation.locations.splice(1);
  assert.equal(repeated.append(wrap(loop),token),undefined);
  assert.ok(repeated.incomplete);
});

test('单页许多独立回调窗口时只在真正溢出后标出缺口',()=>{
  for (const count of [9,10]) {
    const batch=callerBatch();
    const page=tracePage(1);
    // 6 imports, 6 calls and 3 manifests leave room for 9 registrations.
    page.import_navigation.locations.forEach((row,i)=>{
      Object.assign(row,{callback_line:300,...(i<count-6 ? {outer_callback_lines:[100]} : {})});
    });
    batch.append(wrap(page));
    assert.equal(batch.windows.length,24);
    assert.equal(batch.incomplete,count>9);
  }
});

test('包内文件直接导入核对后缀与目标，只安排两个清单，不借用入口的别名或转导出',()=>{
  const {reexport_line,reexport_end_line,...base}=route;
  const direct={...base,public_name:'Billing',subpath:'src/Engine'};
  for(const subpath of ['src/Engine','src/Engine.ets']){
    const row={...packageRow,package_route:{...direct,subpath}};
    const pages=packagePages([row]);
    assert.ok(pages.length && pages.every(page=>page.packageSubpath && !page.starImport));
    assert.deepEqual(pages.filter(page=>page.exportEndLine).map(page=>page.relative_path),
      ['oh-package.json5',route.manifest]);
    assert.ok(graphHasGaps(wrap({import_navigation:{locations:[row]}})));
  }
  for(const change of [{reexport_line},{reexport_end_line},{public_name:'Alias'},
    {reexport_kind:'star',unresolved_stars:0},...['','../src/Engine','src/Engine.ts','src/Other',
      'src//Engine','src','./src/Engine'].map(subpath=>({subpath}))]) {
    assert.deepEqual(packagePages([{...packageRow,package_route:{...direct,...change}}]),[]);
  }
});

test('相对路径和包路径导入同一个具名函数时合并安排，保留下一页',()=>{
  const target='snap.module.submit', origin=packageRow.target_path;
  const plan=new CallerReadPlan('snap',target,origin,'逐个入口');
  const token='c'.repeat(32);
  const page=(number:number,count:number,next_cursor?:string)=>{
    const locations=Array.from({length:count},(_,i)=>({
      ...importedRow,hop:1,path:'View'+number+i+'.ets',imported:'submit',target_path:origin,
      ...(i>1 ? {package_route:route} : {}),
    }));
    return wrap({function:target,locations:[],import_navigation:{target,locations},
      caller_page:{number,next_cursor,scan_incomplete:false,direct_only:true}});
  };
  assert.equal(plan.append(page(1,6,token)),token);
  assert.equal(plan.append(page(2,1),token),undefined);
  assert.equal(plan.incomplete,false);
  assert.equal(plan.windows.length,17);
  assert.deepEqual(plan.windows.filter(p=>p.relative_path==='View20.ets').map(p=>p.hitLine),[500,1]);
});

test('同一图页可含外部与本地调用，后续本地调用必须仍指向原文件和目标',()=>{
  const next='3'.repeat(32);
  const origin=packageRow.target_path;
  const local={name:'run',path:origin,caller_path:origin,callee:pageTarget,
    qualified_name:'snap.module.Billing.run',start_line:90,end_line:100,call_line:93,hop:1};
  const mixed=tracePage(1,next);
  mixed.import_navigation.locations.pop();
  const last=tracePage(2);
  last.import_navigation.locations.splice(0);
  for(const change of [null,{hop:2},{caller_path:'Other.ets'},{path:'Other.ets'},
    {callee:'snap.module.Other.submit'},{qualified_name:'snap.other.Billing.run'},{call_line:101}]) {
    const plan=callerBatch();
    assert.equal(plan.append(wrap({...mixed,locations:[local]})),next);
    const first=plan.windows.length;
    assert.ok(plan.windows.some(w=>w.relative_path===origin && w.hitLine===93));
    const more={...local,call_line:98,...change};
    assert.equal(plan.append(wrap({...last,locations:[more]}),next),undefined);
    assert.equal(plan.incomplete,!!change);
    assert.equal(plan.windows.length,first+(change ? 0 : 1));
  }
  const tooMany=callerBatch();
  tooMany.append(wrap({...tracePage(1),locations:[local]}));
  assert.ok(tooMany.incomplete && !tooMany.windows.length);
});

test('组件分页分别核实列表构建回调与点击注册，跳过未经确认的回调形式',()=>{
  const origin='Card.ets', target='snap.module.Card.push';
  const row={name:'build',struct_name:'Card',callee:'push',callee_line:2,call_line:320,
    start_line:5,end_line:343,hop:1,path:origin};
  for(const kind of ['ForEach','LazyForEach','map']) {
    const plan=new CallerReadPlan('snap',target,origin,'列出所有直接调用方');
    const page=wrap({function:target,locations:[],method_navigation:{target,locations:[
      {...row,callback_kind:kind,callback_line:50}]},
      caller_page:{number:1,direct_only:true,scan_incomplete:false}});
    plan.append(page);
    if(kind==='map') assert.ok(plan.incomplete && !plan.windows.length);
    else {
      assert.ok(plan.windows.some(w=>w.arrowCallback && w.hitLine===50));
      assert.ok(plan.windows.some(w=>w.arrowCallback && w.hitLine===320));
    }
  }
});

test('命名空间和对象实参回调回读远处声明与注册，非法路径和颠倒的行号不进入计划',()=>{
  const row={...packageRow,binding:'namespace_function',target_namespace_line:3,target_function_line:101,
    start_line:35,registration_line:130,property_line:157,callback_property:'onDone',
    callback_line:218,outer_callback_lines:[60]};
  const pages=packagePages([row],'逐个入口','adaptive');
  assert.ok(pages.length && pages.every(p=>p.optionCallback && p.namespaceFunction && p.nestedCallback));
  for (const n of [1,35,60,130,157,218,500]) assert.ok(pages.some(p=>
    p.relative_path===row.path && p.start_line<=n && p.end_line>=n),String(n));
  for (const n of [3,101]) assert.ok(pages.some(p=>p.relative_path===row.target_path &&
      p.start_line<=n && p.end_line>=n));
  for (const change of [{target_path:'../oops.ts'},{target_namespace_line:102},{target_function_line:undefined},
    {registration_line:30},{registration_line:55},{property_line:100},{property_line:240},{callback_line:undefined},
    {callback_property:'a.b'},{import_kind:'default'},{method:'other'},{imported:'Other'}]) {
    assert.deepEqual(packagePages([{...row,...change}]),[]);
  }
});

test('第二跳核对命名空间、函数及两个声明位置，回调处停止',()=>{
  const first={...packageRow,namespace_name:'Route',namespace_line:16};
  const next={...importedRow,path:'ui/Other.ts',target_path:first.path,hop:2,binding:'namespace_function',
    imported:'Route',method:first.name,target_function_line:first.start_line,target_namespace_line:16};
  const connected=(parent:Record<string,unknown>,child:Record<string,unknown>)=>
    packagePages([parent,child],'逐个入口','adaptive').some(p=>p.relative_path===next.path);
  assert.ok(connected(first,next));
  for (const change of [{target_function_line:21},{target_namespace_line:15},{method:'other'},
    {imported:'Old'},{target_path:'ui/Fake.ets'}]) assert.equal(connected(first,{...next,...change}),false);
  assert.equal(connected({...first,callback_line:40},next),false);
  assert.equal(connected({...first,class_name:'Route'},next),false);
});

test('同一源码窗口中出现普通调用和对象回调时，去重保留回调提示',()=>{
  const target='snap.module.Billing.submit';
  for (const line of [500,502]) {
    const callback={...packageRow,call_line:line,registration_line:495,property_line:496,
      callback_property:'onFinish',callback_line:497};
    const pages=graphCallerPages(wrap({locations:[],import_navigation:{target,locations:[packageRow,callback]}}),
      'snap',target,packageRow.target_path,'列出所有直接调用方','harmony','enumerate');
    const hits=pages.filter(p=>p.relative_path===packageRow.path && p.end_line>=500);
    assert.equal(hits.length,1);
    assert.ok(hits[0]?.optionCallback && hits[0].arrowCallback && hits[0].hitLine===line);
  }
});

test('继承调用核实包导出的子类全文、父类导入和真实声明，剔除位置冲突',()=>{
  const row={...packageRow,binding:'inherited_static',imported:'Derived',derived_path:'libs/cards/src/Child.ets',
    base_class:'Billing',base_local:'Core',base_import_line:1,base_import_end_line:3,
    derived_line:6,derived_end_line:93,extends_line:7,base_line:4,base_method_line:110};
  const pages=packagePages([row],'所有入口','adaptive');
  assert.ok(pages.length && pages.every(p=>p.inheritedStatic));
  const has=(path:string,n:number)=>pages.some(p=>p.relative_path===path&&p.start_line<=n&&p.end_line>=n);
  for(let n=6;n<=93;n++)assert.ok(has(row.derived_path,n));
  for(const n of [4,110])assert.ok(has(row.target_path,n));
  assert.ok(has(row.derived_path,1) && has(route.entry,10));
  assert.ok(graphHasGaps(wrap({import_navigation:{locations:[row]}})));
  for(const change of [{derived_path:'../Fake.ets'},{derived_path:'Other.ets'},{base_class:'Wrong'},
    {base_local:'a.b'},{base_import_end_line:7},{derived_end_line:166},{derived_line:8},
    {extends_line:94},{base_method_line:3},{base_method_line:NaN},{hop:2},{import_kind:'default'}]){
    assert.deepEqual(packagePages([{...row,...change}]),[]);
  }
});

test('子类文件内调用继承方法需同时核实本地类名、父类导入和声明',()=>{
  const row={...packageRow,package_route:undefined,binding:'inherited_static',
    derived_local:true,derived_path:packageRow.path,derived_class:'Child',local:'Child',
    base_class:'Billing',base_local:'Core',base_import_line:1,base_import_end_line:12,
    derived_line:15,derived_end_line:102,extends_line:15,base_line:4,base_method_line:110,
    class_name:'Child',start_line:35,end_line:51,call_line:42};
  const pages=packagePages([row],'所有直接调用方','adaptive');
  assert.ok(pages.length && pages.every(p=>p.inheritedStatic&&!p.packageImport));
  const has=(path:string,n:number)=>pages.some(p=>p.relative_path===path&&p.start_line<=n&&n<=p.end_line);
  for(let n=15;n<=102;n++)assert.ok(has(row.path,n));
  for(const n of [1,12])assert.ok(has(row.path,n));
  for(const n of [4,110])assert.ok(has(row.target_path,n));
  for(const change of [{derived_path:'Other.ets'},{derived_class:'Other'},{imported:'Child'},
    {base_local:'Child'},{import_line:2},{import_end_line:10},{package_route:route},
    {resolution:'js_to_ts_candidate'},{derived_local:false},{binding:'static_method'}]){
    assert.deepEqual(packagePages([{...row,...change}]),[]);
  }
});

test('解析恢复过的调用页保留回读计划，分页结束后依然不能宣布查全',()=>{
  for(const scan of [{recovered_files:1},{parse_errors:1},{limited:true,parse_errors:1,recovered_files:1}]){
    const batch=callerBatch();
    const result=wrap({...tracePage(1),scan});
    assert.equal(batch.append(result),undefined);
    assert.ok(batch.windows.length>0 && batch.incomplete && graphHasGaps(result));
  }
});

test('字段初始化回读声明与所属类型，不把字段扩展成第二跳方法',()=>{
  const field={...packageRow,caller_kind:'field_initializer',class_name:'View',owner_line:29,
    name:'value',start_line:499,end_line:501};
  const pages=packagePages([field],'所有入口','adaptive');
  assert.ok(pages.length && pages.every(p=>p.fieldInitializer));
  for(const n of [1,12,29,499,500,501])assert.ok(pages.some(p=>
    p.relative_path===field.path && p.start_line<=n && n<=p.end_line));
  const other={...importedRow,hop:2,path:'Entry.ets',binding:'static_method',method:field.name,
    imported:field.class_name,target_path:field.path};
  assert.ok(!packagePages([field,other]).some(p=>p.relative_path===other.path));
  for(const change of [{caller_kind:'method'},{owner_line:502},{owner_line:0},{owner_line:undefined},
    {struct_name:'Other'},{start_line:200},{callback_line:499},{class_name:undefined}]){
    assert.deepEqual(packagePages([{...field,...change}]),[]);
  }
});

test('外层对象属性注册与内层回调分别核对，拒绝次序颠倒的元数据',()=>{
  const row={...packageRow,registration_line:100,property_line:126,callback_property:'done',
    option_callback_line:150,outer_callback_lines:[150],callback_line:320};
  const pages=packagePages([row],'所有入口','adaptive');
  assert.ok(pages.length && pages.every(p=>p.optionCallback && p.nestedCallback));
  for(const n of [100,126,150,320,500])assert.ok(pages.some(p=>
    p.relative_path===row.path && p.start_line<=n && n<=p.end_line));
  for(const change of [{outer_callback_lines:undefined},{option_callback_line:140},
    {property_line:151},{callback_line:150},{option_callback_line:undefined}]){
    assert.deepEqual(packagePages([{...row,...change}]),[]);
  }
});

test('第二跳组件调用受限仍能核实直接调用，不能据单页自动填表',()=>{
  const result=wrap({...tracePage(1),caller_page:undefined,scan:{limited:true,method_bridge_limited:true}});
  const plan=callerBatch();
  assert.equal(plan.append(result),undefined);
  assert.ok(plan.incomplete && plan.windows.length && graphHasGaps(result));
});

test('组件方法的 then、定时器和两层属性回调分别核对各层注册位置',()=>{
  const path='View.ets',target='snap.module.View.save';
  const base={path,name:'build',struct_name:'View',callee:'save',callee_line:2,hop:1,
    start_line:6,end_line:440,call_line:418,callback_line:320};
  const pages=(change:Record<string,unknown>)=>graphCallerPages(wrap({locations:[],
    method_navigation:{target,locations:[{...base,...change}]}}),'snap',target,path,'所有入口','harmony','adaptive');
  const timer={callback_kind:'setTimeout',callback_registration_line:210,outer_callback_lines:[105]};
  const nested={callback_kind:'options',registration_line:34,parent_property_line:102,
    parent_property:'item',property_line:205,callback_property:'action'};
  for(const [row,required] of [[timer,[105,210]], [nested,[34,102,205]],
      [{callback_kind:'then',callback_registration_line:100},[100]]] as const) {
    const plan=pages(row);
    for(const n of [...required,320,418])assert.ok(plan.some(p=>p.arrowCallback&&p.start_line<=n&&n<=p.end_line));
  }
  for(const row of [{...timer,outer_callback_lines:[210]},{...timer,callback_registration_line:321},
    {...timer,callback_kind:'then'},{...nested,parent_property:'bad.key'},{...nested,parent_property_line:206},
    {...nested,callback_kind:'ForEach'},{...nested,parent_property_line:31}]) assert.deepEqual(pages(row),[]);
});

const upstreamToken='d'.repeat(32);
const bridgeParent={...packageRow,struct_name:'Confirm',call_byte_column:6};
const bridgeSite={path:bridgeParent.path,struct_name:'Confirm',name:'build',callee:bridgeParent.name,
  callee_line:20,hop:2,start_line:600,end_line:770,call_line:750,call_byte_column:9,
  callback_line:710,callback_kind:'then',callback_registration_line:709};
const methodFirst={function:pageTarget,locations:[],scan:{limited:true,method_bridge_limited:true},
  import_navigation:{target:pageTarget,locations:[bridgeParent]},
  method_page:{number:1,direct_only:false,scan_incomplete:false,next_cursor:upstreamToken}};
const methodNext={function:pageTarget,locations:[],scan:methodFirst.scan,
  method_navigation:{target:pageTarget,locations:[bridgeSite]},
  method_page:{number:2,direct_only:false,scan_incomplete:false}};

test('组件续页只展开入口链路，保留父方法签名和回调注册，解析缺口持续有效',()=>{
  for (const question of ['列出所有调用方','所有直接调用入口的调用链','所有输入']) {
    const plan=callerBatch(question);
    assert.equal(plan.append(wrap(methodFirst)),undefined);
    assert.ok(plan.incomplete);
    if (question!=='所有输入') assert.ok(plan.windows.length);
  }
  for (const partial of [true,false]) {
    const plan=callerBatch('列出所有调用链');
    const first={...methodFirst,method_page:{...methodFirst.method_page,scan_incomplete:partial}};
    assert.equal(plan.append(wrap(first)),upstreamToken);
    assert.equal(plan.append(wrap(methodNext),upstreamToken),undefined);
    assert.equal(plan.incomplete,partial);
    assert.ok(plan.upstream && plan.continued && !plan.pending);
    for (const n of [20,500,709,710,750])assert(plan.windows.some(p=>
      p.relative_path===bridgeSite.path && p.start_line<=n && n<=p.end_line && (n<700 || p.arrowCallback)));
    assert.ok(graphHasGaps(wrap(methodNext)));
  }
});

test('组件第二跳续页拒绝更换父链、掺入新调用方、重复位置和错位页码',()=>{
  const more=(change:Record<string,unknown>)=>wrap({...methodNext,method_navigation:{
    target:pageTarget,locations:[{...bridgeSite,...change}]}});
  for(const invalid of [undefined,wrap(methodNext,'other'),wrap(tracePage(2)),
    wrap({...methodNext,function:'snap.fake'}),wrap({...methodNext,import_navigation:methodFirst.import_navigation}),
    wrap({...methodNext,method_page:{...methodNext.method_page,number:3}}),
    wrap({...methodNext,method_page:{...methodNext.method_page,next_cursor:upstreamToken}}),
    wrap({...methodNext,method_navigation:{target:pageTarget,locations:[bridgeSite,{...bridgeSite}]}}),
    ...[{callee_line:21},{callee:'other'},{hop:1},{path:'../Confirm.ets'},{struct_name:'Other'},
      {path:'ui/A.ets'},{call_line:790},{call_byte_column:0},{callback_registration_line:711},
      {binding:'static_method'},{start_line:-5}].map(more)]) {
    const plan=callerBatch();
    assert.equal(plan.append(wrap(methodFirst)),upstreamToken);
    const before=structuredClone(plan.windows);
    assert.equal(plan.append(invalid,upstreamToken),undefined);
    assert.ok(plan.incomplete && !plan.pending);
    assert.deepEqual(plan.windows,before);
  }
});

test('字段、事件和箭头回调不能成为组件续页的父方法',()=>{
  for(const change of [{event:'onClick',event_line:300},{callback_line:300},
    {caller_kind:'field_initializer',owner_line:10,end_line:24,call_line:22}]) {
    const plan=callerBatch();
    const first={...methodFirst,import_navigation:{target:pageTarget,locations:[{...bridgeParent,...change}]}};
    assert.equal(plan.append(wrap(first)),undefined);
    assert.ok(plan.incomplete && plan.windows.length);
  }
});

const thirdToken='3'.repeat(32);
const splitLayout={direct_count:3,total_count:5,page_size:2};
const lateParent={...bridgeParent,path:'ui/Late.ets',name:'other'};
const lateSite={...bridgeSite,path:lateParent.path,callee:lateParent.name,callback_kind:'on'};
const splitFirst={...methodFirst,
  import_navigation:{target:pageTarget,locations:[bridgeParent,{...bridgeParent,call_byte_column:16}]},
  method_page:{...methodFirst.method_page,...splitLayout}};
const splitSecond={...methodNext,
  import_navigation:{target:pageTarget,locations:[lateParent]},
  method_navigation:{target:pageTarget,locations:[lateSite]},
  method_page:{...methodNext.method_page,...splitLayout,next_cursor:thirdToken}};
const splitLast={...methodNext,method_page:{...methodNext.method_page,...splitLayout,number:3}};

const inlineSite={name:'build',start_line:600,end_line:770,call_line:750,call_byte_column:9,
  event:'onClick',event_line:710,builder:'ForEach',builder_line:698};
const densePage=(number:number,row:Record<string,unknown>)=>wrap({
  function:pageTarget,locations:[],scan:methodFirst.scan,
  [number===4?'method_navigation':'import_navigation']:{target:pageTarget,locations:[row]},
  method_page:{number,direct_only:false,scan_incomplete:false,
    direct_count:3,total_count:4,page_size:1,next_cursor:[upstreamToken,thirdToken,'4'.repeat(32)][number-1]},
});
test('随父方法返回的上游继承文件和组件，四页共用源码读取上限',()=>{
  const batch=callerBatch();
  const first=densePage(1,{...bridgeParent,component_site:inlineSite});
  assert.equal(batch.append(first),upstreamToken);
  for (const line of [20,500,600,698,710,750]) {
    assert.ok(batch.windows.some(w=>w.relative_path===bridgeParent.path &&
      w.start_line<=line && w.end_line>=line));
  }
  assert.equal(batch.append(densePage(2,lateParent),upstreamToken),thirdToken);
  const last=batch.append(densePage(3,{...lateParent,call_byte_column:9}),thirdToken);
  assert.equal(last,'4'.repeat(32));
  assert.equal(batch.append(densePage(4,lateSite),last),undefined);
  assert.ok(!batch.incomplete && batch.windows.length<=24);
});

test('随行上游拒绝覆盖所属文件、无效回调、错误父方法和跨页重复位置',()=>{
  for (const change of [{path:'ui/Other.ets'},{callee:'other'},{callee_line:90},{hop:2},
    {call_byte_column:0},{call_line:800},{event:'unknown'},{builder_line:730},
    {component_site:{}},{binding:'static_method'},{name:bridgeParent.name}]) {
    const batch=callerBatch();
    batch.append(densePage(1,{...bridgeParent,component_site:{...inlineSite,...change}}));
    assert.ok(batch.incomplete && !batch.pending && !batch.windows.length);
  }
  for (const change of [{event:'onClick',event_line:480},{callback_line:480},{caller_kind:'field_initializer'},
    {target_path:'ui/Other.ets'},{struct_name:undefined}]) {
    const batch=callerBatch();
    batch.append(densePage(1,{...bridgeParent,...change,component_site:inlineSite}));
    assert.ok(batch.incomplete && !batch.pending && !batch.windows.length);
  }
  for (const change of [{call_byte_column:10,component_site:inlineSite},
    {call_line:750,call_byte_column:9,start_line:700,end_line:780}]) {
    const batch=callerBatch();
    assert.equal(batch.append(densePage(1,{...bridgeParent,component_site:inlineSite})),upstreamToken);
    const before=structuredClone(batch.windows);
    batch.append(densePage(2,{...bridgeParent,...change}),upstreamToken);
    assert.ok(batch.incomplete && !batch.pending);
    assert.deepEqual(batch.windows,before);
  }
});

test('跨页追踪能关联同页和更早页的组件，按字节列区分同一行的两次调用',()=>{
  const batch=callerBatch();
  assert.equal(batch.append(wrap(splitFirst)),upstreamToken);
  assert.ok(batch.hasDirectContinuation);
  assert.equal(batch.append(wrap(splitSecond),upstreamToken),thirdToken);
  assert.ok(!batch.hasDirectContinuation);
  assert.equal(batch.append(wrap(splitLast),thirdToken),undefined);
  assert.ok(!batch.incomplete && batch.upstream && !batch.pending);
  for(const path of [bridgeParent.path,lateParent.path])for(const n of [1,20,500,600,709,710,750]) {
    assert.ok(batch.windows.some(p=>p.relative_path===path && p.start_line<=n && p.end_line>=n));
  }
  assert.equal(callerBatch('所有直接调用方').append(wrap(splitFirst)),undefined);
});

test('跨页入口的远处声明在末页补读，空间用满时保留调用窗口并单独提示缺失声明',()=>{
  for (const full of [false,true]) {
    const batch=callerBatch();
    assert.equal(batch.append(wrap(methodFirst)),upstreamToken);
    if (full) {
      while(batch.windows.length<22) batch.windows.push({
        relative_path:'other'+batch.windows.length+'.ets',start_line:1,end_line:3,hitLine:2,max_chars:4000,
      });
    }
    batch.append(wrap(methodNext),upstreamToken);
    assert.ok(!batch.incomplete && batch.windows.length<=24);
    assert.equal(batch.omittedDeclarations,full);
    for (const line of [600,709,710,750]) {
      assert.equal(batch.windows.some(w=>w.relative_path===bridgeSite.path &&
        w.start_line<=line && w.end_line>=line),line!==600 || !full);
    }
  }
});

test('跨页组件链拒绝更换布局、重复直接位置、未知父方法、提前结束和混合分组',()=>{
  for(const change of [{page_size:3},{total_count:4},{direct_count:4},{direct_count:'3'},
    {direct_count:{toString:null}},{next_cursor:undefined},{page_size:0}]) {
    const batch=callerBatch();
    assert.equal(batch.append(wrap(splitFirst)),upstreamToken);
    const before=structuredClone(batch.windows);
    assert.equal(batch.append(wrap({...splitSecond,method_page:{...splitSecond.method_page,...change}}),upstreamToken),undefined);
    assert.ok(batch.incomplete && !batch.pending);
    assert.deepEqual(batch.windows,before);
  }
  for(const change of [
    {import_navigation:{target:pageTarget,locations:[{...bridgeParent,name:'other'}]}},
    {import_navigation:{target:pageTarget,locations:[{...lateParent,call_byte_column:0}]}},
    {import_navigation:undefined,receiver_navigation:splitSecond.import_navigation},
    {method_navigation:{target:pageTarget,locations:[{...lateSite,callee_line:21}]}},
    {method_navigation:{target:pageTarget,locations:[{...lateSite,callback_line:500}]}},
    {method_navigation:{target:pageTarget,locations:[{...lateSite,builder_line:10}]}},
    {method_navigation:{target:pageTarget,locations:[{...lateSite,call_line:500,call_byte_column:6}]}},
  ]) {
    const batch=callerBatch();
    batch.append(wrap(splitFirst));
    const before=structuredClone(batch.windows);
    assert.equal(batch.append(wrap({...splitSecond,...change}),upstreamToken),undefined);
    assert.ok(batch.incomplete && !batch.pending);
    assert.deepEqual(batch.windows,before);
  }
  const plain=tracePage(1,upstreamToken);
  const batch=callerBatch();
  assert.equal(batch.append(wrap({...plain,caller_page:{...plain.caller_page,...splitLayout}})),undefined);
  assert.ok(batch.incomplete);
});

test('首页可全是本地直接调用，未解析的组件调用在末页仍保留缺口',()=>{
  const batch=callerBatch();
  const local=[1,2].map(n=>({name:'local',qualified_name:'snap.module.local',
    callee:pageTarget,path:packageRow.target_path,caller_path:packageRow.target_path,
    hop:1,start_line:2,end_line:5,call_line:3,call_byte_column:n}));
  const first=wrap({...splitFirst,locations:local,import_navigation:undefined,
    scan:{...splitFirst.scan,unresolved_component_calls:1}});
  assert.ok(graphHasGaps(wrap({locations:[],scan:{unresolved_component_calls:1}})));
  assert.equal(batch.append(first),upstreamToken);
  assert.equal(batch.append(wrap(splitSecond),upstreamToken),thirdToken);
  const event={...lateSite,callback_kind:undefined,callback_line:undefined,callback_registration_line:undefined,
    builder:'LazyForEach',builder_line:620,event:'onClick',event_line:680,call_line:751};
  assert.equal(batch.append(wrap({...splitLast,method_navigation:{target:pageTarget,locations:[event]}}),thirdToken),undefined);
  assert.ok(batch.incomplete && !batch.pending);
  for(const n of [620,680,751])assert.ok(batch.windows.some(w=>w.relative_path===lateSite.path &&
    w.eventCallback && w.nestedCallback && w.start_line<=n && w.end_line>=n));
});

test('截断后的图回读仅续到命中行，预留必读页的字数且不再读其他候选',()=>{
  const budget=new GraphReadBudget(true);
  budget.charge({truncated:true,content:'partial'},true,true);
  assert.equal(budget.admit(20,false,true,5),false);
  assert.equal(budget.admit(20,false),false);
  budget.charge({truncated:false,content:'small'},true);
  assert.ok(budget.admit(20,false,true,4));
  budget.charge({truncated:false,content:'hit'},true);
  assert.equal(budget.admit(20,false),false);
});

test('存储在实例字段中的选项回调按声明读取，拒绝伪造注册位置',()=>{
  const target='snap.module.Page.save',path='Page.ets';
  const row={path,name:'options',struct_name:'Page',callee:'save',callee_line:2,hop:1,
    start_line:4,end_line:4,call_line:4,call_byte_column:31,callback_line:4,callback_kind:'field_options',
    option_item_line:4,parent_property:'options',parent_property_line:4,
    callback_property:'action',property_line:4};
  const trace=()=>wrap({locations:[],method_navigation:{target,locations:[row]}});
  const pages=graphCallerPages(trace(),'snap',target,path,'所有上游入口','harmony','adaptive');
  assert.ok(pages.length && pages.every(page=>page.storedCallback && page.arrowCallback));
  assert.ok(pages.some(page=>page.start_line<=4 && page.end_line>=4));
  for(const change of [{registration_line:4},{outer_callback_lines:[4]},{option_item_line:3},
    {parent_property:'bad.name'},{parent_property_line:5},{callback_kind:'options'}]) {
    assert.deepEqual(graphCallerPages(wrap({locations:[],method_navigation:{target,locations:[{...row,...change}]}}),
      'snap',target,path,'所有上游入口','harmony','adaptive'),[]);
  }
});

test('权限回调内 then 与 catch 的外层注册必须保持顺序并回读两层',()=>{
  const target='snap.module.Page.save',path='Page.ets';
  const row={path,name:'build',struct_name:'Page',callee:'save',callee_line:2,hop:1,
    start_line:4,end_line:20,call_line:10,call_byte_column:20,callback_line:9,
    callback_kind:'then',callback_registration_line:9,outer_callback_lines:[6],
    outer_registration_lines:[6]};
  const pages=graphCallerPages(wrap({locations:[],method_navigation:{target,locations:[row]}}),
    'snap',target,path,'所有上游入口','harmony','adaptive');
  assert.ok(pages.length && pages.every(page=>page.nestedCallback && page.arrowCallback));
  assert.ok([6,9,10].every(line=>pages.some(page=>page.start_line<=line && page.end_line>=line)));
  for(const change of [{outer_registration_lines:undefined},{outer_registration_lines:[9]},
    {outer_callback_lines:[9]},{callback_kind:'authorizeNotification'}]) {
    assert.deepEqual(graphCallerPages(wrap({locations:[],method_navigation:{target,locations:[{...row,...change}]}}),
      'snap',target,path,'所有上游入口','harmony','adaptive'),[]);
  }
});

test('实例字段保存的回调能直接调用导入的静态方法，字段、数组属性和调用分别回读',()=>{
  const stored={...packageRow,package_route:undefined,struct_name:'Page',name:'settings',
    callback_kind:'field_options',parent_property:'buttons',parent_property_line:120,
    option_item_line:240,callback_property:'action',property_line:350,callback_line:351};
  const windows=packagePages([stored],'所有上游入口','adaptive');
  assert.ok(windows.length && windows.every(w=>w.storedCallback && w.arrowCallback && !w.optionCallback));
  for(const n of [1,12,20,120,240,350,351,500]) {
    assert.ok(windows.some(w=>w.start_line<=n && n<=w.end_line));
  }
  for(const change of [{registration_line:20},{callback_registration_line:30},{class_name:'Other'},
    {hop:2},{target_path:'Other.ets'},{struct_name:undefined},{option_item_line:119},
    {parent_property_line:19},{callback_line:349},{binding:undefined},{path:'Page.ts'}]) {
    assert.deepEqual(packagePages([{...stored,...change}],'所有上游入口','adaptive'),[]);
  }
});

test('Kotlin direct callers preserve bounded import evidence without an import end line',()=>{
  const row={path:'ui/Entry.kt',qualified_name:'snap.ui.Entry.confirm',start_line:80,end_line:130,
    call_line:110,binding:'kotlin_direct',import_line:3,imported:'net.enqueue'};
  const pages=(change={})=>graphCallerPages(wrap({locations:[{...row,...change}]}),'snap');
  assert.deepEqual(pages(),[
    {relative_path:row.path,start_line:90,end_line:140,max_chars:4000,hitLine:110},
    {relative_path:row.path,start_line:78,end_line:85,max_chars:4000,hitLine:80},
    {relative_path:row.path,start_line:1,end_line:7,max_chars:4000,hitLine:3},
  ]);
  assert.equal(pages({import_line:undefined}).length,2);
  assert.equal(pages({path:'ui/Entry.kts'}).length,3);
  for (const change of [{import_line:0},{import_line:1.5},{import_line:111},
    {import_end_line:2},{import_end_line:100},{call_line:131},{path:'../Entry.kt'}]) {
    assert.deepEqual(pages(change),[]);
  }
});

test('Swift 跨文件扩展的两跳候选分别回读，拒绝不相连的第二跳',()=>{
  const target='snap.origin.Screen.send';
  const caller={path:'Submit.swift',caller_path:'Submit.swift',start_line:10,end_line:15,
    call_line:12,qualified_name:'snap.extension.Screen.submit',name:'submit',hop:1,
    callee:target,binding:'swift_self_candidate'};
  const upstream={...caller,path:'Run.swift',caller_path:'Run.swift',
    qualified_name:'snap.run.Screen.run',name:'run',hop:2,callee:caller.qualified_name};
  const unrelated={...upstream,path:'Fake.swift',callee:'snap.other.Screen.submit'};
  const pages=graphCallerPages(wrap({locations:[caller,upstream,unrelated]}),
    'snap',target,'Screen.swift','','ios','adaptive');
  assert.deepEqual(pages.map(page=>page.relative_path),['Submit.swift','Run.swift']);
  assert.ok(pages.every(page=>page.nativeCallCandidate));
});
