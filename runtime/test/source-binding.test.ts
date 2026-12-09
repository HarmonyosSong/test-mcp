import assert from 'node:assert/strict';
import test from 'node:test';

import { bindingHistoryOf, mentionedPlatforms } from '../src/diagnosis/source-binding.js';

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
