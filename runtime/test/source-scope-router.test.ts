import assert from 'node:assert/strict';
import test from 'node:test';

import {
  SourceRouteTracker,
  buildSourceScopeRoute,
  matchSourceRouteModule,
  type SourceRouteModuleHint,
} from '../src/diagnosis/source-scope-router.js';

const MODULES: SourceRouteModuleHint[] = [
  {
    id: 'order', name: '订单', aliases: ['订单', '订单模块', 'Order'],
    platforms: { harmony: { components: ['XesOrder'], pages: [{ name: 'OrderDetailPage', component: 'XesOrder' }] } },
  },
  {
    id: 'payment', name: '支付', aliases: ['支付', '收银台', 'Payment'],
    platforms: { android: { components: ['purchase'] }, harmony: { components: ['XesOrder'] } },
  },
  {
    id: 'course-adjust', name: '调课', aliases: ['调课', 'ChangeCourse', 'AdjustCourse'],
    platforms: { harmony: { components: ['XesCourseCenter'] } },
  },
];

test('matchSourceRouteModule：纯 ASCII 别名要求前缀词边界，避免子串误伤', () => {
  // ExchangeCourse = ex + ChangeCourse：前缀紧挨 'x'，不得误命中 ChangeCourse / course-adjust
  assert.equal(matchSourceRouteModule('ExchangeCoursePage 页面怎么加载数据', MODULES).module, null);
  assert.equal(matchSourceRouteModule('border 圆角样式怎么设置', MODULES).module, null);
  assert.equal(matchSourceRouteModule('determine 方法返回值', [{ id: 'mine', name: '个人中心', aliases: ['mine'] }]).module, null);
  assert.equal(matchSourceRouteModule('mine 页面怎么实现', [{ id: 'mine', name: '个人中心', aliases: ['mine'] }]).module?.id, 'mine');

  // 词首命中正常，驼峰后缀如 ChangeCoursePage 仍可命中
  assert.equal(matchSourceRouteModule('ChangeCoursePage 的调课逻辑', MODULES).module?.id, 'course-adjust');
  assert.equal(matchSourceRouteModule('用 Order 模块查一下订单', MODULES).module?.id, 'order');
  // 中文别名照常子串匹配
  assert.equal(matchSourceRouteModule('收银台支付拉不起来', MODULES).module?.id, 'payment');
});

test('matchSourceRouteModule：同长度跨模块别名歧义返回 module_ambiguous 而不乱猜', () => {
  const mods: SourceRouteModuleHint[] = [
    { id: 'a', name: '甲模块', aliases: ['Alpha'] },
    { id: 'b', name: '乙模块', aliases: ['Alpha'] },
  ];
  const m = matchSourceRouteModule('Alpha 的实现', mods);
  assert.equal(m.module, null);
  assert.equal(m.reason, 'module_ambiguous');
  const longest: SourceRouteModuleHint[] = [
    { id: 'a', name: '甲模块', aliases: ['订单'] },
    { id: 'b', name: '乙模块', aliases: ['订单详情'] },
  ];
  assert.equal(matchSourceRouteModule('看订单详情接口', longest).module?.id, 'b');
});

test('buildSourceScopeRoute：命中模块返回 module scope 与组件文件；非模块不再产出白名单 scope', () => {
  const files = [
    'XesOrder/src/main/ets/components/orderBusiness/OrderDetailPage.ets',
    'XesOrder/src/main/ets/components/orderBusiness/OrderListPage.ets',
    'XesCourseCenter/src/main/ets/search/SearchPage.ets',
    'components/purchase/purchase/src/main/java/com/tal/xes/PayActivity.kt',
  ];
  const order = buildSourceScopeRoute('订单模块逻辑怎么实现', files, undefined, MODULES);
  assert.equal(order.hit, true);
  assert.equal(order.scopeKind, 'module');
  assert.equal(order.moduleId, 'order');
  assert.ok(order.allowedFiles.length >= 2);
  assert.equal(order.totalFiles, 4);

  const nonModule = buildSourceScopeRoute('XesCourseCenter 里 SearchPage 搜索页怎么分页', files, undefined, MODULES);
  assert.equal(nonModule.hit, false);
  assert.equal(nonModule.applied, false);
  assert.equal(nonModule.scopeKind, null);
  assert.equal(nonModule.moduleId, null);
  assert.equal(nonModule.allowedFiles.length, 0);
});

test('SourceRouteTracker：兼容 tool_usage 遥测字段，过滤类计数恒为 0，记录隐藏索引开销', () => {
  const tracker = new SourceRouteTracker(true);
  tracker.recordHiddenCall(42);
  const decision = buildSourceScopeRoute('订单模块逻辑怎么实现', ['XesOrder/a.ets'], undefined, MODULES);
  tracker.setDecision(decision);
  const s = tracker.state();
  assert.equal(s.enabled, true);
  assert.equal(s.scopeKind, 'module');
  assert.equal(s.moduleId, 'order');
  assert.equal(s.hiddenCalls, 1);
  assert.equal(s.hiddenDurationMs, 42);
  assert.equal(s.narrowedSearches, 0);
  assert.equal(s.searchResultsFilteredRows, 0);
  assert.equal(s.readCalls, 0);
  assert.equal(s.allowedFilesPassedCalls, 0);

  const off = new SourceRouteTracker(false).state();
  assert.equal(off.enabled, false);
  assert.equal(off.fallbackReason, 'route_disabled');
});
