import assert from 'node:assert/strict';
import test from 'node:test';

import { assessInvestigationScope } from '../src/diagnosis/investigation-scope.js';
import {
  decideSearchNavigationCandidate,
  enrichSearchProjectTextResult,
  SearchNavigationCandidateTracker,
  type AstRelationCandidateBlock,
} from '../src/diagnosis/search-navigation-candidates.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';

type FakeTool = { execute: (args: Record<string, unknown>, ctx: unknown) => Promise<unknown> };

function navigation(wrap: unknown) { return { navigation: wrap }; }

function searchResponse(matches: Array<Record<string, unknown>>) {
  return {
    evidence_refs: matches.map((match, index) => ({
      id: `ev-${String(index).padStart(16, 'a')}`,
      kind: 'source',
      source: 'mcp:search_project_text',
      location: `${String(match.path)}:${String(match.line)}`,
    })),
    result: { query: 'setMode', matches, truncated: false, scanned_files: 1 },
  };
}

function switcherTools(options: { dispatch?: string } = {}) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const tools = {
    search_code_symbols: {
      execute: async (args: Record<string, unknown>) => {
        calls.push({ tool: 'search_code_symbols', args });
        return navigation({
          cols: ['name', 'label', 'lines', 'qn', 'file'],
          rows: [[
            'setMode', 'Method', '62-86', 'proj.Cell.setMode',
            'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift',
          ]],
          scan: { parse_errors: 0 },
        });
      },
    },
    get_code_outline: { execute: async () => { throw new Error('unexpected outline'); } },
    trace_code_path: {
      execute: async (args: Record<string, unknown>) => {
        calls.push({ tool: 'trace_code_path', args });
        return navigation({
          function: 'proj.Cell.setMode',
          locations: [{
            path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
            qualified_name: 'proj.ViewController.cellForRowAt',
            name: 'cellForRowAt', start_line: 520, end_line: 600, call_line: 537,
            caller_path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
            callee: 'proj.Cell.setMode',
            ...(options.dispatch ? { dispatch: options.dispatch } : {}),
          }],
          scan: { parse_errors: 0, limited: false },
        });
      },
    },
  } satisfies Record<string, FakeTool>;
  return { tools, calls };
}

test('只有跨文件/调用方等导航相关问题才进入候选评估，普通单文件查询不附带', async () => {
  const ordinary = '阅读 LocalCache.java 中 put 如何合并旧缓存并序列化？';
  const ordinaryDecision = decideSearchNavigationCandidate(ordinary, assessInvestigationScope(ordinary));
  assert.equal(ordinaryDecision.eligible, false);
  const response = searchResponse([{ path: 'LocalCache.java', line: 50, excerpt: 'Map<String,String> cacheMap = get(CacheKey);' }]);
  const { tools } = switcherTools();
  const ignored = await enrichSearchProjectTextResult({
    decision: ordinaryDecision, query: 'get', response, tools,
    searchArgs: { query: 'get' }, abortSignal: undefined,
  });
  assert.equal(ignored.outcome.attached, false);
  assert.equal(ignored.outcome.fallbackReason, 'not_eligible');
  assert.deepEqual(ignored.response, response);

  const eligibleQuestion = '请列出所有 setMode 调用所在行及传入的 mode。';
  const eligibleDecision = decideSearchNavigationCandidate(eligibleQuestion, assessInvestigationScope(eligibleQuestion));
  assert.equal(eligibleDecision.eligible, true);
  assert.equal(eligibleDecision.direction, 'inbound');
});

test('符合调用者调查时，成功搜索命中可附带同快照的受限 AST 关系候选并保留原结果', async () => {
  const question = '请列出所有 setMode 调用所在行及传入的 mode。';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const response = searchResponse([{
    path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
    line: 537, excerpt: 'cell.setMode(.typeOfCellSwitch)',
  }]);
  const { tools, calls } = switcherTools();
  const enriched = await enrichSearchProjectTextResult({
    decision, query: 'setMode', response, tools, searchArgs: { query: 'setMode' }, abortSignal: undefined,
  });
  assert.equal(enriched.outcome.attached, true);
  assert.equal(enriched.outcome.fallbackReason, 'none');
  assert.ok(enriched.outcome.chars > 0);
  assert.equal(enriched.outcome.tokenEstimate, Math.ceil(enriched.outcome.chars / 4));
  const block = (enriched.response as { result: { ast_relation_candidates: AstRelationCandidateBlock } }).result.ast_relation_candidates;
  assert.equal(block.snapshot_scope, 'same_bound_snapshot');
  assert.match(block.notice, /read_project_file/);
  assert.ok(block.candidates.length >= 2);
  assert.ok(block.candidates.length <= 3);
  const declaration = block.candidates.find(candidate => candidate.kind === 'declaration');
  assert.equal(declaration?.qn, 'proj.Cell.setMode');
  assert.equal(declaration?.direction, 'self');
  assert.equal(declaration?.location, 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift:62-86');
  assert.equal(declaration?.uncertainty, 'static_navigation_candidate');
  assert.equal(declaration?.requires_readback, true);
  const caller = block.candidates.find(candidate => candidate.kind === 'caller');
  assert.equal(caller?.direction, 'inbound');
  assert.equal(caller?.qn, 'proj.ViewController.cellForRowAt');
  assert.equal(caller?.queried_qn, 'proj.Cell.setMode');
  assert.equal(caller?.call_site, 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift:537');
  assert.equal(caller?.location, 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift:520-600');
  assert.equal(caller?.parse_coverage, 'parsed');
  assert.equal(caller?.uncertainty, 'static_navigation_candidate');
  assert.equal(caller?.requires_readback, true);
  assert.equal(calls.filter(call => call.tool === 'trace_code_path').length, 1);
  assert.equal(calls.find(call => call.tool === 'trace_code_path')?.args.direction, 'inbound');
  const original = (enriched.response as { result: Record<string, unknown> }).result;
  assert.equal((original.matches as unknown[]).length, 1);
  assert.equal((enriched.response as { evidence_refs: unknown[] }).evidence_refs.length, 1);
});

test('动态派发候选明确标注不确定性，不丢弃原有文本结果', async () => {
  const question = '请列出所有 setMode 调用所在行及传入的 mode。';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const response = searchResponse([{ path: 'ViewController.swift', line: 537, excerpt: 'cell.setMode(.typeOfCellSwitch)' }]);
  const { tools } = switcherTools({ dispatch: 'virtual_candidate' });
  const enriched = await enrichSearchProjectTextResult({
    decision, query: 'setMode', response, tools, searchArgs: { query: 'setMode' }, abortSignal: undefined,
  });
  assert.equal(enriched.outcome.attached, true);
  assert.equal(enriched.outcome.fallbackReason, 'dynamic_dispatch_uncertain');
  const block = (enriched.response as { result: { ast_relation_candidates: AstRelationCandidateBlock } }).result.ast_relation_candidates;
  const caller = block.candidates.find(candidate => candidate.kind === 'caller');
  assert.equal(caller?.uncertainty, 'dynamic_dispatch_candidate');
  assert.deepEqual((enriched.response as { result: { matches: unknown[] } }).result.matches, response.result.matches);
});

test('Java 类名搜索空结果不伪造 AST 命中，保留文本结果并记录回退原因', async () => {
  const question = 'LocalCache.put 跨文件调用到哪些类和方法？';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const response = searchResponse([{ path: 'LocalCache.java', line: 2, excerpt: 'public class LocalCache {' }]);
  const tools = {
    search_code_symbols: { execute: async () => navigation({ rows: [], cols: ['name', 'label', 'lines', 'qn', 'file'], scan: { parse_errors: 0 } }) },
    get_code_outline: { execute: async () => navigation({
      file_path: 'LocalCache.java', cols: ['name', 'label', 'lines', 'qn'],
      rows: [['put', 'Method', '10-12', 'proj.LocalCache.put']], scan: { parse_errors: 0 },
    }) },
    trace_code_path: { execute: async () => { throw new Error('trace must not be called without a symbol'); } },
  };
  const enriched = await enrichSearchProjectTextResult({
    decision, query: 'class LocalCache', response, tools, searchArgs: { query: 'class LocalCache' }, abortSignal: undefined,
  });
  assert.equal(enriched.outcome.attached, false);
  assert.equal(enriched.outcome.fallbackReason, 'no_parseable_symbol');
  assert.deepEqual(enriched.response, response);
});

test('Objective-C++ 解析失败保持文本回退，不生成 AST 候选', async () => {
  const question = '请列出所有 cppexceptionCrash 调用位置。';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const response = searchResponse([{
    path: 'XesAppConfigKit/NetworkHost/Controller/XesAppCrashTestViewController.mm',
    line: 171, excerpt: '[self cppexceptionCrash];',
  }]);
  const tools = {
    search_code_symbols: { execute: async () => navigation({ rows: [], cols: ['name', 'label', 'lines', 'qn', 'file'], scan: { parse_errors: 0 } }) },
    get_code_outline: { execute: async () => navigation({
      file_path: 'XesAppCrashTestViewController.mm', rows: [],
      scan: { parse_errors: 1 }, empty_result_hint: 'Use search_project_text and read_project_file',
    }) },
    trace_code_path: { execute: async () => { throw new Error('trace must not be called'); } },
  };
  const enriched = await enrichSearchProjectTextResult({
    decision, query: 'cppexceptionCrash', response, tools, searchArgs: { query: 'cppexceptionCrash' }, abortSignal: undefined,
  });
  assert.equal(enriched.outcome.attached, false);
  assert.equal(enriched.outcome.fallbackReason, 'parse_error_or_unsupported');
  assert.deepEqual(enriched.response, response);
});

test('候选数量与字符预算受限，超出时截断', async () => {
  const question = '请列出所有 setMode 调用所在行。';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const response = searchResponse([{ path: 'ViewController.swift', line: 537, excerpt: 'cell.setMode(.typeOfCellSwitch)' }]);
  const { tools } = switcherTools();
  (tools.trace_code_path as FakeTool).execute = async () => navigation({
    locations: Array.from({ length: 12 }, (_, index) => ({
      path: `XesAppMain/XesAppMain/Swift/Setup/Caller${index}.swift`,
      qualified_name: `proj.Caller${index}.method${index}`,
      name: `method${index}`, start_line: 10 + index, end_line: 20 + index, call_line: 15 + index,
      caller_path: `XesAppMain/XesAppMain/Swift/Setup/Caller${index}.swift`,
      callee: 'proj.Cell.setMode', name_extra: 'x'.repeat(60),
    })),
    scan: { parse_errors: 0, limited: false },
  });
  const enriched = await enrichSearchProjectTextResult({
    decision, query: 'setMode', response, tools, searchArgs: { query: 'setMode' }, abortSignal: undefined,
  });
  const block = (enriched.response as { result: { ast_relation_candidates: AstRelationCandidateBlock } }).result.ast_relation_candidates;
  assert.ok(block.candidates.length <= 3);
  assert.ok(enriched.outcome.chars <= 1600);
  assert.equal(block.truncated, true);
});

test('候选阅读必须覆盖候选位置；答案引用读取页并提及候选符号才算采用', () => {
  const tracker = new SearchNavigationCandidateTracker();
  const question = '请列出所有 setMode 调用所在行。';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const block: AstRelationCandidateBlock = {
    notice: 'Static AST navigation candidates only; read_project_file before using as evidence.',
    snapshot_scope: 'same_bound_snapshot',
    candidates: [{
      kind: 'caller', direction: 'inbound', qn: 'proj.ViewController.cellForRowAt', queried_qn: 'proj.Cell.setMode',
      location: 'ViewController.swift:520-600', call_site: 'ViewController.swift:537',
      parse_coverage: 'parsed', uncertainty: 'static_navigation_candidate', requires_readback: true,
    }],
    truncated: false,
  };
  // 读取发生在候选之前：不能算跟随候选。
  tracker.onRead('read_project_file', { relative_path: 'ViewController.swift', start_line: 530, end_line: 545 }, {
    result: { path: 'ViewController.swift', start_line: 530, end_line: 545 },
    evidence_refs: [{ id: 'ev-cccccccccccccccc', location: 'ViewController.swift:530', observation_context: { delivered_end_line: 545 } }],
  });
  tracker.record({ decision, attached: true, block, fallbackReason: 'none', chars: 300, tokenEstimate: 75 });
  assert.equal(tracker.state().followedByRead, false);
  tracker.onRead('read_project_file', { relative_path: 'ViewController.swift', start_line: 530, end_line: 545 }, {
    result: { path: 'ViewController.swift', start_line: 530, end_line: 545 },
    evidence_refs: [{ id: 'ev-cccccccccccccccc', location: 'ViewController.swift:530', observation_context: { delivered_end_line: 545 } }],
  });
  const state = tracker.state();
  assert.equal(state.followedByRead, true);
  assert.equal(tracker.claimUsed('判定：信息查询\nsetMode 在 cellForRowAt 中调用', new Set()), false);
  assert.equal(tracker.claimUsed('判定：信息查询\nsetMode 在 cellForRowAt 中调用 ev-cccccccccccccccc', new Set(['ev-cccccccccccccccc'])), true);
  assert.equal(tracker.claimUsed('判定：信息查询\nsetMode 调用发生在 537 行 ev-cccccccccccccccc', new Set(['ev-cccccccccccccccc'])), true);
  assert.equal(tracker.claimUsed('判定：信息查询\n调用发生在 537 行 ev-cccccccccccccccc', new Set(['ev-cccccccccccccccc'])), false);
});

test('声明范围很宽时，只读到后半段重叠不算回读候选位置', () => {
  const tracker = new SearchNavigationCandidateTracker();
  const question = '请列出所有 prepareData 调用位置。';
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question));
  const block: AstRelationCandidateBlock = {
    notice: 'Static candidates; read_project_file before use.',
    snapshot_scope: 'same_bound_snapshot',
    candidates: [{
      kind: 'declaration', direction: 'self', qn: 'proj.ViewController.prepareData',
      location: 'ViewController.swift:134-212',
      parse_coverage: 'parsed', uncertainty: 'static_navigation_candidate', requires_readback: true,
    }],
    truncated: false,
  };
  tracker.record({ decision, attached: true, block, fallbackReason: 'none', chars: 200, tokenEstimate: 50 });
  tracker.onRead('read_project_file', { relative_path: 'ViewController.swift', start_line: 190, end_line: 250 }, {
    result: { path: 'ViewController.swift', start_line: 190, end_line: 250 },
    evidence_refs: [{ id: 'ev-dddddddddddddddd', location: 'ViewController.swift:190', observation_context: { delivered_end_line: 250 } }],
  });
  assert.equal(tracker.state().followedByRead, false);
  tracker.onRead('read_project_file', { relative_path: 'ViewController.swift', start_line: 130, end_line: 140 }, {
    result: { path: 'ViewController.swift', start_line: 130, end_line: 140 },
    evidence_refs: [{ id: 'ev-eeeeeeeeeeeeeeee', location: 'ViewController.swift:130', observation_context: { delivered_end_line: 140 } }],
  });
  assert.equal(tracker.state().followedByRead, true);
});

test('未回读时，搜索结果附带的 AST 候选不能被登记为最终答案证据', () => {
  const registry = new ObservationRegistry();
  const question = '请列出所有 setMode 调用所在行。';
  const rejected = validateFinalAnswer('判定：已定位\nsetMode 由 cellForRowAt 在 537 行调用。', registry, {
    question,
    investigationScope: assessInvestigationScope(question),
    searchCandidates: {
      eligible: true, attached: true, followedByRead: false,
      paths: ['ViewController.swift'], tokens: ['setMode', 'cellForRowAt', 'ViewController'],
    },
  });
  assert.equal(rejected.ok, false);
  if (!rejected.ok) assert.match(rejected.feedback, /AST 关系候选.*回读|read_project_file/);
});

test('中文业务问题无路由上下文时保持 not_eligible，路由命中页面后按 outbound 评估', () => {
  const question = '选课班级列表页数据加载卡顿';
  const scope = assessInvestigationScope(question);
  const withoutRoute = decideSearchNavigationCandidate(question, scope);
  assert.equal(withoutRoute.eligible, false);
  assert.deepEqual(withoutRoute.kinds, []);
  assert.equal(withoutRoute.direction, null);

  const routeContext = {
    componentName: 'XesCourseCenter',
    pageName: 'SelectCoursePatternPage',
    pageRoute: 'pages/selectCoursePattern',
    pageSource: 'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
    allowedFiles: [
      'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
      'XesCourseCenter/ViewModel/SelectCourseViewModel.ets',
    ],
  };
  const withRoute = decideSearchNavigationCandidate(question, scope, routeContext);
  assert.equal(withRoute.eligible, true);
  assert.equal(withRoute.direction, 'outbound');
  assert.ok(withRoute.kinds.length > 0);
  assert.ok(!withRoute.kinds.includes('multi_hop_call_relation'));
});

test('路由命中页面后只产出 allowedFiles 内候选，并保留原始搜索结果', async () => {
  const question = '选课班级列表页数据加载卡顿';
  const routeContext = {
    componentName: 'XesCourseCenter',
    pageName: 'SelectCoursePatternPage',
    pageSource: 'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
    allowedFiles: [
      'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
      'XesCourseCenter/ViewModel/SelectCourseViewModel.ets',
    ],
  };
  const decision = decideSearchNavigationCandidate(question, assessInvestigationScope(question), routeContext);
  assert.equal(decision.direction, 'outbound');
  const response = searchResponse([
    { path: 'Other/UnrelatedPage.ets', line: 10, excerpt: 'loadCourses()' },
    { path: 'XesCourseCenter/Pages/SelectCoursePatternPage.ets', line: 40, excerpt: 'this.loadCourses()' },
  ]);
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const tools = {
    search_code_symbols: {
      execute: async (args: Record<string, unknown>) => {
        calls.push({ tool: 'search_code_symbols', args });
        return navigation({
          cols: ['name', 'label', 'lines', 'qn', 'file'],
          rows: [[
            'loadCourses', 'Method', '36-48', 'proj.SelectCoursePatternPage.loadCourses',
            'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
          ]],
          scan: { parse_errors: 0 },
        });
      },
    },
    get_code_outline: { execute: async () => { throw new Error('unexpected outline'); } },
    trace_code_path: {
      execute: async (args: Record<string, unknown>) => {
        calls.push({ tool: 'trace_code_path', args });
        return navigation({
          callees: [
            {
              path: 'XesCourseCenter/ViewModel/SelectCourseViewModel.ets',
              qualified_name: 'proj.SelectCourseViewModel.loadClasses',
              name: 'loadClasses', start_line: 20, end_line: 35, call_line: 25,
              caller_path: 'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
            },
            {
              path: 'Other/UnrelatedService.ets',
              qualified_name: 'proj.UnrelatedService.request',
              name: 'request', start_line: 5, end_line: 9, call_line: 7,
              caller_path: 'XesCourseCenter/Pages/SelectCoursePatternPage.ets',
            },
          ],
          scan: { parse_errors: 0, limited: false },
        });
      },
    },
  } satisfies Record<string, FakeTool>;
  const enriched = await enrichSearchProjectTextResult({
    decision, query: 'loadCourses', response, tools,
    searchArgs: { query: 'loadCourses' }, abortSignal: undefined, routeContext,
  });
  assert.equal(enriched.outcome.attached, true);
  const block = (enriched.response as { result: { ast_relation_candidates: AstRelationCandidateBlock } }).result.ast_relation_candidates;
  assert.equal(block.candidates.find(candidate => candidate.kind === 'declaration')?.qn, 'proj.SelectCoursePatternPage.loadCourses');
  const callees = block.candidates.filter(candidate => candidate.kind === 'callee');
  assert.equal(callees.length, 1);
  assert.equal(callees[0]?.qn, 'proj.SelectCourseViewModel.loadClasses');
  assert.equal(callees[0]?.direction, 'outbound');
  assert.equal(block.candidates.some(candidate => candidate.qn.includes('UnrelatedService')), false);
  assert.equal(calls.find(call => call.tool === 'trace_code_path')?.args.direction, 'outbound');
  // 原始响应结构不变：matches 与 evidence_refs 保持完整，候选块只是附加线索。
  const result = (enriched.response as { result: { matches: unknown[]; ast_relation_candidates: AstRelationCandidateBlock } }).result;
  assert.equal(result.matches.length, 2);
  assert.equal((enriched.response as { evidence_refs: unknown[] }).evidence_refs.length, 2);
});
