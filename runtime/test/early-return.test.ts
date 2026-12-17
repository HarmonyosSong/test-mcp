import assert from 'node:assert/strict';
import test from 'node:test';
import {earlyReturns,traceReturns} from '../src/diagnosis/early-return.js';

const code = [
  'export function send(full: boolean, ready: boolean): string {',
  '  if (full) { console.error("reasonCode=FULL"); return "stop"; }',
  '  if (!ready) { console.error("reasonCode=WAIT"); return "stop"; }',
  '  console.info("SENT");',
  '  return "ok";',
  '}',
];
const page = {path:'task/Send.ets',start_line:1,end_line:6,total_lines:6,truncated:false,
  content:code.map((line,i)=>i+1+': '+line).join('\n')};

test('分支按执行顺序推演，跳过前置 return 才可到达后续标记，不假设未判断的入参',()=>{
  const paths = earlyReturns(page);
  assert.deepEqual(paths.map(p=>p.requires),[{full:true},{full:false,ready:false},{full:false,ready:true}]);
  const log = {request:1,id:'log',line:'12:00:00 ERROR requestId=R-3 reasonCode=WAIT'};
  assert.deepEqual(traceReturns(paths,[log]),[
    {request:1,id:'log',marker:'reasonCode=WAIT',candidates:[{line:3,requires:{full:false,ready:false}}]},
  ]);
  const same = earlyReturns({...page,content:page.content.replace('FULL','WAIT')});
  assert.equal(traceReturns(same,[log])[0]?.candidates.length,2);
  for (const invalid of [{...log,request:0},{...log,line:log.line+'S'},{...log,line:'ERROR requestId=R-3 not reasonCode=WAIT'}]) {
    assert.deepEqual(traceReturns(paths,[invalid]),[]);
  }
});

test('非完整源码、动态条件、重赋值、注释、表达式或动态标记不做控制流推断',()=>{
  for (const edit of [{truncated:true},{end_line:5},{path:'a.txt'},{start_line:2},
    ...['if (full && ready)','if (!unknown)','// if (full)','full = false; if (full)'].map(value=>
      ({content:page.content.replace('if (full)',value)})),
    {content:page.content.replace('!ready','!full')},
    {content:page.content.replace('"reasonCode=WAIT"','errorMessage')},
    {content:page.content.replace('3: ','4: ')},
  ]) assert.deepEqual(earlyReturns({...page,...edit}),[]);
});
