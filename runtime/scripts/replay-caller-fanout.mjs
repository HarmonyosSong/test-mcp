// Verify the archived page coverage and cost without a workspace or model.
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';
import { comparisonLiteral } from '../src/diagnosis/request-evidence.ts';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
const raw = read('../src/evaluation/datasets/caller-fanout.jsonl');
const archive = JSON.parse(read('../../experiments/runtime_audit/caller-fanout-2026-12-15.json'));
const fixtures = raw.trim().split('\n').map(JSON.parse);
const hash = createHash('sha256').update(raw).digest('hex');
assert.equal(hash,archive.manifest.dataset_sha256);
assert.equal(hash,archive.retest_manifest.dataset_sha256);
const records = {};
for (const group of ['legacy','candidate','retest']) {
  const {summary,cases} = archive[group];
  assert.deepEqual(cases.map(row=>row.case_id),fixtures.map(f=>f.id+':0'));
  let pages=0,cited=0,covered=0,entries=0;
  for (const [i,row] of cases.entries()) {
    const fixture = fixtures[i];
    assert.equal(row.input,fixture.prompts[0]);
    assert.equal(row.trace_calls,row.continuations+1);
    assert.equal(row.continuations,group==='legacy'?0:[1,2,1][i]);
    const lines = new Set();
    // Check each actual answer row separately. A name mentioned only in
    // prose must not count as reporting its argument and derived value.
    const table = row.response.split('\n').filter(line=>line.startsWith('|'));
    for (const [path,body] of Object.entries(fixture.platform_files.harmony)) {
      const name=path.match(/^ui\/(entry\d+)\.ets$/)?.[1];
      if (!name) continue;
      const matches=table.filter(line=>line.includes(name));
      if (!matches.length) continue;
      assert.equal(matches.length,1);
      const call=body.match(/return (.+)/)[1];
      const token=call.endsWith('(code)')?'r7a':'mQ2';
      const value=[token.toUpperCase(),'r.'+token,token+'-x'][i];
      assert.ok(matches[0].includes(call) && matches[0].includes(value),name+' '+matches[0]);
      assert.ok(row.reads.some(p=>p.platform==='harmony' && p.location===path+':1' &&
        p.end>=3 && matches[0].includes(p.id)));
      entries++;
    }
    assert.ok(table.some(line=>line.includes('click') && line.includes('assemble(sku)') &&
      line.includes('mQ2') && row.reads.some(p=>p.location==='ui/Action.kt:1' && line.includes(p.id))));
    for (const page of row.reads) {
      const [path,line] = page.location.split(':');
      const start = Number(line);
      const source = fixture.platform_files[page.platform][path].trimEnd().split('\n');
      assert.ok(Number.isSafeInteger(start) && start>=1 && start<=page.end && page.end<=source.length);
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
  records[group]={pages,cited,covered,entries,passed:summary.passed};
}
assert.deepEqual(records,{
  legacy:{pages:33,cited:33,covered:0,entries:18,passed:0},
  candidate:{pages:45,cited:45,covered:3,entries:29,passed:2},
  retest:{pages:45,cited:45,covered:3,entries:30,passed:1},
});
console.log(records);

// Reconstruct only the numbered lines that were actually delivered. Do
// not synthesize a successful model retry or change any historical score.
for (const [index,row] of archive.retest.cases.entries()) {
  const literal = comparisonLiteral(row.input);
  assert.equal(literal,row.input.split('`')[1]);
  const discovery = new CallerDiscovery(literal,row.input);
  const refs = new Map(), registry = new ObservationRegistry();
  for (const {id,platform,location,end} of row.reads) {
    const [path,line] = location.split(':');
    const start=Number(line);
    const content=fixtures[index].platform_files[platform][path].split('\n')
      .slice(start-1,end).map((value,i)=>(start+i)+': '+value).join('\n');
    discovery.next(platform,{path,content,start_line:start,end_line:end,truncated:false},id);
    if (!refs.has(platform)) refs.set(platform,new Set());
    refs.get(platform).add(id);
    registry.entries.set(id,{id,kind:'source',source:'mcp:read_project_file',location,
      observation_context:{delivered_end_line:end}});
  }
  const platforms = new Set(Object.keys(fixtures[index].platform_files));
  // For this fixture the declaration was read before the trace. Its
  // factory span and the other 16 windows are covered by these 17 reads.
  if (index===1) {
    const windows=row.reads.filter(r=>r.platform==='harmony').map(({location,end})=>{
      const [relative_path,line]=location.split(':');
      return {relative_path,start_line:Number(line),hitLine:relative_path==='net/Packet.ets'?2:end};
    });
    assert.equal(windows.length,17);
    discovery.recordCallerWindows(windows);
  }
  const result = validateFinalAnswer(row.response,registry,{
    question:row.input,callerDiscovery:discovery,platformReferences:refs,
    evidencedPlatforms:new Set(refs.keys()),comparisonTargets:platforms,
    bindingHistory:{bound:platforms,attempted:platforms,roundBound:new Set()},
  });
  if (index===1) assert.match(result.feedback,/均有对应读取/);
  else if (index===2) assert.match(result.feedback,/传入 code 的有 5 个入口/);
  else assert.ok(result.ok,result.feedback);
  console.log(row.case_id,result.feedback??'No local rejection');
}
