// Verify the archived page coverage and cost without a workspace or model.
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';
import { comparisonLiteral } from '../src/diagnosis/request-evidence.ts';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
const archive = JSON.parse(read('../../experiments/runtime_audit/inherited-callers-2026-12-16.json'));
const dataset = suites=>suites.map(s=>read('../src/evaluation/datasets/'+s+'.jsonl').trim()).join('\n')+'\n';
const hash = raw=>createHash('sha256').update(raw).digest('hex');
const raw = dataset(archive.manifest.suites);
const fixtures = raw.trim().split('\n').map(JSON.parse);
for (const manifest of [archive.manifest,archive.retest_manifest]) assert.equal(hash(raw),manifest.dataset_sha256);
const records = {};
for (const group of ['legacy','candidate','retest']) {
  const {summary,cases,dataset_sha256} = archive[group];
  const inputs = fixtures;
  assert.equal(hash(raw),dataset_sha256);
  assert.deepEqual(cases.map(row=>row.case_id),inputs.map(f=>f.id+':0'));
  let pages=0,cited=0,covered=0;
  for (const [i,row] of cases.entries()) {
    const fixture = inputs[i];
    assert.equal(row.input,fixture.prompts[0]);
    const traced = group==='retest' || (group==='candidate' && fixture.id!=='hierarchy-aisle');
    assert.equal(row.trace_calls,Number(traced));
    assert.equal(row.continuations,0);
    const lines = new Set();
    for (const page of row.reads) {
      const [path,line] = page.location.split(':');
      const start = Number(line);
      const source = fixture.platform_files[page.platform][path].trimEnd().split('\n');
      assert.ok(Number.isSafeInteger(start) && start>=1 && start<=page.end && page.end<=source.length);
      if (page.total!==null) assert.equal(page.total,source.length);
      assert.equal(row.response.includes(page.id),page.cited);
      pages++;
      if (!page.cited) continue;
      cited++;
      for (let n=start;n<=page.end;n++) lines.add([page.platform,path,n].join(':'));
    }
    const missing = fixture.expected[0].required_platform_lines.filter(({platform,path,line})=>
      !lines.has([platform,path,line].join(':')));
    assert.deepEqual(missing,row.missing_platform_lines);
    assert.equal(missing.length>0,row.score.failed.includes('platform_line_coverage_pass'));
    if (!missing.length) covered++;
  }
  assert.equal(covered,summary.platform_line_citations.passed);
  assert.equal(cases.filter(row=>row.score.pass).length,summary.passed);
  for (const name of ['input_tokens','output_tokens','model_requests','review_calls',
    'review_input_tokens','review_output_tokens','tool_attempts']) {
    assert.equal(summary[name],cases.reduce((sum,row)=>sum+row[name==='tool_attempts'?'attempted':name],0));
  }
  records[group]={pages,cited,covered,passed:summary.passed};
}

assert.deepEqual(records,{
  legacy:{pages:26,cited:25,covered:3,passed:1},
  candidate:{pages:26,cited:26,covered:4,passed:2},
  retest:{pages:26,cited:26,covered:4,passed:3},
});
console.log(records);

// Match a call against the cited line span in its own row. A correct value
// elsewhere in the answer, or the input alone, does not count as a result.
const entries=[
  [['keep','ui/Keep.ets',3,'ua5'],['send','ui/Send.ets',3,'ex7']],
  [['put','ui/Put.ets',3,'k-eX7'],['repack','ui/Repack.ets',3,'k-Ua5']],
  [['keep','ui/Mix.ets',4,'Ua5.h'],['ignore','ui/Mix.ets',7,'eX7']],
  [['start','ui/Control.ets',4,'UA5'],['direct','ui/Control.ets',8,'EX7']],
];
for (const [index,fixture] of fixtures.entries()) {
  const {reads,response}=archive.retest.cases[index];
  const rows=response.split('\n').filter(line=>line.startsWith('|'));
  const key=['badgeId','crateId','tagId','aisleId'][index];
  function cites(row,path,n) {
    const platform=path.endsWith('.kt')?'android':'harmony';
    return [...row.matchAll(/(ev-[a-f0-9]{16})（(\d+)(?:–(\d+))? 行）/g)].some(([,id,a,b])=>{
      const page=reads.find(p=>p.id===id && p.platform===platform && p.cited);
      if (!page) return false;
      const [file,start]=page.location.split(':');
      return file===path && Number(start)<=+a && +a<=n && n<=+(b??a) && +(b??a)<=page.end;
    });
  }
  const android=['apply','ui/Action.kt',3,index%2?'Ua5':'eX7'];
  for (const [name,path,n,result] of [...entries[index],android]) {
    const platform=name==='apply'?'android':'harmony';
    const source=fixture.platform_files[platform][path].split('\n')[n-1];
    const [call,arg]=source.match(/[\w.]+\((label|backup)\)/);
    const input=arg==='label'?'eX7':'Ua5';
    const matches=rows.filter(row=>row.includes(name) && row.includes(call) && cites(row,path,n) &&
      row.split('|').at(-4).includes('"'+input+'"') &&
      new RegExp(key+'\\s*[:=]\\s*["\x27]'+result.replace('.','\\.')+'["\x27]').test(row.split('|').at(-3)));
    assert.equal(matches.length,1,name+' '+call);
    if (name==='ignore') {
      assert.ok(matches[0].split('|').at(-3).includes('/other/write'));
      assert.ok(cites(matches[0],'net/Alternative.ets',3));
    }
    if (name==='start') assert.match(matches[0],/随后进入一次.*onReady/);
  }
  if (index===3) {
    const idle=rows.filter(row=>row.includes('不进入回调') && row.includes('无组装结果'));
    assert.equal(idle.length,1);
    assert.ok([3,4,5].every(n=>cites(idle[0],'ui/Control.ets',n)));
    assert.doesNotMatch(idle[0],/UA5|EX7/);
    assert.match(response,/仅凭.*注册源码无法确定/);
    assert.deepEqual(archive.retest.cases[index].review_format_errors,['too_many_lines','invalid_json']);
    assert.ok(!archive.retest.cases[index].score.pass);
  }
  console.log(fixture.id,'3 verified rows');
}

// Reconstruct only the numbered lines that were actually delivered. Do
// not synthesize a successful model retry or change any historical score.
for (const [group,index,issue] of [
  ['candidate',0,/按题设代入/],['candidate',3,/入口总数/],['retest',1,/键名不同/],
  ['retest',0],['retest',2],['retest',3],
]) {
  const row=archive[group].cases[index];
  const literal = comparisonLiteral(row.input);
  assert.equal(literal,row.input.split('`')[1]);
  const discovery = new CallerDiscovery(literal,row.input);
  const refs = new Map(), registry = new ObservationRegistry();
  for (const entry of row.other_citations) {
    assert.equal(entry.source,'mcp:search_project_text');
    registry.entries.set(entry.id,entry);
  }
  for (const {id,platform,location,end,total} of row.reads) {
    const [path,line] = location.split(':');
    const start=Number(line);
    const content=fixtures[index].platform_files[platform][path].split('\n')
      .slice(start-1,end).map((value,i)=>(start+i)+': '+value).join('\n');
    discovery.next(platform,{path,content,start_line:start,end_line:end,total_lines:total,truncated:false},id);
    if (!refs.has(platform)) refs.set(platform,new Set());
    refs.get(platform).add(id);
    registry.entries.set(id,{id,kind:'source',source:'mcp:read_project_file',location,
      observation_context:{delivered_end_line:end}});
  }
  const platforms = new Set(Object.keys(fixtures[index].platform_files));
  const result = validateFinalAnswer(row.response,registry,{
    question:row.input,callerDiscovery:discovery,platformReferences:refs,
    evidencedPlatforms:new Set(refs.keys()),comparisonTargets:platforms,
    bindingHistory:{bound:platforms,attempted:platforms,roundBound:new Set()},
  });
  if (issue) assert.match(result.feedback,issue);
  else assert.ok(result.ok,result.feedback);
  console.log(group,row.case_id,result.feedback??'No local rejection');
}

// Replay the position sets, independently of the synthetic model results.
const snapshot=name=>JSON.parse(read('../../experiments/code_index/dense-callees-'+name+'-2026-12-16.json'));
const final=snapshot('final');
const identity=q=>q.positions.map(({expr,line,column})=>[expr,line,column]);
for (const [name,found,bytes] of [
  ['before',[24,24],44733],['local',[63,31],31260],['final',[72,39],35777],
]) {
  const run=snapshot(name);
  assert.equal(run.snapshot,final.snapshot);
  assert.deepEqual(run.queries.map(identity),final.queries.map(identity));
  assert.equal(run.queries.reduce((n,q)=>n+q.bytes,0),bytes);
  for (const [i,q] of run.queries.entries()) {
    assert.equal(q.incomplete,name==='before');
    assert.equal(q.expected,q.positions.length);
    assert.equal(new Set(q.positions.map(p=>p.line+':'+p.column)).size,q.expected);
    assert.equal(q.found,found[i]);
    assert.equal(q.found,q.positions.filter(p=>p.page!==null).length);
    assert.ok(q.pages.length<=4 && q.pages.every(n=>n>0 && n<=6));
    for (const p of q.positions) assert.ok(p.page===null || (Number.isInteger(p.page) && q.pages[p.page-1]));
    for (const [page,n] of q.pages.entries()) {
      const positions=q.positions.filter(p=>p.page===page+1).length;
      assert.ok(n<=positions && positions<=6*n);
    }
  }
}
const missing=snapshot('local').queries.flatMap(q=>q.positions.filter(p=>!p.page).map(p=>p.expr));
assert.equal(missing.filter(x=>x==='isEmptyString').length,5);
assert.equal(missing.filter(x=>x==='XESRouter.push').length,12);
const calls=final.queries.flatMap(q=>q.positions.filter(p=>p.expr==='XESRouter.push').map(p=>p.line));
assert.deepEqual(final.reverse.lines,[...calls,994,1005,1023]);
assert.equal(final.reverse.lines.length,15);
assert.deepEqual(final.reverse.missing,[]);
assert.ok(final.reverse.incomplete && final.reverse.reads===24 && final.reverse.chars===19915);
for (const name of ['bridge','namespace']) {
  const run=snapshot(name);
  assert.equal(run.snapshot,final.snapshot);
  const sites=run.queries.flatMap(q=>q.sites);
  assert.equal(sites.length,14);
  assert.ok(sites.every(s=>s.inbound && s.outbound && !s.missing.length));
  assert.deepEqual(sites.filter(s=>s.downIncomplete).map(s=>s.at),name==='bridge'?[500,1235]:[]);
  assert.deepEqual(['reads','chars'].map(k=>run.queries.reduce((n,q)=>n+q[k],0)),[38,18189]);
}
const budget=snapshot('budget');
assert.equal(budget.snapshot,final.snapshot);
assert.ok(budget.selectedDelivered && !budget.completeScan && !budget.passed);
assert.deepEqual(budget.queries.filter(q=>q.scan.limited).map(q=>q.symbol),['NetworkUtil.isAvailable']);
assert.ok(budget.queries.every(q=>!q.scan.parse_errors));
for(const key of ['adaptive','focused']){
  const sites=budget.queries.flatMap(q=>key==='focused'?q.focused:q.adaptive.sites);
  assert.equal(sites.length,15);
  assert.ok(sites.every(s=>s.complete && !s.missingGuards.length));
}
console.log('Verified 111 outbound sites and 15 preferred callers. Global coverage remains limited.');
