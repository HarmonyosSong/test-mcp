// Rebuild the numbered slices from a synthetic fixture and match their content
// IDs to the actual observations before checking the answer's printed ranges.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pairedSummary } from '../src/evaluation/paired.ts';
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';
import { rebuildReads } from './rebuild-fixture-reads.mjs';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const runs=JSON.parse(read('../../experiments/runtime_audit/spread-model-2026-12-16.json'));
const raw=read('../src/evaluation/datasets/spread-callers.jsonl');
const item=JSON.parse(raw);
const required=item.expected[0].required_platform_lines;
for(const [label,run] of Object.entries(runs)) {
  const {candidate}=pairedSummary(raw,runs.single,run);
  const row=run.rows[0];
  const discovery=new CallerDiscovery('/passes/claim',row.input);
  discovery.recordComponentTrace();
  const {pages,refs}=rebuildReads(item,row,{discovery});
  const table=row.response.split('\n').filter(line=>/^\| (鸿蒙|Android) /.test(line));
  const missed=required.filter(({platform,path,line})=>{
    const area=path.match(/area\d+/)?.[0];
    const context=area?table.filter(s=>s.includes(area)).join('\n'):row.response;
    for(const [,id,first,last] of context.matchAll(/(ev-[a-f0-9]{16})（(\d+)(?:[–-](\d+))? 行）/g)) {
      const page=pages.get(id);
      const start=Number(page?.location.split(':').at(-1));
      if(refs.get(platform)?.has(id) && page?.location===path+':'+start &&
          start<=Number(first) && Number(first)<=line && line<=Number(last??first) &&
          Number(last??first)<=page.observation_context.delivered_end_line)return false;
    }
    return true;
  });
  console.log(label,{passed:candidate.passed,toolCalls:candidate.tool_attempts,
    exactLines:required.length-missed.length,required:required.length});
  if(label==='single') {
    assert.equal(candidate.passed,0);
    assert.deepEqual(row.missing_terms,['submitOrder','qD9','QD9']);
    continue;
  }
  assert.equal(candidate.passed,1);
  assert.equal(table.length,13);
  for(const [path,body] of Object.entries(item.platform_files.harmony)) {
    if(!path.startsWith('ui/'))continue;
    const [,name,arg]=body.match(/(\w+)\(\) \{\s*return (?:Claim\.submit|this\.forward)\('([a-zA-Z0-9]+)'\)/);
    const answers=table.filter(s=>s.includes(path.split('/')[1]));
    assert.equal(answers.length,1);
    assert(answers[0].includes(name) && answers[0].includes(arg) && answers[0].includes(arg.toUpperCase()));
  }
  assert(table.some(s=>s.includes('Android') && s.includes('browse') && s.includes('post("nX3")') && !s.includes('NX3')));
  const conflict=discovery.conflict(row.response,refs,true,id=>pages.get(id));
  if(label==='grouped') {
    assert.deepEqual(missed,[{platform:'harmony',path:'ui/area12/Page.ets',line:84}]);
    assert.match(conflict,/84–85/);
  } else {
    assert.deepEqual(missed,[]);
    assert.equal(conflict,undefined);
  }
}
