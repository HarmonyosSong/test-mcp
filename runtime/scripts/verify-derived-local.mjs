// Compare independent TypeScript syntax positions with both directions of
// the builtin graph on a read-only 7.106 snapshot. Never pass expected sites.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { CallerReadPlan, BASE_GRAPH_PAGES } from '../src/diagnosis/graph-callers.ts';

const [root,output]=process.argv.slice(2);
assert(root && output);
const prefix='XesComm/XesRouter/src/main/ets/';
const derived=prefix+'XESRouter.ets', base=prefix+'AppRouter.ets';
const raw=path=>readFileSync(resolve(root,path),'utf8');
const load=path=>ts.createSourceFile(path,raw(path),ts.ScriptTarget.Latest,true,ts.ScriptKind.TS);
const child=load(derived), parent=load(base);
const line=node=>node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line+1;
function definition(file,name) {
  assert.equal(file.parseDiagnostics.length,0);
  const matches=file.statements.filter(n=>ts.isClassDeclaration(n)&&n.name.text===name);
  assert.equal(matches.length,1);
  return matches[0];
}
const cls=definition(child,'XESRouter'), owner=definition(parent,'AppRouter');
assert.equal(cls.heritageClauses[0].getText(),'extends AppRouter');
assert.equal(child.statements[0].getText(),"import { AppRouter } from '../ets/AppRouter';");
const methods=new Map(owner.members.filter(n=>ts.isMethodDeclaration(n) &&
  n.modifiers?.some(m=>m.kind===ts.SyntaxKind.StaticKeyword)).map(n=>[n.name.text,line(n)]));
const sites=[];
for(const member of cls.members) {
  if(!ts.isMethodDeclaration(member))continue;
  function visit(node) {
    if(ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        node.expression.expression.getText()==='XESRouter') {
      const target=node.expression.name.text;
      assert.ok(methods.has(target) && !cls.members.some(m=>m.name?.text===target));
      const start=child.getLineStarts()[line(node)-1];
      sites.push({caller:member.name.text,entry:line(member),target,declaration:methods.get(target),
        at:line(node),column:1+Buffer.byteLength(child.text.slice(start,node.getStart()))});
    }
    ts.forEachChild(node,visit);
  }
  visit(member.body);
}
assert.deepEqual(sites.map(s=>s.at),[20,28,36,50,52,63,65,66,73]);
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('derived-local',resolve(root));
const report={sites,queries:[]};
async function tool(name,args) {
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
function verify(row,site) {
  assert.equal(row.binding,'inherited_static');
  assert.equal(row.derived_local,true);
  assert.equal(row.derived_path,derived);
  assert.equal(row.base_method_line,site.declaration);
  assert.equal(row.base_class,'AppRouter');
  assert.equal(row.local,'XESRouter');
  assert.equal(row.imported,'AppRouter');
  assert.equal(row.base_import_line,1);
  assert.equal(row.derived_line,5);
  assert.equal(row.derived_end_line,87);
  assert.equal(row.call_byte_column,site.column);
}
try {
  const outline=async path=>(await tool('get_code_outline',{relative_path:path,limit:100})).navigation.rows;
  const origin=await outline(derived), declarations=await outline(base);
  for (const caller of new Set(sites.map(s=>s.caller))) {
    const symbol=origin.find(r=>r[3].endsWith('.XESRouter.'+caller))[3];
    const nav=(await tool('trace_code_path',{function_name:symbol,depth:1,direction:'outbound',limit:6})).navigation;
    assert.ok(!nav.scan.limited && !nav.scan.parse_errors);
    for (const row of nav.callees) {
      const site=sites.find(s=>s.caller===caller && s.target===row.name && s.at===row.call_line);
      assert.ok(site && !site.down);
      assert.equal(row.path,base);
      assert.equal(row.start_line,site.declaration);
      assert.equal(row.caller_path,derived);
      verify(row,site);
      site.down=true;
    }
  }
  for (const target of new Set(sites.map(s=>s.target))) {
    const symbol=declarations.find(r=>r[3].endsWith('.AppRouter.'+target))[3];
    const plan=new CallerReadPlan(report.snapshot,symbol,base,'核实所有直接调用方');
    const graph=await tool('trace_code_path',{function_name:symbol,direction:'inbound',depth:1,limit:6,
      preferred_caller:derived});
    const nav=graph.navigation;
    const query={target,scan:nav.scan,otherLimits:nav.caller_page?.scan_incomplete??nav.scan.limited,reads:0,chars:0};
    report.queries.push(query);
    // Measure the first page for a named file. Other files can still be limited.
    plan.append(graph);
    const rows=(nav.import_navigation?.locations??[]).filter(r=>r.path===derived);
    const seen=new Set();
    for(const {relative_path,start_line,end_line,max_chars} of plan.windows) {
      if(query.reads>=BASE_GRAPH_PAGES && !plan.budget.admit(100,false))break;
      const page=await tool('read_project_file',{relative_path,start_line,end_line,max_chars});
      assert.equal(page.path,relative_path);
      assert.equal(page.start_line,start_line);
      plan.budget.charge(page,true);
      query.reads++;
      query.chars+=page.content.length;
      const source=raw(relative_path).split(/\r?\n/);
      for(const [i,value] of page.content.split('\n').entries()){
        const n=i+start_line;
        assert.equal(value,n+': '+source[n-1]);
        seen.add(relative_path+'#'+n);
      }
    }
    for(const row of rows) {
      const site=sites.find(s=>s.target===target && s.caller===row.name && s.at===row.call_line);
      assert.ok(site && !site.up);
      verify(row,site);
      assert.equal(row.target_path,base);
      site.up=true;
      site.read=[1,...Array.from({length:83},(_,i)=>i+5)].every(n=>seen.has(derived+'#'+n)) &&
        [line(owner),site.declaration].every(n=>seen.has(base+'#'+n));
    }
  }
  report.coverage=['down','up','read'].map(key=>sites.filter(s=>s[key]).length);
  console.log(report.coverage,report.queries.map(q=>[q.target,q.scan.parsed_files,q.reads,q.chars]));
  writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
  assert.deepEqual(report.coverage,[9,9,9]);
} finally {await session.client.disconnect();}
