// Compare the fixed six-page reader and adaptive reads through the same MCP
// session. The oracle is only consulted after each plan has been executed.
import assert from 'node:assert/strict';
import { existsSync,writeFileSync } from 'node:fs';
import { basename,resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { BASE_GRAPH_PAGES,GraphReadBudget,graphCallerPages } from '../src/diagnosis/graph-callers.ts';

const [root,output] = process.argv.slice(2);
assert(root && output && !existsSync(output),'Pass a 7.106 workspace and a new output path');
const runtime = new CapabilityMcp({
  projectRoot:fileURLToPath(new URL('../../',import.meta.url)),mcpCommand:'uv',
  codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90,
});
// Caller, import start, invocation, optional guard ranges. The final
// positions in the first two queries extend the previous twelve-site set.
const queries = [
  ['NetworkUtil','isAvailable',127,52,[
    ['TeacherDetailPage',4,22],['NewSearchViewModel',2,151],['CourseListVModel',4,25],
    ['TeacherDetailVModel',14,120],['RefundApply',9,188],
  ]],
  ['AppUtil','getNavigationIndicatorHeight',239,32,[
    ['SCMaskLayer',2,100],['TeacherDetailVModel',14,118],['MineMaskLayer',3,48],['MineMaskLayer',3,129],
  ]],
  ['ImageUtil','savePixelMap',118,62,[
    ['AITakePictureScientificCutting',4,441,[[352,355],[390,393]]],
    ['AITakePictureScientificCutting',4,522,[[491,494]]],
    ['cutPage',6,897,[[808,811],[846,849]]],['cutPage',6,970,[[939,942]]],
  ]],
  ['ProtocolUtil','getChildPrivacyUrl',20,1,[['LoginPage',1,678],['LoginPage',1,760]]],
];
const session = await runtime.createRepositorySession('graph-budget',resolve(root));
const report = {queries:[]};
async function call(name,args) {
  const response = await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  return response.result ?? response;
}

try {
  for (const [cls,method,definition,reexport,sites] of queries) {
    const business = cls==='ProtocolUtil';
    const pkg = business ? '@xes/business-comm' : '@xes/util-tool';
    const folder = business ? 'XesBusiness/XesBusinessComm' : 'XesUtilTool';
    const origin = folder+'/src/main/ets/utils/'+cls+'.ets';
    const outline = await call('get_code_outline',{relative_path:origin});
    assert.equal(outline.index_coverage.ets_grammar,'arkts');
    assert(!outline.adapter_truncated);
    report.snapshot ??= outline.snapshot_id;
    assert.equal(outline.snapshot_id,report.snapshot);
    const matches = outline.navigation.rows.filter(row=>row[3].endsWith('.'+cls+'.'+method) && row[2].startsWith(definition+'-'));
    assert.equal(matches.length,1);
    const symbol = matches[0][3];
    const declaration = await call('read_project_file',{relative_path:origin,start_line:definition,end_line:definition});
    assert(declaration.content.includes(method));
    const trace = await call('trace_code_path',{function_name:symbol,depth:2,direction:'inbound',limit:6});
    assert.equal(trace.snapshot_id,report.snapshot);
    assert(!trace.adapter_truncated);
    const rows = trace.navigation.import_navigation.locations;
    const query = {symbol:cls+'.'+method,scan:trace.navigation.scan};
    report.queries.push(query);
    async function measure(mode,question='') {
      const pages = graphCallerPages(trace,report.snapshot,symbol,origin,question,'harmony',mode);
      const delivered = new Map();
      const budget = new GraphReadBudget();
      const run = {planned:pages.length,reads:0,chars:0,truncated:0,sites:[]};
      for (const {relative_path,start_line,end_line,max_chars} of pages) {
        if (run.reads>=BASE_GRAPH_PAGES && !budget.admit(120-run.reads,false)) break;
        const page = await call('read_project_file',{relative_path,start_line,end_line,max_chars});
        assert.equal(page.path,relative_path);
        assert.equal(page.start_line,start_line);
        const lines = page.content.split('\n');
        assert.equal(lines.length,page.end_line-start_line+1);
        lines.forEach((body,i)=>{
          assert(body.startsWith((start_line+i)+': '));
          delivered.set(relative_path+'#'+(start_line+i),body);
        });
        budget.charge(page,true);
        run.reads++;
        run.chars += page.content.length;
        run.truncated += Number(page.truncated);
      }
      assert(run.chars<=24000 && run.reads<=(mode==='fixed'?6:12));
      const has = (file,line,needle='')=>delivered.get(file+'#'+line)?.includes(needle)===true;
      const covers = (file,start,end)=>Array.from({length:end-start+1},(_,i)=>has(file,start+i)).every(Boolean);
      for (const [caller,start,line,guards=[]] of sites) {
        const alias = caller==='RefundApply' ? 'XesAppNetWorkUtil' : cls;
        const found = rows.filter(r=>basename(r.path,'.ets')===caller && r.call_line===line && r.target_path===origin &&
          r.method===method && r.imported===cls && r.local===alias && r.package_route?.package===pkg);
        assert.equal(found.length,1,caller+' '+line);
        const file = found[0].path;
        const end = business ? 14 : start;
        const entry = folder+'/Index.ets';
        const exportLine = alias===cls ? reexport : 8;
        const complete = has(file,line,alias+'.'+method+'(') && covers(file,start,end) && has(file,end,pkg) &&
          has('oh-package.json5',30,'overrides') && has('oh-package.json5',business?37:40,pkg) &&
          has(folder+'/oh-package.json5',2,pkg) && has(folder+'/oh-package.json5',5,'Index.ets') &&
          has(entry,exportLine,alias) && has(entry,exportLine,cls);
        const missingGuards = guards.filter(([first,last])=>!covers(file,first,last));
        run.sites.push({caller,line,complete,missingGuards});
      }
      return run;
    }
    query.fixed = await measure('fixed');
    query.adaptive = await measure('adaptive');
    query.focused = [];
    for (const [caller,,line] of sites) {
      const focus = caller+(cls==='ImageUtil' ? [441,897].includes(line)?'.cutImage':'.generateCroppedImage' : '');
      const run = await measure('adaptive','核对 '+focus+' 的调用链');
      const site = run.sites.find(s=>s.caller===caller && s.line===line);
      query.focused.push({...site,reads:run.reads,chars:run.chars,truncated:run.truncated});
    }
    for (const run of [query.fixed,query.adaptive]) {
      console.log(query.symbol,run.reads,run.chars,run.truncated,run.sites.filter(s=>s.complete).length+'/'+sites.length);
    }
  }
  // An uncached query rechecks snapshot identity after the last batch.
  const end = await call('get_code_outline',{relative_path:'XesUtilTool/Index.ets'});
  assert.equal(end.snapshot_id,report.snapshot);
} finally {
  await session.client.disconnect();
}
report.completeScan = report.queries.every(q=>!q.scan.limited && !q.scan.parse_errors);
report.selectedDelivered = report.queries.every(q=>
  [...q.adaptive.sites,...q.focused].every(s=>s.complete && !s.missingGuards.length));
report.passed = report.completeScan && report.selectedDelivered;
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
assert(report.selectedDelivered,'Incomplete delivery, see report');
assert(report.completeScan,'Limited scan or parse error, see report');
