// Rebuild the numbered slices from a synthetic fixture and match their content
// IDs to the actual observations before checking the answer's printed ranges.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';

export function rebuildReads(item,row,{discovery,allowFailed=false}={}) {
  const observed=new Map(row.evidence.map(e=>[e.id,e]));
  const pages=new Map(),refs=new Map();
  for(const {tool,status,args} of row.steps) {
    if(tool!=='read_project_file')continue;
    if(status==='failed' && allowFailed)continue;
    assert.equal(status,'completed');
    const {target:platform,relative_path:path}=args;
    const files=item.platform_files[platform];
    const commit=createHash('sha256').update(JSON.stringify(files)).digest('hex');
    const mount={mount_path:'',repository_id:'fixture/'+item.id+'/'+platform,resolved_commit:commit};
    const registry=new ObservationRegistry({resolveSource:()=>({key:platform,platform,mounts:[mount]})});
    const source=files[path].trimEnd().split('\n');
    const ranges=[args,...args.additional_ranges??[]];
    const slices=ranges.map(({start_line:start,end_line:last})=>{
      const end=Math.min(last,source.length);
      return {path,start_line:start,end_line:end,requested_end_line:last,total_lines:source.length,
        truncated:false,skipped_lines:[],has_more_in_file:end<source.length,
        content:source.slice(start-1,end).map((s,i)=>(start+i)+': '+s).join('\n')};
    });
    const {evidence_refs:entries}=registry.capture(tool,args,{...slices[0],
      ...(slices.length>1?{additional_pages:slices.slice(1)}:{})});
    assert.equal(entries.length,slices.length);
    for(const [i,entry] of entries.entries()) {
      const actual=observed.get(entry.id);
      assert.equal(actual?.commit,commit);
      assert.equal(actual?.repository_id,mount.repository_id);
      assert.equal(actual.location,entry.location);
      assert.equal(actual.cited,row.response.includes(entry.id));
      pages.set(entry.id,entry);
      if(!refs.has(platform))refs.set(platform,new Set());
      refs.get(platform).add(entry.id);
      discovery?.next(platform,slices[i],entry.id,undefined,entries[0].id);
    }
  }
  assert.equal(pages.size,observed.size);
  return {pages,refs};
}
