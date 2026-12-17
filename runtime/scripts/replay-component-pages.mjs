// Replay the original answers against delivered fixture pages. The archive
// retains the evaluator's results, including false negatives in its review.
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {CallerDiscovery} from '../src/diagnosis/caller-discovery.ts';
import {comparisonLiteral} from '../src/diagnosis/request-evidence.ts';
const read=name=>readFileSync(new URL(name,import.meta.url),'utf8');
const archive=JSON.parse(read('../../experiments/runtime_audit/component-pages-2026-12-16.json'));
const raw=read('../src/evaluation/datasets/component-pages.jsonl');
const hash=createHash('sha256').update(raw).digest('hex');
const fixtures=raw.trim().split('\n').map(JSON.parse);
for(const m of [archive.manifest,archive.retest_manifest])assert.equal(m.dataset_sha256,hash);
let verified=0;
for(const group of ['legacy','candidate','retest']) {
  const {summary,cases,dataset_sha256}=archive[group];
  assert.equal(dataset_sha256,hash);
  assert.equal(cases.length,fixtures.length);
  assert.equal(cases.filter(c=>c.score.pass).length,summary.passed);
  assert.equal(summary.passed,group==='legacy'?0:2);
  for(const k of ['input_tokens','output_tokens','model_requests','tool_attempts',
      'review_calls','review_input_tokens','review_output_tokens']) {
    assert.equal(summary[k],cases.reduce((n,c)=>n+c[k==='tool_attempts'?'attempted':k],0));
  }
  for(const [i,c] of cases.entries()) {
    const fixture=fixtures[i],files=fixture.platform_files;
    assert.equal(c.input,fixture.prompts[0]);
    assert.equal(c.case_id,fixture.id+':0');
    assert.equal(c.trace_calls,group==='legacy'?0:2);
    assert.equal(c.continuations,group==='legacy'?0:1);
    const discovery=new CallerDiscovery(comparisonLiteral(c.input),c.input);
    const refs=new Map(),registry=new Map(),covered=new Set();
    for(const page of c.reads) {
      const {id,platform,location,end,total,cited}=page;
      const [path,first]=location.split(':'),start=Number(first);
      const source=files[platform][path].trimEnd().split('\n');
      assert(total===source.length && start>0 && end>=start && end<=total);
      assert.equal(c.response.includes(id),cited);
      if(cited)for(let n=start;n<=end;n++)covered.add([platform,path,n].join(':'));
      const content=source.slice(start-1,end).map((line,j)=>(start+j)+': '+line).join('\n');
      discovery.next(platform,{path,start_line:start,end_line:end,total_lines:total,content,truncated:false},id);
      if(!refs.has(platform))refs.set(platform,new Set());
      refs.get(platform).add(id);
      registry.set(id,{id,kind:'source',source:'mcp:read_project_file',location,
        observation_context:{delivered_end_line:end}});
    }
    const missing=fixture.expected[0].required_platform_lines.filter(({platform,path,line})=>
      !covered.has([platform,path,line].join(':')));
    assert.deepEqual(missing,c.missing_platform_lines);
    assert.equal(missing.length>0,c.score.failed.includes('platform_line_coverage_pass'));
    if(group==='legacy')continue;
    const conflict=answer=>discovery.conflict(answer,refs,true,id=>registry.get(id));
    if(group==='candidate') {
      if(!i)assert.match(conflict(c.response),/字符串形参/);
      else {
        assert.match(conflict(c.response),/方法声明在第 4 行/);
        // Isolate the second error without changing the scored answer.
        assert.match(conflict(c.response.split('\n').filter(s=>!s.includes('组件内声明')).join('\n')),/package ui.*package net/);
      }
      continue;
    }
    assert.equal(conflict(c.response),undefined);
    const cites=(row,path,n)=>[...row.matchAll(/(ev-[a-f0-9]{16})（(\d+)(?:–(\d+))? 行）/g)]
      .some(([,id,a,b])=>{
        const page=c.reads.find(p=>p.cited && p.id===id);
        if(!page)return false;
        const [file,first]=page.location.split(':');
        return file===path && +first<=+a && +a<=n && n<=+(b??a) && +(b??a)<=page.end;
      });
    const table=c.response.split('\n').filter(row=>row.startsWith('|'));
    const field=i?'shelfId':'lockerId';
    let count=0;
    for(const [path,body] of Object.entries(files.harmony)) {
      if(!path.startsWith('ui/'))continue;
      for(const n of [1,4,5])assert(cites(c.response,path,n));
      const lines=body.split('\n');
      let name,decl;
      for(const [idx,line] of lines.entries()) {
        const method=line.match(/^  (\w+)\(\) \{/);
        if(method){name=method[1];decl=idx+1;}
        const hit=line.match(/this\.writeValue\('([a-zA-Z0-9]+)'\)/);
        if(!hit)continue;
        const rows=table.filter(r=>r.includes(name) && r.includes(hit[0]) && cites(r,path,decl) &&
          cites(r,path,idx+1) && r.split('|').at(-3).includes(field) &&
          r.split('|').at(-3).includes('"'+hit[1].toUpperCase()+'"'));
        assert.equal(rows.length,1,name);
        if(name==='start'){
          assert(cites(rows[0],path,57) && cites(rows[0],path,58));
          assert.match(rows[0],/未进入回调.*未执行/);
          assert.match(c.response,/无法.*同步还是异步/);
        }
        count++;
      }
    }
    assert.equal(count,6);
    assert.equal(table.filter(r=>r.includes('detail') && r.includes('assemble("bK7")') &&
      r.split('|').at(-3).includes(field) && r.split('|').at(-3).includes('"bK7"') &&
      cites(r,'ui/Detail.kt',3)).length,1);
    assert(cites(c.response,'net/Form.kt',2) && cites(c.response,'net/Ledger.ets',3));
    verified+=count+1;
  }
  console.log(group,summary.passed,summary.input_tokens,summary.tool_attempts);
}
assert.equal(verified,14);
console.log(verified,'rows with source ranges, arguments and result values');
