// Verify the archived page coverage and cost without a workspace or model.
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';
import { comparisonLiteral } from '../src/diagnosis/request-evidence.ts';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
const raw = read('../src/evaluation/datasets/star-routes.jsonl');
const archive = JSON.parse(read('../../experiments/runtime_audit/star-routes-2026-12-15.json'));
const fixtures = raw.trim().split('\n').map(JSON.parse);
const hash = createHash('sha256').update(raw).digest('hex');
assert.equal(hash,archive.manifest.dataset_sha256);
assert.equal(hash,archive.retest_manifest.dataset_sha256);
const records = {};
for (const group of ['legacy','candidate','retest']) {
  const {summary,cases} = archive[group];
  assert.deepEqual(cases.map(row=>row.case_id),fixtures.map(f=>f.id+':0'));
  let pages=0,cited=0,covered=0;
  for (const [i,row] of cases.entries()) {
    const fixture = fixtures[i];
    assert.equal(row.input,fixture.prompts[0]);
    const lines = new Set();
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
  records[group]={pages,cited,covered,passed:summary.passed};
}
assert.deepEqual(records,{
  legacy:{pages:30,cited:23,covered:3,passed:2},
  candidate:{pages:30,cited:30,covered:3,passed:2},
  retest:{pages:32,cited:28,covered:3,passed:1},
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
  const result = validateFinalAnswer(row.response,registry,{
    question:row.input,callerDiscovery:discovery,platformReferences:refs,
    evidencedPlatforms:new Set(refs.keys()),comparisonTargets:platforms,
    bindingHistory:{bound:platforms,attempted:platforms,roundBound:new Set()},
  });
  if (row.case_id==='star-collision:0') assert.match(result.feedback,/安卓.*读取\/搜索/);
  else if (row.case_id==='star-explicit:0') assert.match(result.feedback,/Pinner.make.*传入了 code/);
  else assert.ok(result.ok,result.feedback);
  console.log(row.case_id,result.feedback??'No local rejection');
}
