// Fixed 7.106 audit. Do not pass any caller locations to the graph or reader.
// Only use the independent syntax enumeration after collecting source pages.
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CapabilityMcp} from '../src/capabilities/mcp.ts';
import {BASE_GRAPH_PAGES,CallerReadPlan} from '../src/diagnosis/graph-callers.ts';

const [root,output]=process.argv.slice(2);
assert(root && output);
const projectRoot=fileURLToPath(new URL('../../',import.meta.url));
const oracle=JSON.parse(execFileSync('uv',['run','--project','mcp_server','--no-sync','python',
  'scripts/audit_direct_calls.py',resolve(root)],{cwd:projectRoot,encoding:'utf8'}));
const runtime=new CapabilityMcp({projectRoot,mcpCommand:'uv',codeIndexMode:'builtin',
  codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('direct-calls',resolve(root));
const report={snapshot:oracle.snapshot,eligible:oracle.eligible,parsedByAudit:oracle.parsed,queries:[]};
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if (name!=='read_project_file') {
    assert.equal(data.snapshot_id,report.snapshot);
    assert.equal(data.adapter_truncated,false);
    assert.equal(data.index_coverage.ets_grammar,'arkts');
  }
  return data;
}
const outline=async path=>(await call('get_code_outline',{relative_path:path,limit:100})).navigation.rows;
const range=(a,b)=>Array.from({length:b-a+1},(_,i)=>i+a);
const raw=path=>readFileSync(resolve(root,path),'utf8').split(/\r?\n/);
try {
  for (const [cls,method,entry,expected] of [
    ['NetworkUtil','isAvailable',52,10],['AppUtil','getNavigationIndicatorHeight',32,5],
    ['ImageUtil','savePixelMap',62,5],['ProtocolUtil','getChildPrivacyUrl',1,3],
  ]) {
    const business=cls==='ProtocolUtil';
    const dir=business?'XesBusiness/XesBusinessComm':'XesUtilTool';
    const origin=dir+'/src/main/ets/utils/'+cls+'.ets';
    const symbols=(await outline(origin)).filter(row=>row[3].endsWith('.'+cls+'.'+method));
    assert.equal(symbols.length,1);
    const symbol=symbols[0][3];
    const query={method,pages:[],reads:0,chars:0,sites:[]};
    report.queries.push(query);
    const plan=new CallerReadPlan(report.snapshot,symbol,origin,'列出所有直接调用方');
    const hits=[],seen=new Set();
    let cursor;
    do {
      const graph=await call('trace_code_path',{function_name:symbol,direction:'inbound',depth:1,limit:6,
        ...(cursor?{caller_cursor:cursor}:{})});
      const nav=graph.navigation;
      query.scan??=nav.scan;
      const rows=[nav,nav.import_navigation,nav.method_navigation,nav.receiver_navigation].flatMap(s=>s?.locations??[]);
      assert.ok(rows.length<=6 && rows.every(r=>r.hop===1));
      hits.push(...rows);
      query.pages.push(rows.length);
      cursor=plan.append(graph,cursor);
    } while(cursor);
    query.incomplete=plan.incomplete;
    for(const {relative_path,start_line,end_line,max_chars} of plan.windows) {
      if(query.reads>=BASE_GRAPH_PAGES && !plan.budget.admit(100,false)) break;
      const page=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
      assert.equal(page.path,relative_path);
      assert.equal(page.start_line,start_line);
      plan.budget.charge(page,true);
      query.reads++;
      query.chars+=page.content.length;
      const lines=raw(relative_path);
      for(const [i,value] of page.content.split('\n').entries()) {
        const n=start_line+i;
        assert.equal(value,n+': '+lines[n-1]);
        seen.add(relative_path+'#'+n);
      }
      if(page.truncated)query.incomplete=true;
    }
    assert(query.reads<=24 && query.chars<=24000);
    query.planned=plan.windows.length;
    const sites=oracle.sites.filter(s=>s.method===method);
    assert.equal(sites.filter(s=>!s.external).length,expected);
    for(const site of sites) {
      const {path,at,column,local,start,end,external}=site;
      const matches=hits.filter(r=>r.path===path && r.call_line===at && r.call_byte_column===column);
      assert.ok(matches.length<=1);
      const row=matches[0];
      if(row) {
        assert.equal(row.target_path,origin);
        assert.equal(row.imported,cls);
        assert.equal(row.local,local);
        assert.equal(row.import_line,start);
        assert.equal(row.import_end_line,end);
        assert.equal(row.package_route.package,site.source.replace(/\/Index$/,''));
      }
      const anchors=[[path,[at,...range(start,end)]],['oh-package.json5',[30,business?37:40]],
        [dir+'/oh-package.json5',[2,5]],[dir+'/Index.ets',[local===cls?entry:8]]];
      if(path.endsWith('/XesWebview.ets')) {
        assert.equal(row?.caller_kind,'field_initializer');
        anchors.push([path,[152]]);
      } else if(path.endsWith('/CameraAndAlbumPage.ets')&&!external) {
        assert.equal(row?.callback_property,'onCaptureCallback');
        assert.equal(row.option_callback_line,67);
        assert.equal(row.callback_line,68);
        anchors.push([path,[60,65,67,68]]);
      } else if(path.endsWith('/PriorityDialogComponent.ets')) {
        assert.equal(row?.callback_property,'onClick');
        anchors.push([path,[16,73,74,75]]);
      }
      const missing=external?[]:anchors.flatMap(([file,lines])=>lines.filter(n=>!seen.has(file+'#'+n)).map(n=>file+'#'+n));
      const found=(await outline(path)).filter(r=>{
        const [a,b]=r[2].split('-').map(Number);
        return a<=at && at<=b;
      });
      assert.equal(found.length,1,path+'#'+at);
      let next,down=false;
      do {
        const nav=(await call('trace_code_path',{function_name:found[0][3],direction:'outbound',depth:1,limit:6,
          ...(next?{callee_cursor:next}:{})})).navigation;
        down=nav.callees.some(r=>r.qualified_name===symbol && r.caller_path===path &&
          [r,...r.additional_sites??[]].some(s=>s.call_line===at && s.call_byte_column===column));
        next=nav.callee_page?.next_cursor;
      } while(!down&&next);
      query.sites.push({path,at,column,external,inbound:!!row,outbound:down,missing});
    }
    assert.equal(hits.length,query.sites.filter(s=>s.inbound).length);
    console.log(method,query.pages,query.reads,query.chars,query.sites.filter(s=>s.missing.length||s.external===s.outbound));
  }
} finally {await session.client.disconnect();}
const positive=report.queries.flatMap(q=>q.sites).filter(s=>!s.external);
const external=report.queries.flatMap(q=>q.sites).filter(s=>s.external);
report.totals={positive:positive.length,inbound:positive.filter(s=>s.inbound).length,
  outbound:positive.filter(s=>s.outbound).length,read:positive.filter(s=>s.inbound&&!s.missing.length).length,
  external:external.length,excluded:external.filter(s=>!s.inbound&&!s.outbound).length};
console.log(report.totals);
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
assert.deepEqual(report.totals,{positive:23,inbound:23,outbound:23,read:23,external:3,excluded:3});
assert(report.queries.every(q=>!q.incomplete && q.reads===q.planned));
