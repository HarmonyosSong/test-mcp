// Read-only check against 7.106. Select the target by its declaration.
// Expected positions are used for scoring only after the read plan runs.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { CallerReadPlan, BASE_GRAPH_PAGES } from '../src/diagnosis/graph-callers.ts';

const [root,output] = process.argv.slice(2);
assert(root && output);
const samples=[
  ['XesCommonUI/src/main/ets/components/CustomBadge.ets','getBadgeSize',16,[32,33,35,42,42,43,43]],
  ['XesBusiness/XesBusinessComm/src/main/ets/scientificBusiness/common/utils/DateTimeUtil.ets','fill',41,[54,54,63,63,73,73,73]],
  ['XesMine/src/main/ets/components/pad/view/PadMineAccountView.ets','isCurrentSelected',14,[20,23,25,35,36,37,42,82,130,133,149]],
  ['XesMediaModule/src/main/ets/XesPlayer.ets','getPlayerState',123,[33,41,49,58,66,74,82],[124]],
  ['XesCourseCenter/src/main/ets/search/viewModel/ResultContainerVModel.ets','getTargetList',275,[160,161,184,185,216,217,240,241]],
  ['XesStudy/src/main/ets/components/classSchedule/XesClassCalendarPage.ets','displayColumn',398,[69,182,187,188,189,193,225,226,228,230]],
  ['XesWebView/src/main/ets/components/webview/WebViewMonitorTracker.ets','safeString',408,[137,147,215,218,232,293,346,355]],
];
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('local-callers',resolve(root));
const report={queries:[]};
async function tool(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if (name!=='read_project_file') {
    report.snapshot??=data.snapshot_id;
    assert.equal(data.snapshot_id,report.snapshot);
    assert.equal(data.adapter_truncated,false);
  }
  return data;
}
try {
  for (const [path,name,line,expected,excluded=[]] of samples) {
    const outline=await tool('get_code_outline',{relative_path:path,limit:100});
    assert.equal(outline.index_coverage.ets_grammar,'arkts');
    const matches=outline.navigation.rows.filter(([n,,range])=>n===name && range.startsWith(line+'-'));
    assert.equal(matches.length,1,name);
    const symbol=matches[0][3];
    const plan=new CallerReadPlan(report.snapshot,symbol,path,'核对所有直接调用点');
    const query={path,name,line,excluded,pages:[],reads:0,chars:0,positions:[]};
    const hits=[],lines=new Map();
    let cursor;
    do {
      const graph=await tool('trace_code_path',{function_name:symbol,direction:'inbound',depth:2,
        limit:6,...(cursor?{caller_cursor:cursor}:{})});
      const nav=graph.navigation;
      query.scan??=nav.scan;
      const rows=[nav,nav.method_navigation,nav.import_navigation,nav.receiver_navigation]
        .flatMap(section=>section?.locations??[]);
      assert(rows.length<=6 && !nav.scan.parse_errors);
      query.pages.push(rows.length);
      hits.push(...rows.filter(r=>r.hop===1 && r.path===path));
      cursor=plan.append(graph,cursor);
    } while(cursor);
    query.incomplete=plan.incomplete;
    for(const {relative_path,start_line,end_line,max_chars} of plan.windows) {
      if(query.reads>=BASE_GRAPH_PAGES && !plan.budget.admit(100,false)) break;
      const page=await tool('read_project_file',{relative_path,start_line,end_line,max_chars});
      assert.equal(page.path,relative_path);
      assert.equal(page.start_line,start_line);
      plan.budget.charge(page,true);
      query.reads++;
      query.chars+=page.content.length;
      if(relative_path===path) for(const raw of page.content.split('\n')) {
        const match=raw.match(/^(\d+): (.*)$/);
        assert(match);
        lines.set(Number(match[1]),match[2]);
      }
    }
    assert(query.chars<=24000 && query.reads<=24);
    const expression='this.'+name+'(';
    for(const n of [...new Set(expected)]) {
      const raw=await tool('read_project_file',{relative_path:path,start_line:n,end_line:n});
      const text=raw.content.slice(String(n).length+2);
      const columns=[];
      for(let i=text.indexOf(expression);i>=0;i=text.indexOf(expression,i+1))
        columns.push(Buffer.byteLength(text.slice(0,i))+1);
      assert.equal(columns.length,expected.filter(l=>l===n).length);
      const rows=hits.filter(r=>r.call_line===n);
      assert(rows.length<=columns.length);
      for(const r of rows) if(r.call_byte_column!==undefined) assert(columns.includes(r.call_byte_column));
      const positioned=rows.map(r=>r.call_byte_column).filter(Boolean);
      assert.equal(positioned.length,new Set(positioned).size);
      // Historical results without columns can only be counted by multiplicity.
      query.positions.push({line:n,columns,positioned,found:rows.length,read:lines.get(n)===text});
    }
    for(const [at,registration,token,field] of name==='isCurrentSelected' ? [[149,148,'.onClick','event_line']] :
        name==='displayColumn' ? [[182,178,'ForEach(','callback_line']] : []) {
      const site=hits.find(r=>r.call_line===at);
      if(site) assert.equal(site[field],registration);
      query.registration={at,registration,recognized:!!site,read:lines.get(registration)?.includes(token)??false};
    }
    for(const n of excluded) {
      const raw=await tool('read_project_file',{relative_path:path,start_line:n,end_line:n});
      assert(raw.content.includes('this.player.'+name+'('));
    }
    assert(hits.every(r=>expected.includes(r.call_line)));
    report.queries.push(query);
    console.log(name,query.pages,query.reads,query.chars,hits.length,expected.length);
  }
} finally {
  await session.client.disconnect();
}
const positions=report.queries.flatMap(q=>q.positions);
const sum=f=>positions.reduce((a,p)=>a+f(p),0);
report.totals={expected:sum(p=>p.columns.length),found:sum(p=>p.found),positioned:sum(p=>p.positioned.length),
  read:sum(p=>p.read?p.columns.length:0),foundAndRead:sum(p=>p.read?p.found:0),
  ...Object.fromEntries(['reads','chars'].map(k=>[k,report.queries.reduce((a,q)=>a+q[k],0)]))};
console.log(report.totals);
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
assert(report.queries.every(q=>!q.incomplete));
assert.equal(report.totals.foundAndRead,58);
assert.equal(report.totals.positioned,58);
assert(report.queries.every(q=>!q.registration || (q.registration.recognized && q.registration.read)));
