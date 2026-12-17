// Reconstruct only the observed ranges of the archived synthetic files.
// This checks the calculator independently of the model and discovery gates.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hasUnresolvedCallSiteReference } from '../src/diagnosis/call-site-references.ts';
import { stringFlowTable } from '../src/diagnosis/string-flow.ts';

const read = path=>readFileSync(new URL(path,import.meta.url),'utf8');
const expected = {
  'string-flow-prefix': {MapPage:['code','fx9-r'],RoutePage:['code','r-fx9'],VenuePage:['query','aq-x'],Android:['code','FX9']},
  'string-flow-two-hop': {ScanPage:['query','K-GD5-P'],Android:['code','d6']},
  'string-flow-two-inputs': {鸿蒙:['query,code','LZ-U3'],Android:['code,query','u3-lz']},
  'caller-budget-collection': {ArchivePage:['primary','A7'],BooksPage:['spare','B2'],DetailPage:['primary','A7-V'],
    PinnedPage:['spare','B2-N'],RecentPage:['spare','P-B2'],Android:['spare','b2']},
  'caller-budget-binding': {ClipList:['primary','A7'],StreamCard:['spare','B2'],TrendPage:['primary','A7-V'],
    WatchPage:['spare','B2-N'],Android:['spare','b2']},
};
expected['caller-budget-focus']=expected['caller-budget-collection'];
const missing=[],unresolved=[];
let checked=0,guarded=0,rendered=0,rows=0;
for (const name of ['string-flow','caller-budget']) {
  const archive=JSON.parse(read('../../experiments/runtime_audit/'+name+'-2026-12-15.json'));
  const raw=read('../src/evaluation/datasets/'+name+'.jsonl');
  assert.equal(createHash('sha256').update(raw).digest('hex'),archive.manifest.dataset_sha256);
  const fixtures=raw.trim().split('\n').map(JSON.parse);
  for (const group of ['legacy','candidate','retest']) {
    for (const row of archive[group].cases) {
      checked++;
      const fixture=fixtures.find(f=>f.id+':0'===row.case_id);
      const question=fixture.prompts[0];
      const url=question.match(/\x60(\/[^\x60]+)\x60/)[1];
      const files=new Map();
      for (const {id,platform,location,end} of row.reads) {
        const [path,start]=location.split(':');
        const lines=fixture.platform_files[platform][path].trimEnd().split('\n');
        assert.equal(start,'1');
        assert.equal(end,lines.length);
        const key=platform+'/'+path;
        if (!files.has(key)) files.set(key,{id,platform,path,end,code:lines.slice(0,end).join('\n')});
      }
      const table=stringFlowTable(question,url,[...files.values()]);
      if (hasUnresolvedCallSiteReference(row.response)) unresolved.push(group+'/'+fixture.id);
      if (fixture.id==='string-flow-guard') {
        assert.equal(table,undefined);
        guarded++;
        continue;
      }
      assert.ok(table,row.case_id);
      rendered++;
      const observed=[...new Set(table.match(/ev-[a-f0-9]{16}/g))].sort();
      assert.deepEqual(observed,[...files.values()].map(file=>file.id).sort());
      for (const line of table.split('\n').filter(line=>/^\| (鸿蒙|Android) \|/.test(line))) {
        const cells=line.split('|');
        const owner=cells[1].trim()==='Android'?'Android':
          fixture.id==='string-flow-two-inputs'?'鸿蒙':cells[2].replaceAll('\x60','').trim().split('.')[0];
        const origins=[...cells[3].matchAll(/\x60(\w+)\x60 =/g)].map(m=>m[1]).join(',');
        const value=cells[6].match(/\x60data\.\w+\x60 = \x60"([^"]*)"\x60/)[1];
        assert.deepEqual([origins,value],expected[fixture.id][owner],line);
        rows++;
      }
      // The oracle must never supply extra files to the calculator.
      for (const [platform,paths] of Object.entries(fixture.expected[0].required_platform_sources)) {
        for (const path of paths) if (!files.has(platform+'/'+path)) {
          missing.push(group+'/'+fixture.id+'/'+path);
          assert.ok(!table.includes(path));
        }
      }
    }
  }
}
assert.deepEqual(missing,['legacy/caller-budget-collection/ui/PinnedPage.ets',
  'legacy/caller-budget-collection/ui/RecentPage.ets','legacy/caller-budget-binding/ui/WatchPage.ets']);
assert.deepEqual(unresolved,['legacy/string-flow-prefix','retest/string-flow-two-inputs',
  'legacy/caller-budget-collection','retest/caller-budget-binding']);
assert.deepEqual([checked,rendered,guarded,rows],[21,18,3,62]);
console.log(JSON.stringify({checked,rendered,guarded,rows,missing,unresolved},null,2));
