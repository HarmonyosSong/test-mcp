// Score both the source pages and the actual line ranges printed in each answer.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { pairedSummary } from '../src/evaluation/paired.ts';
import { rebuildReads } from './rebuild-fixture-reads.mjs';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const runs=JSON.parse(read('../../experiments/runtime_audit/argument-model-2026-12-16.json'));
const raw=read('../src/evaluation/datasets/argument-dependencies.jsonl');
const cases=raw.trim().split('\n').map(line=>JSON.parse(line));

for(const [label,run] of Object.entries(runs)) {
  const {candidate:score}=pairedSummary(raw,runs.nearest,run);
  assert.equal(score.passed,{nearest:0,dependencies:1,continuous:2}[label]);
  assert.equal(score.trace_turns,2);
  const missed=[];
  let required=0,reads=0;
  for(const [i,row] of run.rows.entries()) {
    const item=cases[i];
    const {pages,refs}=rebuildReads(item,row,{allowFailed:label==='nearest'});
    assert.equal(row.steps.filter(s=>s.status==='failed').length,label==='nearest' && i===0?1:0);
    reads+=row.steps.filter(s=>s.tool==='read_project_file').length;
    assert.equal(row.steps.length,row.attempted);
    const citations=[...row.response.matchAll(/(ev-[a-f0-9]{16})（(\d+)(?:[–-](\d+))? 行）/g)];
    for(const {path,line,platform} of item.expected[0].required_platform_lines) {
      required++;
      const cited=citations.some(([,id,first,last])=>{
        const page=pages.get(id);
        if(!page || !refs.get(platform)?.has(id))return false;
        const start=Number(page.location.split(':').at(-1));
        return page.location===path+':'+start && start<=Number(first) &&
          Number(first)<=line && line<=Number(last??first) &&
          Number(last??first)<=page.observation_context.delivered_end_line;
      });
      if(!cited)missed.push([i,path,line]);
    }
    const harmony=row.response.split('\n').find(s=>s.startsWith('| 鸿蒙 |'));
    const android=row.response.split('\n').find(s=>s.startsWith('| Android |'));
    assert(android.includes(i?'dY1':'tP4'));
    if(label==='nearest' && i===1)assert(harmony.includes('DY1'));
    if(label!=='nearest' && i===1) {
      assert(harmony.includes('qN7') && harmony.includes('提前返回'));
      assert(!harmony.includes('dY1') && !harmony.includes('DY1'));
    }
    if(!i)assert(harmony.includes('VQ3-Z8-F'));
    if(label==='continuous') {
      const method=[...pages.values()].find(p=>p.location==='ui/Entry.ets:4');
      assert.equal(method?.observation_context.delivered_end_line,179);
      assert(row.response.includes(method.id));
    }
  }
  assert.deepEqual(missed,{
    nearest:[...[6,31,57,81].map(n=>[0,'ui/Entry.ets',n]),...[8,39,61].map(n=>[1,'ui/Entry.ets',n])],
    dependencies:[],continuous:[[0,'ui/Entry.kt',1]],
  }[label]);
  console.log(label,{passed:score.passed,toolCalls:score.tool_attempts,reads,
    tokens:[score.input_tokens,score.output_tokens],review:[score.review_input_tokens,score.review_output_tokens],
    exactLines:required-missed.length,required,missed});
}
