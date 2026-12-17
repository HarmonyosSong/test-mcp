// Compare two-hop caller plans to the independently checked 7.106 fixture.
// Only the origin path and target name are supplied before all reads finish.
import assert from 'node:assert/strict';
import {existsSync,readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CapabilityMcp} from '../src/capabilities/mcp.ts';
import {BASE_GRAPH_PAGES,CallerReadPlan} from '../src/diagnosis/graph-callers.ts';

const [root,output]=process.argv.slice(2);
assert(root && output && !existsSync(output));
const baseline=JSON.parse(readFileSync(new URL('../../experiments/code_index/method-bridges-2026-12-16.json',
  import.meta.url),'utf8'));
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('component-pages',resolve(root));
const report={queries:[]};
const source=file=>readFileSync(resolve(root,file),'utf8').split(/\r?\n/);
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if(name!=='read_project_file') {
    assert.equal(data.snapshot_id,baseline.snapshot);
    assert.equal(data.adapter_truncated,false);
    assert.equal(data.index_coverage.ets_grammar,'arkts');
    report.snapshot=data.snapshot_id;
  }
  return data;
}
try {
  for(const [path,method] of [
    ['XesUtilTool/src/main/ets/utils/ImageUtil.ets','savePixelMap'],
    ['XesBusiness/XesBusinessComm/src/main/ets/net/BusniessNetApi.ets','popupClick'],
  ]) {
    const outline=await call('get_code_outline',{relative_path:path,limit:100});
    const targets=outline.navigation.rows.filter(r=>r[0]===method);
    assert.equal(targets.length,1);
    const symbol=targets[0][3];
    const plan=new CallerReadPlan(report.snapshot,symbol,path,'逐端核对所有入口和调用链');
    const query={method,groups:[],reads:0,chars:0,sites:[]};
    report.queries.push(query);
    const direct=[],sites=[];
    let cursor;
    do {
      const page=await call('trace_code_path',{function_name:symbol,direction:'inbound',depth:2,limit:6,
        ...(cursor?{caller_cursor:cursor}:{})});
      const nav=page.navigation;
      query.scan??=nav.scan;
      assert.deepEqual(nav.scan,query.scan);
      assert(nav.scan.limited && nav.scan.method_bridge_limited && !nav.scan.parse_errors);
      assert(nav.method_page && !nav.method_page.scan_incomplete && !nav.caller_page);
      assert.equal(nav.method_page.number,query.groups.length+1);
      assert.equal(nav.function,symbol);
      const parents=nav.import_navigation?.locations??[],more=nav.method_navigation?.locations??[];
      assert(!nav.locations.length && !nav.receiver_navigation && (!cursor || !parents.length));
      assert(parents.length+more.length<=6 && query.groups.length<4);
      assert(parents.every(r=>r.hop===1 && r.target_path===path));
      query.groups.push({direct:parents.length,upstream:more.length});
      direct.push(...parents);
      sites.push(...more);
      cursor=plan.append(page,cursor);
      assert.equal(cursor,nav.method_page.next_cursor);
      assert(!plan.incomplete);
    } while(cursor);
    const delivered=new Set();
    for(const {relative_path,start_line,end_line,max_chars} of plan.windows) {
      if(query.reads>=BASE_GRAPH_PAGES)assert(plan.budget.admit(100-query.reads,false));
      const page=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
      assert.equal(page.path,relative_path);
      assert.equal(page.start_line,start_line);
      assert.equal(page.truncated,false);
      plan.budget.charge(page,true);
      query.reads++;
      query.chars+=page.content.length;
      const lines=source(relative_path);
      for(const [i,value] of page.content.split('\n').entries()) {
        assert.equal(value,(start_line+i)+': '+lines[start_line+i-1]);
        delivered.add(relative_path+'#'+(start_line+i));
      }
    }
    assert(query.reads<=24 && query.chars<=24000);
    const old=baseline.queries.find(q=>q.method===method);
    assert.equal(direct.length,old.direct);
    assert.equal(query.groups[0].upstream,old.initial);
    const requireLine=(file,n)=>assert(delivered.has(file+'#'+n),file+'#'+n);
    for(const row of [...direct,...sites]) {
      for(const n of [row.call_line,row.event_line,row.callback_line,row.property_line,row.registration_line,
        row.callback_registration_line,row.parent_property_line,row.option_callback_line,...row.outer_callback_lines??[]]
        .filter(Boolean))requireLine(row.path,n);
    }
    for(const row of direct) {
      for(let n=row.import_line;n<=row.import_end_line;n++)requireLine(row.path,n);
      const route=row.package_route;
      for(const n of [route.overrides_line,route.override_line])requireLine('oh-package.json5',n);
      for(const n of [route.name_line,route.main_line])requireLine(route.manifest,n);
      if(!route.subpath)requireLine(route.entry,route.reexport_line);
      for(const guard of row.guard_spans??[])for(let n=guard.start_line;n<=guard.end_line;n++)requireLine(row.path,n);
    }
    for(const site of sites) {
      const parent=direct.find(r=>r.path===site.path && r.struct_name===site.struct_name &&
        r.name===site.callee && r.start_line===site.callee_line && !r.event && !r.callback_line && !r.caller_kind);
      assert(parent && site.hop===2);
      requireLine(site.path,site.callee_line);
      const line=source(site.path)[site.call_line-1];
      assert(Buffer.from(line).subarray(site.call_byte_column-1).toString().startsWith('this.'+site.callee+'('));
      query.sites.push([site.path,site.callee,site.callee_line,site.call_line]);
    }
    const expected=old.followups.flatMap(({file,intermediate,at,expected})=>{
      const calls=source(file).flatMap((s,i)=>s.includes('this.'+intermediate+'(')?[i+1]:[]);
      assert.deepEqual(calls,expected);
      return expected.map(n=>[file,intermediate,at,n]);
    });
    assert.deepEqual(query.sites.sort(),expected.sort());
    console.log(method,query.groups,query.reads,query.chars);
  }
} finally {await session.client.disconnect();}
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
