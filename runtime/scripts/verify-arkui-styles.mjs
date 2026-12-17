// Only the input file is read from the snapshot. Compare actual returned
// and numbered lines to disk, including the style chain and registration.
import assert from 'node:assert/strict';
import { readFileSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { CallerReadPlan, BASE_GRAPH_PAGES } from '../src/diagnosis/graph-callers.ts';
const [root,output]=process.argv.slice(2);
assert(root && output);
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('arkui-styles',resolve(root));
const prefix='XesMine/src/main/ets/components/student/';
const edit=prefix+'EditUserInfoPage.ets',first=prefix+'FirstContactPage.ets';
const router='XesComm/XesRouter/', parent=router+'src/main/ets/AppRouter.ets', child=router+'src/main/ets/XESRouter.ets';
const report={queries:[]};
const raw=path=>readFileSync(resolve(root,path),'utf8').split(/\r?\n/);
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if (name!=='read_project_file') {
    report.snapshot??=data.snapshot_id;
    assert.equal(report.snapshot,data.snapshot_id);
    assert.equal(data.adapter_truncated,false);
    assert.equal(data.index_coverage.ets_grammar,'arkts');
  }
  return data;
}
const outline=async path=>(await call('get_code_outline',{relative_path:path,limit:100})).navigation;
try {
  for(const [file,target,origin,points] of [
    [first,'updateFirstContactInfo',first,[[77,78]]],
    [edit,'pushForResult',parent,[[251,256],[306,310]]],
  ]) {
    const page=await outline(file);
    const query={file,target,scan:page.scan,reads:0,chars:0,sites:[]};
    report.queries.push(query);
    const build=page.rows.find(r=>r[0]==='build');
    const decl=(origin===file?page:await outline(origin)).rows.find(r=>r[0]===target);
    const down=build && (await call('trace_code_path',{function_name:build[3],direction:'outbound',depth:1,limit:6})).navigation;
    if(down)query.down=down.scan;
    const seen=new Set();
    let rows=[];
    if (decl) {
      const graph=await call('trace_code_path',{function_name:decl[3],direction:'inbound',preferred_caller:file,depth:1,limit:6});
      const nav=graph.navigation;
      query.up=nav.scan;
      const plan=new CallerReadPlan(report.snapshot,decl[3],origin,'列出所有直接调用方');
      plan.append(graph);
      query.incomplete=plan.incomplete;
      rows=(nav.import_navigation??nav.method_navigation).locations.filter(r=>r.path===file);
      for (const {relative_path,start_line,end_line,max_chars} of plan.windows) {
        if(query.reads>=BASE_GRAPH_PAGES && !plan.budget.admit(100,false))break;
        const read=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
        assert.equal(read.path,relative_path);
        assert.equal(read.start_line,start_line);
        plan.budget.charge(read,true);
        query.reads++;query.chars+=read.content.length;
        const source=raw(relative_path);
        for(const [i,value] of read.content.split('\n').entries()) {
          const n=i+start_line;
          assert.equal(value,n+': '+source[n-1]);
          seen.add(relative_path+'#'+n);
        }
      }
    }
    const code=raw(file);
    for(const [event,at] of points) {
      assert.ok(code[event-1].includes('.onClick(') && code[at-1].includes('.'+target+'('));
      const match=r=>r.call_line===at && r.event==='onClick' && r.event_line===event;
      const inbound=rows.filter(r=>match(r)&&r.name==='build');
      const outbound=(down?.callees??[]).filter(r=>match(r)&&r.caller_path===file && r.path===origin && r.qualified_name===decl?.[3]);
      assert.ok(inbound.length<=1 && outbound.length<=1);
      const anchors=[[file,[event,at]],[origin,[file===first?94:126]]];
      if(file===edit) {
        anchors.push([edit,[18]],[parent,[8]],[child,[1,...Array.from({length:83},(_,i)=>i+5)]],
          ['oh-package.json5',[30,39]],[router+'oh-package.json5',[2,5]],[router+'Index.ets',[1]]);
        for (const r of [...inbound,...outbound]) assert.equal(r.binding,'inherited_static');
      } else anchors.push([file,[69,76]]);
      const missing=anchors.flatMap(([path,ns])=>ns.filter(n=>!seen.has(path+'#'+n)).map(n=>path+'#'+n));
      query.sites.push({event,at,inbound:!!inbound.length,outbound:!!outbound.length,missing});
    }
  }
  const sites=report.queries.flatMap(q=>q.sites);
  report.coverage=['inbound','outbound','read'].map(k=>sites.filter(s=>k==='read'?s.inbound&&!s.missing.length:s[k]).length);
  console.log(report.coverage,report.queries.map(q=>[q.scan,q.down,q.reads,q.chars,q.sites.map(s=>s.missing.length)]));
  writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  assert.deepEqual(report.coverage,[3,3,3]);
  for(const q of report.queries) {
    for(const scan of [q.scan,q.up,q.down]) assert.ok(scan.parse_errors>=1 && scan.recovered_files>=1);
    assert.ok(q.incomplete);
  }
} finally {await session.client.disconnect();}
