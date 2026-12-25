import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildSourceScopeRoute,
  SourceRouteTracker,
  SourceScopeRouteRuntime,
  wrapListToolWithRoute,
  wrapOutlineToolWithRoute,
  wrapReadToolWithRoute,
  wrapSearchToolWithRoute,
  wrapSymbolSearchToolWithRoute,
  wrapTraceToolWithRoute,
} from '../src/diagnosis/source-scope-router.js';

const SWIFT_FILES = [
  'XesAppMain/XesAppMain/Swift/Common/UIView+ex.swift',
  'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift',
  'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
];

test('通用模块路由只根据题目标识符和文件结构生成，并保留缩减比例', () => {
  const route = buildSourceScopeRoute(
    '请列出 XesAppSettingViewController 中 setMode 的所有调用位置。',
    SWIFT_FILES,
  );
  assert.equal(route.applicable, true);
  assert.equal(route.hit, true);
  assert.equal(route.applied, false);
  assert.equal(route.scopeKind, 'component');
  assert.equal(route.componentPath, 'XesAppMain');
  assert.equal(route.componentName, 'XesAppMain');
  assert.match(route.componentDescription, /XesAppSettingViewController/);
  assert.equal(route.pageRoute, null);
  assert.equal(route.pageFallbackReason, 'no_page_candidates');
  assert.equal(route.scopePath, 'XesAppMain');
  assert.equal(route.totalFiles, 3);
  assert.equal(route.candidateFiles, 3);
  assert.equal(route.reason, 'no_reduction');
});

test('同一模块内有多文件来源时路由缩小到模块范围，不含调用边字段', () => {
  const files = [
    'apphome/src/main/java/a/CommonRequestParam.java',
    'apphome/src/main/java/a/RequestParamUtils.java',
    'ucenter/src/main/java/b/LocalCache.java',
    'common_ktx/src/main/java/c/Helper.java',
  ];
  const route = buildSourceScopeRoute(
    'CommonRequestParam.getSign() 调用的 generateSignIno 来自哪个类？',
    files,
  );
  assert.equal(route.hit, true);
  assert.equal(route.applied, true);
  assert.equal(route.scopePath, 'apphome');
  assert.equal(route.scopeKind, 'component');
  assert.equal(route.componentPath, 'apphome');
  assert.equal(route.pageRoute, null);
  assert.equal(route.pageFallbackReason, 'no_page_candidates');
  assert.deepEqual(route.scopeFiles, [
    'apphome/src/main/java/a/CommonRequestParam.java',
    'apphome/src/main/java/a/RequestParamUtils.java',
  ]);
  assert.equal(route.candidateFiles, 2);
  assert.equal(route.totalFiles, 4);
  assert.equal(route.scopeKind, 'component');
  assert.equal('edges' in route, false);
  assert.equal('callers' in route, false);
});

test('无结构命中或多个模块时不强行路由，并给出回退原因', () => {
  const none = buildSourceScopeRoute('请说明 UnknownSymbol 的行为。', SWIFT_FILES);
  assert.equal(none.hit, false);
  assert.equal(none.applied, false);
  assert.equal(none.reason, 'no_structural_match');

  const multiple = buildSourceScopeRoute('请比较 CommonRequestParam 和 LocalCache 的实现。', [
    'apphome/src/main/java/a/CommonRequestParam.java',
    'ucenter/src/main/java/b/LocalCache.java',
  ]);
  assert.equal(multiple.hit, true);
  assert.equal(multiple.applied, false);
  assert.equal(multiple.reason, 'multiple_modules');
});

test('搜索包装器只在路由命中且模型使用宽泛 glob 时收窄范围', async () => {
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: 'CommonRequestParam.getSign() 调用的 generateSignIno 来自哪个类？',
    enabled: true,
    tracker,
    rawTools: {
      list_project_files: {
        execute: async () => [
          'apphome/src/main/java/a/CommonRequestParam.java',
          'apphome/src/main/java/a/RequestParamUtils.java',
          'ucenter/src/main/java/b/LocalCache.java',
        ],
      },
    },
  });
  const calls: Array<Record<string, unknown>> = [];
  const original = {
    execute: async (args: Record<string, unknown>, _context: unknown) => {
      calls.push(args);
      return { result: { matches: [], file_glob: args.file_glob } };
    },
  };
  const wrapped = wrapSearchToolWithRoute(original, runtime);
  await wrapped.execute!({ query: 'generateSignIno' }, {});
  await wrapped.execute!({ query: 'generateSignIno', file_glob: 'apphome/src/main/java/a/CommonRequestParam.java' }, {});
  assert.equal(calls[0]?.file_glob, 'apphome/**/*');
  assert.deepEqual(calls[0]?.allowed_files, [
    'apphome/src/main/java/a/CommonRequestParam.java',
    'apphome/src/main/java/a/RequestParamUtils.java',
  ]);
  assert.equal(calls[1]?.file_glob, 'apphome/src/main/java/a/CommonRequestParam.java');
  assert.equal('allowed_files' in (calls[1] ?? {}), false);
  const state = tracker.state();
  assert.equal(state.hit, true);
  assert.equal(state.searchCalls, 2);
  assert.equal(state.narrowedSearches, 1);
  assert.equal(state.hiddenCalls, 1);
});

test('路由包装器在文件列表不可用时原样回退文本搜索', async () => {
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: 'XesAppSettingViewController.prepareData 的调用位置',
    enabled: true,
    tracker,
    rawTools: {},
  });
  const calls: Array<Record<string, unknown>> = [];
  const wrapped = wrapSearchToolWithRoute({
    execute: async (args: Record<string, unknown>, _context: unknown) => {
      calls.push(args);
      return { matches: [] };
    },
  }, runtime);
  await wrapped.execute!({ query: 'prepareData' }, {});
  assert.deepEqual(calls[0], { query: 'prepareData' });
  assert.equal(tracker.state().fallbackReason, 'list_files_unavailable');
});

test('route_ast 的 trace 包装器按路由范围过滤调用行，空结果保留原始候选', async () => {
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: 'XCLScanPermissions 被哪些类调用？',
    enabled: true,
    tracker,
    rawTools: {
      list_project_files: {
        execute: async () => [
          'XesAppBusinessService/Classes/Scan/XCLScanPermissions.m',
          'XesAppBusinessService/Classes/Scan/XCLScanEngine.m',
          'XesAppBusinessService/Classes/XesAI/CameraManager/XesAppAICameraManager.m',
          'XesAppConfigKit/Controller/Other.mm',
        ],
      },
    },
  });
  const result = {
    navigation: {
      locations: [
        { path: 'XesAppBusinessService/Classes/Scan/XCLScanEngine.m', qualified_name: 'a.b', call_line: 10 },
        { path: 'XesAppConfigKit/Controller/Other.mm', qualified_name: 'x.y', call_line: 20 },
      ],
      callees: [],
    },
  };
  const wrapped = wrapTraceToolWithRoute({ execute: async (_args: Record<string, unknown>, _context: unknown) => result }, runtime);
  const filtered = await wrapped.execute!({ function_name: 'p' }, {}) as {
    navigation: { locations: Array<Record<string, unknown>> };
  };
  assert.equal(filtered.navigation.locations.length, 1);
  assert.equal(filtered.navigation.locations[0]?.path, 'XesAppBusinessService/Classes/Scan/XCLScanEngine.m');
  assert.equal(tracker.state().traceCalls, 1);
  assert.equal(tracker.state().traceNonempty, 1);
  assert.equal(tracker.state().traceKeptRows, 1);
  assert.equal(tracker.state().traceRemovedRows, 1);
});

test('路由范围与调用行完全不重叠时保留原始 trace，并记录回退原因', async () => {
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: 'XCLScanPermissions 被哪些类调用？',
    enabled: true,
    tracker,
    rawTools: {
      list_project_files: {
        execute: async () => [
          'XesAppBusinessService/Classes/Scan/XCLScanPermissions.m',
          'XesAppConfigKit/Controller/Other.mm',
        ],
      },
    },
  });
  const original = {
    navigation: {
      locations: [{ path: 'XesAppConfigKit/Controller/Other.mm', qualified_name: 'x.y', call_line: 20 }],
      callees: [],
    },
  };
  const wrapped = wrapTraceToolWithRoute({ execute: async (_args: Record<string, unknown>, _context: unknown) => original }, runtime);
  const returned = await wrapped.execute!({ function_name: 'p' }, {}) as typeof original & { source_scope?: Record<string, unknown> };
  assert.deepEqual(returned.navigation, original.navigation);
  assert.equal(returned.source_scope?.trace_filtered, false);
  assert.equal(tracker.state().traceFallbackReasons.includes('route_empty'), true);
});


test('显式窄 glob 保留原范围且 route_applied 不计入，并记录 explicit_scope_preserved', async () => {
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: 'CommonRequestParam.getSign() 调用的 generateSignIno 来自哪个类？',
    enabled: true,
    tracker,
    rawTools: {
      list_project_files: {
        execute: async () => [
          'apphome/src/main/java/a/CommonRequestParam.java',
          'apphome/src/main/java/a/RequestParamUtils.java',
          'ucenter/src/main/java/b/LocalCache.java',
        ],
      },
    },
  });
  const calls: Array<Record<string, unknown>> = [];
  const wrapped = wrapSearchToolWithRoute({
    execute: async (args: Record<string, unknown>, _ctx: unknown) => {
      calls.push(args);
      return { matches: [] };
    },
  }, runtime);
  await wrapped.execute!({ query: 'generateSignIno', file_glob: 'apphome/src/main/java/a/CommonRequestParam.java' }, {});
  assert.equal(calls[0]?.file_glob, 'apphome/src/main/java/a/CommonRequestParam.java');
  const state = tracker.state();
  assert.equal(state.applied, false);
  assert.equal(state.narrowedSearches, 0);
  assert.equal(state.fallbackReason, 'explicit_scope_preserved');
});

test('Pods 下的组件按 Pod 归组，组件内 Page 页面再缩小为页面子路由', () => {
  const files = [
    'Pods/Alpha/Alpha Swift/Pages/Home/HomePage.swift',
    'Pods/Alpha/Alpha Swift/Pages/Home/HomePageView.swift',
    'Pods/Alpha/Alpha Swift/Common/AlphaBase.swift',
    'Pods/Beta/Beta Swift/Pages/Other/OtherPage.swift',
  ];
  const route = buildSourceScopeRoute('请分析 Alpha 的 HomePage 页面实现。', files);
  assert.equal(route.hit, true);
  assert.equal(route.applied, true);
  assert.equal(route.componentPath, 'Pods/Alpha');
  assert.equal(route.componentName, 'Alpha');
  assert.match(route.componentDescription, /HomePage/);
  assert.equal(route.scopeKind, 'page');
  assert.equal(route.scopePath, 'Pods/Alpha/Alpha Swift/Pages/Home');
  assert.equal(route.candidateFiles, 2);
  // VC/Controller naming must not become a page sub-route.
  const vc = buildSourceScopeRoute('Alpha HomeViewController 实现', [
    'Pods/Alpha/Alpha Swift/Home/HomeViewController.swift',
    'Pods/Alpha/Alpha Swift/Home/HomeCell.swift',
    'Pods/Alpha/Alpha Swift/Common/AlphaBase.swift',
  ]);
  assert.equal(vc.scopeKind, 'component');
  assert.equal(vc.pageRoute, null);
});

test('trace 结果没有被实际删行时不计为 route_applied，并记录 no_rows_removed', async () => {
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: 'XCLScanPermissions 被哪些类调用？',
    enabled: true,
    tracker,
    rawTools: {
      list_project_files: {
        execute: async () => [
          'XesAppBusinessService/Classes/Scan/XCLScanPermissions.m',
          'XesAppBusinessService/Classes/Scan/XCLScanEngine.m',
          'XesAppConfigKit/Controller/Other.mm',
        ],
      },
    },
  });
  const original = {
    navigation: {
      locations: [{ path: 'XesAppBusinessService/Classes/Scan/XCLScanEngine.m', qualified_name: 'a.b', call_line: 10 }],
      callees: [],
    },
  };
  const wrapped = wrapTraceToolWithRoute({ execute: async (_args: Record<string, unknown>, _ctx: unknown) => original }, runtime);
  const returned = await wrapped.execute!({ function_name: 'p' }, {}) as typeof original & { source_scope?: Record<string, unknown> };
  assert.deepEqual(returned.navigation, original.navigation);
  assert.equal(returned.source_scope?.trace_filtered, false);
  assert.equal(tracker.state().applied, false);
  assert.equal(tracker.state().traceFallbackReasons.includes('no_rows_removed'), true);
});

test('静态路由表提供组件业务描述，结构文件仍参与匹配', () => {
  const table = [{ name: 'XesAppMain', business: '学而思 iOS 主业务组件（首页/设置/主框架）' }];
  const route = buildSourceScopeRoute(
    '请列出 XesAppSettingViewController 的 setMode 调用位置。',
    SWIFT_FILES,
    table,
  );
  assert.equal(route.hit, true);
  assert.equal(route.componentPath, 'XesAppMain');
  assert.equal(route.componentDescription, '学而思 iOS 主业务组件（首页/设置/主框架）');
});

test('静态路由表 page.source 映射到快照文件后，路由缩小到具体页面文件', () => {
  const files = [
    'XesMine/src/main/ets/components/mainpage/MineTabPage.ets',
    'XesMine/src/main/ets/components/mainpage/MineHelper.ets',
    'XesMine/src/main/ets/components/settings/pages/SettingsPage.ets',
    'XesMine/src/main/ets/components/settings/pages/AccountPage.ets',
    'XesMine/src/main/ets/components/settings/pages/PrivacyPage.ets',
    'XesMine/src/main/ets/components/settings/pages/NoticePage.ets',
    'XesMine/src/main/ets/components/settings/pages/LanguagePage.ets',
    'XesMine/src/main/ets/components/settings/pages/PhonePage.ets',
    'XesHomePage/src/main/ets/pages/HomePage.ets',
  ];
  const table = [{
    name: 'XesMine',
    business: '我的：个人中心与我的 Tab',
    pages: [{
      name: 'MineTabPage',
      kind: 'tab',
      route: 'talxesapp://Main/Mine',
      source: 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets:53',
    }],
  }];
  const route = buildSourceScopeRoute('请分析 MineTabPage 的实现，属于 XesMine 的我的页面。', files, table);
  assert.equal(route.hit, true);
  assert.equal(route.applied, true);
  assert.equal(route.componentPath, 'XesMine');
  assert.equal(route.scopeKind, 'page');
  assert.equal(route.pageRoute, 'talxesapp://Main/Mine');
  assert.equal(route.scopePath, 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets');
  assert.deepEqual(route.scopeFiles, ['XesMine/src/main/ets/components/mainpage/MineTabPage.ets']);
  assert.equal(route.fileGlob, 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets');
  assert.equal(route.candidateFiles, 1);

  // 题目同时出现组件名和页面名时，仍需优先选具体页面而不是 pages/ 目录。
  const named = buildSourceScopeRoute('XesMine 的 MineTabPage 如何实现？', files, table);
  assert.equal(named.scopeKind, 'page');
  assert.equal(named.scopePath, 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets');
  assert.equal(named.pageRoute, 'talxesapp://Main/Mine');
});

test('静态路由表页面 source 不在快照中时回退组件范围并记录 page_source_unavailable', () => {
  const files = [
    'XesMine/src/main/ets/components/mainpage/MineHelper.ets',
    'XesHomePage/src/main/ets/pages/HomePage.ets',
  ];
  const table = [{
    name: 'XesMine',
    business: '我的：个人中心与我的 Tab',
    pages: [{ name: 'MineTabPage', kind: 'tab', route: 'talxesapp://Main/Mine', source: 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets:53' }],
  }];
  const route = buildSourceScopeRoute('XesMine 的 MineTabPage 如何实现？', files, table);
  assert.equal(route.hit, true);
  assert.equal(route.componentPath, 'XesMine');
  assert.equal(route.scopeKind, 'component');
  assert.equal(route.pageRoute, null);
  assert.equal(route.pageFallbackReason, 'page_source_unavailable');
});

test('纯中文 prompt 可通过路由表页面 aliases 命中组件与具体页面', () => {
  const files = [
    'XesCourseCenter/src/main/ets/components/view/course/SelectCoursePatternPage.ets',
    'XesCourseCenter/src/main/ets/components/view/course/SubjectCoursePage.ets',
    'XesCourseCenter/src/main/ets/components/view/course/SelectCourseDiscountPage.ets',
  ];
  const table = [{
    name: 'XesCourseCenter',
    business: '课程中心：课程列表/详情、选课、调课',
    pages: [{
      name: 'SelectCoursePatternPage',
      kind: 'page',
      route: 'talxesapp://xes/course/SelectCoursePatternPage',
      source: 'XesCourseCenter/src/main/ets/components/view/course/SelectCoursePatternPage.ets:44',
      aliases: ['选课班级列表', '班级列表'],
    }],
  }];
  const route = buildSourceScopeRoute('选课班级列表页数据加载卡顿，怎么排查？', files, table);
  assert.equal(route.applicable, true);
  assert.equal(route.hit, true);
  assert.equal(route.applied, true);
  assert.equal(route.componentName, 'XesCourseCenter');
  assert.equal(route.scopeKind, 'page');
  assert.equal(route.scopePath, 'XesCourseCenter/src/main/ets/components/view/course/SelectCoursePatternPage.ets');
  assert.equal(route.pageRoute, 'talxesapp://xes/course/SelectCoursePatternPage');
});

const DEP_PAGE = 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets';
const DEP_HELPER = 'XesMine/src/main/ets/components/mainpage/MineHelper.ets';
const DEP_DEEP = 'XesMine/src/main/ets/common/DeepUtil.ets';
const DEP_UNRELATED = 'XesMine/src/main/ets/components/mainpage/UnrelatedHelper.ets';
const DEP_OTHER_COMPONENT = 'XesHomePage/src/main/ets/pages/HomePage.ets';

const DEP_FILES = [DEP_PAGE, DEP_HELPER, DEP_DEEP, DEP_UNRELATED, DEP_OTHER_COMPONENT];
const DEP_TABLE = [{
  name: 'XesMine',
  business: '我的：个人中心与我的 Tab',
  pages: [{
    name: 'MineTabPage',
    kind: 'tab',
    route: 'talxesapp://Main/Mine',
    source: 'XesMine/src/main/ets/components/mainpage/MineTabPage.ets:12',
  }],
}];
const DEP_CONTENT: Record<string, string> = {
  [DEP_PAGE]: [
    "1: import { loadMine } from './MineHelper';",
    '2: @Component',
    '3: export struct MineTabPage {',
    '4:   build() { loadMine(); }',
    '5: }',
  ].join('\n'),
  [DEP_HELPER]: [
    "1: import { deepLoad } from '../../common/DeepUtil';",
    '2: export function loadMine() { return deepLoad(); }',
  ].join('\n'),
  [DEP_DEEP]: '1: export function deepLoad() { return true; }',
};

function createDependencyRuntime() {
  const tracker = new SourceRouteTracker(true);
  const hiddenReads: string[] = [];
  const runtime = new SourceScopeRouteRuntime({
    question: '请分析 XesMine 的 MineTabPage 页面实现。',
    enabled: true,
    tracker,
    routeTable: DEP_TABLE,
    rawTools: {
      list_project_files: { execute: async () => DEP_FILES },
      read_project_file: {
        execute: async (args: Record<string, unknown>) => {
          const path = String(args.relative_path ?? '');
          hiddenReads.push(path);
          const content = DEP_CONTENT[path];
          if (!content) return { status: 'failed' };
          return { result: { path, content } };
        },
      },
    },
  });
  return { runtime, tracker, hiddenReads };
}

test('页面 import 沿同组件展开最多 3 跳依赖，allowedFiles 不包含无关文件', async () => {
  const { runtime, tracker, hiddenReads } = createDependencyRuntime();
  const decision = await runtime.prepare();
  assert.equal(decision.scopeKind, 'page');
  assert.deepEqual(decision.scopeFiles, [DEP_PAGE]);
  assert.deepEqual(decision.dependencyFiles, [DEP_DEEP, DEP_HELPER]);
  assert.deepEqual(decision.allowedFiles, [DEP_PAGE, DEP_DEEP, DEP_HELPER]);
  assert.equal(decision.allowedFiles.includes(DEP_UNRELATED), false);
  assert.equal(decision.allowedFiles.includes(DEP_OTHER_COMPONENT), false);
  // 隐藏读取：list 1 次 + 页面 1 次 + 两跳依赖各读取 1 次。
  assert.deepEqual(hiddenReads, [DEP_PAGE, DEP_HELPER, DEP_DEEP]);
  assert.equal(tracker.state().hiddenCalls, 4);
  assert.equal(tracker.state().dependencyFiles, 2);
  assert.equal(runtime.isAllowedPath(DEP_PAGE), true);
  assert.equal(runtime.isAllowedPath(DEP_HELPER), true);
  assert.equal(runtime.isAllowedPath(DEP_DEEP), true);
  assert.equal(runtime.isAllowedPath(DEP_UNRELATED), false);
  assert.equal(runtime.isAllowedPath(DEP_OTHER_COMPONENT), false);
  const context = runtime.navigationContext();
  assert.equal(context?.componentName, 'XesMine');
  assert.equal(context?.pageName, 'MineTabPage');
  assert.equal(context?.pageRoute, 'talxesapp://Main/Mine');
  assert.equal(context?.pageSource, DEP_PAGE);
  assert.deepEqual(context?.allowedFiles, [DEP_PAGE, DEP_DEEP, DEP_HELPER]);
  assert.deepEqual(context?.dependencyFiles, [DEP_DEEP, DEP_HELPER]);
});

test('list/read/symbol/outline/trace 包装器按路由范围工作并记录观测', async () => {
  const { runtime, tracker } = createDependencyRuntime();
  const listCalls: Array<Record<string, unknown>> = [];
  const listWrapped = wrapListToolWithRoute({
    execute: async (args: Record<string, unknown>, _context: unknown) => {
      listCalls.push(args);
      return DEP_FILES;
    },
  }, runtime);
  const listed = await listWrapped.execute!({ pattern: '**/*' }, {}) as unknown as { files: string[]; source_scope: Record<string, unknown> };
  assert.equal(listCalls[0]?.pattern, 'XesMine/**/*');
  assert.deepEqual(listCalls[0]?.allowed_files, [DEP_PAGE, DEP_DEEP, DEP_HELPER]);
  assert.deepEqual(listed.files, [DEP_PAGE, DEP_HELPER, DEP_DEEP]);
  assert.equal(listed.source_scope.scope_kind, 'page');
  assert.deepEqual(listed.source_scope.dependency_files, [DEP_DEEP, DEP_HELPER]);

  const readCalls: Array<Record<string, unknown>> = [];
  const readWrapped = wrapReadToolWithRoute({
    execute: async (args: Record<string, unknown>, _context: unknown) => {
      readCalls.push(args);
      return { echo: args.relative_path };
    },
  }, runtime);
  const readPage = await readWrapped.execute!({ relative_path: DEP_PAGE }, {});
  const readOutside = await readWrapped.execute!({ relative_path: DEP_UNRELATED }, {});
  assert.deepEqual((readPage as { echo: string }).echo, DEP_PAGE);
  assert.deepEqual((readOutside as { echo: string }).echo, DEP_UNRELATED);
  assert.equal((readPage as unknown as { source_scope: Record<string, unknown> }).source_scope.out_of_scope_read, false);
  assert.equal((readOutside as unknown as { source_scope: Record<string, unknown> }).source_scope.out_of_scope_read, true);
  assert.equal((readOutside as unknown as { source_scope: Record<string, unknown> }).source_scope.out_of_scope_reason, 'outside_allowed_files');
  assert.equal(readCalls.length, 2);
  assert.equal(tracker.state().readCalls, 2);
  assert.equal(tracker.state().outOfScopeReads, 1);
  assert.equal(tracker.state().outOfScopeReadReasons, 'outside_allowed_files:1');

  const symbolCalls: Array<Record<string, unknown>> = [];
  const symbolWrapped = wrapSymbolSearchToolWithRoute({
    execute: async (args: Record<string, unknown>, _context: unknown) => {
      symbolCalls.push(args);
      return { matches: ['ok'] };
    },
  }, runtime);
  const symbolResult = await symbolWrapped.execute!({ query: 'loadMine' }, {}) as { matches: string[]; source_scope: Record<string, unknown> };
  assert.deepEqual(symbolResult.matches, ['ok']);
  assert.equal(symbolResult.source_scope.scope_applied_to_tool, true);
  await symbolWrapped.execute!({ query: 'x', file_pattern: 'XesHomePage/**/*' }, {});
  await symbolWrapped.execute!({ query: 'x', file_pattern: DEP_PAGE }, {});
  assert.equal(symbolCalls[0]?.file_pattern, 'XesMine/**/*');
  assert.deepEqual(symbolCalls[0]?.allowed_files, [DEP_PAGE, DEP_DEEP, DEP_HELPER]);
  assert.equal(symbolCalls[1]?.file_pattern, 'XesHomePage/**/*');
  assert.equal(symbolCalls[2]?.file_pattern, DEP_PAGE);
  assert.equal(tracker.state().symbolSearchCalls, 3);
  assert.equal(tracker.state().outOfScopeSymbolSearches, 1);
  assert.equal(tracker.state().explicitScopePreservedCalls, 2);
  assert.equal(tracker.state().allowedFilesPassedCalls, 2);

  const outlineResult = { navigation: { symbols: [] } };
  const outlineWrapped = wrapOutlineToolWithRoute({
    execute: async (_args: Record<string, unknown>, _context: unknown) => outlineResult,
  }, runtime);
  const outlineInside = await outlineWrapped.execute!({ relative_path: DEP_PAGE }, {}) as { navigation: unknown; source_scope: Record<string, unknown> };
  const outlineOutside = await outlineWrapped.execute!({ relative_path: DEP_UNRELATED }, {}) as { navigation: unknown; source_scope: Record<string, unknown> };
  assert.deepEqual(outlineInside.navigation, outlineResult.navigation);
  assert.deepEqual(outlineOutside.navigation, outlineResult.navigation);
  assert.equal(outlineInside.source_scope.out_of_scope_read, false);
  assert.equal(outlineOutside.source_scope.out_of_scope_read, true);
  assert.equal(outlineOutside.source_scope.out_of_scope_reason, 'outside_allowed_files');
  assert.equal(tracker.state().outlineCalls, 2);
  assert.equal(tracker.state().outOfScopeOutlines, 1);

  const traceWrapped = wrapTraceToolWithRoute({
    execute: async (_args: Record<string, unknown>, _context: unknown) => ({
      navigation: {
        locations: [
          { path: DEP_PAGE, qualified_name: 'page', call_line: 1 },
          { path: DEP_HELPER, qualified_name: 'helper', call_line: 2 },
          { path: DEP_DEEP, qualified_name: 'deep', call_line: 3 },
          { path: DEP_UNRELATED, qualified_name: 'unrelated', call_line: 4 },
          { path: DEP_OTHER_COMPONENT, qualified_name: 'other', call_line: 5 },
        ],
        callees: [],
      },
    }),
  }, runtime);
  const traced = await traceWrapped.execute!({ function_name: 'loadMine' }, {}) as {
    navigation: { locations: Array<{ path: string }> };
  };
  assert.deepEqual(traced.navigation.locations.map(row => row.path), [DEP_PAGE, DEP_HELPER, DEP_DEEP]);
  assert.equal(tracker.state().traceCalls, 1);
  assert.equal(tracker.state().traceKeptRows, 3);
  assert.equal(tracker.state().traceRemovedRows, 2);
  assert.equal(tracker.state().listCalls, 1);
  assert.equal(tracker.state().listFilteredCalls, 1);
  assert.equal(tracker.state().dependencyFiles, 2);
});

test('ObjC 头文件依赖会带出同目录实现，并由实现继续展开 ViewModel 头/实现', async () => {
  const page = 'XesAppCourseCenter/Classes/Page/Page.m';
  const wrapperH = 'XesAppCourseCenter/Classes/Page/XesWrapper.h';
  const baseH = 'XesAppCourseCenter/Classes/Page/XesBase.h';
  const baseM = 'XesAppCourseCenter/Classes/Page/XesBase.m';
  const vmH = 'XesAppCourseCenter/Classes/ViewModel/XesAppCourseViewModel.h';
  const vmM = 'XesAppCourseCenter/Classes/ViewModel/XesAppCourseViewModel.m';
  const unrelated = 'XesAppCourseCenter/Classes/Other/Other.m';
  const files = [page, wrapperH, baseH, baseM, vmH, vmM, unrelated];
  const content: Record<string, string> = {
    [page]: '1: #import "XesWrapper.h"\n2: @implementation Page\n3: @end',
    [wrapperH]: '1: #import "XesBase.h"\n2: @interface XesWrapper : NSObject\n3: @end',
    [baseH]: '1: @interface XesBase : NSObject\n2: @end',
    [baseM]: '1: #import "XesBase.h"\n2: @implementation XesBase\n3: - (void)load { XesAppCourseViewModel *vm = nil; }\n4: @end',
    [vmH]: '1: @interface XesAppCourseViewModel : NSObject\n2: @end',
    [vmM]: '1: @implementation XesAppCourseViewModel\n2: @end',
    [unrelated]: '1: @implementation Other\n2: @end',
  };
  const calls: string[] = [];
  const runtime = new SourceScopeRouteRuntime({
    question: '学而思 iOS 选课班级列表页数据加载卡顿',
    enabled: true,
    tracker: new SourceRouteTracker(true),
    routeTable: [{
      name: 'XesAppCourseCenter',
      business: '课程中心',
      pages: [{ name: 'Page', source: `${page}:1`, route: 'talxesapp://Main/Page', aliases: ['选课班级列表'] }],
    }],
    rawTools: {
      list_project_files: { execute: async () => files },
      read_project_file: { execute: async (args: Record<string, unknown>) => {
        const path = String(args.relative_path ?? '');
        calls.push(path);
        return { result: { path, content: content[path] ?? '' } };
      } },
    },
  });
  const decision = await runtime.prepare();
  assert.equal(decision.scopeKind, 'page');
  assert.deepEqual(decision.allowedFiles, [page, baseH, baseM, wrapperH, vmH, vmM]);
  assert.equal(decision.allowedFiles.includes(unrelated), false);
});

const MODULE_FILES = [
  'XesOrder/src/main/ets/crossReport/CrossReportListPage.ets',
  'XesOrder/src/main/ets/crossReport/CrossReportHelper.ets',
  'XesOrder/src/main/ets/order/OrderDetailPage.ets',
  'atc_course/src/main/ets/crossReport/CourseCrossReportPage.ets',
  'atc_course/src/main/ets/course/CourseHelper.ets',
  'XesMine/src/main/ets/components/mainpage/MineTabPage.ets',
];

const CROSS_REPORT_MODULE = {
  id: 'cross-report',
  name: '跨报',
  aliases: ['跨报', '跨报模块', '跨报逻辑', 'CrossReport'],
  business: '跨报：订单与课程跨报逻辑',
  platforms: {
    harmony: {
      components: ['XesOrder'],
      pages: [{
        name: 'CrossReportListPage',
        component: 'XesOrder',
        source: 'XesOrder/src/main/ets/crossReport/CrossReportListPage.ets:12',
        route: 'talxesapp://order/CrossReportListPage',
        role: 'entry',
        summary: '跨报入口页',
      }],
      summary: '鸿蒙端跨报入口',
    },
    android: {
      components: ['atc_course'],
      pages: [{ name: 'CourseCrossReportPage', component: 'atc_course' }],
      summary: '安卓端跨报入口',
    },
    ios: {
      components: ['SomeIosPod'],
      aliases: ['cross report'],
      summary: 'iOS 端跨报入口',
    },
  },
};

test('中文模块 alias 命中时提升为模块级范围，覆盖快照中存在的多端组件文件', () => {
  const route = buildSourceScopeRoute('帮我梳理一下跨报模块的逻辑', MODULE_FILES, undefined, [CROSS_REPORT_MODULE]);
  assert.equal(route.applicable, true);
  assert.equal(route.hit, true);
  assert.equal(route.applied, true);
  assert.equal(route.scopeKind, 'module');
  assert.equal(route.moduleId, 'cross-report');
  assert.equal(route.moduleName, '跨报');
  assert.equal(route.componentName, '跨报');
  assert.equal(route.componentDescription, '跨报：订单与课程跨报逻辑');
  assert.equal(route.moduleDescription, '跨报：订单与课程跨报逻辑');
  assert.equal(route.componentPath, null);
  assert.equal(route.pageName, '跨报');
  assert.equal(route.pageRoute, null);
  // 跨组件且无共同目录：不伪造单页 glob，使用逻辑范围标签。
  assert.equal(route.fileGlob, null);
  assert.equal(route.scopePath, 'cross-report');
  assert.equal(route.candidateFiles, 5);
  assert.equal(route.totalFiles, 6);
  const expected = MODULE_FILES.filter(file => !file.startsWith('XesMine/')).sort();
  assert.deepEqual(route.scopeFiles, expected);
  assert.deepEqual(route.allowedFiles, expected);
  assert.equal(route.allowedFiles.some(file => file.startsWith('XesMine/')), false);
  assert.equal(route.allowedFiles.some(file => file.startsWith('XesOrder/')), true);
  assert.equal(route.allowedFiles.some(file => file.startsWith('atc_course/')), true);
  assert.equal(route.reason, 'none');
});

test('单组件模块使用组件 glob；跨组件模块有共同目录时用共同目录 glob 且不越界放行', async () => {
  const single = buildSourceScopeRoute('帮我梳理一下跨报模块的逻辑', MODULE_FILES, undefined, [{
    id: 'cross-report-single',
    name: '跨报',
    aliases: ['跨报模块'],
    business: '跨报订单逻辑',
    platforms: { harmony: { components: ['XesOrder'] } },
  }]);
  assert.equal(single.scopeKind, 'module');
  assert.equal(single.componentPath, 'XesOrder');
  assert.equal(single.scopePath, 'XesOrder');
  assert.equal(single.fileGlob, 'XesOrder/**/*');
  assert.equal(single.allowedFiles.some(file => file.startsWith('atc_course/')), false);

  const podFiles = [
    'Pods/Alpha/CrossReport/AlphaPage.swift',
    'Pods/Alpha/Other/AlphaOther.swift',
    'Pods/Beta/CrossReport/BetaPage.swift',
    'Pods/Gamma/Other/GammaOther.swift',
  ];
  const tracker = new SourceRouteTracker(true);
  const runtime = new SourceScopeRouteRuntime({
    question: '帮我梳理一下跨报模块的逻辑',
    enabled: true,
    tracker,
    routeModules: [{
      id: 'cross-report-pod',
      name: '跨报',
      aliases: ['跨报'],
      business: '跨报 Pod 逻辑',
      platforms: { ios: { components: ['Alpha', 'Beta'] } },
    }],
    rawTools: {
      list_project_files: { execute: async () => podFiles },
    },
  });
  const decision = await runtime.prepare();
  assert.equal(decision.scopeKind, 'module');
  assert.equal(decision.componentPath, null);
  assert.equal(decision.fileGlob, 'Pods/**/*');
  assert.equal(decision.scopePath, 'Pods');
  assert.deepEqual(decision.allowedFiles, [
    'Pods/Alpha/CrossReport/AlphaPage.swift',
    'Pods/Alpha/Other/AlphaOther.swift',
    'Pods/Beta/CrossReport/BetaPage.swift',
  ]);
  assert.equal(runtime.isAllowedPath('Pods/Alpha/CrossReport/AlphaPage.swift'), true);
  assert.equal(runtime.isAllowedPath('Pods/Beta/CrossReport/BetaPage.swift'), true);
  // 共同目录中的无关组件不得因为 scopePath 前缀被放行。
  assert.equal(runtime.isAllowedPath('Pods/Gamma/Other/GammaOther.swift'), false);
  const moduleContext = runtime.navigationContext();
  assert.equal(moduleContext?.moduleId, 'cross-report-pod');
  assert.equal(moduleContext?.moduleName, '跨报');
  assert.equal(moduleContext?.pageName, '跨报');
  assert.equal(moduleContext?.pageSource, null);
  assert.deepEqual(moduleContext?.allowedFiles, decision.allowedFiles);
  const moduleState = tracker.state();
  assert.equal(moduleState.moduleId, 'cross-report-pod');
  assert.equal(moduleState.moduleName, '跨报');
  assert.equal(moduleState.moduleDescription, '跨报 Pod 逻辑');
  assert.equal(moduleState.scopeKind, 'module');

  const listCalls: Array<Record<string, unknown>> = [];
  const listWrapped = wrapListToolWithRoute({
    execute: async (args: Record<string, unknown>, _context: unknown) => {
      listCalls.push(args);
      return podFiles;
    },
  }, runtime);
  const listed = await listWrapped.execute!({ pattern: '**/*' }, {}) as unknown as { files: string[]; source_scope: Record<string, unknown> };
  // 多组件模块无单一 componentPath：不改写 pattern，但下传 allowed_files 并过滤结果到 allowedFiles。
  assert.equal(listCalls[0]?.pattern, '**/*');
  assert.deepEqual(listCalls[0]?.allowed_files, decision.allowedFiles);
  assert.deepEqual(listed.files, decision.allowedFiles);
  assert.equal(listed.source_scope.scope_kind, 'module');
  assert.equal(tracker.state().listFilteredCalls, 1);
  assert.equal(tracker.state().listScopedCalls, 1);
  assert.equal(tracker.state().allowedFilesPassedCalls, 1);
  assert.equal(tracker.state().applied, true);

  const readWrapped = wrapReadToolWithRoute({
    execute: async (args: Record<string, unknown>, _context: unknown) => ({ echo: args.relative_path }),
  }, runtime);
  await readWrapped.execute!({ relative_path: 'Pods/Alpha/CrossReport/AlphaPage.swift' }, {});
  await readWrapped.execute!({ relative_path: 'Pods/Gamma/Other/GammaOther.swift' }, {});
  assert.equal(tracker.state().readCalls, 2);
  assert.equal(tracker.state().outOfScopeReads, 1);

  const traceResult = {
    navigation: {
      locations: podFiles.map((path, index) => ({ path, qualified_name: `q${index}`, call_line: index + 1 })),
      callees: [],
    },
  };
  const traceWrapped = wrapTraceToolWithRoute({
    execute: async (_args: Record<string, unknown>, _context: unknown) => traceResult,
  }, runtime);
  const filtered = await traceWrapped.execute!({ function_name: 'x' }, {}) as {
    navigation: { locations: Array<{ path: string }> };
  };
  assert.deepEqual(filtered.navigation.locations.map(row => row.path), decision.allowedFiles);
  assert.equal(tracker.state().traceKeptRows, 3);
  assert.equal(tracker.state().traceRemovedRows, 1);
});

test('模块 alias 命中但快照无对应组件时回退组件路由并记录 module_unavailable', () => {
  const fallbackFiles = [
    'XesOrder/src/main/ets/crossReport/CrossReportListPage.ets',
    'XesOrder/src/main/ets/order/OrderDetailPage.ets',
    'XesMine/src/main/ets/components/mainpage/MineTabPage.ets',
  ];
  const missingModule = {
    id: 'cross-report',
    name: '跨报',
    aliases: ['跨报模块'],
    platforms: { harmony: { components: ['XesNotInSnapshot'] } },
  };
  const route = buildSourceScopeRoute('跨报模块 XesOrder 的实现逻辑', fallbackFiles, undefined, [missingModule]);
  assert.equal(route.hit, true);
  assert.equal(route.applied, true);
  assert.equal(route.scopeKind, 'component');
  assert.equal(route.componentPath, 'XesOrder');
  assert.equal(route.componentName, 'XesOrder');
  assert.equal(route.moduleId, null);
  assert.equal(route.moduleName, null);
  assert.equal(route.reason, 'module_unavailable');
  assert.deepEqual(route.scopeFiles, [
    'XesOrder/src/main/ets/crossReport/CrossReportListPage.ets',
    'XesOrder/src/main/ets/order/OrderDetailPage.ets',
  ]);
});

test('模块 alias 不会误命中不含 alias 的问题', () => {
  const files = [
    'XesOrder/src/main/ets/order/OrderDetailPage.ets',
    'XesMine/src/main/ets/components/mainpage/MineTabPage.ets',
  ];
  const route = buildSourceScopeRoute('请说明 XesOrder 的订单实现逻辑', files, undefined, [{
    id: 'cross-report',
    name: '跨报',
    aliases: ['跨报模块', 'CrossReport'],
    platforms: { harmony: { components: ['XesOrder'] } },
  }]);
  assert.equal(route.hit, true);
  assert.equal(route.scopeKind, 'component');
  assert.equal(route.componentPath, 'XesOrder');
  assert.equal(route.moduleId, null);
  assert.equal(route.moduleName, null);
  assert.equal(route.reason, 'none');
  assert.equal(route.allowedFiles.some(file => file.startsWith('XesMine/')), false);
});

test('ontology 范围对象记录 manifest 页面置信度、主文件、依赖边与 shared 分类', async () => {
  const { runtime } = createDependencyRuntime();
  const decision = await runtime.prepare();
  assert.equal(decision.ontologyAvailable, true);
  assert.equal(decision.routeConfidence, 'high');
  assert.equal(decision.manifestSource, 'route_table');
  assert.deepEqual(decision.primaryFiles, [DEP_PAGE]);
  assert.deepEqual(decision.dependencyFiles, [DEP_DEEP, DEP_HELPER]);
  assert.deepEqual(decision.sharedFiles, [DEP_DEEP, DEP_HELPER]);
  assert.equal(decision.dependencyHops, 2);
  assert.ok(decision.dependencyEdges.some(edge =>
    edge.from === DEP_PAGE && edge.to === DEP_HELPER && edge.type === 'import' && edge.hop === 1));
  assert.ok(decision.dependencyEdges.some(edge =>
    edge.from === DEP_HELPER && edge.to === DEP_DEEP && edge.type === 'import' && edge.hop === 2));
  assert.deepEqual(decision.dependencyEdgeCounts, { import: 2 });
  assert.equal(decision.externalOrUnknown.length, 0);
  const state = (await runtime.prepare(), runtime.navigationContext());
  assert.equal(state?.routeConfidence, 'high');
  assert.equal(state?.manifestSource, 'route_table');
  assert.equal(state?.sharedFiles?.length, 2);
});

test('没有页面 manifest 时按文件名/目录结构回退，置信度为 medium', () => {
  const files = [
    'Pods/Alpha/Alpha Swift/Pages/Home/HomePage.swift',
    'Pods/Alpha/Alpha Swift/Pages/Home/HomePageView.swift',
    'Pods/Alpha/Alpha Swift/Common/AlphaBase.swift',
    'Pods/Beta/Beta Swift/Pages/Other/OtherPage.swift',
  ];
  const route = buildSourceScopeRoute('请分析 Alpha 的 HomePage 页面实现。', files);
  assert.equal(route.scopeKind, 'page');
  assert.equal(route.routeConfidence, 'medium');
  assert.equal(route.manifestSource, 'structural');
  assert.equal(route.pageFallbackReason, 'none');
});

test('页面 manifest 存在多个同分匹配时回退到组件范围并记录 page_ambiguous', () => {
  const files = [
    'XesMine/src/main/ets/pages/DetailOnePage.ets',
    'XesMine/src/main/ets/pages/DetailTwoPage.ets',
    'XesOther/src/main/ets/pages/OtherPage.ets',
  ];
  const route = buildSourceScopeRoute('请说明XesMine 详情页的实现逻辑', files, [{
    name: 'XesMine',
    business: '我的',
    pages: [
      { name: 'DetailOnePage', route: 'talxesapp://mine/detail1', source: 'XesMine/src/main/ets/pages/DetailOnePage.ets:1', aliases: ['详情页'] },
      { name: 'DetailTwoPage', route: 'talxesapp://mine/detail2', source: 'XesMine/src/main/ets/pages/DetailTwoPage.ets:1', aliases: ['详情页'] },
    ],
  }]);
  assert.equal(route.hit, true);
  assert.equal(route.scopeKind, 'component');
  assert.equal(route.pageFallbackReason, 'page_ambiguous');
  assert.equal(route.scopePath, 'XesMine');
  assert.equal(route.routeConfidence, 'medium');
  assert.equal(route.manifestSource, 'structural');
});

test('依赖闭包最多 3 跳，并记录每类边来源；超过 3 跳的文件不自动纳入', async () => {
  const page = 'XesDemo/pages/DemoPage.ets';
  const files = [
    page,
    'XesDemo/lib/First.ets',
    'XesDemo/lib/Second.ets',
    'XesDemo/lib/Third.ets',
    'XesDemo/lib/Fourth.ets',
    'XesDemo/other/OtherPage.ets',
  ];
  const content: Record<string, string> = {
    [page]: "1: import { first } from '../lib/First';",
    'XesDemo/lib/First.ets': "1: import { second } from './Second';",
    'XesDemo/lib/Second.ets': "1: import { third } from './Third';",
    'XesDemo/lib/Third.ets': "1: import { fourth } from './Fourth';",
    'XesDemo/lib/Fourth.ets': '1: export const fourth = 1;',
  };
  const runtime = new SourceScopeRouteRuntime({
    question: '请分析 DemoPage 的实现',
    enabled: true,
    tracker: new SourceRouteTracker(true),
    routeTable: [{
      name: 'XesDemo',
      business: '示例',
      pages: [{ name: 'DemoPage', route: 'demo://page', source: `${page}:1`, aliases: ['DemoPage'] }],
    }],
    rawTools: {
      list_project_files: { execute: async () => files },
      read_project_file: { execute: async (args: Record<string, unknown>) => {
        const path = String(args.relative_path ?? '');
        return { result: { path, content: content[path] ?? '' } };
      } },
    },
  });
  const decision = await runtime.prepare();
  assert.equal(decision.dependencyHops, 3);
  assert.equal(decision.allowedFiles.includes('XesDemo/lib/Third.ets'), true);
  assert.equal(decision.allowedFiles.includes('XesDemo/lib/Fourth.ets'), false);
  assert.equal(decision.dependencyFiles.includes('XesDemo/lib/Fourth.ets'), false);
  assert.deepEqual(decision.dependencyEdgeCounts, { import: 3 });
  assert.equal(decision.dependencyEdges.every(edge => edge.hop >= 1 && edge.hop <= 3), true);
});

test('ObjC 头文件同名实现和标识符依赖分别记录为 objc_header_impl / identifier 边', async () => {
  const page = 'XesAppCourseCenter/Classes/Page/Page.m';
  const wrapperH = 'XesAppCourseCenter/Classes/Page/XesWrapper.h';
  const baseH = 'XesAppCourseCenter/Classes/Page/XesBase.h';
  const baseM = 'XesAppCourseCenter/Classes/Page/XesBase.m';
  const vmH = 'XesAppCourseCenter/Classes/ViewModel/XesAppCourseViewModel.h';
  const vmM = 'XesAppCourseCenter/Classes/ViewModel/XesAppCourseViewModel.m';
  const files = [page, wrapperH, baseH, baseM, vmH, vmM];
  const content: Record<string, string> = {
    [page]: '1: #import "XesWrapper.h"\n2: @implementation Page\n3: @end',
    [wrapperH]: '1: #import "XesBase.h"\n2: @interface XesWrapper : NSObject\n3: @end',
    [baseH]: '1: @interface XesBase : NSObject\n2: @end',
    [baseM]: '1: #import "XesBase.h"\n2: @implementation XesBase\n3: - (void)load { XesAppCourseViewModel *vm = nil; }\n4: @end',
    [vmH]: '1: @interface XesAppCourseViewModel : NSObject\n2: @end',
    [vmM]: '1: @implementation XesAppCourseViewModel\n2: @end',
  };
  const runtime = new SourceScopeRouteRuntime({
    question: '学而思 iOS 选课班级列表页数据加载卡顿',
    enabled: true,
    tracker: new SourceRouteTracker(true),
    routeTable: [{
      name: 'XesAppCourseCenter',
      business: '课程中心',
      pages: [{ name: 'Page', source: `${page}:1`, route: 'talxesapp://Main/Page', aliases: ['选课班级列表'] }],
    }],
    rawTools: {
      list_project_files: { execute: async () => files },
      read_project_file: { execute: async (args: Record<string, unknown>) => {
        const path = String(args.relative_path ?? '');
        return { result: { path, content: content[path] ?? '' } };
      } },
    },
  });
  const decision = await runtime.prepare();
  const types = new Set(decision.dependencyEdges.map(edge => edge.type));
  assert.equal(types.has('include'), true);
  assert.equal(types.has('objc_header_impl'), true);
  assert.equal(types.has('identifier'), true);
  assert.ok(decision.dependencyEdges.some(edge => edge.from === wrapperH && edge.to === baseM && edge.type === 'objc_header_impl'));
  assert.ok(decision.dependencyEdges.some(edge => edge.from === baseM && edge.to === vmH && edge.type === 'identifier'));
  assert.equal(decision.dependencyEdges.every(edge => Boolean(edge.source)), true);
});

test('公共依赖只在被页面或依赖明确引用时纳入；未引用不出现在 allowedFiles', async () => {
  const page = 'XesDemo/pages/DemoPage.ets';
  const otherPage = 'XesDemo/pages/OtherPage.ets';
  const common = 'XesDemo/common/CommonUtil.ets';
  const files = [page, otherPage, common];
  let content: Record<string, string> = {
    [page]: '1: export struct DemoPage { build() {} }',
    [otherPage]: "1: import { util } from '../common/CommonUtil';",
    [common]: '1: export function util() { return 1; }',
  };
  const make = () => new SourceScopeRouteRuntime({
    question: '请分析 DemoPage 的实现',
    enabled: true,
    tracker: new SourceRouteTracker(true),
    routeTable: [{
      name: 'XesDemo',
      business: '示例',
      pages: [{ name: 'DemoPage', route: 'demo://page', source: `${page}:1`, aliases: ['DemoPage'] }],
    }],
    rawTools: {
      list_project_files: { execute: async () => files },
      read_project_file: { execute: async (args: Record<string, unknown>) => {
        const path = String(args.relative_path ?? '');
        return { result: { path, content: content[path] ?? '' } };
      } },
    },
  });
  const unreferenced = await make().prepare();
  assert.equal(unreferenced.scopeKind, 'page');
  assert.equal(unreferenced.allowedFiles.includes(common), false);
  assert.equal(unreferenced.sharedFiles.length, 0);

  content = {
    [page]: "1: import { util } from '../common/CommonUtil';\n2: export struct DemoPage { build() { util(); } }",
    [otherPage]: '1: export struct OtherPage { build() {} }',
    [common]: '1: export function util() { return 1; }',
  };
  const referenced = await make().prepare();
  assert.equal(referenced.allowedFiles.includes(common), true);
  assert.deepEqual(referenced.sharedFiles, [common]);
  assert.ok(referenced.dependencyEdges.some(edge => edge.from === page && edge.to === common && edge.type === 'import'));
});

test('动态 import/require 与外部依赖不自动纳入依赖闭包，记录为 external_or_unknown', () => {
  const page = 'XesDemo/pages/DemoPage.ets';
  const dynamicFile = 'XesDemo/lib/DynamicHelper.ets';
  const externalFile = 'XesDemo/lib/ExternalWidget.ets';
  const files = [page, dynamicFile, externalFile, 'XesDemo/pages/OtherPage.ets'];
  const runtime = new SourceScopeRouteRuntime({
    question: '请分析 DemoPage 的实现',
    enabled: true,
    tracker: new SourceRouteTracker(true),
    routeTable: [{
      name: 'XesDemo',
      business: '示例',
      pages: [{ name: 'DemoPage', route: 'demo://page', source: `${page}:1`, aliases: ['DemoPage'] }],
    }],
    rawTools: {
      list_project_files: { execute: async () => files },
      read_project_file: { execute: async (args: Record<string, unknown>) => {
        const path = String(args.relative_path ?? '');
        if (path !== page) return { result: { path, content: '1: export const x = 1;' } };
        return { result: { path, content: [
          '1: const mod = import("./DynamicHelper");',
          '2: const pkg = require("ExternalWidget");',
          '3: export const el = createElement(pkg);',
        ].join('\n') } };
      } },
    },
  });
  return runtime.prepare().then(decision => {
    assert.equal(decision.allowedFiles.includes(dynamicFile), false);
    assert.equal(decision.allowedFiles.includes(externalFile), false);
    assert.ok(decision.externalOrUnknown.some(item => item.kind === 'dynamic' && item.spec.includes('DynamicHelper')));
    assert.ok(decision.externalOrUnknown.some(item => item.kind === 'dynamic' && item.spec.includes('ExternalWidget')));
  });
});
