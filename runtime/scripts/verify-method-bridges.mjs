// Check what a separate inbound trace can recover after a shared two-hop
// response overflows. These are additional tool calls outside the first trace.
import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {CapabilityMcp} from '../src/capabilities/mcp.ts';
import {BASE_GRAPH_PAGES,CallerReadPlan} from '../src/diagnosis/graph-callers.ts';

const [root,output]=process.argv.slice(2);
assert(root && output);
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('method-bridges',resolve(root));
const report={queries:[]};
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if(name!=='read_project_file') {
    report.snapshot??=data.snapshot_id;
    assert.equal(data.snapshot_id,report.snapshot);
    assert.equal(data.adapter_truncated,false);
    assert.equal(data.index_coverage.ets_grammar,'arkts');
  }
  return data;
}
const outline=async path=>(await call('get_code_outline',{relative_path:path,limit:100})).navigation.rows;
const trace=(symbol,depth)=>call('trace_code_path',{function_name:symbol,direction:'inbound',depth,limit:6});
try {
  for(const [path,method] of [
    ['XesUtilTool/src/main/ets/utils/ImageUtil.ets','savePixelMap'],
    ['XesBusiness/XesBusinessComm/src/main/ets/net/BusniessNetApi.ets','popupClick'],
  ]) {
    const origin=(await outline(path)).filter(row=>row[0]===method);
    assert.equal(origin.length,1);
    const first=await trace(origin[0][3],2);
    const nav=first.navigation;
    const plan=new CallerReadPlan(report.snapshot,nav.function,path,'列出所有调用方');
    plan.append(first);
    assert.ok(plan.incomplete && nav.scan.limited && nav.scan.method_bridge_limited && !nav.scan.parse_errors);
    const initial=nav.method_navigation?.locations??[];
    const rows=nav.import_navigation.locations.filter(r=>r.hop===1);
    const query={method,scan:nav.scan,direct:rows.length,initial:initial.length,followups:[],reads:0,chars:0};
    report.queries.push(query);
    for(const row of rows) {
      if(!row.struct_name || row.callback_line || row.event || row.caller_kind) continue;
      const file=row.path;
      const symbols=(await outline(file)).filter(r=>r[1]==='Method' && r[0]===row.name &&
        r[2]===row.start_line+'-'+row.end_line && r[3].endsWith('.'+row.struct_name+'.'+row.name));
      assert.equal(symbols.length,1);
      const graph=await trace(symbols[0][3],1);
      const up=graph.navigation;
      const follow=new CallerReadPlan(report.snapshot,symbols[0][3],file,'列出所有直接调用方');
      follow.append(graph);
      assert.ok(!up.scan.limited && !up.scan.parse_errors);
      const lines=rawLines(file);
      const expected=lines.flatMap((s,i)=>s.includes('this.'+row.name+'(')?[i+1]:[]);
      const sites=up.method_navigation.locations;
      const actual=sites.map(s=>s.call_line).sort((a,b)=>a-b);
      const check={file,intermediate:row.name,at:row.start_line,expected,actual,read:[]};
      query.followups.push(check);
      const seen=new Set();
      for(const [i,{relative_path,start_line,end_line,max_chars}] of follow.windows.entries()) {
        if(i>=BASE_GRAPH_PAGES && !follow.budget.admit(100,false))break;
        const page=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
        assert.equal(page.path,file);
        assert.equal(page.start_line,start_line);
        follow.budget.charge(page,true);
        query.reads++;
        query.chars+=page.content.length;
        for (const [j,value] of page.content.split('\n').entries()) {
          assert.equal(value,(start_line+j)+': '+lines[start_line+j-1]);
          seen.add(start_line+j);
        }
      }
      for(const s of sites) {
        assert.ok(s.path===file && s.callee===row.name && s.callee_line===row.start_line && s.hop===1);
        const anchors=[s.call_line,s.event_line,s.callback_line,s.property_line,s.registration_line,
          s.callback_registration_line,s.parent_property_line,...s.outer_callback_lines??[]].filter(Boolean);
        if(anchors.every(n=>seen.has(n)))check.read.push(s.call_line);
      }
      check.read.sort((a,b)=>a-b);
    }
    console.log(method,query.initial,query.reads,query.followups.map(q=>[q.expected,q.actual]));
  }
} finally {await session.client.disconnect();}
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
for(const q of report.queries) {
  assert.ok(q.reads>q.initial);
  for(const s of q.followups){assert.deepEqual(s.actual,s.expected);assert.deepEqual(s.read,s.expected);}
}
function rawLines(file) {return readFileSync(resolve(root,file),'utf8').split(/\r?\n/);}
