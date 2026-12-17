import assert from 'node:assert/strict';
import test from 'node:test';

import { ConversationRecordSchema, ChatMessageSchema } from '../src/domain/schemas.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { activeObservationsIn, investigationFor } from '../src/diagnosis/investigation.js';
import { receiptEvidence, restoreReceipts } from '../src/diagnosis/followup-evidence.js';

const scope = ConversationRecordSchema.parse({
  id:'receipt-test', title:'receipt', platform:'android', version:'4.2', build:'91',
});

function setup() {
  const question = ChatMessageSchema.parse({id:'question', role:'user', content:'支付失败'});
  const parent = ChatMessageSchema.parse({id:'parent', role:'assistant', content:'判定：证据不足'});
  parent.investigation = investigationFor({questionId:question.id, message:parent, original:scope,
    current:scope, initialIds:new Set(), verdict:'insufficient_evidence'});
  return {question,parent};
}

const completed = {state:'completed' as const, text:'已确认请求字段为空。', truncated:false,
  taskId:'task', contextId:'ctx', durationMs:1};

test('空结果、失败及截断回执只保留缺口，不生成外部观测', () => {
  const {parent} = setup();
  for (const outcome of [
    {...completed, text:''},
    {...completed, state:'failed' as const},
    {...completed, truncated:true},
  ]) {
    const receipt = receiptEvidence(scope,parent,'task',outcome)!;
    assert.equal(receipt.entries.some(entry => entry.kind === 'external'),false);
    assert.equal(receipt.gaps.length,1);
    assert.match(receipt.gaps[0]!,/回执|结论/);
  }
});

test('仅完整回执在父问题、任务及范围均匹配时可恢复', () => {
  const {question,parent} = setup();
  const receipt = receiptEvidence(scope,parent,'task',completed)!;
  const message = ChatMessageSchema.parse({id:'receipt',role:'assistant',status:'completed',content:completed.text,
    tool_usage:{parent_message_id:parent.id,compass_followup:1},followup_evidence:receipt});
  const consultations = [{id:'task',message_id:parent.id,status:'completed'}];
  const registry = new ObservationRegistry();
  const restored = restoreReceipts(registry,[question,parent,message],scope,consultations);
  assert.deepEqual([...restored.get(message.id)!], [receipt.entries[0]!.id]);
  assert.equal(activeObservationsIn(registry.snapshot()).some(entry => entry.id === receipt.entries[0]!.id),true);

  assert.equal(restoreReceipts(new ObservationRegistry(),[question,parent,message],
    {...scope,version:'4.3'},consultations).size,0);
  assert.equal(restoreReceipts(new ObservationRegistry(),[question,parent,message],scope,
    [{...consultations[0]!,status:'failed'}]).size,0);
  const wrongParent = {...message,tool_usage:{parent_message_id:'other',compass_followup:1}};
  assert.equal(restoreReceipts(new ObservationRegistry(),[question,parent,wrongParent],scope,consultations).size,0);
  const wrongQuestion = {...message,followup_evidence:{...receipt,question_id:'missing'}};
  assert.equal(restoreReceipts(new ObservationRegistry(),[question,parent,wrongQuestion],scope,consultations).size,0);
});

test('非活跃回执观测留在归档，不进入无 topic 快照的活跃证据', () => {
  const archive = {id:'receipt-only',kind:'external',source:'compass:compass_followup',location:null,
    observation_context:{receipt_only:true}};
  const active = {id:'active',kind:'log',source:'query',location:'login:topic'};
  const snapshot = {registry_version:1,entries:[archive,active],active_ids:['active']};
  const restored = ObservationRegistry.restore(snapshot);
  assert.deepEqual(activeObservationsIn(restored.snapshot()).map(entry => entry.id),['active']);
});
