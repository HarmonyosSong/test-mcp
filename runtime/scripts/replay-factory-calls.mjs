// Verify the archived page coverage and cost without a workspace or model.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const read = path => readFileSync(new URL(path,import.meta.url),'utf8');
const raw = read('../src/evaluation/datasets/factory-calls.jsonl');
const archive = JSON.parse(read('../../experiments/runtime_audit/factory-calls-2026-12-15.json'));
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
  legacy:{pages:13,cited:13,covered:2,passed:1},
  candidate:{pages:22,cited:17,covered:1,passed:1},
  retest:{pages:18,cited:18,covered:3,passed:3},
});
console.log(records);
