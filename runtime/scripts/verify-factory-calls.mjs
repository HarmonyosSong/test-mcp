// Frozen 7.106 call sites. Check both directions, then read the actual pages
// chosen by the runtime. Never pass expected locations to the graph planner.
import assert from 'node:assert/strict';
import { existsSync,writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { BASE_GRAPH_PAGES,GraphReadBudget,graphCallerPages } from '../src/diagnosis/graph-callers.ts';

const [root,output] = process.argv.slice(2);
assert(root && output && !existsSync(output),'Pass a 7.106 workspace and a new output path');
const media='XesMediaModule/src/main/ets/MediaAudioPlayView/AudioManager/';
const business='XesBusiness/XesBusinessComm';
const home='XesHomePage/src/main/ets/components/';
const order='XesOrder/src/main/ets/components/';
const audio=(line)=>[media+'GrindYourEarsAudioListController.ets',3,3,line,line===357?356:144];
const dialog=(name,imp,line)=>[home+'dialog/HomeCourseDialog'+name+'.ets',imp,imp,line,imp===1?13:16];
const cases=[
  [media+'XesAudioPlayManager.ets',42,50,55,null,[
    ['speed',208,[audio(180)]],['pause',175,[audio(192),audio(238)]],
    ['getPlayerState',221,[audio(189),audio(357)]],
  ]],
  [business+'/src/main/ets/home/HomeAdDialogHelper.ets',9,20,22,[business,'@xes/business-comm',37,33],[
    ['getHomeActivityInfo',28,[dialog('Page',1,14),dialog('Page',1,16),
      dialog('Component',2,17),dialog('Component',2,19),[home+'HomeTabPage.ets',29,41,316,302]]],
    ['payDialogInfo',214,[[order+'orderBusiness/PaySuccessPage.ets',2,2,64,63],
      [order+'cashDesk/XesAppCashierDeskViewController.ets',1,1,1533,1510]]],
  ]],
  ['XesUtilTool/src/main/ets/custom-utils/PreferencesUtil.ets',32,37,42,['XesUtilTool','@xes/util-tool',40,16],[
    ['getSync',136,[[business+'/src/main/ets/usercenter/AssociatedAccountManager.ets',2,2,153,148],
      ['XesMine/src/main/ets/components/pad/PadMineAccountHD.ets',15,15,161,158]]],
  ]],
];
const runtime=new CapabilityMcp({projectRoot:fileURLToPath(new URL('../../',import.meta.url)),
  mcpCommand:'uv',codeIndexMode:'builtin',codeIndexTransport:'stdio',codeIndexTimeoutSeconds:90});
const session=await runtime.createRepositorySession('factory-calls',resolve(root));
const report={queries:[]};
const cache=new Map();
async function call(name,args) {
  const response=await session.toolsets.repository[name].execute(args,{});
  assert(!response.isError,name);
  const data=response.result??response;
  if (name!=='read_project_file') {
    report.snapshot??=data.snapshot_id;
    assert.equal(data.snapshot_id,report.snapshot);
    assert(!data.adapter_truncated);
  }
  return data;
}
async function symbol(path,line) {
  if (!cache.has(path)) cache.set(path,await call('get_code_outline',{relative_path:path,limit:100}));
  const outline=cache.get(path);
  assert.equal(outline.index_coverage.ets_grammar,'arkts');
  const matches=outline.navigation.rows.filter(row=>row[2].startsWith(line+'-'));
  assert.equal(matches.length,1,path+':'+line);
  return matches[0][3];
}
try {
  for (const [origin,owner,first,last,pkg,methods] of cases) {
    const cls=origin.split('/').at(-1).split('.')[0];
    for (const [method,definition,sites] of methods) {
      const qn=await symbol(origin,definition);
      assert(qn.endsWith('.'+cls+'.'+method));
      // This independent oracle read is outside the graph page budget.
      const target=await call('read_project_file',{relative_path:origin,start_line:definition,end_line:definition});
      assert.equal(target.path,origin);
      assert(target.content.includes(method+'('),qn);
      const trace=await call('trace_code_path',{function_name:qn,direction:'inbound',depth:2,limit:6});
      const nav=trace.navigation;
      const query={target:cls+'.'+method,scan:nav.scan,reads:0,chars:0,sites:[]};
      report.queries.push(query);
      const lines=new Map(),budget=new GraphReadBudget();
      for (const {relative_path,start_line,end_line,max_chars} of
          graphCallerPages(trace,report.snapshot,qn,origin,'核对所有入口','harmony','adaptive')) {
        if (query.reads>=BASE_GRAPH_PAGES && !budget.admit(120-query.reads,false)) break;
        const page=await call('read_project_file',{relative_path,start_line,end_line,max_chars});
        assert.equal(page.path,relative_path);
        const body=page.content.split('\n');
        assert.equal(body.length,page.end_line-start_line+1);
        body.forEach((text,i)=>{
          assert(text.startsWith((start_line+i)+': '));
          lines.set(relative_path+'#'+(start_line+i),text);
        });
        budget.charge(page,true);
        query.reads++;
        query.chars+=page.content.length;
      }
      assert(query.reads<=12 && query.chars<=24000);
      const has=(path,n,text='')=>lines.get(path+'#'+n)?.includes(text)===true;
      const range=(path,a,b)=>Array.from({length:b-a+1},(_,i)=>has(path,a+i)).every(Boolean);
      for (const [path,start,end,line,callerStart] of sites) {
        const expr=cls+'.getInstance().'+method+'(';
        const actual=await call('read_project_file',{relative_path:path,start_line:line,end_line:line});
        assert(actual.content.includes(expr),path+':'+line);
        const caller=await symbol(path,callerStart);
        const down=await call('trace_code_path',{function_name:caller,direction:'outbound',depth:1,limit:6});
        const binding=s=>s.binding==='factory_return' && s.factory==='getInstance' &&
          s.factory_line===first && s.factory_end_line===last && s.call_line===line &&
          s.import_line===start && s.import_end_line===end && s.local===cls && s.hop===1;
        const inbound=nav.receiver_navigation?.locations.some(s=>binding(s) && s.path===path &&
          s.target_path===origin && s.method===method && s.start_line===callerStart)??false;
        const positions=down.navigation.callees.flatMap(s=>[s,...(s.additional_sites??[]).map(pos=>({...s,...pos}))]);
        const outbound=positions.some(s=>binding(s) && s.path===origin &&
          s.callee===qn && s.caller_path===path && s.start_line===definition);
        const mapped=!pkg || (has('oh-package.json5',30,'overrides') && has('oh-package.json5',pkg[2],pkg[1]) &&
          has(pkg[0]+'/oh-package.json5',2,pkg[1]) && has(pkg[0]+'/oh-package.json5',5,'Index.ets') &&
          has(pkg[0]+'/Index.ets',pkg[3],cls) && has(path,end,pkg[1]));
        const classRead=has(origin,owner,'export class '+cls);
        const complete=inbound && classRead && mapped && range(path,start,end) && has(path,line,expr) &&
          range(origin,first,last) && has(origin,first,'static getInstance(): '+cls);
        const callerFound=[nav,nav.receiver_navigation,nav.method_navigation,nav.import_navigation].some(group=>
          group?.locations?.some(s=>s.path===path && s.call_line===line));
        const calleeFound=positions.some(s=>s.callee===qn && s.call_line===line);
        query.sites.push({path,line,callerFound,calleeFound,inbound,outbound,complete,classRead,downLimited:down.navigation.scan.limited});
      }
      console.log(query.target,query.reads,query.chars,query.sites.map(s=>[s.line,+s.inbound,+s.outbound,+s.complete]));
    }
  }
  await call('get_code_outline',{relative_path:'XesUtilTool/Index.ets'});
} finally {
  await session.client.disconnect();
}
const rows=report.queries.flatMap(q=>q.sites);
report.totals=Object.fromEntries(['callerFound','calleeFound','inbound','outbound','complete','classRead'].map(k=>[k,rows.filter(s=>s[k]).length]));
report.totals.sites=rows.length;
report.passed=rows.every(s=>s.complete&&s.outbound);
writeFileSync(output,JSON.stringify(report,null,2)+'\n',{flag:'wx'});
console.log(report.totals);
if (!report.passed) process.exitCode=1;
