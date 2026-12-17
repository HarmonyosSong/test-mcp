// Verify selected component callback candidates against a local, read-only source snapshot.
// The report contains only counts, callback kinds and budget totals.
import assert from 'node:assert/strict';
import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { BASE_GRAPH_PAGES, CallerReadPlan } from '../src/diagnosis/graph-callers.ts';
import { sourceBatch } from '../src/diagnosis/source-read.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';
import { CallSiteReferences } from '../src/diagnosis/call-site-references.ts';

const [root,output] = process.argv.slice(2);
assert(root && output && !existsSync(output));
const targets = [
  ['XesBusiness/XesBusinessComm/src/main/ets/usercenter/util/UserLogin.ets','logout'],
  ['XesBusiness/XesBusinessComm/src/main/ets/utils/CryptUtil.ets','convertLoginRsaKey'],
  ['XesBusiness/XesBusinessComm/src/main/ets/utils/XesConfig.ets','isSteamApp'],
  ['XesBusiness/XesBusinessComm/src/main/ets/utils/XesConfig.ets','isScienceApp'],
  ['XesUtilTool/src/main/ets/utils/LocationUtil.ets','requestLocationPermissions'],
  ['XesUtilTool/src/main/ets/utils/LocationUtil.ets','go2Navigation'],
  ['XesUtilTool/src/main/ets/utils/XesAnalyticsUtil.ets','trackSlsCustomLog'],
];
const runtime = new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session = await runtime.createRepositorySession('callback-traces',resolve(root));
const baseline=JSON.parse(readFileSync(new URL('../../experiments/code_index/upstream-star-2026-12-16.json',import.meta.url),'utf8'));
const report={snapshot:baseline.snapshot,targets:[],limits:{rows:24,pages:24,characters:24000}};
const outlines=new Map();
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if(name!=='read_project_file') {
    assert.equal(data.snapshot_id,report.snapshot);
    assert.equal(data.adapter_truncated,false);
    assert.equal(data.index_coverage.ets_grammar,'arkts');
  }
  return data;
}
async function symbols(path) {
  if(!outlines.has(path)) outlines.set(path,(await call('get_code_outline',{relative_path:path,limit:100})).navigation.rows);
  return outlines.get(path);
}
// Compare only delivered lines with the local oracle. Reading a file to
// verify one window must never count the rest of the file as evidence.
async function verify(path,name,depth) {
  const matches=(await symbols(path)).filter(r=>r[0]===name && r[1]==='Method');
  assert.equal(matches.length,1,name);
  const [, ,span,symbol]=matches[0];
  const definition=Number(span.split('-')[0]);
  const declaration=readFileSync(resolve(root,path),'utf8').split(/\r?\n/)[definition-1];
  assert(new RegExp('\\b'+name+'\\s*\\(').test(declaration));
  const args={function_name:symbol,direction:'inbound',depth,limit:6,expand_components:depth===2};
  const plan=new CallerReadPlan(report.snapshot,symbol,path,'核对所有入口');
  const sites=[],keys=new Set();
  const query={name,groups:[],positions:0,attached:0,verified:0,verifiedAttached:0,navigationBytes:0,
    missingAnchors:0,callbacks:{},pages:0,characters:0};
  let cursor;
  do {
    assert(query.groups.length<4);
    const page=await call('trace_code_path',{...args,...(cursor?{caller_cursor:cursor}:{})});
    const nav=page.navigation;
    query.navigationBytes+=Buffer.byteLength(JSON.stringify(nav));
    assert.equal(nav.function,symbol);
    query.recovered??=nav.scan.recovered_files??0;
    const rows=[nav,nav.import_navigation,nav.receiver_navigation,nav.method_navigation]
      .flatMap(group=>group?.locations??[]);
    assert(rows.length>0 && rows.length<=6);
    query.groups.push(rows.length);
    const attachments=rows.filter(r=>r.component_site).map(parent=>({
      ...parent.component_site,path:parent.path,struct_name:parent.struct_name,
      callee:parent.name,callee_line:parent.start_line,hop:2,attached:true,
    }));
    query.attached+=attachments.length;
    for(const row of [...rows,...attachments]) {
      assert(Number.isSafeInteger(row.call_byte_column) && row.call_byte_column>0);
      const key=JSON.stringify([row.path,row.call_line,row.call_byte_column]);
      assert(!keys.has(key));
      keys.add(key);
      sites.push(row);
    }
    cursor=plan.append(page,cursor);
    const meta=nav.method_page??nav.caller_page;
    if(meta?.next_cursor && !cursor) {
      assert(plan.incomplete);
      query.pendingPositions=meta.total_count-(sites.length-query.attached);
      assert(query.pendingPositions>0);
    } else assert.equal(cursor,meta?.next_cursor);
  } while(cursor);
  query.positions=sites.length;
  query.planIncomplete=plan.incomplete;
  query.omittedDeclarations=plan.omittedDeclarations;
  const delivered=new Map();
  query.slices=0;
  query.batches=0;
  const registry=new ObservationRegistry({resolveSource:()=>({platform:'harmony',key:report.snapshot,
    mounts:[{mount_path:'',repository_id:'local-fixture',resolved_commit:report.snapshot}]})});
  const references=new CallSiteReferences(true,true);
  const paths=new Set(),markers=[],ids=new Set();
  const grouped=plan.windows.some(w=>w.additional_ranges);
  for(const {relative_path,start_line,end_line,max_chars,additional_ranges} of plan.windows) {
    if(query.pages>=BASE_GRAPH_PAGES && !plan.budget.admit(100-query.pages,false))break;
    const request={relative_path,start_line,end_line,max_chars,...(additional_ranges?{additional_ranges}:{})};
    const result=await call('read_project_file',request);
    const pages=additional_ranges?sourceBatch(request,result):[result];
    assert(pages,name+' invalid batch');
    const {evidence_refs}=registry.capture('read_project_file',request,result);
    assert.equal(evidence_refs.length,pages.length);
    const source=readFileSync(resolve(root,relative_path),'utf8').split(/\r?\n/);
    for(const [i,page] of pages.entries()) {
      const want=i?additional_ranges[i-1]:request;
      assert.equal(page.path,relative_path);
      assert.equal(page.start_line,want.start_line);
      assert.equal(page.truncated,false);
      assert.equal(page.end_line,Math.min(want.end_line,page.total_lines));
      const ref=registry.get(evidence_refs[i].id);
      assert.equal(ref.location,relative_path+':'+page.start_line);
      assert.equal(ref.observation_context.delivered_end_line,page.end_line);
      assert.equal(ref.source_context.resolved_commit,report.snapshot);
      if(grouped) {
        paths.add(relative_path);
        ids.add(ref.id);
        references.add('harmony',page,ref);
        markers.push('[[H'+([...paths].indexOf(relative_path)+1)+':'+page.start_line+'-'+page.end_line+']]');
      }
      const lines=page.content.split('\n');
      assert.equal(lines.length,page.end_line-page.start_line+1);
      lines.forEach((text,j)=>{
        const n=page.start_line+j;
        assert.equal(text,n+': '+source[n-1]);
        delivered.set(relative_path+'#'+n,source[n-1]);
      });
      query.characters+=page.content.length+Number(i>0);
      query.slices++;
    }
    plan.budget.charge(result,true);
    query.pages++;
    if(additional_ranges)query.batches++;
  }
  if(query.batches) {
    const resolved=references.resolve(markers.join(' '),new Map([['harmony',ids]]),id=>registry.get(id));
    assert.equal(resolved.count,query.slices);
    assert.equal(ids.size,query.slices);
    for(const id of ids)assert(resolved.text.includes(id));
    query.citedSlices=resolved.count;
  }
  assert(query.pages<=report.limits.pages && query.characters<=report.limits.characters);
  assert(query.positions-query.attached<=report.limits.rows);
  query.missingDeclarations=0;
  const verified=new Set();
  for(const site of sites) {
    const line=n=>delivered.get(site.path+'#'+n);
    const local=site.qualified_name!==undefined;
    const component=!local && site.callee!==undefined;
    if(local)assert.equal(site.callee,symbol);
    else if(!component) {
      assert.equal(site.target_path,path);
      assert.equal(site.method,name);
    } else if(site.hop===2) {
      assert(sites.some(r=>r.hop===1 && r.path===site.path && r.struct_name===site.struct_name &&
        r.name===site.callee && r.start_line===site.callee_line && !r.event && !r.callback_line && !r.caller_kind));
    } else assert.equal(site.callee,name);
    const receiver=component?'this':local?symbol.split('.').at(-2):site.local;
    const method=component?site.callee:name;
    const anchors=[site.call_line,site.callee_line,site.event_line,site.builder_line,
        site.callback_line,site.property_line,site.registration_line,site.option_item_line,
        site.callback_registration_line,site.parent_property_line,site.option_callback_line,
        ...site.outer_registration_lines??[],...site.outer_callback_lines??[]];
    if(query.batches && site.import_line) {
      const imports=[];
      for(let n=site.import_line;n<=site.import_end_line;n++) {
        anchors.push(n);
        imports.push(line(n));
      }
      assert(imports.join(' ').includes(site.local));
    }
    assert(anchors.every(n=>n===undefined || line(n)!==undefined),name+' anchor '+site.call_line);
    const bytes=Buffer.from(line(site.call_line));
    const offset=site.call_byte_column-1;
    assert(bytes.subarray(offset).toString().startsWith(receiver+'.'+method+'('),name+' call '+site.call_line);
    if(component)assert(new RegExp('\\b'+method+'\\s*\\(').test(line(site.callee_line)));
    if(site.event)assert(line(site.event_line).includes(site.event));
    if(site.callback_kind==='field_options') {
      assert.equal(site.registration_line,undefined);
      assert.equal(site.callback_registration_line,undefined);
      assert(line(site.parent_property_line).includes(site.parent_property));
      assert(line(site.property_line).includes(site.callback_property));
      assert(line(site.option_item_line).includes('{'));
    }
    if(site.callback_registration_line)assert(line(site.callback_registration_line).includes(site.callback_kind));
    if(site.outer_registration_lines && ['then','catch'].includes(site.callback_kind)) {
      assert(line(site.outer_registration_lines[0]).includes('authorizeNotification'));
    }
    if(line(site.start_line)===undefined) {
      query.missingDeclarations++;
      continue;
    }
    assert(line(site.start_line).includes(site.name),name+' declaration '+site.start_line);
    for(const kind of [site.event,site.callback_kind].filter(Boolean)) {
      query.callbacks[kind]=(query.callbacks[kind]??0)+1;
    }
    query.verified++;
    verified.add(site);
    if(site.attached)query.verifiedAttached++;
  }
  for(const site of sites.filter(s=>s.attached)) {
    assert(verified.has(site));
    const parent=sites.find(r=>r.component_site && r.path===site.path && r.struct_name===site.struct_name &&
      r.name===site.callee && r.start_line===site.callee_line);
    assert(verified.has(parent));
    const route=parent.package_route;
    const check=(file,n,token)=>assert(delivered.get(file+'#'+n)?.includes(token),name+' binding '+n);
    const directory=route.manifest.slice(0,-'oh-package.json5'.length);
    const module=route.package+(route.subpath?'/'+route.subpath:'');
    check('oh-package.json5',route.overrides_line,'overrides');
    check('oh-package.json5',route.override_line,route.package);
    check('oh-package.json5',route.override_line,'file:./'+directory.slice(0,-1));
    check(route.manifest,route.name_line,route.package);
    check(route.manifest,route.main_line,route.entry.slice(directory.length));
    const imports=Array.from({length:parent.import_end_line-parent.import_line+1},(_,i)=>{
      const text=delivered.get(parent.path+'#'+(parent.import_line+i));
      assert(text!==undefined);
      return text;
    }).join(' ');
    assert(imports.includes(parent.local) && imports.includes(module));
    if(route.subpath)assert.equal(directory+route.subpath+'.ets',path);
    else {
      check(route.entry,route.reexport_line,route.public_name);
      check(route.entry,route.reexport_line,'./'+path.slice(directory.length,-4));
    }
  }
  query.upstream=sites.filter(s=>s.hop===2).length;
  query.verifiedUpstream=[...verified].filter(s=>s.hop===2).length;
  if(query.attached)assert.equal(query.verifiedUpstream,query.upstream);
  assert.equal(query.verified+query.missingDeclarations+query.missingAnchors,query.positions);
  console.log(JSON.stringify(query));
  return {query,sites};
}
try {
  let followup;
  for(const [path,name] of targets) {
    const {query,sites}=await verify(path,name,2);
    report.targets.push(query);
    if(name==='logout')followup=sites.find(r=>r.name==='handleDismissEvent' && r.hop===1);
  }
  assert(followup);
  // Separate request for a known intermediate. Never add it to first-pass recall.
  report.followup=(await verify(followup.path,followup.name,1)).query;
  assert.equal(report.followup.callbacks.onBackPressed,1);
  assert.equal(report.followup.verified,2);
  for(const target of report.targets.slice(2,4)) {
    for(const kind of ['field_options','authorizeNotification','then','catch'])assert(target.callbacks[kind]>0);
  }
  report.totals=Object.fromEntries(['positions','attached','upstream','verified','verifiedAttached','verifiedUpstream',
    'missingAnchors','missingDeclarations','batches','slices','pages','characters','navigationBytes','pendingPositions']
    .map(key=>[key,report.targets.reduce((sum,q)=>sum+(q[key]??0),0)]));
  assert.deepEqual(report.targets.map(q=>q.positions-q.attached+(q.pendingPositions??0)),[18,24,21,21,9,8,24]);
  assert.deepEqual(report.targets.map(q=>q.attached),[0,1,0,0,0,0,10]);
  assert.deepEqual(report.targets.map(q=>q.verified),[18,25,21,21,9,8,34]);
  assert.equal(report.targets[0].callbacks.onBackPressed,1);
  assert.equal(report.targets[0].planIncomplete,true);
  assert.equal(report.targets.at(-1).planIncomplete,false);
  assert.equal(report.totals.pendingPositions,0);
  assert.equal(report.totals.verifiedAttached,11);
  await call('get_code_outline',{relative_path:targets[0][0],limit:100});
} finally {
  await session.client.disconnect();
}
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(report.totals);
