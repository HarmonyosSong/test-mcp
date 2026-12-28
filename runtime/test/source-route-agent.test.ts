import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { DiagnosisAgent, type DiagnosisStreamEvent } from '../src/diagnosis/agent.js';
import { SkillRegistry } from '../src/diagnosis/skills.js';
import { ModelConfiguration } from '../src/model/configuration.js';
import type { SourceRouteModuleHint } from '../src/diagnosis/source-scope-router.js';

type Turn = { text: string } | { tool: string; args: Record<string, unknown> };

const META_E1 = "\n```diagnosis-meta\n{\"consultation_requested\": false, \"server_claim\": false, \"evidence_ids\": [\"E1\"], \"claims\": []}\n```";

const MODULES: readonly SourceRouteModuleHint[] = [{
  id: 'settings', name: '设置', aliases: ['设置模块'],
  platforms: {
    harmony: {
      components: ['XesAppMain'],
      pages: [{ name: 'SettingPage', component: 'XesAppMain', source: 'XesAppMain/Pages/SettingPage.ets:1', route: 'talxesapp://setting', summary: '设置页 loadData(:1)' }],
    },
  },
}];

async function runScenario(opts: {
  content: string;
  turns: Turn[];
  sourceScopeRouting?: boolean;
  routeModules?: readonly SourceRouteModuleHint[];
  routeTable?: Array<{ name: string; business?: string; pages?: Array<{ name?: string; route?: string; source?: string }> }>;
}) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const skills = new SkillRegistry(resolve(projectRoot, 'skills'));
  await skills.load();

  const offeredTools: string[][] = [];
  const searchArgs: Array<Record<string, unknown>> = [];
  let index = 0;
  const model = new MastraLanguageModelV2Mock({
    doStream: async (call: { tools?: Array<{ name: string }> }) => {
      offeredTools.push((call.tools ?? []).map((t) => t.name));
      const turn = opts.turns[index++];
      if (!turn) throw new Error('scripted model ran out of responses');
      const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
      if ('tool' in turn) {
        chunks.push({ type: 'tool-call', toolCallId: `call-${index}`, toolName: turn.tool, input: JSON.stringify(turn.args) });
      } else {
        chunks.push({ type: 'text-start', id: `text-${index}` }, { type: 'text-delta', id: `text-${index}`, delta: turn.text }, { type: 'text-end', id: `text-${index}` });
      }
      chunks.push({
        type: 'finish', finishReason: 'tool' in turn ? 'tool-calls' : 'stop',
        usage: { inputTokens: 100 + index, outputTokens: 5, totalTokens: 105 + index },
      });
      return { stream: new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }) };
    },
  });
  const configuration = new ModelConfiguration({ filePath: '/tmp/unused-source-route-model.json', env: {} });
  Object.defineProperty(configuration, 'languageModel', { value: async () => model });

  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));
  const toolsets = {
    repository: {
      list_project_files: createTool({
        id: 'list_project_files', description: 'list', inputSchema: z.object({}).passthrough(),
        execute: async () => ['XesAppMain/Pages/SettingPage.ets', 'XesAppMain/Pages/SettingViewModel.ets', 'OtherModule/Other.ets'],
      }),
      search_project_text: createTool({
        id: 'search_project_text', description: 'search', inputSchema: z.object({ query: z.string() }).passthrough(),
        execute: async (args) => {
          searchArgs.push(args);
          return {
            query: args.query, file_glob: '**/*',
            matches: [{ path: 'XesAppMain/Pages/SettingPage.ets', line: 1, excerpt: 'export struct SettingPage' }],
            truncated: false, scanned_files: 3, unreadable_files: 0, scan_limit_reached: false, next_cursor: null,
          };
        },
      }),
      read_project_file: createTool({
        id: 'read_project_file', description: 'read', inputSchema: z.object({ relative_path: z.string() }).passthrough(),
        execute: async (args) => ({
          path: args.relative_path, start_line: 1, end_line: 2, total_lines: 2,
          content: 'export struct SettingPage {\n  loadData() {}\n}', next_line: null,
        }),
      }),
      get_symbol_menu: createTool({
        id: 'get_symbol_menu', description: 'menu', inputSchema: z.object({ relative_paths: z.array(z.string()) }),
        execute: async ({ relative_paths }) => ({
          files: relative_paths.map((p) => ({
            relative_path: p,
            symbols: [{ name: 'loadData', owner: 'SettingPage', kind: 'method', start_line: 2, end_line: 2, lines: 1 }],
            fields: [], route_urls: [], outline_degraded: false,
          })),
          count: relative_paths.length,
        }),
      }),
      search_code_symbols: createTool({ id: 'search_code_symbols', description: 's', inputSchema: z.object({}).passthrough(), execute: async () => ({}) }),
      get_code_outline: createTool({ id: 'get_code_outline', description: 'o', inputSchema: z.object({}).passthrough(), execute: async () => ({}) }),
      trace_code_path: createTool({ id: 'trace_code_path', description: 't', inputSchema: z.object({}).passthrough(), execute: async () => ({}) }),
    },
    round: {
      prepare_source: createTool({ id: 'prepare_source', description: 'p', inputSchema: z.object({}).passthrough(), execute: async () => ({ status: 'bound' }) }),
    },
    code_index: {
      search_code_index: createTool({ id: 'search_code_index', description: 'c', inputSchema: z.object({}).passthrough(), execute: async () => ({ status: 'no_match' }) }),
    },
  };

  const events: DiagnosisStreamEvent[] = [];
  for await (const ev of diagnosis.stream({
    conversation: {
      id: 'source-route-test', messages: [], evidence_state: {}, workspace_path: '/ws',
      platform: 'harmony', repository_id: 'repo', repository_name: 'repo', requested_ref: 'main',
      resolved_commit: 'a'.repeat(40),
      source_repositories: [{ repository_id: 'repo', repository_name: 'repo', requested_ref: 'main', resolved_commit: 'a'.repeat(40), role: 'shell', mount_path: '' }],
    },
    content: opts.content,
    toolsets: toolsets as never,
    navigationPlanning: false,
    sourceScopeRouting: opts.sourceScopeRouting,
    sourceRouteTable: opts.routeTable,
    sourceRouteModules: opts.routeModules,
  })) {
    events.push(ev);
  }
  const terminal = events.at(-1);
  assert.ok(terminal && (terminal.type === 'completed' || terminal.type === 'failed'));
  return { events, terminal, offeredTools, firstTools: offeredTools[0] ?? [], searchArgs };
}

test('非模块 Ontology 主干开启（默认/显式 true）：不注入 allowed_files 不收窄搜索，旧图工具不进模型面', async () => {
  for (const ssr of [undefined, true] as const) {
    const r = await runScenario({
      content: '请查 XesAppSettingViewController 的列表配置逻辑',
      sourceScopeRouting: ssr,
      turns: [
        { tool: 'search_project_text', args: { query: 'Setting', file_glob: '**/*' } },
        { text: '判定：信息查询\n搜索仅作定位线索。' },
      ],
    });
    assert.equal(r.terminal.type, 'completed', JSON.stringify(r.terminal));
    assert.equal(r.searchArgs.length, 1);
    assert.equal(r.searchArgs[0]!.file_glob, '**/*');
    assert.equal(r.searchArgs[0]!.allowed_files, undefined, 'route must never inject allowed_files');
    const tu = r.terminal.tool_usage;
    assert.equal(tu.source_route_narrowed_searches, 0);
    assert.equal(tu.source_route_search_results_filtered_rows, 0);
    assert.equal(tu.source_route_read_out_of_scope, 0);
    assert.equal(tu.source_route_scope_kind, '');
    assert.equal(tu.source_route_module_id, undefined);
    assert.ok(r.firstTools.includes('ontology_map') && r.firstTools.includes('ontology_read'));
    for (const t of ['search_code_symbols', 'get_code_outline', 'trace_code_path', 'search_code_index', 'list_project_files']) {
      assert.ok(!r.firstTools.includes(t), `${t} should not be in model tool surface`);
    }
  }
});

test('显式 sourceScopeRouting=false 对照臂：不挂 ontology_map/ontology_read', async () => {
  const r = await runScenario({
    content: '请查 SettingPage 配置逻辑',
    sourceScopeRouting: false,
    turns: [{ text: '判定：信息查询\n说明。' }],
  });
  assert.equal(r.terminal.type, 'completed');
  assert.ok(!r.firstTools.includes('ontology_map'));
  assert.ok(!r.firstTools.includes('ontology_read'));
});

test('命中模块 Ontology：观测暴露 module 字段、挂载 Ontology 工具、不做模块搜索白名单收窄', async () => {
  const r = await runScenario({
    content: '帮我梳理设置模块的 loadData 逻辑',
    routeModules: MODULES,
    turns: [
      { tool: 'search_project_text', args: { query: 'Setting', file_glob: '**/*' } },
      { tool: 'ontology_read', args: { items: [{ relative_path: 'XesAppMain/Pages/SettingPage.ets', symbols: ['loadData'] }] } },
      { text: '判定：信息查询\nloadData 已核实。' + META_E1 },
    ],
  });
  assert.equal(r.terminal.type, 'completed', JSON.stringify(r.terminal));
  const tu = (r.terminal as Extract<DiagnosisStreamEvent, { type: 'completed' }>).tool_usage;
  assert.equal(tu.source_route_scope_kind, 'module');
  assert.equal(tu.source_route_module_id, 'settings');
  assert.equal(tu.source_route_hit, 1);
  assert.equal(tu.source_route_narrowed_searches, 0);
  assert.equal(r.searchArgs[0]!.allowed_files, undefined);
  assert.ok(r.firstTools.includes('ontology_map') && r.firstTools.includes('ontology_read'));
  assert.ok(!r.firstTools.includes('prepare_source'), '模块合并快照模式不提供 prepare_source');
});

test('静态组件路由表透传：不再触发非模块 page 白名单过滤或 out_of_scope 打标', async () => {
  const r = await runScenario({
    content: 'XesAppMain 里的 SettingPage 怎么初始化？',
    routeTable: [{ name: 'XesAppMain', business: '主框架与设置', pages: [{ name: 'SettingPage', route: 'talxesapp://setting', source: 'XesAppMain/Pages/SettingPage.ets' }] }],
    turns: [
      { tool: 'search_project_text', args: { query: 'Setting' } },
      { tool: 'ontology_read', args: { items: [{ relative_path: 'XesAppMain/Pages/SettingPage.ets', symbols: ['loadData'] }] } },
      { text: '判定：信息查询\n已读取 SettingPage。' + META_E1 },
    ],
  });
  assert.equal(r.terminal.type, 'completed');
  assert.equal(r.terminal.tool_usage.source_route_scope_kind, '');
  assert.equal(r.searchArgs[0]!.allowed_files, undefined);
});
