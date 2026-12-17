// Exercise the builtin adapter and actual read budget without contacting a model.
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { BASE_GRAPH_PAGES, CallerReadPlan } from '../src/diagnosis/graph-callers.ts';
import { sourceBatch } from '../src/diagnosis/source-read.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';

const root=mkdtempSync(join(tmpdir(),'argument-context-'));
const origin='net/Stock.ets';
const files=new Map();
const expected=new Map();
const expressions=process.argv.includes('--expressions');
function put(path,lines) {
  mkdirSync(dirname(join(root,path)),{recursive:true});
  writeFileSync(join(root,path),lines.join('\n')+'\n');
  files.set(path,lines);
}
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
let session;
try {
  put(origin,['export class Stock {','  static hold(key: string) {','    return key.toUpperCase()','  }','}']);
  // The fourth update used to fall outside the three nearest statements.
  for (let n=1;n<=12;n++) {
    const path='view/p'+String(n).padStart(2,'0')+'/Page.ets';
    const lines=Array(260).fill('');
    function at(line,code) { lines[line-1]=code; }
    at(1,"import { Stock as Slots } from '../../net/Stock'");
    at(81,'@Component');
    at(82,'struct View'+n+' {');
    at(83,'  reserve(raw: string) {');
    if (n===10) {
      at(111,"    raw = 'next-' + raw");
      at(131,'    if (raw.length > 6) {');
      at(132,"      raw += '-tail'");
      at(133,'    }');
      at(160,"    if (raw === 'next-stop-tail') return");
      expected.set(path,[111,131,132,133,160]);
    }
    if (n===12) {
      for (const i of [105,124,143,162]) at(i,"    raw += '-"+i+"'");
      expected.set(path,[105,124,143,162]);
    }
    at(180,'    return Slots.hold(raw)');
    at(181,'  }');
    if (n>=10) {
      at(190,'  open() {');
      if (n===11 && expressions) {
        at(200,"    const record = {code: 'old', suffix: '-x'}");
        at(205,"    const next = ' B2'");
        at(214,'    record.code = next');
        at(225,"    record.suffix = '-q '");
        at(250,'    this.reserve((record.code + record.suffix).trim())');
        expected.set(path,[200,205,214,225]);
      } else if (n===11) {
        at(205,"    let value = 'A1'");
        at(225,"    value = 'B2'");
        at(250,'    this.reserve(value)');
        expected.set(path,[205,225]);
      } else at(250,"    this.reserve('stop')");
      at(251,'  }');
    }
    at(259,"  build() { Text('slot') }");
    at(260,'}');
    put(path,lines);
  }
  session=await runtime.createRepositorySession('argument-context',root);
  async function call(name,args) {
    const response=await session.toolsets.repository[name].execute(args,{});
    assert(!response.isError,name);
    return response.result??response;
  }
  const outline=await call('get_code_outline',{relative_path:origin});
  assert.equal(outline.index_coverage.ets_grammar,'arkts');
  const snapshot=outline.snapshot_id;
  const symbol=outline.navigation.rows.find(row=>row[0]==='hold')[3];
  const traces=[];
  let cursor;
  do {
    assert(traces.length<4);
    const page=await call('trace_code_path',{function_name:symbol,limit:6,depth:2,direction:'inbound',
      expand_components:true,...(cursor?{caller_cursor:cursor}:{})});
    traces.push(page);
    cursor=page.navigation.method_page.next_cursor;
  } while(cursor);
  assert.equal(traces.length,3);

  async function measure(withContext) {
    const plan=new CallerReadPlan(snapshot,symbol,origin,'核对所有上游入口');
    const registry=new ObservationRegistry({resolveSource:()=>({platform:'harmony',key:snapshot,
      mounts:[{mount_path:'',repository_id:'fixture',resolved_commit:snapshot}]})});
    let next,requests=0,characters=0,slices=0,navigationBytes=0;
    for(const trace of traces) {
      // Hold the graph, cursor sequence, planner and file contents fixed.
      const page=withContext?trace:JSON.parse(JSON.stringify(trace,(key,value)=>
        ['argument_spans','argument_context_incomplete','argument_body_fits'].includes(key)?undefined:value));
      navigationBytes+=Buffer.byteLength(JSON.stringify(page.navigation));
      next=plan.append(page,next);
      assert.equal(next,page.navigation.method_page.next_cursor);
    }
    assert(!plan.incomplete && !next);
    const delivered=new Set(),gaps=new Set();
    for (const window of plan.windows) {
      if(requests>=BASE_GRAPH_PAGES)assert(plan.budget.admit(30-requests-traces.length-1,false));
      const {relative_path,start_line,end_line,max_chars,additional_ranges}=window;
      if(window.partialArgumentContext)gaps.add(relative_path);
      const args={relative_path,start_line,end_line,max_chars,...(additional_ranges?{additional_ranges}:{})};
      const result=await call('read_project_file',args);
      const pages=additional_ranges?sourceBatch(args,result):[result];
      assert(pages);
      const {evidence_refs:refs}=registry.capture('read_project_file',args,result);
      assert.equal(refs.length,pages.length);
      for(const [i,page] of pages.entries()) {
        const ref=registry.get(refs[i].id);
        assert.equal(ref.location,relative_path+':'+page.start_line);
        assert.equal(ref.observation_context.delivered_end_line,page.end_line);
        assert.equal(page.truncated,false);
        page.content.split('\n').forEach((line,offset)=>{
          const n=page.start_line+offset;
          assert.equal(line,n+': '+files.get(relative_path)[n-1]);
          delivered.add(relative_path+'#'+n);
        });
        characters+=page.content.length+Number(i>0);
        slices++;
      }
      plan.budget.charge(result,true);
      requests++;
    }
    assert(requests<=24 && characters<=24000);
    for(const path of files.keys()) {
      if(path===origin)continue;
      for(const n of [1,83,180,...(expected.has(path)?[190,250]:[])])assert(delivered.has(path+'#'+n));
    }
    const covered=[...expected].map(([path,lines])=>lines.filter(n=>delivered.has(path+'#'+n)));
    assert.deepEqual(covered,withContext?[...expected.values()]:[[160],[],[]]);
    assert.deepEqual([...gaps],withContext && expressions?['view/p11/Page.ets']:[]);
    return {graphPages:traces.length,navigationBytes,requests,slices,characters,covered,gaps:[...gaps]};
  }
  console.log(JSON.stringify({baseline:await measure(false),withContext:await measure(true)},null,2));
} finally {
  try { await session?.client.disconnect(); } finally { rmSync(root,{recursive:true,force:true}); }
}
