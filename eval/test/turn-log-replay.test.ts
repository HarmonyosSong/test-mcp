import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ConversationRecordSchema } from '../../runtime/src/domain/schemas.js';
import { projectLogResult } from '../../runtime/src/diagnosis/log-projection.js';
import { auditTurnLogs, replayLogCall } from '../src/turn-log-replay.js';

test('按回答回放，跳过错配清单和截断结果，同参数调用分开验证，不输出原文', async t => {
  const root = await mkdtemp(join(tmpdir(),'turn-log-'));
  t.after(() => rm(root,{ recursive:true,force:true }));
  const dir = join(root,'conversations','2026-12-01_conv-test');
  await mkdir(join(dir,'traces'),{recursive:true});
  const conversation = ConversationRecordSchema.parse({ id:'conv-test', messages:[
    { role:'user', id:'q', content:'【当前提问】private' },
    { role:'assistant', id:'a', content:'answer', steps:[{tool:'query', status:'completed', summary:'test'}] },
    { role:'user', id:'later', content:'later' },
  ] });
  const cases = [{id:'test',question:'private',gold:{root_cause:'unknown',key_facts:[],trace:['query']}}];
  const base = {name:'query',success:true,input_preview:'{}'};
  const tools = [
    {...base,output_preview:projectLogResult({logs:[{msg:'private'}],truncated:{logs_omitted:1}})},
    {...base,output_preview:projectLogResult({logs:[]})},
    {...base,success:false}, {...base,output_preview:'incomplete…'},
  ];
  const entry = { trace_id:'t',message_id:'a',file:'traces/good.json' };
  await writeFile(join(dir,'manifest.jsonl'), [entry,entry,
    ...['message_id','conversation_id','trace_id','missing'].map(key => ({
      ...entry,trace_id:key,file:'traces/' + key + '.json',
    }))].map(row => JSON.stringify(row)).join('\n'));
  const trace = {trace_id:'t',message_id:'a',conversation_id:'conv-test',steps:[{tools}]};
  await writeFile(join(dir,entry.file),JSON.stringify(trace));
  for (const key of ['message_id','conversation_id','trace_id','missing']) {
    const body = key === 'missing' ? {steps:trace.steps} : {...trace,trace_id:key,[key]:'other'};
    await writeFile(join(dir,'traces',key + '.json'),JSON.stringify(body));
  }
  const stats = await auditTurnLogs([conversation],cases,root);
  assert.equal(stats.calls,4);
  assert.equal(stats.skipped,1);
  assert.equal(stats.replayed,3);
  assert.equal(stats.errors_without_body,1);
  assert.equal(stats.with_gaps,2);
  assert.equal(stats.logs_and_gaps,1);
  assert.equal(stats.mismatches,0);
  assert.equal(stats.seeds.unique_match,1);
  assert.equal(stats.seeds.with_logs,1);
  assert.doesNotMatch(JSON.stringify(stats), /private|conv-test/);
  const duplicate = await auditTurnLogs([conversation,{...conversation,id:'conv-copy'}],cases,root);
  assert.equal(duplicate.seeds.ambiguous,1);
  assert.equal(duplicate.seeds.replayed,0);
});

test('失败响应里即使有日志，也不得登记为观测', async () => {
  const result = await replayLogCall({ tool:'query', args:{}, is_error:true, fidelity:'full',
    result_text:'{"logs":[{"msg":"private"}]}' });
  assert.equal(result.positive,false);
  assert.equal(result.gap,true);
  assert.equal(result.mismatch,false);
});
