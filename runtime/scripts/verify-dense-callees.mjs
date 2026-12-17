// Independent TypeScript traversal of a fixed, manually bound subset of 7.106.
// The MCP receives the entry symbol only. No expected targets guide its search.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import ts from 'typescript';
import {CapabilityMcp} from '../src/capabilities/mcp.ts';
import {CallerReadPlan,BASE_GRAPH_PAGES} from '../src/diagnosis/graph-callers.ts';

const [root,output]=process.argv.slice(2);
assert(root && output);
const web='XesWebView/src/main/ets/components/', origin=web+'growUp/GrowUpClickUtils.ets';
const business='XesBusiness/XesBusinessComm/src/main/ets/', router='XesComm/XesRouter/';
const parent=router+'src/main/ets/AppRouter.ets',child=router+'src/main/ets/XESRouter.ets';
const read=path=>readFileSync(resolve(root,path),'utf8');
const file=ts.createSourceFile(origin,read(origin),ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
assert.equal(file.parseDiagnostics.length,0);
const childFile=ts.createSourceFile(child,read(child),ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
assert.equal(childFile.parseDiagnostics.length,0);
const derived=childFile.statements.find(n=>ts.isClassDeclaration(n)&&n.name?.text==='XESRouter');
const classLine=offset=>childFile.getLineAndCharacterOfPosition(offset).line+1;
const start=classLine(derived.getStart()),end=classLine(derived.getEnd());
assert.deepEqual([start,end],[5,87]);
const toast='XesCommonUI/src/main/ets/utils/ToastUtils.ets';
const targets={
  'ToastUtils.showToast':[toast,23],'ToastUtils.hideToast':[toast,34],
  'XesAppNetWorkUtil.isAvailable':['XesUtilTool/src/main/ets/utils/NetworkUtil.ets',127],
  'AnswerQuestionHelpUtils.getInstance':[web+'growUp/AnswerQuestionHelpUtils.ets',9],
  'XesUserInfo.getInstance':[business+'usercenter/XesUserInfo.ets',129],
  'XesOnlineHelper.jumpOnline':[business+'online/XesOnlineHelper.ets',9],
  'WeChatShare.miniProgram':[business+'wechat/WeChatApiWrap.ets',513],
  'XesConfigManager.shareInstance':[business+'utils/XesConfig.ets',19],
  'XESRouter.push':[parent,119],
  showToast:['XesUtilTool/src/main/ets/custom-utils/ToastUtils.ets',10],
  requestTaskSkipParam:[web+'network/WebNetApi.ets',93],
  showLowVersionToast:[origin,52],isUnsupportedGrowUpH5Task:[origin,59],
  getJumpTaskData:[origin,863],getExercisesMapListData:[origin,879],
  queryExercisesPreLevelStatusRequest:[origin,895],queryCommitTypeRequest:[origin,914],
  isEmptyString:[origin,921],millisecondToMDHM:[origin,925],
};
for(const [name,[path,line]] of Object.entries(targets)){
  assert.match(read(path).split(/\r?\n/)[line-1],new RegExp('\\b'+name.split('.').at(-1)+'\\s*\\('));
}
const space=file.statements.find(n=>ts.isModuleDeclaration(n)&&n.name.text==='CommonClickUtils');
const entries=space.body.statements.filter(n=>ts.isFunctionDeclaration(n) &&
  ['getJumpTaskDataAndJump','getJumpTaskDataAndJumpV2'].includes(n.name.text));
assert.equal(entries.length,2);
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('dense-callees',resolve(root));
const report={queries:[]};
async function call(name,args){
  const value=await session.toolsets.repository[name].execute(args,{});
  assert(!value.isError,name);
  const data=value.result??value;
  if(name==='read_project_file')return data;
  report.snapshot??=data.snapshot_id;
  assert.equal(data.snapshot_id,report.snapshot);
  assert.equal(data.adapter_truncated,false);
  assert.equal(data.index_coverage.ets_grammar,'arkts');
  return data.navigation;
}
const outline=async path=>(await call('get_code_outline',{relative_path:path,limit:100})).rows;
try {
  const definitions=await outline(origin);
  for(const entry of entries){
    const name=entry.name.text;
    const symbol=definitions.find(r=>r[3].endsWith('.CommonClickUtils.'+name))[3];
    const pages=[],actual=[];
    let cursor,incomplete=false,bytes=0;
    do{
      const down=await call('trace_code_path',{function_name:symbol,direction:'outbound',depth:1,
        limit:6,...(cursor?{callee_cursor:cursor}:{})});
      bytes+=Buffer.byteLength(JSON.stringify(down));
      assert.ok(!down.scan.parse_errors && pages.length<4 && down.callees.length<=6);
      if(down.callee_page)assert.equal(down.callee_page.number,pages.length+1);
      incomplete ||= down.callee_page?.scan_incomplete??down.scan.limited;
      pages.push(down.callees.length);
      for(const row of down.callees){
        assert.equal(row.caller_path,origin);
        assert.equal(row.hop,1);
        assert.ok((row.additional_sites?.length??0)<=5);
        for(const site of [row,...row.additional_sites??[]])actual.push({...row,...site,page:pages.length});
      }
      cursor=down.callee_page?.next_cursor;
    }while(cursor);
    const positions=[];
    function visit(node){
      if(ts.isCallExpression(node)&&Object.hasOwn(targets,node.expression.getText())){
        const expr=node.expression.getText(), [path,start]=targets[expr];
        const index=node.getStart(), {line}=file.getLineAndCharacterOfPosition(index);
        const column=Buffer.byteLength(file.text.slice(file.getLineStarts()[line],index))+1;
        const matches=actual.filter(r=>r.call_line===line+1 && r.call_byte_column===column &&
          r.name===expr.split('.').at(-1) && r.start_line===start && r.path===path);
        assert.ok(matches.length<=1,expr);
        if(matches.length && path===parent){
          const r=matches[0];
          assert.equal(r.binding,'inherited_static');
          assert.equal(r.derived_path,child);
          assert.equal(r.base_class,'AppRouter');
          assert.equal(r.derived_line,classLine(derived.getStart()));
          assert.equal(r.derived_end_line,end);
          assert.equal(r.base_import_line,1);
        }
        positions.push({expr,line:line+1,column,page:matches[0]?.page??null});
      }
      ts.forEachChild(node,visit);
    }
    visit(entry.body);
    const found=positions.filter(p=>p.page).length;
    assert.equal(actual.length,found,'unexpected, duplicated or mismatched locations');
    const row={name,pages,incomplete,bytes,found,expected:positions.length,positions};
    report.queries.push(row);
    console.log(name,{pages,incomplete,bytes,found,expected:positions.length});
  }
  const symbol=(await outline(parent)).find(r=>r[3].endsWith('.AppRouter.push'))[3];
  const plan=new CallerReadPlan(report.snapshot,symbol,parent,'核实所有直接调用方');
  const calls=[],seen=new Map();
  let cursor,chars=0,reads=0;
  do{
    const nav=await call('trace_code_path',{function_name:symbol,direction:'inbound',depth:1,limit:6,
      preferred_caller:origin,...(cursor?{caller_cursor:cursor}:{})});
    calls.push(...(nav.import_navigation?.locations??[]).filter(r=>r.path===origin));
    cursor=plan.append({snapshot_id:report.snapshot,adapter_truncated:false,navigation:nav},cursor);
  }while(cursor);
  for(const {relative_path,start_line,end_line,max_chars} of plan.windows){
    if(reads>=BASE_GRAPH_PAGES && !plan.budget.admit(100,false))break;
    const page=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
    assert.equal(page.path,relative_path);
    assert.equal(page.start_line,start_line);
    plan.budget.charge(page,true);
    reads++;chars+=page.content.length;
    const raw=read(relative_path).split(/\r?\n/);
    for(const [i,line] of page.content.split('\n').entries()){
      assert.equal(line,(i+start_line)+': '+raw[i+start_line-1]);
      seen.set(relative_path+'#'+(i+start_line),true);
    }
  }
  // The preferred path also contains a third export outside the two
  // outbound functions. Check every actual router invocation in this file.
  const lines=[];
  function routerCalls(node){
    if(ts.isCallExpression(node)&&node.expression.getText()==='XESRouter.push'){
      lines.push(file.getLineAndCharacterOfPosition(node.getStart()).line+1);
    }
    ts.forEachChild(node,routerCalls);
  }
  routerCalls(file);
  assert.equal(lines.length,15);
  for(const row of calls){
    assert.equal(row.binding,'inherited_static');
    assert.equal(row.target_path,parent);
    assert.equal(row.derived_path,child);
    assert.equal(row.base_method_line,119);
  }
  const anchors=[[origin,[30,...lines]],[child,[1,...Array.from({length:end-start+1},(_,i)=>i+start)]],[parent,[8,119]],['oh-package.json5',[30,39]],
    [router+'oh-package.json5',[2,5]],[router+'Index.ets',[1]]];
  const missing=anchors.flatMap(([path,ns])=>ns.map(n=>path+'#'+n)).filter(k=>!seen.has(k));
  report.reverse={preferred:origin,lines:calls.map(r=>r.call_line),reads,chars,missing,incomplete:plan.incomplete};
  console.log('reverse',report.reverse.lines.length,reads,chars,missing.length);
  writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  assert.deepEqual(report.queries.map(q=>q.expected),[72,39]);
  assert(report.queries.every(q=>q.expected===q.found&&!q.incomplete));
  assert.deepEqual(report.reverse.lines,lines);
  assert(!missing.length && reads<=24 && chars<=24000);
}finally{await session.client.disconnect();}
