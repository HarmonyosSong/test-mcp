// Offline replay of synthetic callback questions, including failed answers.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pairedSummary} from '../src/evaluation/paired.ts';
import {CallerDiscovery} from '../src/diagnosis/caller-discovery.ts';

const read=path=>readFileSync(new URL(path,import.meta.url),'utf8');
const runs=JSON.parse(read('../../experiments/runtime_audit/component-callback-model-2026-12-16.json'));
const raw=read('../src/evaluation/datasets/component-callbacks.jsonl');
const fixtures=raw.trim().split('\n').map(JSON.parse);
for(const [left,right] of [['fast','builtin'],['fast-2','builtin-2'],['builtin-2','builtin-3']]) {
  const summary=pairedSummary(raw,runs[left],runs[right]);
  console.log(left,right,summary.legacy.passed,summary.candidate.passed,summary.candidate.input_tokens);
}
for(const [label,run] of Object.entries(runs)) {
  for(const [index,row] of run.rows.entries()) {
    const fixture=fixtures[index];
    const pages=new Map(),refs=new Map();
    const d=new CallerDiscovery(index?'/shelf/write':'/stamp/write',row.input);
    for(const step of row.steps) {
      if(step.tool!=='read_project_file' || step.status!=='completed')continue;
      const {id,platform,path,start,end}=step;
      const source=fixture.platform_files[platform][path].trimEnd().split('\n');
      assert(start>0 && end>=start && end<=source.length);
      const content=source.slice(start-1,end).map((line,k)=>(start+k)+': '+line).join('\n');
      d.next(platform,{path,content,start_line:start,end_line:end,total_lines:source.length,truncated:false},id);
      pages.set(id,{...step,source:'mcp:read_project_file',location:path+':'+start,
        observation_context:{delivered_end_line:end}});
      if(!refs.has(platform))refs.set(platform,new Set());
      refs.get(platform).add(id);
    }
    const covered=({platform,path,line})=>[...pages.values()].some(page=>
      page.platform===platform && page.path===path && page.start<=line && line<=page.end &&
      row.response.includes(page.id));
    assert.equal(fixture.expected[0].required_platform_lines.every(covered),row.platform_line_coverage_pass);
    if(label==='builtin-2' && index===0) {
      assert.match(d.conflict(row.response,refs,true,id=>pages.get(id)),/import net.post 位于第 2 行/);
    }
    if(label!=='builtin-3')continue;
    assert(row.steps.some(s=>s.tool==='trace_code_path' && s.status==='completed'));
    const checks=index ? [['dJ3','DJ3',106],['vX5','VX5',108]] :
      [['qB7','QB7',105],['aC4','AC4',106],['kT6','KT6',110]];
    for(const [input,value,line] of [...checks,['eH8','eH8',3]]) {
      const platform=input==='eH8'?'android':'harmony';
      const table=row.response.split('\n').filter(s=>s.startsWith('|') && s.includes(input) && s.includes(value));
      assert.equal(table.length,1);
      assert([...table[0].matchAll(/(ev-[a-f0-9]{16})（(\d+)(?:[–-](\d+))? 行）/g)].some(([,id,a,b])=>{
        const p=pages.get(id);
        return p?.platform===platform && p.path.startsWith('ui/') &&
          p.start<=Number(a) && Number(a)<=line && line<=Number(b??a) && Number(b??a)<=p.end;
      }));
    }
  }
}
