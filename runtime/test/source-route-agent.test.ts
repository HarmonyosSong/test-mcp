import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { DiagnosisAgent, type DiagnosisStreamEvent, type ToolTraceEntry } from '../src/diagnosis/agent.js';
import { SkillRegistry } from '../src/diagnosis/skills.js';
import { ModelConfiguration } from '../src/model/configuration.js';
import type { SourceRouteModuleHint } from '../src/diagnosis/source-scope-router.js';

type Turn = { text: string } | { tool: string; args: Record<string, unknown> };

function modelFor(turns: Turn[]) {
  let index = 0;
  const model = new MastraLanguageModelV2Mock({
    doStream: async () => {
      const turn = turns[index++];
      if (!turn) throw new Error('scripted model ran out of responses');
      const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
      if ('tool' in turn) {
        chunks.push({ type: 'tool-call', toolCallId: `call-${index}`, toolName: turn.tool, input: JSON.stringify(turn.args) });
      } else {
        chunks.push({ type: 'text-start', id: `text-${index}` });
        chunks.push({ type: 'text-delta', id: `text-${index}`, delta: turn.text });
        chunks.push({ type: 'text-end', id: `text-${index}` });
      }
      chunks.push({
        type: 'finish', finishReason: 'tool' in turn ? 'tool-calls' : 'stop',
        usage: { inputTokens: 100 + index, outputTokens: 3, totalTokens: 103 + index, cachedInputTokens: 0 },
      });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
      };
    },
  });
  return { model };
}

async function setup(turns: Turn[]) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const skills = new SkillRegistry(resolve(projectRoot, 'skills'));
  await skills.load();
  const configuration = new ModelConfiguration({ filePath: '/tmp/unused-source-route-model.json', env: {} });
  const scripted = modelFor(turns);
  Object.defineProperty(configuration, 'languageModel', { value: async () => scripted.model });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }), 20, 24_000, undefined, null);
  return { diagnosis };
}

function routeTools() {
  const searchArgs: Array<Record<string, unknown>> = [];
  const traceResults: unknown[] = [];
  const listArgs: Array<Record<string, unknown>> = [];
  const readArgs: Array<Record<string, unknown>> = [];
  return {
    searchArgs,
    traceResults,
    listArgs,
    readArgs,
    toolsets: {
      repository: {
        list_project_files: createTool({
          id: 'list_project_files', description: 'list',
          inputSchema: z.object({ pattern: z.string().optional(), limit: z.number().optional() }),
          execute: async (args) => {
            listArgs.push(args);
            return [
              'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
              'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift',
              'XesAppMain/XesAppMain/Swift/Common/UIView+ex.swift',
              'OtherModule/Other.swift',
            ];
          },
        }),
        search_project_text: createTool({
          id: 'search_project_text', description: 'search text',
          inputSchema: z.object({ query: z.string(), file_glob: z.string().optional(), limit: z.number().optional() }),
          execute: async (args) => {
            searchArgs.push(args);
            return {
              query: args.query,
              file_glob: args.file_glob ?? '**/*',
              matches: [{
                path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
                line: 537, excerpt: 'cell.setMode(.typeOfCellSwitch)',
              }],
              truncated: false, scanned_files: 1, unreadable_files: 0,
              scan_limit_reached: false, next_cursor: null,
            };
          },
        }),
        search_code_symbols: createTool({
          id: 'search_code_symbols', description: 'symbols',
          inputSchema: z.object({ query: z.string(), file_pattern: z.string().optional(), limit: z.number().optional() }),
          execute: async () => ({
            navigation: {
              cols: ['name', 'label', 'lines', 'qn', 'file'],
              rows: [[
                'setMode', 'Method', '62-86', 'proj.XesAppSettingTableViewCell.setMode',
                'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift',
              ]],
              scan: { parse_errors: 0 },
            },
          }),
        }),
        get_code_outline: createTool({
          id: 'get_code_outline', description: 'outline',
          inputSchema: z.object({ relative_path: z.string(), limit: z.number().optional() }),
          execute: async () => ({
            navigation: {
              file_path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift',
              cols: ['name', 'label', 'lines', 'qn'], rows: [], scan: { parse_errors: 0 },
            },
          }),
        }),
        trace_code_path: createTool({
          id: 'trace_code_path', description: 'trace',
          inputSchema: z.object({
            function_name: z.string(), direction: z.string().optional(), depth: z.number().optional(), limit: z.number().optional(),
          }),
          execute: async () => {
            const result = {
              navigation: {
                locations: [
                  {
                    path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
                    qualified_name: 'proj.XesAppSettingViewController.cellForRowAt',
                    name: 'cellForRowAt', start_line: 520, end_line: 600, call_line: 537,
                    caller_path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
                    callee: 'proj.XesAppSettingTableViewCell.setMode',
                  },
                  {
                    path: 'OtherModule/Other.swift',
                    qualified_name: 'proj.Other.run',
                    name: 'run', start_line: 1, end_line: 10, call_line: 5,
                    caller_path: 'OtherModule/Other.swift',
                    callee: 'proj.XesAppSettingTableViewCell.setMode',
                  },
                ],
                scan: { parse_errors: 0, limited: false },
              },
            };
            traceResults.push(result);
            return result;
          },
        }),
        read_project_file: createTool({
          id: 'read_project_file', description: 'read',
          inputSchema: z.object({ relative_path: z.string(), start_line: z.number().optional(), end_line: z.number().optional() }),
          execute: async (args) => {
            readArgs.push(args);
            return { path: args.relative_path, content: 'read ok' };
          },
        }),
      },
    },
  };
}

async function run(diagnosis: DiagnosisAgent, content: string, toolsets: unknown, options: {
  sourceScopeRouting?: boolean;
  searchNavigationCandidates?: boolean;
  sourceRouteTable?: Array<{ name: string; business?: string; pages?: Array<{ name?: string; route?: string; source?: string }> }>;
  sourceRouteModules?: readonly SourceRouteModuleHint[];
} = {}) {
  const events: DiagnosisStreamEvent[] = [];
  const traces: ToolTraceEntry[] = [];
  for await (const event of diagnosis.stream({
    conversation: { id: 'source-route-test', messages: [], evidence_state: {} },
    content,
    toolsets: toolsets as never,
    navigationPlanning: false,
    sourceScopeRouting: options.sourceScopeRouting,
    sourceRouteTable: options.sourceRouteTable,
    sourceRouteModules: options.sourceRouteModules,
    searchNavigationCandidates: options.searchNavigationCandidates,
    onToolTrace: entry => { traces.push(entry); },
  })) events.push(event);
  return { events, traces };
}

const QUESTION = '请阅读当前仓库快照：XesAppSettingViewController 通过 cell.setMode 配置列表单元格。请列出所有 setMode 调用所在行及传入的 mode。';

test('路由开启时成功搜索被通用模块范围收窄并记录观测；默认开启、显式 false 关闭保持原样', async () => {
  const { diagnosis } = await setup([
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const fake = routeTools();
  // route_only 臂不暴露调用关系导航工具。
  delete (fake.toolsets.repository as Record<string, unknown>).search_code_symbols;
  delete (fake.toolsets.repository as Record<string, unknown>).get_code_outline;
  delete (fake.toolsets.repository as Record<string, unknown>).trace_code_path;
  const { events, traces } = await run(diagnosis, QUESTION, fake.toolsets, { sourceScopeRouting: true });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(fake.searchArgs[0]?.file_glob, 'XesAppMain/**/*');
  assert.equal(completed.tool_usage.source_route_enabled, 1);
  assert.equal(completed.tool_usage.source_route_hit, 1);
  assert.equal(completed.tool_usage.source_route_applied, 1);
  assert.equal(completed.tool_usage.source_route_scope_path, 'XesAppMain');
  assert.equal(completed.tool_usage.source_route_scope_kind, 'component');
  assert.equal(completed.tool_usage.source_route_component_path, 'XesAppMain');
  assert.equal(completed.tool_usage.source_route_component_name, 'XesAppMain');
  assert.match(String(completed.tool_usage.source_route_description), /XesAppSettingViewController/);
  assert.equal(completed.tool_usage.source_route_page_route, '');
  assert.equal(completed.tool_usage.source_route_page_fallback_reason, 'no_page_candidates');
  assert.equal(completed.tool_usage.source_route_candidate_files, 3);
  assert.equal(completed.tool_usage.source_route_total_files, 4);
  assert.equal(completed.tool_usage.source_ast_enabled, 0);
  assert.ok(Number(completed.tool_usage.source_route_hidden_calls) >= 1);
  const response = traces.find(entry => entry.phase === 'response' && entry.tool === 'search_project_text');
  assert.match(JSON.stringify(response), /XesAppMain\/\*\*\/\*/);

  const baseline = await setup([
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const baseFake = routeTools();
  const base = await run(baseline.diagnosis, QUESTION, baseFake.toolsets, { sourceScopeRouting: false });
  const baseCompleted = base.events.at(-1);
  assert.equal(baseCompleted?.type, 'completed');
  if (baseCompleted?.type !== 'completed') return;
  assert.equal(baseFake.searchArgs[0]?.file_glob, undefined);
  assert.equal(baseCompleted.tool_usage.source_route_enabled, 0);
  assert.equal(baseCompleted.tool_usage.source_route_fallback_reason, 'route_disabled');

  const def = await setup([
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const defFake = routeTools();
  delete (defFake.toolsets.repository as Record<string, unknown>).search_code_symbols;
  delete (defFake.toolsets.repository as Record<string, unknown>).get_code_outline;
  delete (defFake.toolsets.repository as Record<string, unknown>).trace_code_path;
  const defRun = await run(def.diagnosis, QUESTION, defFake.toolsets);
  const defCompleted = defRun.events.at(-1);
  assert.equal(defCompleted?.type, 'completed');
  if (defCompleted?.type !== 'completed') return;
  assert.equal(defFake.searchArgs[0]?.file_glob, 'XesAppMain/**/*');
  assert.equal(defCompleted.tool_usage.source_route_enabled, 1);
});

test('route_ast 同时启用导航候选和路由，调用关系结果按路由范围过滤', async () => {
  const { diagnosis } = await setup([
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { tool: 'trace_code_path', args: { function_name: 'proj.XesAppSettingTableViewCell.setMode', direction: 'inbound' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const fake = routeTools();
  const { events, traces } = await run(diagnosis, QUESTION, fake.toolsets, {
    sourceScopeRouting: true,
    searchNavigationCandidates: true,
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.navigation_candidate_attached, 1);
  assert.equal(completed.tool_usage.source_ast_enabled, 1);
  assert.equal(completed.tool_usage.source_ast_queried, 1);
  assert.equal(completed.tool_usage.source_ast_nonempty, 1);
  assert.equal(completed.tool_usage.source_route_trace_calls, 2); // 1 hidden candidate + 1 model call
  const responses = traces.filter(entry => entry.phase === 'response' && entry.tool === 'trace_code_path');
  assert.equal(responses.length, 1); // 隐藏候选查询不回传为模型工具轨迹
  assert.ok(Number(completed.tool_usage.source_route_trace_filtered_rows) >= 2);
  for (const response of responses) {
    const navigation = (response as { result?: { navigation?: { locations?: Array<{ path?: string }> } } }).result?.navigation;
    assert.deepEqual(navigation?.locations?.map(row => row.path), [
      'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
    ]);
  }
});

test('静态路由表业务描述透传到 Agent 路由观测', async () => {
  const { diagnosis } = await setup([
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const fake = routeTools();
  const { events } = await run(diagnosis, QUESTION, fake.toolsets, {
    sourceScopeRouting: true,
    sourceRouteTable: [{ name: 'XesAppMain', business: '学而思 iOS 主业务组件（首页/设置/主框架）' }],
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.source_route_description, '学而思 iOS 主业务组件（首页/设置/主框架）');
});

test('静态路由表页面 source 透传到 Agent 路由并缩小搜索范围', async () => {
  const { diagnosis } = await setup([
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const fake = routeTools();
  const { events } = await run(diagnosis, QUESTION, fake.toolsets, {
    sourceScopeRouting: true,
    sourceRouteTable: [{
      name: 'XesAppMain',
      business: '学而思 iOS 主业务组件（首页/设置/主框架）',
      pages: [{
        name: 'XesAppSettingViewController',
        route: 'talxesapp://Main/Setting',
        source: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift:1',
      }],
    }],
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.source_route_scope_kind, 'page');
  assert.equal(completed.tool_usage.source_route_page_route, 'talxesapp://Main/Setting');
  assert.equal(completed.tool_usage.source_route_scope_path, 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift');
  assert.equal(completed.tool_usage.source_route_candidate_files, 1);
  assert.equal(fake.searchArgs[0]?.file_glob, 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift');
});

test('页面路由命中时 list/read 包装器生效，越界读取被记录但仍返回成功', async () => {
  const { diagnosis } = await setup([
    { tool: 'list_project_files', args: { pattern: '**/*', limit: 50 } },
    { tool: 'read_project_file', args: { relative_path: 'OtherModule/Other.swift', start_line: 1, end_line: 20 } },
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const fake = routeTools();
  const { events, traces } = await run(diagnosis, QUESTION, fake.toolsets, {
    sourceScopeRouting: true,
    sourceRouteTable: [{
      name: 'XesAppMain',
      business: '学而思 iOS 主业务组件（首页/设置/主框架）',
      pages: [{
        name: 'XesAppSettingViewController',
        route: 'talxesapp://Main/Setting',
        source: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift:1',
      }],
    }],
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.source_route_scope_kind, 'page');
  assert.equal(completed.tool_usage.source_route_page_route, 'talxesapp://Main/Setting');
  // 新观测字段全部暴露。
  for (const key of [
    'source_route_dependency_files',
    'source_route_read_calls',
    'source_route_read_out_of_scope',
    'source_route_list_calls',
    'source_route_list_filtered',
    'source_route_symbol_search_calls',
    'source_route_symbol_search_out_of_scope',
    'source_route_outline_calls',
    'source_route_outline_out_of_scope',
  ]) {
    assert.equal(typeof completed.tool_usage[key], 'number', key);
  }
  // 模型可见 list/read 包装器确实被调用（隐藏准备另有 list/read）。
  assert.ok(Number(completed.tool_usage.source_route_list_calls) >= 1);
  assert.ok(Number(completed.tool_usage.source_route_read_calls) >= 1);
  assert.ok(Number(completed.tool_usage.source_route_read_out_of_scope) >= 1);
  // 模型 list 的宽泛 pattern 被包装器收窄到组件范围。
  assert.ok(fake.listArgs.some(args => args.pattern === 'XesAppMain/**/*'));
  // 越界读取仍实际执行（模型请求的 Other.swift 出现在读取参数中）。
  assert.ok(fake.readArgs.some(args => args.relative_path === 'OtherModule/Other.swift'));
  // 越界读取仍有成功响应，不阻断证据取得。
  const readResponse = traces.find(entry => entry.phase === 'response' && entry.tool === 'read_project_file');
  assert.ok(readResponse && readResponse.phase === 'response');
  if (!readResponse || readResponse.phase !== 'response') return;
  assert.equal(readResponse.status, 'completed');
  assert.match(JSON.stringify(readResponse.result), /OtherModule\/Other\.swift/);
});

test('模块路由透传到 Agent：观测暴露 module 字段，list/read/search 按模块范围工作', async () => {
  const { diagnosis } = await setup([
    { tool: 'list_project_files', args: { pattern: '**/*', limit: 50 } },
    { tool: 'read_project_file', args: { relative_path: 'OtherModule/Other.swift', start_line: 1, end_line: 20 } },
    { tool: 'search_project_text', args: { query: 'setMode' } },
    { text: '判定：证据不足\n尚未读取源码。' },
  ]);
  const fake = routeTools();
  const { events, traces } = await run(diagnosis, '帮我梳理一下设置模块的逻辑', fake.toolsets, {
    sourceScopeRouting: true,
    sourceRouteModules: [{
      id: 'settings',
      name: '设置',
      aliases: ['设置模块'],
      business: '设置模块：首页设置与列表配置',
      platforms: {
        harmony: {
          components: ['XesAppMain'],
          pages: [{
            name: 'XesAppSettingViewController',
            component: 'XesAppMain',
            source: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift:1',
            route: 'talxesapp://Main/Setting',
          }],
          summary: '鸿蒙设置入口',
        },
      },
    }],
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.source_route_scope_kind, 'module');
  assert.equal(completed.tool_usage.source_route_module_id, 'settings');
  assert.equal(completed.tool_usage.source_route_module_name, '设置');
  assert.equal(completed.tool_usage.source_route_module_description, '设置模块：首页设置与列表配置');
  assert.equal(completed.tool_usage.source_route_component_name, '设置');
  assert.equal(completed.tool_usage.source_route_component_path, 'XesAppMain');
  assert.equal(completed.tool_usage.source_route_scope_path, 'XesAppMain');
  assert.equal(completed.tool_usage.source_route_page_route, '');
  assert.equal(completed.tool_usage.source_route_candidate_files, 3);
  assert.equal(completed.tool_usage.source_route_total_files, 4);
  assert.equal(fake.searchArgs[0]?.file_glob, 'XesAppMain/**/*');
  // 单组件模块：list 宽泛 pattern 收窄到模块组件，结果过滤掉无关组件。
  assert.ok(fake.listArgs.some(args => args.pattern === 'XesAppMain/**/*'));
  const listResponse = traces.find(entry => entry.phase === 'response' && entry.tool === 'list_project_files');
  assert.ok(listResponse && listResponse.phase === 'response');
  if (!listResponse || listResponse.phase !== 'response') return;
  const listText = JSON.stringify(listResponse.result);
  assert.match(listText, /XesAppMain/);
  assert.doesNotMatch(listText, /OtherModule/);
  // 越界读取仍实际执行但被记录为 out_of_scope。
  assert.ok(fake.readArgs.some(args => args.relative_path === 'OtherModule/Other.swift'));
  assert.ok(Number(completed.tool_usage.source_route_read_out_of_scope) >= 1);
});
