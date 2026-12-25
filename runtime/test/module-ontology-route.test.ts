import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { parse } from 'yaml';

import { buildSourceScopeRoute } from '../src/diagnosis/source-scope-router.js';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const doc = parse(readFileSync(resolve(repoRoot, 'route-tables/current.yaml'), 'utf8')) as {
  components: any[];
  modules: any[];
};

test('current.yaml 包含四个跨端模块 ontology，中文模块 prompt 命中模块 scope', () => {
  const ids = new Map((doc.modules ?? []).map(module => [module.name, module.id]));
  assert.equal(ids.get('跨报'), 'cross-report');
  assert.equal(ids.get('转班'), 'transfer-class');
  assert.equal(ids.get('调课'), 'course-adjust');
  assert.equal(ids.get('订单'), 'order');
  const transfer = doc.modules.find(module => module.id === 'transfer-class');
  const adjust = doc.modules.find(module => module.id === 'course-adjust');
  assert.equal((adjust.aliases ?? []).includes('转班'), false);
  assert.equal((adjust.aliases ?? []).includes('TransferClass'), false);
  assert.equal((transfer.aliases ?? []).includes('转班'), true);

  const files = [
    'XesOrder/src/main/ets/components/crossReport/CrossReportListPage.ets',
    'atc_course/src/main/java/com/tal/xes/business/atc/mvvm/crossreport/activity/CrossReportListActivity.kt',
    'XesAppCourseCenter/Classes/CrossReport/CrossReportList/Controller/XesAppCrossReportVC.m',
    'XesAppCourseCenter/Classes/TransferClass/MyCourse/ViewController/XesAppTCMyCourseController.m',
    'XesOrder/src/main/ets/components/orderBusiness/OrderDetailPage.ets',
    'purchase/src/main/java/com/tal/xes/business/purchase/mvp/order/activity/OrderPayActivity.java',
    'XesAppOrder/Classes/OrderBusiness/BuyRecord/Controller/XesAppBuyRecordViewController.m',
    'XesMine/src/main/ets/components/mainpage/MineTabPage.ets',
  ];
  for (const [prompt, moduleId] of [
    ['帮我梳理一下三端跨报模块的逻辑', 'cross-report'],
    ['帮我梳理一下三端转班模块的逻辑', 'transfer-class'],
    ['帮我梳理一下三端调课模块的逻辑', 'course-adjust'],
    ['帮我梳理一下三端订单模块的逻辑', 'order'],
  ] as const) {
    const route = buildSourceScopeRoute(prompt, files, doc.components, doc.modules);
    assert.equal(route.hit, true, prompt);
    assert.equal(route.scopeKind, 'module', prompt);
    assert.equal(route.moduleId, moduleId, prompt);
    assert.ok(route.allowedFiles.length > 0, prompt);
  }
});
