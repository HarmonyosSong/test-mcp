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
  const configuration = new ModelConfiguration({ filePath: '/tmp/unused-search-candidate-model.json', env: {} });
  const scripted = modelFor(turns);
  Object.defineProperty(configuration, 'languageModel', { value: async () => scripted.model });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }), 20, 24_000, undefined, null);
  return { diagnosis };
}

function candidateTools(hasSymbol = true) {
  return {
    repository: {
      search_project_text: createTool({
        id: 'search_project_text', description: 'search text',
        inputSchema: z.object({ query: z.string(), file_glob: z.string().optional(), limit: z.number().optional() }),
        execute: async ({ query }) => ({
          query,
          matches: [{ path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift', line: 537, excerpt: 'cell.setMode(.typeOfCellSwitch)' }],
          truncated: false, scanned_files: 1, unreadable_files: 0, scan_limit_reached: false, next_cursor: null,
        }),
      }),
      search_code_symbols: createTool({
        id: 'search_code_symbols', description: 'symbols',
        inputSchema: z.object({ query: z.string(), file_pattern: z.string().optional(), limit: z.number().optional() }),
        execute: async () => ({
          navigation: {
            cols: ['name', 'label', 'lines', 'qn', 'file'],
            rows: hasSymbol ? [[
              'setMode', 'Method', '62-86', 'proj.XesAppSettingTableViewCell.setMode',
              'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift',
            ]] : [],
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
        inputSchema: z.object({ function_name: z.string(), direction: z.string().optional(), depth: z.number().optional(), limit: z.number().optional() }),
        execute: async () => ({
          navigation: {
            locations: [{
              path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
              qualified_name: 'proj.XesAppSettingViewController.tableView',
              name: 'tableView', start_line: 529, end_line: 603, call_line: 537,
              caller_path: 'XesAppMain/XesAppMain/Swift/Setup/XesAppSettingViewController.swift',
              callee: 'proj.XesAppSettingTableViewCell.setMode',
            }],
            scan: { parse_errors: 0, limited: false },
          },
        }),
      }),
    },
  };
}

async function run(diagnosis: DiagnosisAgent, content: string, toolsets: unknown, options: {
  searchNavigationCandidates?: boolean;
} = {}) {
  const events: DiagnosisStreamEvent[] = [];
  const traces: ToolTraceEntry[] = [];
  for await (const event of diagnosis.stream({
    conversation: { id: 'search-candidate-test', messages: [], evidence_state: {} },
    content,
    toolsets: toolsets as never,
    navigationPlanning: false,
    sourceScopeRouting: false,
    searchNavigationCandidates: options.searchNavigationCandidates,
    onToolTrace: entry => { traces.push(entry); },
  })) events.push(event);
  return { events, traces };
}

const ELIGIBLE_TURNS: Turn[] = [
  { tool: 'search_project_text', args: { query: 'setMode' } },
  { text: '判定：证据不足\n尚未回读候选源码，先不下结论。' },
];

test('符合条件的搜索在成功响应旁附加候选，模型忽略时仍能正常完成并记录观测', async () => {
  const { diagnosis } = await setup(ELIGIBLE_TURNS);
  const { events, traces } = await run(
    diagnosis,
    '请列出所有 setMode 调用所在行及传入的 mode。',
    candidateTools(),
    { searchNavigationCandidates: true },
  );
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.navigation_candidate_eligible, 1);
  assert.equal(completed.tool_usage.navigation_candidate_attached, 1);
  assert.equal(completed.tool_usage.navigation_candidate_followed_by_read, 0);
  assert.equal(completed.tool_usage.navigation_candidate_used_in_answer, 0);
  assert.equal(completed.tool_usage.navigation_candidate_rejected_or_ignored, 1);
  assert.equal(completed.tool_usage.navigation_candidate_fallback_reason, 'none');
  assert.ok(Number(completed.tool_usage.navigation_candidate_chars) > 0);
  assert.equal(
    completed.tool_usage.navigation_candidate_token_estimate,
    Math.ceil(Number(completed.tool_usage.navigation_candidate_chars) / 4),
  );
  const response = traces.find(entry => entry.phase === 'response' && entry.tool === 'search_project_text');
  const result = response?.phase === 'response' ? response.result as { result?: { ast_relation_candidates?: { candidates?: unknown[] } } } : undefined;
  assert.ok(result?.result?.ast_relation_candidates?.candidates?.length);
});

test('普通单文件查询不附带候选，记录不适用原因', async () => {
  const { diagnosis } = await setup([
    { tool: 'search_project_text', args: { query: 'put' } },
    { text: '判定：证据不足\n未读取源码。' },
  ]);
  const { events, traces } = await run(
    diagnosis,
    '阅读 LocalCache.java 中 put 如何合并旧缓存并序列化？',
    candidateTools(),
    { searchNavigationCandidates: true },
  );
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.navigation_candidate_eligible, 0);
  assert.equal(completed.tool_usage.navigation_candidate_attached, 0);
  assert.equal(completed.tool_usage.navigation_candidate_fallback_reason, 'not_eligible');
  assert.equal(completed.tool_usage.navigation_candidate_rejected_or_ignored, 0);
  const response = traces.find(entry => entry.phase === 'response' && entry.tool === 'search_project_text');
  const result = response?.phase === 'response' ? response.result as { result?: Record<string, unknown> } : undefined;
  assert.equal(result?.result?.ast_relation_candidates, undefined);
});

test('未显式启用时保持原文本响应格式，但仍记录候选适用性', async () => {
  const { diagnosis } = await setup(ELIGIBLE_TURNS);
  const { events, traces } = await run(
    diagnosis,
    '请列出所有 setMode 调用所在行及传入的 mode。',
    candidateTools(),
  );
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.tool_usage.navigation_candidate_eligible, 1);
  assert.equal(completed.tool_usage.navigation_candidate_attached, 0);
  assert.equal(completed.tool_usage.navigation_candidate_rejected_or_ignored, 0);
  assert.equal(completed.tool_usage.navigation_candidate_fallback_reason, 'candidate_disabled');
  const response = traces.find(entry => entry.phase === 'response' && entry.tool === 'search_project_text');
  const result = response?.phase === 'response' ? response.result as { result?: Record<string, unknown> } : undefined;
  assert.equal(result?.result?.ast_relation_candidates, undefined);
});
