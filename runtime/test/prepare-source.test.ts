import assert from 'node:assert/strict';
import test from 'node:test';

import { prepareConversationSource } from '../src/capabilities/prepare-source.js';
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

test('绑定失败转 limitation 时保留 H5 挂载口径条目（整体替换只换绑定类条目）', async () => {
  // 完整绑定 + iOS 缺组件 → 轮首会尝试补齐重绑；bind 抛错进入 catch 分支。
  const conversation = makeConversation('iOS 7.106.0 学而思app 绘本打不开');
  conversation.platform = 'ios';
  conversation.workspace_path = '/tmp/ws-ios';
  conversation.repository_id = 'reg-ios-shell';
  conversation.resolved_commit = 'c'.repeat(40);
  conversation.source_repositories = [{
    repository_id: 'reg-ios-shell', repository_name: 'group/ios-shell',
    requested_ref: 'release-7.106.0', resolved_commit: 'c'.repeat(40), role: 'shell', mount_path: '',
  }];
  conversation.source_limitations = [
    'H5 仓「英语绘本」(english_book)挂载为 master 分支 HEAD 快照（commit aaaaaaaa，提交于 2026-11-29），滚动发布无版本对齐，属近似现场，请按问题时间核对分支提交历史后再下结论。',
  ];
  await prepareConversationSource(conversation, conversation.messages[0]!.content, async () => {
    throw new Error('git clone timeout');
  });
  assert.ok(
    conversation.source_limitations.some((value) => value.startsWith('H5 仓「英语绘本」(english_book)')),
    'H5 挂载口径条目必须保留',
  );
  assert.ok(conversation.source_limitations.some((value) => value.includes('git clone timeout')));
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

test('明确纠正版本会解除旧快照和 build，重绑失败也不会回落旧代码；对比题保持原绑定', async () => {
  const { prepareRoundStartSource } = await import('../src/capabilities/prepare-source.js');
  const conversation = makeConversation('安卓 9.4.5 回放超时');
  const repo = { repository_id: 'app', repository_name: 'app', resolved_commit: 'a'.repeat(40), requested_ref: '9.4.5' };
  Object.assign(conversation, repo, {
    workspace_path: '/old', platform: 'android', version: '9.4.5', build: '11',
    source_repositories: [{ ...repo, role: 'shell', mount_path: '' }],
  });
  let requested: unknown;
  const bind = async (input: unknown) => { requested = input; throw new Error('missing'); };
  await prepareRoundStartSource({ conversation, bind, content: '对比一下，切换到 9.4.6 是否也会出现？' });
  assert.equal(conversation.workspace_path, '/old');
  assert.equal(requested, undefined);
  await prepareRoundStartSource({ conversation, bind, content: '补充一下，手机用的是 9.4.6。请重新核实。' });
  assert.equal((requested as any)?.version, '9.4.6');
  assert.equal(conversation.version, '9.4.6');
  assert.equal(conversation.build, null);
  assert.equal(conversation.workspace_path, null);
  assert.deepEqual(conversation.source_repositories, []);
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

test('跨行日志明确纠正报障版本后丢弃旧构建，其他设备或无关快照不自动切换', async () => {
  const { prepareRoundStartSource } = await import('../src/capabilities/prepare-source.js');
  const conversation = makeConversation('鸿蒙 4.8.0 播放失败');
  const repo = {repository_id:'app',repository_name:'app',requested_ref:'4.8.0',resolved_commit:'a'.repeat(40)};
  Object.assign(conversation,repo,{workspace_path:'/old',platform:'harmony',version:'4.8.0',build:'18',
    source_repositories:[{...repo,role:'shell',mount_path:''}]});
  const requests: unknown[] = [];
  const bind = async (input:{version:string|null;build:string|null}) => {
    requests.push([input.version,input.build]);
    throw new Error('missing');
  };
  for (const content of ['报障写 4.8.0，另一台设备日志实际 4.9.0','报障写 4.7.0，日志实际 4.9.0']) {
    await prepareRoundStartSource({conversation,bind,content});
    assert.equal(conversation.workspace_path,'/old');
  }
  await prepareRoundStartSource({conversation,bind,content:'报障写 4.8.0 build 18，设备日志实际\n4.9.0，为什么失败？'});
  assert.deepEqual(requests,[['4.9.0',null]]);
  assert.equal(conversation.version,'4.9.0');
  assert.equal(conversation.build,null);
  assert.equal(conversation.workspace_path,null);
});
