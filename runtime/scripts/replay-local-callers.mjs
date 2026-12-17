// Verify the archived page coverage and cost without a workspace or model.
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';
import { comparisonLiteral } from '../src/diagnosis/request-evidence.ts';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
const archive = JSON.parse(read('../../experiments/runtime_audit/local-callers-2026-12-15.json'));
const dataset = suites=>suites.map(s=>read('../src/evaluation/datasets/'+s+'.jsonl').trim()).join('\n')+'\n';
const hash = raw=>createHash('sha256').update(raw).digest('hex');
const raw = dataset(archive.manifest.suites);
const fixtures = raw.trim().split('\n').map(JSON.parse);
for (const manifest of [archive.manifest,archive.retest_manifest]) assert.equal(hash(raw),manifest.dataset_sha256);
const records = {};
for (const group of ['legacy','candidate','retest','check']) {
  const {summary,cases,dataset_sha256} = archive[group];
  const check = group==='check';
  const inputs = check ? fixtures.slice(4) : fixtures;
  assert.equal(hash(check ? dataset(['caller-fanout']) : raw),dataset_sha256);
  assert.deepEqual(cases.map(row=>row.case_id),inputs.map(f=>f.id+':0'));
  let pages=0,cited=0,covered=0;
  for (const [i,row] of cases.entries()) {
    const fixture = inputs[i];
    assert.equal(row.input,fixture.prompts[0]);
    assert.equal(row.trace_calls,group==='legacy'?0:row.continuations+1);
    assert.equal(row.continuations,group==='legacy'?0:fixture.id==='fanout-factory'?2:1);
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
    if (!check) assert.equal(missing.length>0,row.score.failed.includes('platform_line_coverage_pass'));
    if (!missing.length) covered++;
  }
  if (check) {
    assert.equal(covered,3);
    assert.deepEqual(cases.map(r=>r.evidence_review.result),['insufficient','insufficient','contradicted']);
    assert.equal(cases.reduce((sum,r)=>sum+r.validation_retries,0),1);
    continue;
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
  legacy:{pages:68,cited:58,covered:4,passed:0},
  candidate:{pages:78,cited:76,covered:6,passed:1},
  retest:{pages:78,cited:76,covered:7,passed:5},
});
console.log(records);

// Check the four new fixtures at the call site, independently of the
// evaluator's keyword checks. A value elsewhere in the answer is insufficient.
const transforms = [v=>v.toLowerCase(),v=>v+'.v',v=>v.toUpperCase(),v=>'T-'+v];
for (const [index,transform] of transforms.entries()) {
  const {response,reads} = archive.retest.cases[index];
  const rows = response.split('\n').filter(line=>line.startsWith('|'));
  let calls=0, correct=0;
  for (const [path,source] of Object.entries(fixtures[index].platform_files.harmony)) {
    let entry;
    for (const [offset,line] of source.split('\n').entries()) {
      if (/class Other\b/.test(line)) break;
      const name = line.match(/\b(from[A-Z]\w*)\(/)?.[1];
      if (name) entry=name;
      const call = line.match(/\b(?:this\.push|push|dispatch)\((code|sku|this\.sku)\)/);
      if (!call) continue;
      assert.ok(entry);
      const matches = rows.filter(row=>row.includes(entry) && row.includes(call[0]));
      assert.equal(matches.length,1,entry);
      const row=matches[0];
      assert.ok(reads.some(page=>page.platform==='harmony' && page.location.split(':')[0]===path &&
        Number(page.location.split(':')[1])<=offset+1 && offset+1<=page.end && row.includes(page.id)));
      const input=call[1]==='code'?'aX3':'bY6';
      if (row.includes(transform(input))) correct++;
      else assert.ok(index===0 && row.includes(input));
      if (entry==='fromList') assert.match(row,/ForEach.*133/);
      calls++;
    }
  }
  assert.equal(calls,[8,9,7,7][index]);
  assert.equal(correct,index===0?0:calls);
  console.log(fixtures[index].id,{calls,correct});
}

// Reconstruct only the numbered lines that were actually delivered. Do
// not synthesize a successful model retry or change any historical score.
for (const [index,row] of archive.retest.cases.entries()) {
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
  if (index===0) {
    assert.match(discovery.conversionNote(),/"result":"ax3"/);
    assert.match(result.feedback,/bY6.*by6/);
  } else if (index===4) assert.match(result.feedback,/mQ2.*原样.*MQ2/);
  else if (index===5) assert.match(result.feedback,/assemble.*第 3 行/);
  else assert.ok(result.ok,result.feedback);
  console.log(row.case_id,result.feedback??'No local rejection');
}
