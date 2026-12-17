// Recompute page coverage separately from the final table's per-call citations.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {CallerDiscovery} from '../src/diagnosis/caller-discovery.ts';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const runs=JSON.parse(read('../../experiments/runtime_audit/upstream-pages-2026-12-16.json'));
const raw=read('../src/evaluation/datasets/upstream-pages.jsonl');
const fixtures=raw.trim().split('\n').map(JSON.parse);
const hash=createHash('sha256').update(raw).digest('hex');
assert.equal(runs.length,4);
for(const [round,run] of runs.entries()) {
  assert.equal(run.manifest.dataset_sha256,hash);
  assert.deepEqual(run.manifest.modes,{legacy:'builtin',candidate:'builtin'});
  for(const group of ['legacy','candidate']) {
    const expanded=group==='candidate';
    const {cases,summary}=run[group];
    assert.equal(cases.length,2);
    assert.equal(summary.passed,cases.filter(c=>c.score.pass).length);
    assert.equal(summary.passed,expanded?[0,1,1,2][round]:0);
    for(const key of ['input_tokens','output_tokens','tool_attempts','model_requests',
        'review_calls','review_input_tokens','review_output_tokens']) {
      const values=cases.map(c=>c[key==='tool_attempts'?'attempted':key]);
      if(values.every(Number.isFinite))assert.equal(summary[key],values[0]+values[1]);
    }
    for(const [i,c] of cases.entries()) {
      const fixture=fixtures[i];
      assert.equal(c.input,fixture.prompts[0]);
      assert.equal(c.case_id,fixture.id+':0');
      if(round===2 && i===0) {
        assert.equal(c.status,'failed');
        assert.match(c.error,/Discovery timed out/);
        assert(!c.reads.length && !c.traces.length && !c.score.pass);
        continue;
      }
      assert.equal(c.status,'completed');
      assert.equal(c.traces.length,expanded?3:2);
      c.traces.forEach((trace,k)=>assert.deepEqual(trace,{expand:expanded,cursor:k>0,status:'completed'}));
      const covered=new Set();
      for(const {id,platform,path,start,end,cited} of c.reads) {
        assert(start>=1 && end>=start && end<=fixture.platform_files[platform][path].trimEnd().split('\n').length);
        assert.equal(c.response.includes(id),cited);
        if(cited)for(let n=start;n<=end;n++)covered.add([platform,path,n].join(':'));
      }
      const missing=fixture.expected[0].required_platform_lines.filter(({platform,path,line})=>
        !covered.has([platform,path,line].join(':')));
      assert.deepEqual(missing,c.missing_platform_lines);
      assert.equal(missing.length===0,expanded);
    }
  }
}

const discovery=new CallerDiscovery('/badge/submit');
discovery.recordComponentTrace();
assert.match(discovery.conflict(runs[1].candidate.cases[1].response,new Map([['harmony',new Set()]])),/入口列表/);
let checked=0;
for(const [i,c] of runs.at(-1).candidate.cases.entries()) {
  const table=c.response.split('\n').filter(row=>row.startsWith('|'));
  const key=i?'badgeId':'parcelId';
  const cites=(row,path,n)=>[...row.matchAll(/(ev-[a-f0-9]{16})（(\d+)(?:–(\d+))? 行）/g)].some(([,id,a,b])=>
    c.reads.some(p=>p.cited && p.id===id && p.path===path && p.start<=+a && +a<=n && n<=+(b??a) && +(b??a)<=p.end));
  const files=fixtures[i].platform_files.harmony;
  for(const [path,src] of Object.entries(files)) {
    if(path.startsWith('net/')){assert(cites(c.response,path,3));continue;}
    assert(cites(c.response,path,1));
    const lines=src.split('\n');
    let entry;
    for(const [j,line] of lines.entries()) {
      const method=line.match(/^  (\w+)\(/);
      if(method)entry=method[1];
      const call=line.match(/this\.(\w+)\('([a-z0-9]+)'\)/);
      if(!call)continue;
      const parent=lines.findIndex(l=>l.startsWith('  '+call[1]+'('));
      assert(parent>=0 && lines[parent+1].includes('Remote.submit(v)'));
      const found=table.filter(row=>row.includes(entry) && row.includes(call[0]) &&
        row.split('|').at(-3).includes(key) && row.split('|').at(-3).includes(call[2].toUpperCase()) &&
        cites(row,path,j+1) && cites(row,path,parent+1) && cites(row,path,parent+2) &&
        (!i || (cites(row,path,j) && row.includes("bus.on('done'"))));
      assert.equal(found.length,1,entry);
      checked++;
    }
  }
  assert.equal(table.filter(r=>r.includes('track') && r.includes('post("aL9")') &&
    r.split('|').at(-3).includes(key) && r.split('|').at(-3).includes('aL9') &&
    cites(r,'ui/Track.kt',3) && cites(r,'net/Post.kt',2)).length,1);
  checked++;
}
assert.equal(checked,16);
console.log('Verified four paired runs and',checked,'final calls, values and source references.');
