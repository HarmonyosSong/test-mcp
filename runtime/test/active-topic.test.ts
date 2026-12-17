import assert from 'node:assert/strict';
import test from 'node:test';
import { activeTopic } from '../src/diagnosis/active-topic.js';
import { activeObservationsIn, observationsIn } from '../src/diagnosis/investigation.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { prepareDiagnosisRound } from '../src/diagnosis/run-round.js';
import { ChatMessageSchema, ConversationRecordSchema, type ConversationRecord } from '../src/domain/schemas.js';
import { ModelConfiguration } from '../src/model/configuration.js';
import type { ProductStore } from '../src/product/store.js';

function users(...questions: string[]) {
  return questions.map((content, i) => ChatMessageSchema.parse({ id:'m' + i, role:'user', content }));
}

test('连续切换按最近的用户消息隔离，切回相同对象也不复用先前工单', () => {
  const messages = users('uid=42 回放卡顿', '请继续', 'uid: 33 黑屏', '继续', 'uid=42 支付失败', '继续查');
  const topic = activeTopic(messages);
  assert.equal(topic.boundaryId, 'm4');
  assert.deepEqual(topic.userTexts, ['uid=42 支付失败', '继续查']);
  assert.equal(topic.switched, false);
  assert.deepEqual(activeTopic(messages, '换个问题，安卓与 iOS 对比').userTexts, ['换个问题，安卓与 iOS 对比']);
  assert.equal(activeTopic(users('学员编号 100000000001','学员号 100000000002')).switched, true);
  assert.equal(activeTopic(users('uid=42', '【群聊近期上下文】uid=33【当前提问】继续')).switched, false);
  assert.deepEqual(activeTopic(users('uid=42', '【群聊近期上下文】uid=42【当前提问】uid=33')).userTexts, ['uid=33']);
});

test('首次补充身份、不同类型的编号、对比、反证和订单号保留上文', () => {
  for (const content of ['对比 uid 33 的表现', 'uid=33 和 uid=42', 'uid=33、44',
    '另一个学员 uid=33 和上一个比较', '学员编号 100000000002', '订单号 100000000003',
    '更正，版本是 3.1.0', '另外，再查 2026-12-12 的日志', '继续查 uid=42']) {
    assert.equal(activeTopic(users('回放卡顿', 'uid=42', content)).boundaryId, undefined, content);
  }
});

test('旧观测可归档复核，只有重新取得的同哈希观测能在新问题及其追问中引用', () => {
  const first = new ObservationRegistry();
  const capture = (registry: ObservationRegistry) => registry.capture('query', {}, { logs:[{msg:'test'}] });
  capture(first);
  const id = first.snapshot().entries[0]!.id;
  first.capture('query', {}, { logs:[{msg:'unrelated'}] });
  const second = ObservationRegistry.restore(first.snapshot(), {topicId:'B'});
  assert.equal(second.has(id), false);
  assert.equal(observationsIn(second.snapshot()).length, 2);
  assert.deepEqual(activeObservationsIn(second.snapshot()), []);
  capture(second);
  const followup = ObservationRegistry.restore(second.snapshot(), {topicId:'B'});
  assert.equal(followup.has(id), true);
  assert.equal(followup.size, 1);
  assert.deepEqual(activeObservationsIn(followup.snapshot()).map(item => item.id), [id]);
  assert.equal(observationsIn(followup.snapshot()).length, 2);
  assert.equal(ObservationRegistry.restore(followup.snapshot(), {topicId:'C'}).size, 0);
});

test('准入时原子切换源码和观测范围，保留旧消息，显式沿用快照也要重新取证', async () => {
  for (const keep of [true, false]) {
    const registry = new ObservationRegistry();
    registry.capture('query', {}, { logs:[{msg:'old'}] });
    const conversation = ConversationRecordSchema.parse({
      id:'test', title:'fixture', messages: users('安卓 7.8.0 旧故障'), platform:'android',
      version:'7.8.0', workspace_path:'/fixture', repository_id:'repo', resolved_commit:'commit',
      evidence_state:registry.snapshot(), messages_state:[{content:'old'}],
    });
    const store = {
      getConversationWithHash: async () => ({record:structuredClone(conversation), recordHash:'one'}),
      saveConversationCAS: async (record: ConversationRecord) => ({record:structuredClone(record), recordHash:'two'}),
    } as unknown as ProductStore;
    const modelConfiguration = new ModelConfiguration({ filePath:'/tmp/unused-topic-config.json', env:{} });
    const prepared = await prepareDiagnosisRound({ store, conversation, modelConfiguration,
      content:keep ? '换个问题，沿用上次的源码' : '新问题，登录黑屏' });
    const result = prepared.conversation;
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[0]?.content, '安卓 7.8.0 旧故障');
    assert.deepEqual(result.messages_state, []);
    assert.equal(result.evidence_state.active_topic_id, prepared.userMessage.id);
    assert.equal(activeObservationsIn(result.evidence_state).length, 0);
    assert.equal(observationsIn(result.evidence_state).length, 1);
    assert.equal(result.workspace_path, keep ? '/fixture' : null);
    assert.equal(result.version, keep ? '7.8.0' : null);
    assert.equal(prepared.assistantMessage.investigation?.scope.platform, keep ? 'android' : null);
  }
});
