// Rebuild observed pages before counting either delivery or printed citations.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';
import { pairedSummary } from '../src/evaluation/paired.ts';
import { rebuildReads } from './rebuild-fixture-reads.mjs';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
function printedRanges(text) {
  const ranges=[];
  for (const [,id,path,first,last] of text.matchAll(/(ev-[a-f0-9]{16})\s*（(?:\x60([^\x60]+)\x60\s*)?(?:第\s*)?(\d+)(?:[–-](\d+))?\s*行(?=[），：])/g)) {
    ranges.push({id,path,first:Number(first),last:Number(last??first)});
  }
  // Accept a path and line list immediately before a bracketed reference.
  for (const [,path,list,id] of text.matchAll(/([\w/]+\.(?:ets|kt)):(\d+(?:[-–]\d+)?(?:、:\d+)*)（\[\[(ev-[a-f0-9]{16})\]\]）/g)) {
    for (const part of list.split('、:')) {
      const [first,last=first]=part.split(/[-–]/).map(Number);
      ranges.push({id,path,first,last});
    }
  }
  return ranges;
}

async function replay(label,run,raw,baseline,holdout) {
  const cases=raw.trim().split('\n').map(JSON.parse);
  const {candidate:score}=pairedSummary(raw,baseline,run);
  if (!holdout) assert.equal(score.trace_turns,cases.length);
  let required=0,reads=0,delivered=0;
  const missed=[];
  for (const [i,row] of run.rows.entries()) {
    const item=cases[i];
    const discovery=new CallerDiscovery(row.input.match(/\x60(\/[\w/]+)\x60/)[1],row.input);
    const {pages,refs}=rebuildReads(item,row,{discovery});
    const searchPages=new Map((row.search_evidence??[]).map(page=>[page.id,page]));
    const getObservedPage=id=>pages.get(id)??searchPages.get(id);
    const note=await discovery.componentNote(refs,id=>pages.get(id));
    if (holdout) {
      if (i===1) assert.equal(note,undefined); // A conditional write needs manual review.
      else if(label.startsWith('builtin-')) assert(note?.includes('pt9-aa'));
    } else if (label==='before') assert.equal(note,undefined);
    else {
      assert(note?.includes(['VP8-M','KB7-Q','提前返回'][i]),note??row.case_id);
      if (i===2) assert(!note.includes('SKIP-PH6'));
    }
    const ranges=printedRanges(row.response);
    reads+=row.steps.filter(s=>s.tool==='read_project_file').length;
    assert.equal(row.steps.length,row.attempted);
    if (holdout && label==='builtin-routed' && !i) {
      assert.match(discovery.conflict(row.response,refs,true,getObservedPage),/搜索命中/);
    }
    if(label==='citations' && !i) {
      const check=text=>discovery.conflict(text,refs,true,id=>pages.get(id));
      assert.match(check(row.response),/声明在第 4 行/);
      assert.equal(check(row.response.replace('（2 行）','（4 行）')),undefined);
    }
    for(const {path,line,platform} of item.expected[0].required_platform_lines) {
      required++;
      const contains=(id,first,last)=>{
        const page=pages.get(id);
        if (!page || !refs.get(platform)?.has(id)) return false;
        const start=Number(page.location.split(':').at(-1));
        return page.location===path+':'+start && start<=first && first<=line && line<=last &&
          last<=page.observation_context.delivered_end_line;
      };
      if([...pages.keys()].some(id=>contains(id,line,line)))delivered++;
      if(!ranges.some(r=>(!r.path || r.path===path) && contains(r.id,r.first,r.last)))missed.push([i,path,line]);
    }
  }
  if (!holdout) assert.deepEqual([score.passed,delivered,required-missed.length,required],{
    before:[0,41,23,49],after:[2,49,36,49],citations:[2,49,40,49],
    checked:[1,49,37,49],substitution:[3,49,41,49],
  }[label]);
  else assert.deepEqual([score.passed,delivered,required-missed.length,required],{
    fast:[0,39,0,39],builtin:[0,39,0,39],
    'fast-routed':[0,24,18,39],'builtin-routed':[1,39,29,39],
    'fast-final':[0,39,28,39],'builtin-final':[1,39,10,39],
  }[label]);
  console.log(label,{passed:score.passed,traced:score.trace_turns,toolCalls:score.tool_attempts,reads,
    tokens:[score.input_tokens,score.output_tokens],review:[score.review_input_tokens,score.review_output_tokens],
    delivered,printed:required-missed.length,required,missed});
}

for(const holdout of [false,true]) {
  const runs=JSON.parse(read('../../experiments/runtime_audit/expression-'+(holdout?'holdout':'model')+'-2026-12-16.json'));
  const raw=read('../src/evaluation/datasets/expression-'+(holdout?'holdout':'callers')+'.jsonl');
  for(const [label,run] of Object.entries(runs)) await replay(label,run,raw,runs.before??runs.fast,holdout);
}
