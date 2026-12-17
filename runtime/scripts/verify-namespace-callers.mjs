// Read-only 7.106 comparison. Never pass caller hints into the inbound query.
// The oracle is used after the plan runs, then for separate outbound queries.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { CallerReadPlan, BASE_GRAPH_PAGES } from '../src/diagnosis/graph-callers.ts';

const [root,output] = process.argv.slice(2);
assert(root && output);
const network='XesUtilTool/src/main/ets/utils/NetworkUtil.ets';
const web='XesWebView/src/main/ets/components/';
const grow=web+'growUp/GrowUpClickUtils.ets',bridge=web+'RegisterHandlerUtil.ets';
const course='XesCourseCenter/src/main/ets/',lesson=course+'components/view/LearnLessonListComponent.ets';
const search=course+'search/viewModel/AISearchResultVModel.ets';
const queries=[
  [network,'NetworkUtil','isAvailable',127,[
    [course+'components/mainpage/TeacherDetailPage.ets',22,4],
    [course+'search/NewSearchViewModel.ets',151,2],
    [course+'viewModel/CourseListVModel.ets',25,4],
    [course+'viewModel/TeacherDetailVModel.ets',120,14],
    ['XesOrder/src/main/ets/components/refund/RefundApply.ets',188,9],
    [search,234,3,[225,233]],[search,259,3,[225,257]],
    [grow,70,11,[63,65]],[grow,563,11,[63,560]],[bridge,500,13,[27,29,498,499]],
  ]],
  [grow,'CommonClickUtils','getJumpTaskDataAndJump',65,[
    [lesson,523,43,[502,511,516,517]],[lesson,598,43,[595]],[bridge,1235,73,[1229,1230]],
  ]],
  [grow,'CommonClickUtils','getJumpTaskDataAndJumpV2',560,[
    ['XesStudy/src/main/ets/components/viewModel/NewCalendarViewModel.ets',627,42],
  ]],
];
const runtime = new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('namespace-callers',resolve(root));
const report={queries:[]};
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if (name==='read_project_file') return data;
  report.snapshot??=data.snapshot_id;
  assert.equal(data.snapshot_id,report.snapshot);
  assert.equal(data.adapter_truncated,false);
  assert.equal(data.index_coverage.ets_grammar,'arkts');
  return data;
}
const outline=async path=>(await call('get_code_outline',{relative_path:path,limit:100})).navigation.rows;
try {
  for (const [origin,owner,method,line,oracle] of queries) {
    const symbols=(await outline(origin)).filter(r=>r[3].endsWith('.'+owner+'.'+method)&&r[2].startsWith(line+'-'));
    assert(symbols.length<=1);
    const symbol=symbols[0]?.[3];
    const query={origin,method,line,defined:!!symbol,pages:[],sites:[],reads:0,chars:0};
    report.queries.push(query);
    const hits=[],delivered=new Map();
    if (symbol) {
      const plan=new CallerReadPlan(report.snapshot,symbol,origin,'核对所有直接调用方');
      let cursor;
      do {
        const graph=await call('trace_code_path',{function_name:symbol,direction:'inbound',depth:2,
          limit:6,...(cursor?{caller_cursor:cursor}:{})});
        const nav=graph.navigation;
        query.scan??=nav.scan;
        const rows=nav.import_navigation?.locations??[];
        query.pages.push(rows.length);
        assert(rows.length<=6 && !nav.scan.parse_errors);
        hits.push(...rows.filter(r=>r.hop===1));
        cursor=plan.append(graph,cursor);
      } while(cursor);
      query.incomplete=plan.incomplete;
      for(const {relative_path,start_line,end_line,max_chars} of plan.windows) {
        if(query.reads>=BASE_GRAPH_PAGES && !plan.budget.admit(100,false)) {query.incomplete=true;break;}
        const page=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
        assert.equal(page.path,relative_path);
        assert.equal(page.start_line,start_line);
        plan.budget.charge(page,true);
        query.reads++;
        query.chars+=page.content.length;
        if (page.truncated) query.incomplete=true;
        for (const [i,value] of page.content.split('\n').entries()) {
          const prefix=(start_line+i)+': ';
          assert(value.startsWith(prefix));
          delivered.set(relative_path+'#'+(start_line+i),value.slice(prefix.length));
        }
      }
      assert(query.chars<=24000 && query.reads<=24);
    }
    for (const [path,at,im,related=[]] of oracle) {
      const source=readFileSync(resolve(root,path),'utf8').split(/\r?\n/);
      assert(source[at-1]?.includes('.'+method+'('),path+' '+at);
      const hit=hits.filter(r=>r.path===path && r.call_line===at && r.target_path===origin &&
        r.imported===owner && r.method===method && r.import_line===im);
      assert(hit.length<=1);
      const anchors=[[path,[at,im,...related]]];
      if (origin===network) anchors.push(['oh-package.json5',[30,40]],['XesUtilTool/oh-package.json5',[2,5]],
        ['XesUtilTool/Index.ets',[source[at-1].includes('XesAppNetWorkUtil')?8:52]]);
      else {
        anchors.push([origin,[63,line]]);
        if(path!==bridge) anchors.push(['oh-package.json5',[30,48]],['XesWebView/oh-package.json5',[2,5]],['XesWebView/Index.ets',[11]]);
      }
      const missing=[];
      for(const [file,lines] of anchors) {
        const raw=readFileSync(resolve(root,file),'utf8').split(/\r?\n/);
        for(const n of lines) if(!raw[n-1]?.trim()||delivered.get(file+'#'+n)!==raw[n-1]) missing.push(file+':'+n);
      }
      const enclosing=(await outline(path)).filter(r=>{
        const [first,last]=r[2].split('-').map(Number);
        return first<=at && at<=last;
      });
      let outbound=false,downLimited=false,downPages=0,downIncomplete=false;
      if (enclosing.length===1) {
        let cursor;
        do {
          const down=(await call('trace_code_path',{function_name:enclosing[0][3],direction:'outbound',limit:6,depth:1,
            ...(cursor?{callee_cursor:cursor}:{})})).navigation;
          downPages++;
          assert(downPages<=4 && down.callees.length<=6 && !down.scan.parse_errors);
          downLimited=down.scan.limited;
          downIncomplete ||= down.callee_page?.scan_incomplete??downLimited;
          outbound=!!symbol && down.callees.some(r=>r.qualified_name===symbol && r.caller_path===path &&
            [r,...r.additional_sites??[]].some(site=>site.call_line===at));
          cursor=down.callee_page?.next_cursor;
        } while(cursor&&!outbound);
      }
      query.sites.push({path,at,im,related,inbound:!!hit.length,missing,outbound,downLimited,downPages,downIncomplete});
    }
    assert.equal(hits.length,query.sites.filter(s=>s.inbound).length);
    console.log(method,query.pages,query.reads,query.chars,query.sites.map(s=>[s.at,s.inbound,s.missing.length,s.outbound]));
  }
} finally { await session.client.disconnect(); }
const sites=report.queries.flatMap(q=>q.sites);
report.totals={sites:sites.length,inbound:sites.filter(s=>s.inbound).length,
  read:sites.filter(s=>s.inbound&&!s.missing.length).length,outbound:sites.filter(s=>s.outbound).length,
  ...Object.fromEntries(['reads','chars'].map(k=>[k,report.queries.reduce((sum,q)=>sum+q[k],0)]))};
console.log(report.totals);
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
assert(report.queries.every(q=>q.defined&&!q.incomplete));
assert.equal(report.totals.read,sites.length);
assert.equal(report.totals.outbound,sites.length);
