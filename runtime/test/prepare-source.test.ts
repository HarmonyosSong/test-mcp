import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareConversationSource } from '../src/capabilities/prepare-source.js';
import { effectiveSourceLimitations } from '../src/capabilities/h5-source.js';
import { VersionRegistryError } from '../src/capabilities/version-registry.js';
import { ConversationRecordSchema, type ConversationRecord } from '../src/domain/schemas.js';

const timestamp = '2026-11-26T00:00:00.000Z';

function makeConversation(content: string): ConversationRecord {
  return ConversationRecordSchema.parse({
    id: 'conv-prepare-src',
    title: 't',
    messages: [{ id: 'msg-1', role: 'user', content, created_at: timestamp }],
    created_at: timestamp,
    updated_at: timestamp,
  });
}

test('版本未登记失败：不抛错、写可读 limitation、保留解析出的 scope 供下轮沿用', async () => {
  const conversation = makeConversation('鸿蒙端7.105.0学而思app 点击跨报没有去结算按钮');
  await prepareConversationSource(conversation, conversation.messages[0]!.content, async () => {
    throw new VersionRegistryError('version_not_registered', '未配置 HARMONY_AGENT_GITLAB_TOKEN，无法查询发布 tag');
  });
  // 保留 scope 是既有设计：下轮「继续核查」沿同一版本重试，不重复向用户追问。
  assert.equal(conversation.platform, 'harmony');
  assert.equal(conversation.version, '7.105.0');
  assert.match(conversation.source_limitations[0] ?? '', /源码快照暂未绑定/);
  assert.match(conversation.source_limitations[0] ?? '', /GITLAB_TOKEN/);
});

test('物化层普通错误同样转可读 limitation，不裸抛（与显式绑定路径同一工具合同）', async () => {
  const conversation = makeConversation('鸿蒙端7.105.0学而思app 点击跨报没有去结算按钮');
  await prepareConversationSource(conversation, conversation.messages[0]!.content, async () => {
    throw new Error('git clone timeout');
  });
  assert.match(conversation.source_limitations[0] ?? '', /git clone timeout/);
});

test('下一轮文本给出新版本时按新版本重试（不被上轮残留绑架）', async () => {
  const conversation = makeConversation('鸿蒙端7.105.0学而思app 点击跨报没有去结算按钮');
  await prepareConversationSource(conversation, conversation.messages[0]!.content, async () => {
    throw new VersionRegistryError('version_not_registered', '没有 7.105.0');
  });
  conversation.messages.push({
    id: 'msg-2', role: 'user', content: '换成 7.106.0 试试', steps: [], status: 'completed',
    error: null, report: null, input_tokens: null, output_tokens: null,
    context_tokens: null, context_cache_read_tokens: null, analysis_feedback: null,
    tool_usage: {}, created_at: timestamp,
  });
  const boundInputs: Array<Record<string, unknown>> = [];
  await prepareConversationSource(conversation, conversation.messages[1]!.content, async (input) => {
    boundInputs.push(input as Record<string, unknown>);
    return { workspace_path: '/tmp/ws-2', version: input.version };
  });
  assert.equal(boundInputs[0]!.version, '7.106.0');
  assert.equal(conversation.version, '7.106.0');
});

test('App 绑定失败写入短事实 limitation 时，存活 H5 口径由 h5_sources 派生保留', async () => {
  const conversation = makeConversation('iOS 7.106.0 学而思app 绘本打不开');
  conversation.platform = 'ios';
  conversation.workspace_path = '/tmp/ws-ios';
  conversation.repository_id = 'reg-ios-shell';
  conversation.resolved_commit = 'c'.repeat(40);
  conversation.source_repositories = [{
    repository_id: 'reg-ios-shell', repository_name: 'group/ios-shell',
    requested_ref: 'release-7.106.0', resolved_commit: 'c'.repeat(40), role: 'shell', mount_path: '',
  }];
  conversation.h5_sources = [{
    key: 'english_book', name: '英语绘本', repository_id: 'group/english-book', branch: 'master',
    resolved_commit: 'a'.repeat(40), committed_date: '2026-11-29', mount_path: 'h5/english_book', bound_at: timestamp,
  }];
  await prepareConversationSource(conversation, conversation.messages[0]!.content, async () => {
    throw new Error('git clone timeout');
  });
  const effective = effectiveSourceLimitations(conversation);
  assert.ok(effective.some((value) => value.includes('(english_book)') && value.includes('非固定版本')), 'H5 口径由 h5_sources 派生保留');
  assert.ok(effective.some((value) => value.includes('git clone timeout')));
  assert.equal(conversation.source_limitations.some((value) => value.startsWith('H5 仓')), false, '运行期 H5 口径不再写入 source_limitations 字符串数组');
});

test('内容无平台信息时不触发绑定', async () => {
  const conversation = makeConversation('支付失败怎么回事');
  let bindCalled = false;
  await prepareConversationSource(conversation, '支付失败怎么回事', async () => {
    bindCalled = true;
    return { workspace_path: '/tmp/ws' };
  });
  assert.equal(bindCalled, false);
  assert.equal(conversation.platform, null);
  assert.equal(conversation.form_factor, null);
  assert.equal(conversation.version, null);
});

test('轮首对已完整绑定快照不做版本纠正正则换绑；显式重绑失败也不先清空旧快照', async () => {
  const { prepareRoundStartSource } = await import('../src/capabilities/prepare-source.js');
  const conversation = makeConversation('安卓 9.4.5 回放超时');
  const repo = { repository_id: 'app', repository_name: 'app', resolved_commit: 'a'.repeat(40), requested_ref: '9.4.5' };
  Object.assign(conversation, repo, {
    workspace_path: '/old', platform: 'android', version: '9.4.5', build: '11',
    source_repositories: [{ ...repo, role: 'shell', mount_path: '' }],
  });
  let bindCalls = 0;
  const bind = async () => { bindCalls += 1; throw new Error('missing'); };
  for (const content of ['对比一下，切换到 9.4.6 是否也会出现？', '补充一下，手机用的是 9.4.6。请重新核实。']) {
    await prepareRoundStartSource({ conversation, bind: bind as never, content });
  }
  assert.equal(bindCalls, 0, '轮首不再用正则猜版本纠正去重绑');
  assert.equal(conversation.workspace_path, '/old');
  assert.equal(conversation.version, '9.4.5');

  await prepareConversationSource(conversation, '手机是 9.4.6 版本', bind as never, undefined, { explicit: true });
  assert.equal(conversation.workspace_path, '/old', '显式重绑失败时保留原可用快照');
  assert.equal(conversation.version, '9.4.5', '重绑失败不污染已绑版本');
  assert.ok(conversation.source_limitations.some((l) => l.includes('源码快照暂未绑定')));

  await prepareConversationSource(conversation, '手机是 9.4.6 版本', (async (input: { version: string | null }) => ({
    ...repo, workspace_path: '/new-946', platform: 'android', version: input.version, build: null,
    source_repositories: [{ ...repo, role: 'shell', mount_path: '' }],
  })) as never, undefined, { explicit: true });
  assert.equal(conversation.workspace_path, '/new-946');
  assert.equal(conversation.version, '9.4.6');
});

test('换学员后继续追问不从旧问题解析平台和版本', async () => {
  const conversation = makeConversation('uid=410001 安卓 7.105.0');
  const first = conversation.messages[0]!;
  conversation.messages.push({ ...first, id:'second', content:'uid=410002 登录黑屏' },
    { ...first, id:'third', content:'继续' });
  let calls = 0;
  await prepareConversationSource(conversation, '继续', async () => { calls++; return {}; });
  assert.equal(calls, 0);
  assert.equal(conversation.platform, null);
  assert.equal(conversation.version, null);
});

test('跨行日志与多设备版本差异不再触发轮前正则换绑；未绑定首轮仍按当前提问预绑', async () => {
  const { prepareRoundStartSource } = await import('../src/capabilities/prepare-source.js');
  const conversation = makeConversation('鸿蒙 4.8.0 播放失败');
  const repo = {repository_id:'app',repository_name:'app',requested_ref:'4.8.0',resolved_commit:'a'.repeat(40)};
  Object.assign(conversation,repo,{workspace_path:'/old',platform:'harmony',version:'4.8.0',build:'18',
    source_repositories:[{...repo,role:'shell',mount_path:''}]});
  const requests: Array<[string | null, string | null]> = [];
  const bind = async (input:{version:string|null;build:string|null}) => {
    requests.push([input.version,input.build]);
    throw new Error('missing');
  };
  for (const content of ['报障写 4.8.0，另一台设备日志实际 4.9.0', '报障写 4.8.0 build 18，设备日志实际\n4.9.0，为什么失败？']) {
    await prepareRoundStartSource({conversation,bind,content});
    assert.equal(conversation.workspace_path,'/old');
    assert.equal(conversation.version,'4.8.0');
  }
  assert.equal(requests.length, 0, '已完整绑定时轮首零重绑调用');

  const fresh = makeConversation('鸿蒙 4.9.0 播放失败');
  await prepareRoundStartSource({ conversation: fresh, bind: (async (input: {version:string|null;build:string|null}) => {
    requests.push([input.version, input.build]);
    return { ...repo, workspace_path: '/ws-fresh', platform: 'harmony', version: input.version };
  }) as never, content: '鸿蒙 4.9.0 播放失败' });
  assert.equal(fresh.workspace_path, '/ws-fresh');
  assert.equal(fresh.version, '4.9.0');
});
