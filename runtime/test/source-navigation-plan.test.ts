import assert from 'node:assert/strict';
import test from 'node:test';

import { assessInvestigationScope } from '../src/diagnosis/investigation-scope.js';
import { investigationHint } from '../src/diagnosis/investigation-plan.js';
import {
  assessSourceNavigation,
  inspectNavigationResult,
  NavigationObservationTracker,
} from '../src/diagnosis/source-navigation-plan.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';

test('普通单文件查询不会收到导航建议', () => {
  for (const question of [
    '阅读 LocalCache.java 中 put 如何合并旧缓存并序列化？',
    'AppUtil.getKeyboardAvoidMode() 从哪里取得当前模式，返回什么值？',
    '这个分支的判断条件是什么？',
  ]) {
    const scope = assessInvestigationScope(question);
    const plan = assessSourceNavigation(question, scope);
    assert.equal(plan.suggested, false, question);
    assert.deepEqual(plan.kinds, [], question);
    assert.equal(plan.hint, '');
  }
});

test('五类导航相关问题会被识别并给出可选而非强制建议', () => {
  const cases: Array<[string, string]> = [
    ['请说明 AppUtil.isPortrait 跨文件调用到哪些类和方法，并沿着调用继续追踪到下一跳。', 'cross_file_call_chain'],
    ['请列出所有 setMode 调用所在行及其调用方。', 'caller_callee_enumeration'],
    ['这个调用链经过几层？请逐层追踪中间方法的多跳关系。', 'multi_hop_call_relation'],
    ['这个接口有哪些重载候选，动态派发时如何确定实际实现？', 'overload_or_dynamic_dispatch'],
    ['调用点和实现位置如何区分？请分别说明。', 'call_site_vs_implementation'],
    ['确认 testStackOverflow 是否被直接调用。', 'caller_callee_enumeration'],
    ['CommonRequestParam.getSign() 调用的 generateSignIno 实际来自哪个类？请说明它的静态导入来源。', 'cross_file_call_chain'],
  ];
  for (const [question, kind] of cases) {
    const plan = assessSourceNavigation(question, assessInvestigationScope(question));
    assert.equal(plan.suggested, true, question);
    assert.ok(plan.kinds.includes(kind as never), `${question}: ${plan.kinds.join(',')}`);
    assert.match(plan.hint, /可选/);
    assert.match(plan.hint, /非强制/);
    assert.match(plan.hint, /search_code_symbols|get_code_outline/);
    assert.match(plan.hint, /完整 qn/);
    assert.match(plan.hint, /trace_code_path/);
    assert.match(plan.hint, /read_project_file/);
    assert.match(plan.hint, /search_project_text/);
    assert.match(plan.hint, /空结果|解析失败|候选不明确/);
    assert.match(plan.hint, /也可以/);
  }
});

test('服务端契约和普通信息查询不注入源码导航建议', () => {
  const server = '后端接口 `/sign/get_code` 需要哪些请求参数？哪些调用方会传这些参数？';
  const serverScope = assessInvestigationScope(server);
  assert.equal(serverScope.scope, 'server_contract');
  assert.equal(assessSourceNavigation(server, serverScope).suggested, false);

  const outline = assessSourceNavigation('请列出所有 setMode 调用所在行。', assessInvestigationScope('请列出所有 setMode 调用所在行。'));
  assert.equal(outline.suggested, true);
  const hint = investigationHint({
    callsLeft: 10, failuresLeft: 5, observed: true, missing: [], logIncomplete: false,
    stalled: false, navigation: outline,
  });
  assert.match(hint, /可选导航建议/);
  assert.match(hint, /非强制/);
});

test('导航结果摘要识别空结果、解析失败、歧义与原始文件路径', () => {
  const empty = inspectNavigationResult('search_code_symbols', {
    navigation: {
      rows: [], cols: ['name', 'label', 'lines', 'qn', 'file'],
      scan: { parse_errors: 0 }, empty_result_hint: 'use search_project_text',
    },
  });
  assert.equal(empty.nonempty, false);
  assert.equal(empty.fallbackRecommended, true);

  const parseError = inspectNavigationResult('get_code_outline', {
    navigation: { rows: [], scan: { parse_errors: 1 }, file_path: 'Crash.mm' },
  });
  assert.equal(parseError.nonempty, false);
  assert.equal(parseError.parseFailure, true);
  assert.equal(parseError.fallbackRecommended, true);

  const ok = inspectNavigationResult('get_code_outline', {
    navigation: {
      file_path: 'ucenter/src/main/java/demo/LocalCache.java',
      cols: ['name', 'label', 'lines', 'qn'],
      rows: [['put', 'Method', '10-12', 'proj.demo.LocalCache.put']],
      scan: { parse_errors: 0 },
    },
  });
  assert.equal(ok.nonempty, true);
  assert.equal(ok.fallbackRecommended, false);
  assert.deepEqual(ok.paths, ['ucenter/src/main/java/demo/LocalCache.java']);
  assert.ok(ok.tokens.includes('put'));

  const ambiguous = inspectNavigationResult('trace_code_path', {
    navigation: {
      locations: [{ path: 'ui/Page.java', call_line: 12, name: 'start', resolution: 'lexical_candidate' }],
    },
  });
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.fallbackRecommended, true);
});

test('Java 类名空搜索进入文本定位、outline、qn 导航并回读源码', () => {
  const tracker = new NavigationObservationTracker();
  tracker.markSuggested();
  tracker.markNavigationCall('search_code_symbols');
  tracker.onNavigationResult('search_code_symbols', { query: 'LocalCache' }, {
    navigation: {
      rows: [], cols: ['name', 'label', 'lines', 'qn', 'file'],
      search_scope: 'callables_and_field_initializers_only; class/type declarations are not indexed',
      empty_result_hint: 'Use search_project_text then get_code_outline',
    },
  });
  tracker.onTextSearch('search_project_text', { query: 'class LocalCache' });
  assert.equal(tracker.state().fallbackToText, true);

  tracker.markNavigationCall('get_code_outline');
  tracker.onNavigationResult('get_code_outline', { relative_path: 'LocalCache.java' }, {
    navigation: {
      file_path: 'LocalCache.java',
      cols: ['name', 'label', 'lines', 'qn'],
      rows: [['put', 'Method', '10-12', 'proj.LocalCache.put']],
    },
  });
  tracker.markNavigationCall('trace_code_path');
  tracker.onNavigationResult('trace_code_path', { function_name: 'proj.LocalCache.put' }, {
    navigation: {
      locations: [{ path: 'AppCacheUtil.java', call_line: 57, name: 'put', qualified_name: 'proj.AppCacheUtil.put' }],
      callees: [],
    },
  });
  tracker.onRead('read_project_file', { relative_path: 'AppCacheUtil.java', start_line: 50, end_line: 70 }, {
    result: { path: 'AppCacheUtil.java', start_line: 50, end_line: 70, content: '57: put()' },
    evidence_refs: [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'source', source: 'mcp:read_project_file', location: 'AppCacheUtil.java:50' }],
  });
  const state = tracker.state();
  assert.equal(state.suggested, true);
  assert.equal(state.called, true);
  assert.equal(state.resultNonempty, true);
  assert.equal(state.followedByRead, true);
  assert.equal(tracker.claimUsed('判定：信息查询\nput 在 AppCacheUtil.java 第 57 行被调用 ev-aaaaaaaaaaaaaaaa', new Set(['ev-aaaaaaaaaaaaaaaa'])), true);
  assert.equal(tracker.claimUsed('判定：信息查询\nput 在 AppCacheUtil.java 第 57 行被调用', new Set()), false);
});

test('Objective-C++ 解析失败后自动保留文本搜索回退', () => {
  const tracker = new NavigationObservationTracker();
  tracker.markSuggested();
  tracker.markNavigationCall('get_code_outline');
  tracker.onNavigationResult('get_code_outline', { relative_path: 'Crash.mm' }, {
    navigation: { rows: [], file_path: 'Crash.mm', scan: { parse_errors: 1 } },
  });
  tracker.onTextSearch('search_project_text', { query: 'cppexceptionCrash' });
  tracker.onRead('read_project_file', { relative_path: 'Crash.mm', start_line: 160, end_line: 180 }, {
    result: { path: 'Crash.mm', start_line: 160, end_line: 180, content: '169: cppexceptionCrash' },
    evidence_refs: [{ id: 'ev-bbbbbbbbbbbbbbbb', kind: 'source', source: 'mcp:read_project_file', location: 'Crash.mm:160' }],
  });
  const state = tracker.state();
  assert.equal(state.called, true);
  assert.equal(state.resultNonempty, false);
  assert.equal(state.fallbackToText, true);
  assert.equal(state.followedByRead, false);
});

test('导航结果没有回读时不能作为最终证据', () => {
  const registry = new ObservationRegistry();
  const text = '判定：已定位\nLocalCache.put 的调用点是 AppCacheUtil.java 第 57 行。';
  const rejected = validateFinalAnswer(text, registry, {
    question: '请说明 LocalCache.put 的跨文件调用链',
    investigationScope: assessInvestigationScope('请说明 LocalCache.put 的跨文件调用链'),
    navigation: {
      suggested: true,
      called: true,
      resultNonempty: true,
      followedByRead: false,
      paths: ['AppCacheUtil.java'],
      tokens: ['put', 'AppCacheUtil'],
    },
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.feedback, /导航结果.*回读|read_project_file/);

  const tracker = new NavigationObservationTracker();
  tracker.markNavigationCall('trace_code_path');
  tracker.onNavigationResult('trace_code_path', { function_name: 'proj.put' }, {
    navigation: { locations: [{ path: 'AppCacheUtil.java', call_line: 57, name: 'put' }] },
  });
  assert.equal(tracker.state().followedByRead, false);
  assert.equal(tracker.claimUsed(text, new Set()), false);
});
