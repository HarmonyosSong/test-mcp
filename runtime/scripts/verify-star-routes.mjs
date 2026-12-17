// Fixed 7.106 snapshot. Only the separate --focus follow-ups use known paths.
import assert from 'node:assert/strict';
import { existsSync,readFileSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preferredCallerForComparison } from '../src/diagnosis/request-evidence.ts';
import { sourceBatch } from '../src/diagnosis/source-read.ts';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { BASE_GRAPH_PAGES,CallerReadPlan,GraphReadBudget,graphCallerPages,graphHasGaps } from '../src/diagnosis/graph-callers.ts';

const [root,output,mode,depthFlag] = process.argv.slice(2);
const expanded=depthFlag==='--components';
assert(!depthFlag || (mode==='--enumerate' && (expanded || depthFlag==='--depth-two')));
assert(root && output && !existsSync(output),'Supply a 7.106 workspace and a new output path');
assert([undefined,'--focus','--enumerate'].includes(mode));
const enumerate = mode==='--enumerate';
const business='XesBusiness/XesBusinessComm';
const pkg='@xes/business-comm';
const tabs='XesClassLearn/src/main/ets/components/CommonTabs/';
const mine='XesMine/src/main/ets/components/';
const course='XesCourseCenter/src/main/ets/';
const service=mine+'servicecenter/';
const settings=mine+'settings/pages/SettingsPage.ets';
const player='XesMediaModule/src/main/ets/MediaPlayerView/XesPlayerView.ets';
const ad=tabs+'StartAdvertisementComponent.ets';
const vm=tabs+'RootTabsViewModel.ets';
const products=['xes','xesHD','xueJiaYun','xueJiaYunHD'].map(name=>'products/'+name+'/src/main/ets/');
const sites=(file,...lines)=>lines.map(line=>[file,line]);
const router=(base,offset)=>sites(base+'XESRouterInterceptor.ets',175-offset,190-offset,206-offset);
const den=(base,line)=>[base+'entryability/DenInit.ets',line];
const fixtures=[
  ['pushManager/PushManager',82,'PushManager.getInstance().',[
    ['getNoticationStatus',227,sites(settings,595)],
    ['reportNoticationStatus',211,sites(settings,627)],
    ['setSessionUnread',185,[...router(tabs,0),...products.flatMap((p,i)=>router(p+'pages/home/',i?3:0))]],
    ['didReviceMessage',139,products.flatMap((p,i)=>[den(p,i?69:71),
      [p+'entryability/EntryAbility.ets',[305,317,256,257][i]],den(p,i?-96:-98)])],
    ['initPush',49,products.map((p,i)=>den(p,i?82:84))],
  ]],
  ['utils/XesDistanceFormatUtils',44,'XesDistanceFormatUtils.',[
    ['formatDistanceKm',28,sites(course+'CourseFilterModuler/ViewModel/XesCourseFilterViewModel.ets',464)],
    ['formatDistance',2,[
      ...sites(course+'scheduleModule/View/ScheduleContentArea.ets',25,77),
      ...sites(course+'search/component/DataListContainer.ets',238),
      ...sites(service+'pages/ServiceCenterDetailPage.ets',1197,1200,1204),
      ...sites(service+'pages/SpecialTeacherDetailPage.ets',74),
      ...sites(service+'view/ServiceCenterItem.ets',50),
      ...sites(service+'view/SpecialTeacherDetailVenueItem.ets',66),
    ]],
  ]],
  ['net/BetterMePlaybackApi',42,'',[
    ['getBetterMePlaybackReportConfig',20,sites(player,423)],
    ['reportBetterMePlaybackWatch',29,sites(player,472)],
  ]],
  ['net/BusniessNetApi',39,'',[
    ['getGuestInfo',136,[...sites(vm,-117,119),...sites(mine+'mainpage/MineTabPage.ets',469)]],
    ['popupClick',128,[...sites(ad,-128,-143,147),...sites('XesHomePage/src/main/ets/components/HomeTabPage.ets',348)]],
    ['requestHomePageAdInfo',119,sites(ad,119)],
    ['versionUpgrade',145,sites(vm,183)],
    ['getAIVoiceEval',157,sites(vm,168)],
  ]],
];
// Independently checked additional sites, kept outside the 48 initial positions.
const home=(...groups)=>products.flatMap((dir,i)=>sites(dir+'pages/home/HomePage.ets',...groups[i]));
// Explicit subpaths bypass Index. Keep these known misses and the same-name
// component method separate from the original star-export sample.
const deepSites={
  requestHomePageAdInfo:home([640],[652],[640],[652]),
  popupClick:home([-649,-712,716],[-661,-724,728],[-649,-712,716],[-661,-724,728]),
};
const extraSites={
  getGuestInfo:home([609,1449],[621,1470],[609,1449],[621,1469]),
  versionUpgrade:home([1440],[1461],[1440],[1460]),
  getAIVoiceEval:home([1518],[1539],[1518],[1538]),
  requestHomePageAdInfo:sites(business+'/src/main/ets/home/HomeAdDialogHelper.ets',178,221),
};
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('star-routes',resolve(root));
const report={queries:[],followups:[]};
const outlines=new Map(),downstream=new Map();
async function tool(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if (name!=='read_project_file') {
    report.snapshot??=data.snapshot_id;
    assert.equal(data.snapshot_id,report.snapshot);
    assert.equal(data.adapter_truncated,false);
  }
  return data;
}
async function symbol(path,line) {
  if (!outlines.has(path)) {
    const outline=await tool('get_code_outline',{relative_path:path,limit:100});
    assert.equal(outline.index_coverage.ets_grammar,'arkts');
    outlines.set(path,outline.navigation.rows);
  }
  return outlines.get(path).find(([,label,range])=>{
    const [first,last]=range.split('-').map(Number);
    return ['Function','Method','Constructor'].includes(label) && first<=line && line<=last;
  })?.[3];
}
async function sourceLine(relative_path,line) {
  const page=await tool('read_project_file',{relative_path,start_line:line,end_line:line});
  assert.equal(page.path,relative_path);
  assert.equal(page.start_line,line);
  return page.content;
}
async function readPlan(trace,qn,origin,question='核对所有入口',batch) {
  const budget=batch?.budget??new GraphReadBudget(),lines=new Map();
  let reads=0,chars=0;
  for (const {relative_path,start_line,end_line,max_chars,additional_ranges} of
    batch?.windows??graphCallerPages(trace,report.snapshot,qn,origin,question,'harmony','adaptive')) {
    if (reads>=BASE_GRAPH_PAGES && !budget.admit(120-reads,false)) break;
    const request={relative_path,start_line,end_line,max_chars,...(additional_ranges?{additional_ranges}:{})};
    const result=await tool('read_project_file',request);
    const pages=additional_ranges?sourceBatch(request,result):[result];
    assert(pages && pages[0].start_line===start_line);
    for (const [j,page] of pages.entries()) {
      assert.equal(page.path,relative_path);
      const body=page.content.split('\n');
      assert.equal(body.length,page.end_line-page.start_line+1);
      body.forEach((text,i)=>{
        assert(text.startsWith((page.start_line+i)+': '));
        lines.set(relative_path+'#'+(page.start_line+i),text);
      });
      chars+=page.content.length+Number(j>0);
    }
    budget.charge(result,true);
    reads++;
  }
  assert(reads<=(batch?24:12) && chars<=24000);
  const has=(file,line,text='')=>lines.get(file+'#'+line)?.includes(text)===true;
  const range=(file,a,b)=>Array.from({length:b-a+1},(_,i)=>lines.get(file+'#'+(a+i)));
  return {reads,chars,has,range};
}
try {
  for (const [file,entryLine,prefix,methods] of fixtures) {
    const origin=business+'/src/main/ets/'+file+'.ets';
    for (const [method,definition,points] of methods) {
      const qn=await symbol(origin,definition);
      assert(qn?.endsWith('.'+method),origin+':'+definition);
      assert((await sourceLine(origin,definition)).includes(method+'('));
      const args={function_name:qn,direction:'inbound',depth:depthFlag?2:1,limit:6,...(expanded?{expand_components:true}:{})};
      const trace=await tool('trace_code_path',args);
      const nav=trace.navigation;
      const rows=[nav,nav.import_navigation,nav.receiver_navigation].flatMap(x=>x?.locations??[]);
      const batch=enumerate ? new CallerReadPlan(report.snapshot,qn,origin,'核对所有入口') : undefined;
      const upstream=[...nav.method_navigation?.locations??[]];
      const bridgePage=nav.method_page;
      const groupSizes=[rows.length+upstream.length];
      if (batch) {
        let cursor=batch.append(trace);
        while (cursor) {
          const page=await tool('trace_code_path',{...args,caller_cursor:cursor});
          const next=page.navigation;
          assert.deepEqual(next.scan,nav.scan);
          const more=[next.import_navigation,next.receiver_navigation].flatMap(x=>x?.locations??[]);
          const bridges=next.method_navigation?.locations??[];
          assert.equal(next.function,qn);
          assert(!next.locations.length && groupSizes.length<4);
          if (next.method_page) {
            assert.equal(next.method_page.number,groupSizes.length+1);
            if (expanded && next.method_page.direct_count!==undefined) {
              const count=next.method_page.direct_count,offset=groupSizes.length*6;
              assert.equal(count,bridgePage.direct_count);
              assert.equal(next.method_page.total_count,bridgePage.total_count);
              assert.equal(more.length,Math.min(6,Math.max(0,count-offset)));
              assert.equal(more.length+bridges.length,Math.min(6,bridgePage.total_count-offset));
              assert(more.every(row=>row.hop===1));
            } else assert(!more.length && bridges.length>0 && bridges.length<=6);
            upstream.push(...bridges);
          } else assert(!bridges.length && more.length>0 && more.length<=6);
          groupSizes.push(more.length+bridges.length);
          rows.push(...more);
          cursor=batch.append(page,cursor);
        }
        assert(!batch.incomplete,method+" windows="+batch.windows.length);
        assert.equal(new Set(rows.map(row=>row.path+'#'+row.call_line)).size,rows.length);
      }
      const plan=await readPlan(trace,qn,origin,undefined,batch);
      const {reads,chars}=plan;
      const focused=new Map();
      const query={method,scan:nav.scan,reads,chars,...(batch?{groupSizes}:{}),positions:[]};
      report.queries.push(query);
      if(depthFlag) {
        query.componentSites=[];
        const seen=new Set();
        for(const site of upstream) {
          const parent=rows.find(r=>r.hop===1 && r.path===site.path && r.struct_name===site.struct_name &&
            !r.event && !r.callback_line && !r.caller_kind && r.start_line===site.callee_line && r.name===site.callee);
          assert(parent && site.hop===2);
          const key=[site.path,site.call_line,site.call_byte_column].join('#');
          assert(!seen.has(key));
          seen.add(key);
          const lines=readFileSync(resolve(root,site.path),'utf8').split(/\r?\n/);
          const call=Buffer.from(lines[site.call_line-1]).subarray(site.call_byte_column-1).toString();
          assert(call.startsWith('this.'+site.callee+'('),key);
          for(const n of [site.call_line,site.callee_line,site.event_line,site.callback_line,site.property_line,
              site.builder_line,site.option_item_line,site.registration_line,site.callback_registration_line,site.parent_property_line,
              ...site.outer_registration_lines??[],...site.outer_callback_lines??[]].filter(Boolean)) {
            assert.equal(plan.range(site.path,n,n)[0],n+': '+lines[n-1],key+' anchor '+n);
          }
          query.componentSites.push(key);
        }
        if(method==='popupClick')assert.equal(seen.size,11);
        if(expanded) {
          const expected={
            reportNoticationStatus:sites(settings,841,1000),
            versionUpgrade:home([550,1525],[562,1546],[550,1525],[562,1545]),
            getAIVoiceEval:home([495,1452,1457],[507,1473,1478],[495,1452,1457],[507,1472,1477]),
            reportBetterMePlaybackWatch:sites(player,399,418),
            getBetterMePlaybackReportConfig:sites(player,371),
            requestHomePageAdInfo:[...sites(ad,93),...home([593],[605],[593],[605])],
            getGuestInfo:[...sites(mine+'mainpage/MineTabPage.ets',453),
              ...home([479,521,535],[491,533,547],[479,521,535],[491,533,547])],
            formatDistance:[...sites(course+'scheduleModule/View/ScheduleContentArea.ets',69),
              ...sites(service+'pages/ServiceCenterDetailPage.ets',350),
              ...sites(service+'pages/SpecialTeacherDetailPage.ets',123,136),
              ...sites(service+'view/SpecialTeacherDetailVenueItem.ets',33,46)],
          }[method];
          if(expected) {
            assert.deepEqual(upstream.map(r=>r.path+'#'+r.call_line).sort(),
              expected.map(([file,n])=>file+'#'+n).sort());
            if(rows.length>6) {
              assert.equal(rows.length,bridgePage.direct_count);
              assert.equal(rows.length+expected.length,bridgePage.total_count);
            }
          }
          if(method==='reportNoticationStatus') {
            assert.equal(nav.scan.unresolved_component_calls,undefined);
            const permission=upstream.find(r=>r.call_line===841);
            const stored=upstream.find(r=>r.call_line===1000);
            assert.equal(permission.callback_kind,'authorizeNotification');
            assert.equal(permission.callback_line,837);
            assert.equal(stored.callback_kind,'field_options');
            assert.equal(stored.start_line,988);
            assert.equal(stored.option_item_line,997);
            assert.equal(stored.property_line,999);
            assert.equal(stored.registration_line,undefined);
            assert(plan.has(settings,988,'messagePushBuilderParams') && plan.has(settings,998,'关闭'));
          }
          if(method==='getGuestInfo') {
            for(const [file,n] of home([533],[545],[533],[545])) {
              assert(plan.has(file,n,'// this.getGuestInfo()'));
              assert(!upstream.some(row=>row.path===file && row.call_line===n));
            }
            assert.equal(upstream.filter(s=>s.callback_kind==='on').length,8);
          }
          if(method==='requestHomePageAdInfo')assert(upstream.every(s=>s.callback_kind==='hasDefaultNet'));
        }
      }
      const expression=prefix+method+'(';
      if (enumerate) {
        query.additional=[];
        for (const [path,line] of extraSites[method]??[]) {
          const relative=method==='requestHomePageAdInfo';
          const row=rows.find(r=>r.hop===1 && r.path===path && r.call_line===line && r.target_path===origin);
          const complete=!!row && plan.has(path,line,expression) &&
            plan.range(path,row.import_line,row.import_end_line).every(Boolean) &&
            plan.range(path,row.import_line,row.import_end_line).join('\n').includes(method) &&
            (relative ? plan.has(path,3,"from '../net/BusniessNetApi'") && !row.package_route :
              plan.has(path,20,pkg) && plan.has(business+'/Index.ets',entryLine,file) &&
              row.package_route?.reexport_kind==='star' && row.package_route.unresolved_stars===2);
          query.additional.push({path,line,relative,complete});
        }
        query.subpaths=[];
        for (const [path,signed] of deepSites[method]??[]) {
          const line=Math.abs(signed),negative=signed<0;
          const actual=await sourceLine(path,line);
          assert(actual.includes(expression));
          assert.equal(/this\.popupClick|popupClick\(\)\s*\{/.test(actual),negative);
          const caller=await symbol(path,line);
          assert(caller);
          if (!downstream.has(caller)) {
            const down=await tool('trace_code_path',{function_name:caller,direction:'outbound',depth:1,limit:6});
            downstream.set(caller,down.navigation);
          }
          const down=downstream.get(caller);
          const edge=down.callees.flatMap(s=>[s,...(s.additional_sites??[]).map(pos=>({...s,...pos}))])
            .find(s=>s.callee===qn && s.caller_path===path && s.call_line===line);
          const row=rows.find(r=>r.hop===1 && r.path===path && r.call_line===line);
          const subpath='src/main/ets/net/BusniessNetApi';
          for(const item of [row,edge].filter(Boolean)) {
            assert(!negative);
            const route=item.package_route;
            assert.equal(route.package,pkg);
            assert.equal(route.public_name,method);
            assert.equal(route.subpath,subpath);
            assert.equal(route.reexport_line,undefined);
          }
          const imported=path.includes('HD/')?39:47;
          const complete=!!row && row.target_path===origin && row.import_line===imported &&
            plan.has(path,line,expression) && plan.has(path,imported,pkg+'/'+subpath) &&
            plan.has(path,imported,method) && plan.has('oh-package.json5',30,'overrides') &&
            plan.has('oh-package.json5',37,pkg) && plan.has(business+'/oh-package.json5',2,pkg) &&
            plan.has(business+'/oh-package.json5',5,'Index.ets');
          query.subpaths.push({path,line,negative,inbound:!!row,outbound:!!edge,complete,
            downLimited:down.scan.limited});
        }
        const expected=[...points.filter(([,n])=>n>0),...(extraSites[method]??[]),
          ...query.subpaths.filter(r=>r.inbound).map(r=>[r.path,r.line])];
        const direct=rows.filter(r=>r.hop===1);
        assert.deepEqual(direct.map(r=>r.path+'#'+r.call_line).sort(),
          expected.map(([p,n])=>p+'#'+n).sort(),method);
        for (const row of direct) {
          const registrations=[...(row.outer_callback_lines??[]),row.callback_line].filter(Boolean);
          for (const line of registrations) assert(plan.has(row.path,line,'=>'),row.path+'#'+line);
        }
      }
      for (const [path,signed] of points) {
        const line=Math.abs(signed),negative=signed<0;
        const actual=await sourceLine(path,line);
        assert(actual.includes(expression),path+':'+line);
        if (negative) assert(/\/\/|this\.popupClick|\(\)\s*\{/.test(actual));
        const caller=await symbol(path,line);
        if (caller && !downstream.has(caller)) {
          const down=await tool('trace_code_path',{function_name:caller,direction:'outbound',depth:1,limit:6});
          downstream.set(caller,down.navigation);
        }
        const down=downstream.get(caller);
        const outgoing=down?.callees.flatMap(s=>[s,...(s.additional_sites??[]).map(pos=>({...s,...pos}))])??[];
        const edge=outgoing.find(s=>s.callee===qn && s.caller_path===path && s.call_line===line);
        const row=rows.find(s=>s.path===path && s.call_line===line);
        const imported=prefix.split('.')[0]||method;
        const routeOk=s=>s.package_route?.package===pkg && s.package_route.public_name===imported &&
          s.package_route.reexport_line===entryLine && s.package_route.reexport_kind==='star' &&
          s.package_route.unresolved_stars===2;
        const callbacks=method==='initPush'?[line-8,line-5]:method==='formatDistanceKm'?[330,458,460]:[];
        function delivered(row,{has,range}) {
          return !!row && routeOk(row) && has(path,line,expression) &&
          callbacks.every(n=>has(path,n,'=>')) &&
          range(path,row.import_line,row.import_end_line).every(Boolean) &&
          range(path,row.import_line,row.import_end_line).join('\n').includes(imported) &&
          has(path,row.import_end_line,pkg) && has('oh-package.json5',30,'overrides') &&
          has('oh-package.json5',37,pkg) && has(business+'/oh-package.json5',2,pkg) &&
          has(business+'/oh-package.json5',5,'Index.ets') && has(business+'/Index.ets',entryLine,'export *') &&
          has(business+'/Index.ets',entryLine,file) && (!prefix.includes('getInstance') ||
          (has(origin,23,'export class PushManager') && range(origin,202,207).every(Boolean)));
        }
        const complete=delivered(row,plan);
        const inbound=!!row,outbound=!!edge;
        for (const s of [row,edge]) {
          if (s && callbacks.length) assert.deepEqual([...s.outer_callback_lines,s.callback_line],callbacks);
        }
        // A separate run simulates a user already knowing the exact file.
        // Do not include these reads or hits in the original blind query.
        let focusedComplete=false;
        if (mode==='--focus' && !complete && !negative) {
          if (!focused.has(path)) {
            const question='逐端核对鸿蒙和 Android 接口 `/demo/query` 的调用链，鸿蒙调用方 '+path+'。';
            const focus=preferredCallerForComparison(question);
            assert.equal(focus?.path,path);
            const extra=await tool('trace_code_path',{function_name:qn,direction:'inbound',depth:1,
              limit:6,preferred_caller:focus.path});
            const locations=[extra.navigation.import_navigation,extra.navigation.receiver_navigation]
              .flatMap(x=>x?.locations??[]);
            const pages=await readPlan(extra,qn,origin,question);
            focused.set(path,{locations,pages});
            report.followups.push({method,path,reads:pages.reads,chars:pages.chars});
          }
          const {locations,pages}=focused.get(path);
          focusedComplete=delivered(locations.find(r=>r.path===path && r.call_line===line),pages);
        }
        if (inbound||outbound) {
          assert(!negative,path+':'+line);
          if (row) assert(routeOk(row) && graphHasGaps(trace));
          if (edge) assert(routeOk(edge));
        }
        query.positions.push({path,line,negative,enclosing:!!caller,inbound,outbound,complete,focusedComplete,
          downLimited:down?.scan.limited??false});
      }
      console.log(method,query.positions.filter(p=>!p.negative).map(p=>[p.line,+p.inbound,+p.outbound,+p.complete]));
    }
  }
  await tool('get_code_outline',{relative_path:business+'/Index.ets'});
} finally {
  await session.client.disconnect();
}
const all=report.queries.flatMap(q=>q.positions);
const positive=all.filter(r=>!r.negative);
report.totals={positive:positive.length,negative:all.length-positive.length,
  ...Object.fromEntries(['enclosing','inbound','outbound','complete'].map(k=>[k,positive.filter(r=>r[k]).length])),
  ...Object.fromEntries(['reads','chars'].map(k=>[k,report.queries.reduce((n,q)=>n+q[k],0)]))};
if (mode==='--focus') {
  report.totals.completeWithFollowups=positive.filter(s=>s.complete||s.focusedComplete).length;
  report.totals.extraReads=report.followups.reduce((n,q)=>n+q.reads,0);
  report.totals.extraChars=report.followups.reduce((n,q)=>n+q.chars,0);
}
if (enumerate) {
  report.depth=depthFlag?2:1;
  if(expanded) {
    report.expand_components=true;
    report.totals.componentSites=report.queries.reduce((n,q)=>n+q.componentSites.length,0);
    assert.equal(report.totals.componentSites,60);
  }
  const subpaths=report.queries.flatMap(q=>q.subpaths);
  const sites=subpaths.filter(r=>!r.negative);
  report.totals.subpaths={positive:sites.length,negative:subpaths.length-sites.length,
    ...Object.fromEntries(['inbound','outbound','complete'].map(k=>[k,sites.filter(r=>r[k]).length]))};
  report.totals.additionalComplete=report.queries.flatMap(q=>q.additional).filter(p=>p.complete).length;
  report.totals.extraTraces=report.queries.reduce((n,q)=>n+q.groupSizes.length-1,0);
  report.totals.returned=report.queries.reduce((n,q)=>n+q.groupSizes.reduce((a,b)=>a+b,0),0);
}
console.log(report.totals);
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
if (enumerate) {
  assert.equal(report.totals.inbound,48);
  assert.equal(report.totals.outbound,48);
  assert.equal(report.totals.complete,48);
  assert.equal(report.totals.additionalComplete,18);
  assert.deepEqual(report.totals.subpaths,{positive:8,negative:8,inbound:8,outbound:8,complete:8});
}
