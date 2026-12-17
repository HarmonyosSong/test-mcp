import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {packets,reviewIncidents} from '../src/evaluation/incident-review.js';

const raw = JSON.stringify({id:'sample',files:{'Test.ts':'return "X";'},prompts:['first','future'],
  expected:[{verdict:'insufficient_evidence'},{verdict:'located'}]});
const run = {dataset_sha256:createHash('sha256').update(raw).digest('hex'),expected_turns:2,complete:true,
  rows:['first','future'].map((input,i)=>({case_id:'sample:'+i,input,status:'completed',response:'判定：已定位\nanswer '+i+' ev-0123456789abcdef'}))};

test('故障内容盲审隐藏判定、版本、引用和后续追问，保留相同原题与完整源码',async()=>{
  const data = packets(raw,run);
  assert.deepEqual(JSON.parse(data[0]!.body),{questions:['first'],files:{'Test.ts':'return "X";'},answer:'answer 0'});
  assert.deepEqual(JSON.parse(data[1]!.body).questions,['first','future']);
  let calls = 0;
  const result = await reviewIncidents(raw,[run,run],async body=>{
    calls++;
    return {text:JSON.stringify({outcome:'correct',reason:'review'}),input:5,output:7};
  });
  assert.equal(calls,2);
  assert.equal(result.tokens,24);
  assert.deepEqual(result.runs.map(r=>[r.resolved,r.limited]),[[1,1],[1,1]]);
});

test('缺少整轮、改题或哈希不匹配时拒绝启动，错误判定、复核缺失与运行失败单列',async()=>{
  for (const changes of [{complete:false},{dataset_sha256:''},{rows:run.rows.slice(0,1)},
    {rows:[{...run.rows[0]!,input:'changed'},run.rows[1]!]}]) {
    await assert.rejects(reviewIncidents(raw,[run,{...run,...changes}],async()=>assert.fail()));
  }
  const failed = {...run,rows:run.rows.map(r=>({...r,status:'failed'}))};
  const result = await reviewIncidents(raw,[run,failed],async body=>({
    text:body.includes('future')?'bad':JSON.stringify({outcome:'incorrect',reason:'wrong'}),
  }));
  assert.equal(result.runs[0]!.incorrect,1);
  assert.equal(result.runs[0]!.unknown,1);
  assert.equal(result.runs[1]!.rows[0]!.outcome,'incomplete');
  assert.equal(result.tokens,null);
});
