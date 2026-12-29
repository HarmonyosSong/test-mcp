import assert from 'node:assert/strict';
import test from 'node:test';

import { toolActionInfo, toolArgumentSubtitle, extractStringField } from '../src/components/chat/toolMeta.ts';
import {
  extractCodeBlocks,
  extractKeyValues,
  extractLogTable,
  extractMetrics,
  extractSearchResult,
  parseNumberedLines,
  extractPageCandidates,
  extractUploadedImageId,
} from '../src/components/chat/toolResultParsing.ts';

test('中文动作映射覆盖核心源码/日志/协查工具，未知工具给友好兜底', () => {
  assert.equal(toolActionInfo('ontology_map').title, '查看模块地图与代码菜单');
  assert.equal(toolActionInfo('ontology_read').title, '按方法读取源码');
  assert.equal(toolActionInfo('read_project_file').title, '读取源码文件');
  assert.equal(toolActionInfo('search_project_text').title, '搜索代码文本');
  assert.equal(toolActionInfo('search_both_logs').group, 'log');
  assert.equal(toolActionInfo('request_compass_followup').group, 'consult');
  assert.equal(typeof toolActionInfo('some_unmapped_tool').title, 'string');
});

test('截断带省略号的 arguments_summary 仍能提取关键参数生成中文副标', () => {
  const longArg = `{"items":null,"relative_path":"components/XesAppOrder/Classes/UserInfoCard.ets","start_line":100,"end_line":240,"pad":"${'x'.repeat(600)}`;
  assert.equal(extractStringField(longArg, 'relative_path'), 'components/XesAppOrder/Classes/UserInfoCard.ets');
  const sub = toolArgumentSubtitle('read_project_file', '调用 read_project_file', longArg);
  assert.ok(sub.includes('UserInfoCard.ets:100-240'), sub);

  const searchSub = toolArgumentSubtitle('search_project_text', '', '{"query":"talModifyTime","file_glob":"**/*.java","target":"android"}');
  assert.ok(searchSub.includes('talModifyTime'));
  assert.ok(searchSub.includes('安卓'));
  assert.equal(toolArgumentSubtitle('prepare_source', '', '{"platform":"ios","version":"7.106.0","form_factor":"pad"}'), 'iOS · 7.106.0 · 平板');
});

test('parseNumberedLines 只剥最外层行号前缀，保留代码中的冒号', () => {
  const lines = parseNumberedLines('10: if (a) { x: y; }\n11: plain', 10);
  assert.deepEqual(lines, [{ lineNo: 10, text: 'if (a) { x: y; }' }, { lineNo: 11, text: 'plain' }]);
});

test('extractCodeBlocks 支持 ontology_read 多方法带 ev_ids 与 read_project_file 多页', () => {
  const out = {
    evidence_refs: [{ id: 'ev-a' }],
    items: [
      { name: 'UserInfoCard', symbol: 'build', relative_path: 'XesMine/UserInfoCard.ets', start_line: 100, end_line: 102, ev_id: 'ev-1', ev_ids: ['ev-1'], platform: 'harmony', content: '100: build() {\n101:   if (a: b) {}\n102: }' },
      { name: 'MineTab', relative_path: 'XesMine/MineTabPage.ets', start_line: 60, end_line: 61, ev_id: 'ev-2', ev_ids: ['ev-2'], platform: 'harmony', content: '60: handleList() {\n61: }' },
    ],
  };
  const blocks = extractCodeBlocks('ontology_read', { evidence_refs: [], result: out });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].title, 'build');
  assert.equal(blocks[0].lines[1].text, '  if (a: b) {}');
  assert.deepEqual(blocks[0].evIds, ['ev-1']);
  assert.equal(blocks[0].language, 'typescript');

  const single = extractCodeBlocks('read_project_file', {
    evidence_refs: [{ id: 'ev-r1', location: 'src/A.m:10' }],
    result: { path: 'src/A.m', start_line: 10, end_line: 11, content: '10: - (void)a {\n11: }' },
  });
  assert.equal(single.length, 1);
  assert.deepEqual(single[0].evIds, ['ev-r1']);
});

test('extractSearchResult 识别截断/扫描上限/游标警示并关联 evId', () => {
  const model = extractSearchResult('search_project_text', {
    evidence_refs: [{ id: 'ev-s1', location: 'a.ets:12' }],
    result: { matches: [{ path: 'a.ets', line: 12, excerpt: 'let x = 1' }], scanned_files: 120, truncated: true, next_cursor: 'c1' },
  });
  assert.ok(model);
  assert.equal(model.hits[0].evId, 'ev-s1');
  assert.ok(model.warnings.length >= 2);
});

test('日志 Markdown 投影解析为分组表格，正确处理 \\| 转义并提取截断警示', () => {
  const md = [
    '# 日志检索结果（投影：仅格式优化，字段无删减）',
    '> 投影说明：本次仅返回部分数据，非全量日志（截断）',
    '## order-service（2 条）',
    '公共：env=prod',
    '| ts | level | msg |',
    '| --- | --- | --- |',
    '| 12:00:01 | ERROR | failed a \\| b |',
    '| 12:00:02 | INFO | ok |',
  ].join('\n');
  const table = extractLogTable('query', { result: md, evidence_refs: [] });
  assert.ok(table);
  assert.equal(table.totalRows, 2);
  assert.deepEqual(table.groups[0].columns, ['ts', 'level', 'msg']);
  assert.equal(table.groups[0].rows[0][2], 'failed a | b');
  assert.ok(table.warnings.some((w) => w.includes('截断') || w.includes('非全量')));
});

test('JSON 日志数组转表格（列数收敛 ≤6）并提取 partial_failures/truncated 警示', () => {
  const logs = Array.from({ length: 3 }, (_, i) => ({
    ts: `2026-12-28T10:00:0${i}`, level: 'ERROR', msg: `err ${i}`, traceId: `t${i}`, service: 'svc',
    f1: '1', f2: '2', f3: '3', f4: '4', f5: '5', f6: '6', extra: '7',
  }));
  const table = extractLogTable('cloud_search', { logs, truncated: true, partial_failures: ['sls-b'] });
  assert.ok(table);
  assert.equal(table.totalRows, 3);
  assert.ok(table.groups[0].columns.length <= 6);
  assert.deepEqual(table.groups[0].columns.slice(0, 3), ['ts', 'level', 'service']);
  assert.ok(table.warnings.some((w) => w.includes('部分查询通道失败')));
});

test('计数工具提取指标卡与分布桶，通用对象提取键值摘要', () => {
  const metrics = extractMetrics('count', { count: 1280, buckets: [{ key: '10:00', count: 300 }, { key: '10:01', count: 980 }] });
  assert.ok(metrics);
  assert.equal(metrics.cards[0].label, '命中条数');
  assert.equal(metrics.bars.length, 2);

  const kv = extractKeyValues('prepare_source', { status: 'bound', platform: 'android', version: '7.106.0', source_limitations: ['部分组件近似版本'] });
  assert.ok(kv.some((item) => item.key === '状态' && item.value === 'bound'));
  assert.ok(kv.some((item) => item.key === '版本限制说明'));
});

test('ontology_read / ontology_map 不因名字含 on-to-log-y 被误判为日志工具', async () => {
  const { isLogLikeTool, extractLogTable } = await import('../src/components/chat/toolResultParsing.ts');
  assert.equal(isLogLikeTool('ontology_read'), false);
  assert.equal(isLogLikeTool('ontology_map'), false);
  assert.equal(extractLogTable('ontology_read', { items: [{ name: 'a', content: '1: x', start_line: 1, end_line: 1 }] }), null);
  assert.equal(isLogLikeTool('search_both_logs'), true);
  assert.equal(isLogLikeTool('log_context'), true);
});

test('extractOntologyMenu 解析模块地图与文件 AST 菜单两种返回形态', async () => {
  const { extractOntologyMenu } = await import('../src/components/chat/toolResultParsing.ts');
  const moduleMap = extractOntologyMenu('ontology_map', {
    module_name: '订单',
    known_gaps: ['iOS 某页未收录'],
    verified_page_links: ['harmony: OrderList → OrderDetail'],
    pages: [{
      name: 'OrderListPage', role: 'entry', platform: 'harmony',
      relative_path: 'components/Order/OrderList.ets', summary: '订单列表入口',
      total_symbols: 5, core_methods: ['getData:10-40', 'aboutToAppear:5-8'],
      read_pages: [{ ev_id: 'ev-0123456789abcdef', start_line: 10, end_line: 40 }],
    }],
  });
  assert.equal(moduleMap.moduleName, '订单');
  assert.equal(moduleMap.pages.length, 1);
  assert.equal(moduleMap.pages[0].symbols[0].name, 'getData');
  assert.equal(moduleMap.pages[0].symbols[0].endLine, 40);
  assert.equal(moduleMap.pages[0].readEvIds[0].id, 'ev-0123456789abcdef');
  assert.deepEqual(moduleMap.knownGaps, ['iOS 某页未收录']);

  const queryMenu = extractOntologyMenu('ontology_map', {
    mode: 'query', query: 'BaseAppLayoutActivity',
    files: [{
      name: 'BaseAppLayoutActivity', relative_path: 'src/BaseAppLayoutActivity.kt', platform: 'android',
      total_symbols: 2, route_urls: ['talxesapp://order/list'],
      symbols: [{ name: 'onCreate', kind: 'method', start_line: 30, end_line: 55 }],
    }],
  });
  assert.equal(queryMenu.pages[0].symbols[0].name, 'onCreate');
  assert.deepEqual(queryMenu.pages[0].routeUrls, ['talxesapp://order/list']);
  assert.equal(extractOntologyMenu('read_project_file', { pages: [] }), null);
});

test('真实 search_both_logs 结构：results 嵌套 logs、空侧分组、truncated 对象与 partial_failures 明细', () => {
  const nonEmpty = extractLogTable('search_both_logs', {
    logcenter: { scanned_services: 1, matched_services: 1, results: [{ service_id: 846, total: 2, logs: [{ '@timestamp': '2026-12-20', msg: 'pay failed', level: 'ERROR', extra1: 'a', extra2: 'b', extra3: 'c', extra4: 'd', extra5: 'e' }] }] },
    cloud: { scanned_topics: 20, matched_topics: 1, results: [{ topic: 'prod-android', total: 3, logs: [{ '@timestamp': '2026-12-20T10:00:00Z', desc: 'H5调用JSBridge', eventname: '留痕' }] }] },
    partial_failures: [],
    truncated: { services_skipped: 0, topics_skipped: 2, logs_omitted: 0 },
  });
  assert.ok(nonEmpty, 'search_both_logs 应解析出日志表格');
  assert.equal(nonEmpty.groups.length, 2);
  assert.ok(nonEmpty.groups.some((g) => g.title.includes('prod-android') && g.rows.length === 1));
  assert.ok(nonEmpty.columns || nonEmpty.groups[0].columns.length <= 6);
  assert.ok(nonEmpty.warnings.some((w) => w.includes('2 个日志主题')), JSON.stringify(nonEmpty.warnings));

  const partialFail = extractLogTable('search_both_logs', {
    logcenter: { scanned_services: 0, matched_services: 0, results: [], truncated: { services_skipped: 0, topics_skipped: 0 } },
    cloud: { scanned_topics: 20, matched_topics: 0, results: [], truncated: { services_skipped: 0, topics_skipped: 2 } },
    partial_failures: [{ side: 'logcenter', error: { code: 'bad_request', message: 'keyword 或 serviceId 至少传一个' } }],
    truncated: { services_skipped: 0, topics_skipped: 2, logs_omitted: 0 },
  });
  assert.ok(partialFail);
  assert.equal(partialFail.totalRows, 0);
  assert.equal(partialFail.groups.length, 2, '双侧均为空时也保留两个来源分组');
  assert.ok(partialFail.warnings.some((w) => w.includes('keyword 或 serviceId 至少传一个')), JSON.stringify(partialFail.warnings));
});

test('真实 query Markdown 投影标题拆分为来源名 + total/count 公共信息行', () => {
  const md = [
    '# 日志检索结果（投影：仅格式优化，字段无删减）',
    '',
    '## logcenter（40 条）；service_id=1028 time=3d start=1796954636 end=1797213836 total=212 page=1 count=40',
    '公共：rip=124.79.113.103; log_type=basiclog',
    '',
    '| @timestamp | msg |',
    '|---|---|',
    '| 2026-12-11T10:26:17Z | hello \\| world |',
  ].join('\n');
  const t = extractLogTable('query', { evidence_refs: [], result: md });
  assert.ok(t);
  assert.equal(t.groups[0].title, 'logcenter（40 条）');
  assert.ok(t.groups[0].commonLines.some((l) => l.includes('total=212') && l.includes('count=40')));
  assert.equal(t.groups[0].rows[0][1], 'hello | world');
});

test('截图相关工具：中文动作、参数副标、候选页卡片与已读图片提取', () => {
  assert.equal(toolActionInfo('match_page_candidates').title, '匹配截图候选页面');
  assert.equal(toolActionInfo('read_uploaded_image').title, '查看用户上传的图片');
  const sub = toolArgumentSubtitle('match_page_candidates', '', JSON.stringify({ title: '跨报成功记录', buttons: ['去结算', '重新跨报'] }));
  assert.ok(sub.includes('跨报成功记录'), sub);

  const model = extractPageCandidates('match_page_candidates', {
    count: 1,
    candidates: [{
      name: 'CrossReportSucceedListPage',
      platform: 'harmony',
      component: 'XesOrder',
      route: 'talxesapp://order/CrossReportSucceedListPage',
      source: 'XesOrder/.../CrossReportSucceedListPage.ets:32',
      module_id: 'cross-report',
      summary: '跨报成功记录页',
      score: 86,
      matched_clues: ['按钮:去结算'],
    }],
  });
  assert.ok(model);
  assert.equal(model.candidates.length, 1);
  assert.equal(model.candidates[0].name, 'CrossReportSucceedListPage');
  assert.equal(model.candidates[0].matchedClues[0], '按钮:去结算');
  assert.equal(extractPageCandidates('ontology_map', { candidates: [] }), null);

  const id = '9b8f7d6c-1234-4abc-8def-0123456789ab';
  assert.equal(extractUploadedImageId('read_uploaded_image', `[用户图片附件 id=${id}]`), id);
  assert.equal(extractUploadedImageId('read_uploaded_image', { content: [{ type: 'text', text: `[用户图片附件 id=${id}]` }] }), id);
  assert.equal(extractUploadedImageId('read_project_file', 'x'), null);
});
