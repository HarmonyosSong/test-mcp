// Recompute archived costs and page coverage without a model or workspace.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
const archive = JSON.parse(read('../../experiments/runtime_audit/namespace-callers-2026-12-15.json'));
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
    assert.equal(row.trace_calls,group==='legacy'?0:row.continuations+1);
    assert.equal(row.continuations,group!=='legacy' && fixture.id==='namespace-locker'?1:0);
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
  legacy:{pages:27,cited:22,covered:3,passed:1},
  candidate:{pages:27,cited:27,covered:4,passed:3},
  retest:{pages:27,cited:27,covered:4,passed:3},
});
console.log(records);

// Only score a value with its own entry, exact call expression, argument,
// result and cited source page in the same row. This does not grade prose.
const expected=[
  [['scan','ui/Scan.ets',3,'ra9'],['replay','ui/Queue.ets',3,'qt2']],
  [['bind','ui/Actions.ets',6,'QT2'],['manual','ui/Actions.ets',11,'RA9']],
  [['board','ui/View.ets',3,'p.qT2']],
  Object.keys(fixtures[3].platform_files.harmony).filter(path=>path.startsWith('ui/')).map(path=>{
    const entry=path.slice(3,-4);
    return [entry,path,3,['archive','pin','sync'].includes(entry)?'Ra9.ok':'qT2.ok'];
  }),
];
function checkRows(group,index) {
  const {response,reads}=archive[group].cases[index];
  const rows=response.split('\n').filter(line=>line.startsWith('|'));
  const entries=[...expected[index],['accept','ui/Action.kt',3,index<2?'qT2':'Ra9']];
  let verified=0;
  for(const [name,path,line,result] of entries) {
    const platform=path.endsWith('.kt')?'android':'harmony';
    const source=fixtures[index].platform_files[platform][path].split('\n')[line-1];
    const call=source.match(/[\w.]+\((primary|reserve)\)/);
    assert.ok(call);
    const input=call[1]==='primary'?'Ra9':'qT2';
    const cited=(row,file,n)=>reads.some(p=>p.platform===platform && p.location.split(':')[0]===file &&
      Number(p.location.split(':')[1])<=n && n<=p.end && p.cited && row.includes(p.id));
    const matched=rows.filter(row=>new RegExp('\\b'+name+'\\b').test(row) &&
      row.includes(call[0]) && cited(row,path,line));
    if (matched.length!==1) continue;
    const row=matched[0];
    if (!row.includes(input) || !(row.includes('"'+result+'"') || row.includes("'"+result+"'"))) continue;
    // With identity transforms the input alone could otherwise count as a result.
    if (name==='accept') {
      const key=['stamp','tripId','routeKey','storageId'][index];
      const column=row.split('|').find(cell=>cell.includes(key) && cell.includes(result));
      if (!column || !column.slice(column.indexOf(key)+key.length).includes(result)) continue;
    }
    if (name==='board' && !(row.includes('Box.build(input.trim())') && cited(row,'mid/Flow.ets',4))) continue;
    if (name==='bind' && ![4,5].every(n=>cited(row,path,n))) continue;
    verified++;
  }
  return verified;
}
const counts=group=>fixtures.map((_,i)=>checkRows(group,i));
const final=counts('retest');
assert.deepEqual(final,[3,3,2,8]);
assert.deepEqual(counts('candidate'),[2,3,0,0]);
assert.equal(archive.candidate.cases[3].review_format_errors.at(-1),'too_many_lines');
assert.deepEqual(archive.retest.cases[1].review_format_errors,['too_many_lines','too_many_lines']);
assert.match(archive.retest.cases[1].response,/两端.*bind 回调/);
assert.match(archive.retest.cases[2].response,/return create\(primary\)/);
assert.doesNotMatch(fixtures[2].platform_files.android['ui/Action.kt'],/return/);
assert.equal(archive.retest.cases[3].validation_retries,1);
console.log('Rows with call, values and cited page', {first:counts('candidate'),retest:final});

const snapshot=key=>JSON.parse(read('../../experiments/code_index/namespace-callers-'+key+'-2026-12-15.json'));
const budget=snapshot('budget');
assert.ok(budget.selectedDelivered && !budget.completeScan && !budget.passed);
for(const [key,totals] of Object.entries({before:[7,7,7,16,7674],first:[14,10,12,20,9798],final:[14,14,14,38,18189]})){
  const run=snapshot(key);
  assert.equal(run.snapshot,budget.snapshot);
  const sites=run.queries.flatMap(q=>q.sites);
  assert.equal(sites.length,14);
  const summary=[sites.filter(s=>s.inbound).length,sites.filter(s=>s.inbound && !s.missing.length).length,
    sites.filter(s=>s.outbound).length,...['reads','chars'].map(k=>run.queries.reduce((n,q)=>n+q[k],0))];
  assert.deepEqual(summary,totals);
  for(const q of run.queries) assert.ok(q.pages.length<=4 && q.pages.every(n=>n<=6) &&
    q.reads<=24 && q.chars<=24000);
  if(key==='final'){
    assert.deepEqual(run.queries.map(q=>q.pages),[[6,4],[3],[1]]);
    assert.deepEqual(sites.filter(s=>s.downIncomplete).map(s=>s.at),[70,563]);
    assert.deepEqual(sites.filter(s=>s.downPages>1).map(s=>[s.at,s.downPages]),[[500,2],[1235,3]]);
  }
}
