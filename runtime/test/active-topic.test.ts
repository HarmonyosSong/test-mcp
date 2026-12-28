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

test('准入时新话题只隔离模型检查点与观测归属，绝不清空已绑定源码快照（删除 resetTopicBinding 暗桩）', async () => {
  for (const content of ['换个问题，安卓端也看下', '新问题，登录黑屏', '换个 uid 310002 看看']) {
    const registry = new ObservationRegistry();
    registry.capture('query', {}, { logs:[{msg:'old'}] });
    const conversation = ConversationRecordSchema.parse({
      id:'test', title:'fixture', messages: users('uid=310001 安卓 7.8.0 旧故障'), platform:'android',
      version:'7.8.0', workspace_path:'/fixture', repository_id:'repo', resolved_commit:'commit',
      source_repositories: [{ repository_id: 'repo', repository_name: 'repo', requested_ref: '7.8.0', resolved_commit: 'commit', role: 'shell', mount_path: '' }],
      evidence_state:registry.snapshot(), messages_state:[{role:'user', content:'old'}],
    });
    (conversation as Record<string, unknown>).compare_sources = { ios: { platform: 'ios', workspace_path: '/fixture-ios', repository_id: 'repo-ios', resolved_commit: 'c2', bound_at: new Date().toISOString() } };
    const store = {
      getConversationWithHash: async () => ({record:structuredClone(conversation), recordHash:'one'}),
      saveConversationCAS: async (record: ConversationRecord) => ({record:structuredClone(record), recordHash:'two'}),
    } as unknown as ProductStore;
    const modelConfiguration = new ModelConfiguration({ filePath:'/tmp/unused-topic-config.json', env:{} });
    const prepared = await prepareDiagnosisRound({ store, conversation, modelConfiguration, content });
    const result = prepared.conversation;
    assert.equal(result.messages.length, 3);
    assert.equal(result.messages[0]?.content, 'uid=310001 安卓 7.8.0 旧故障');
    assert.deepEqual(result.messages_state, [], '模型上下文检查点在新话题隔离重置，不带入旧学员工具内容');
    assert.equal(result.evidence_state.active_topic_id, prepared.userMessage.id);
    assert.equal(activeObservationsIn(result.evidence_state).length, 0, '旧观测归档，不在新话题直接引用');
    assert.equal(observationsIn(result.evidence_state).length, 1);
    assert.equal(result.workspace_path, '/fixture', '启发式切题绝不抹掉已绑定源码工作区');
    assert.equal(result.platform, 'android');
    assert.equal(result.version, '7.8.0');
    assert.equal(result.compare_sources?.ios?.workspace_path, '/fixture-ios', '对照端快照同样保留');
    assert.equal(prepared.assistantMessage.investigation?.scope.platform, 'android');
  }
});
