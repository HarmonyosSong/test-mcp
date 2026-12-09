import assert from 'node:assert/strict';
import test from 'node:test';

import { bindingHistoryOf, evidencedPlatformsOf, mentionedPlatforms, platformRepositoryIndexOf, sourceActivityPlatformsOf } from '../src/diagnosis/source-binding.js';

/** 平台词提取与绑定史（终稿校验与 eval 规则门共用口径）。 */

test('mentionedPlatforms：鸿蒙/iOS/安卓词归一化提取', () => {
  assert.deepEqual([...mentionedPlatforms('鸿蒙和 iOS 上入参怎么给')].sort(), ['harmony', 'ios']);
  assert.deepEqual([...mentionedPlatforms('HarmonyOS 与安卓、android 都闪退')].sort(), ['android', 'harmony']);
  assert.equal(mentionedPlatforms('帮我查下学员信息').size, 0);
  assert.equal(mentionedPlatforms('').size, 0);
});

test('bindingHistoryOf：bound/bound_compare 记成功，unresolved 只记尝试，同端先败后成算成功', () => {
  const steps = [
    { tool: 'prepare_source', arguments_summary: '{"platform":"android"}', result_summary: '{"status":"unresolved","limitation":"version_ambiguous"}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"android","form_factor":"phone"}', result_summary: '{"status":"bound"}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"ios"}', result_summary: '{"status":"bound_compare","compare":{"platform":"ios"}}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"harmony"}', result_summary: '{"status":"unresolved"}' },
    { tool: 'read_project_file', arguments_summary: '{}', result_summary: '…' },
  ];
  const history = bindingHistoryOf(steps);
  assert.deepEqual([...history.attempted].sort(), ['android', 'harmony', 'ios']);
  assert.deepEqual([...history.bound].sort(), ['android', 'ios']);
});

test('bindingHistoryOf：文本解析路径（args 无 platform）由会话主绑定兜底', () => {
  const steps = [
    { tool: 'prepare_source', arguments_summary: '{}', result_summary: '{"status":"bound"}' },
  ];
  const history = bindingHistoryOf(steps, { platform: 'android', workspace_path: '/snapshots/x' });
  assert.deepEqual([...history.bound], ['android']);
  // 会话无绑定时文本路径不算成功
  assert.equal(bindingHistoryOf(steps, { platform: null, workspace_path: null }).bound.size, 0);
});

test('mentionedPlatforms：三端/3端/多端/各端等集合词展开为全三端（不点名也算提及）', () => {
  const all = ['android', 'harmony', 'ios'];
  assert.deepEqual([...mentionedPlatforms('帮我梳理一下详细三端跨续报的逻辑')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('3端入参怎么给')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('多端对比一下实现')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('各端的报名入参差异')].sort(), all);
  // 两端/双端不点名无法确定是哪两端，不展开
  assert.equal(mentionedPlatforms('两端实现有什么差异').size, 0);
  // 显式点名优先且不受集合词干扰
  assert.deepEqual([...mentionedPlatforms('鸿蒙和 iOS 两端')].sort(), ['harmony', 'ios']);
});

// ===== 审计修复 #3：集合词与显式词并集 + 词表扩充 =====

test('mentionedPlatforms：「鸿蒙等多端」并集展开全三端（显式不吞集合词）', () => {
  const all = ['android', 'harmony', 'ios'];
  assert.deepEqual([...mentionedPlatforms('鸿蒙等多端的逻辑')].sort(), all);
  assert.deepEqual([...mentionedPlatforms('iOS、安卓等各端入参差异')].sort(), all);
});

test('mentionedPlatforms：词表扩充——三个端/三平台/全平台/各平台/多平台/所有端/英文/繁体', () => {
  const all = ['android', 'harmony', 'ios'];
  for (const q of ['三个端的实现逻辑', '三平台对比', '全平台入参', '各平台差异', '多平台梳理', '所有端', '全部端', 'three platforms logic', 'all platforms']) {
    assert.deepEqual([...mentionedPlatforms(q)].sort(), all, `q=${q}`);
  }
  assert.deepEqual([...mentionedPlatforms('鴻蒙和蘋果的差異')].sort(), ['harmony', 'ios']);
});

test('mentionedPlatforms：「两端/双端」与显式词混用仍不展开', () => {
  assert.deepEqual([...mentionedPlatforms('鸿蒙和 iOS 两端')].sort(), ['harmony', 'ios']);
  assert.equal(mentionedPlatforms('双端差异').size, 0);
});

// ===== 审计修复 #8：绑定史含 compare_sources + roundBound 区分本轮真绑 =====

test('bindingHistoryOf：已挂载 compare_sources 计入可用绑定 bound/attempted', () => {
  const history = bindingHistoryOf([], {
    platform: 'harmony',
    workspace_path: '/snapshots/harmony',
    compare_sources: {
      ios: { platform: 'ios' } as never,
      android: { platform: 'android' } as never,
    },
  });
  assert.deepEqual([...history.bound].sort(), ['android', 'harmony', 'ios']);
  assert.deepEqual([...history.attempted].sort(), ['android', 'harmony', 'ios']);
  // 本轮没调 prepare_source → roundBound 为空（守卫不触发，避免多轮对比误打回）
  assert.equal(history.roundBound.size, 0);
});

test('bindingHistoryOf：roundBound 只记本轮 prepare_source 真绑成功', () => {
  const steps = [
    { tool: 'prepare_source', arguments_summary: '{"platform":"harmony"}', result_summary: '{"status":"bound"}' },
    { tool: 'prepare_source', arguments_summary: '{"platform":"android"}', result_summary: '{"status":"bound_compare"}' },
  ];
  const history = bindingHistoryOf(steps, { platform: 'harmony', workspace_path: '/x' });
  assert.deepEqual([...history.roundBound].sort(), ['android', 'harmony']);
  assert.deepEqual([...history.bound].sort(), ['android', 'harmony']);
});

// ===== 审计修复 #2：追问轮继承最近一条含平台词的用户消息 scope =====

import { inheritPlatformScope } from '../src/diagnosis/source-binding.js';

test('inheritPlatformScope：本轮无平台词的追问继承最近含平台词的历史提问', () => {
  // 最近一条是「三端」→ 继承全三端
  assert.deepEqual([...mentionedPlatforms(inheritPlatformScope('继续', ['帮我梳理三端跨续报的逻辑']))].sort(), ['android', 'harmony', 'ios']);
  // 最近一条含平台词优先：harmony 比更早的三端更近 → 继承 harmony
  assert.deepEqual([...mentionedPlatforms(inheritPlatformScope('那另一端呢', ['三端逻辑', '鸿蒙端怎么实现']))].sort(), ['harmony']);
});

test('inheritPlatformScope：本轮已含平台词则用自己的 scope，不继承', () => {
  const prior = ['三端跨报逻辑'];
  assert.deepEqual([...mentionedPlatforms(inheritPlatformScope('只看鸿蒙端', prior))].sort(), ['harmony']);
});

test('inheritPlatformScope：无历史平台词时原样返回', () => {
  assert.equal(inheritPlatformScope('继续', ['查学员信息', '你好']), '继续');
  assert.equal(inheritPlatformScope('三端逻辑', []), '三端逻辑');
});

test('platformRepositoryIndexOf：主绑与对照端仓库归属索引（含组件仓）', () => {
  const index = platformRepositoryIndexOf({
    platform: 'harmony',
    repository_id: 'repo-main',
    source_repositories: [{ repository_id: 'repo-main' }, { repository_id: 'repo-comp-a' }],
    compare_sources: {
      ios: { repository_id: 'repo-ios', source_repositories: [{ repository_id: 'repo-ios-sub' }] },
      android: { repository_id: 'repo-android', source_repositories: [] },
    },
  });
  assert.equal(index.main.platform, 'harmony');
  assert.ok(index.main.repositoryIds.has('repo-comp-a'));
  assert.ok(index.compare.ios?.has('repo-ios-sub'));
  assert.ok(index.compare.android?.has('repo-android'));
});

test('evidencedPlatformsOf：只计读取/搜索观测按 repository_id 归属；日志/协查/无归属不计', () => {
  const index = platformRepositoryIndexOf({
    platform: 'harmony',
    repository_id: 'repo-main',
    source_repositories: [],
    compare_sources: {
      ios: { repository_id: 'repo-ios', source_repositories: [] },
      android: { repository_id: 'repo-android', source_repositories: [] },
    },
  });
  const entries = [
    { source: 'mcp:read_project_file', source_context: { repository_id: 'repo-main' } },
    { source: 'mcp:search_project_text', source_context: { repository_id: 'repo-ios' } },
    { source: 'mcp:parse_hilog', source_context: { repository_id: 'repo-android' } },
    { source: 'compass:consult_compass' },
    { source: 'mcp:read_project_file' },
  ];
  assert.deepEqual([...evidencedPlatformsOf(entries, index)].sort(), ['harmony', 'ios']);
});

test('sourceActivityPlatformsOf：completed 读取/搜索按 target 归属；compare 归本轮真绑对照端；failed/list 不计', () => {
  const roundBound = new Set(['harmony', 'ios', 'android'] as const);
  const steps = [
    { tool: 'read_project_file', status: 'completed', arguments_summary: '{"target":"harmony"}' },
    { tool: 'search_project_text', status: 'completed', arguments_summary: '{"target":"ios"}' },
    { tool: 'search_project_text', status: 'completed', arguments_summary: '{"target":"compare"}' },
    { tool: 'list_project_files', status: 'completed', arguments_summary: '{"target":"android"}' },
  ];
  assert.deepEqual([...sourceActivityPlatformsOf(steps, 'harmony', roundBound)].sort(), ['android', 'harmony', 'ios']);
  const failedOnly = [{ tool: 'read_project_file', status: 'failed', arguments_summary: '{"target":"android"}' }];
  assert.deepEqual([...sourceActivityPlatformsOf(failedOnly, 'harmony', roundBound)], []);
  const incident = [{ tool: 'read_project_file', status: 'completed', arguments_summary: '{"target":"incident"}' }];
  assert.deepEqual([...sourceActivityPlatformsOf(incident, 'harmony', roundBound)], ['harmony']);
  const omitted = [{ tool: 'search_project_text', status: 'completed', arguments_summary: '{}' }];
  assert.deepEqual([...sourceActivityPlatformsOf(omitted, 'harmony', roundBound)], ['harmony']);
});
