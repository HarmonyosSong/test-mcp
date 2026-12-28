import assert from 'node:assert/strict';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { DiagnosisAgent, type DiagnosisStreamEvent } from '../src/diagnosis/agent.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { SkillRegistry } from '../src/diagnosis/skills.js';
import { ModelConfiguration } from '../src/model/configuration.js';

type Turn =
  | { text: string }
  | { tool: string; args: Record<string, unknown> };

function modelFor(turns: Turn[]) {
  let index = 0;
  const prompts: unknown[] = [];
  const model = new MastraLanguageModelV2Mock({
    doStream: async (call) => {
      prompts.push(call.prompt);
      const turn = turns[index++];
      if (!turn) throw new Error('scripted model ran out of responses');
      const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
      if ('tool' in turn) {
        chunks.push({
          type: 'tool-call', toolCallId: `call-${index}`,
          toolName: turn.tool, input: JSON.stringify(turn.args),
        });
      } else {
        chunks.push({ type: 'text-start', id: `text-${index}` });
        chunks.push({ type: 'text-delta', id: `text-${index}`, delta: turn.text });
        chunks.push({ type: 'text-end', id: `text-${index}` });
      }
      chunks.push({
        type: 'finish', finishReason: 'tool' in turn ? 'tool-calls' : 'stop',
        usage: { inputTokens: 100 + index, outputTokens: 3, totalTokens: 103 + index, cachedInputTokens: 10 },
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
  return { model, prompts };
}

async function setup(turns: Turn[]) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const skills = new SkillRegistry(resolve(projectRoot, 'skills'));
  await skills.load();
  const configuration = new ModelConfiguration({ filePath: '/tmp/unused-source-nav-test-model.json', env: {} });
  const scripted = modelFor(turns);
  Object.defineProperty(configuration, 'languageModel', { value: async () => scripted.model });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }), 20, 24_000, undefined, null);
  return { diagnosis, scripted };
}

const READ_ARGS = { relative_path: 'AppCacheUtil.java', start_line: 1, end_line: 2 };
const READ_RESULT = {
  path: 'AppCacheUtil.java', start_line: 1, end_line: 2, total_lines: 2, truncated: false,
  has_more_in_file: false,
  content: '1: class AppCacheUtil {\n2:   static void put(String key) {}',
};
const SOURCE_CONTEXT = { repository_id: 'repo-test', resolved_commit: 'a'.repeat(40) };
const READ_ID = (() => {
  const registry = new ObservationRegistry({ sourceContext: SOURCE_CONTEXT });
  const captured = registry.capture('read_project_file', READ_ARGS, READ_RESULT) as {
    evidence_refs: Array<{ id: string }>;
  };
  return captured.evidence_refs[0]!.id;
})();

function javaNavigationTools() {
  return {
    repository: {
      search_code_symbols: createTool({
        id: 'search_code_symbols', description: 'search symbols',
        inputSchema: z.object({ query: z.string(), file_pattern: z.string().optional(), limit: z.number().optional() }),
        execute: async () => ({
          navigation: {
            rows: [], cols: ['name', 'label', 'lines', 'qn', 'file'],
            search_scope: 'callables_and_field_initializers_only; class/type declarations are not indexed',
            empty_result_hint: 'Use search_project_text then get_code_outline',
            scan: { parse_errors: 0 },
          },
        }),
      }),
      search_project_text: createTool({
        id: 'search_project_text', description: 'search text',
        inputSchema: z.object({ query: z.string(), file_glob: z.string().optional(), limit: z.number().optional() }),
        execute: async ({ query }) => ({
          matches: [{ path: 'LocalCache.java', line: 2, content: `public class LocalCache // ${query}` }],
        }),
      }),
      get_code_outline: createTool({
        id: 'get_code_outline', description: 'outline',
        inputSchema: z.object({ relative_path: z.string(), limit: z.number().optional() }),
        execute: async ({ relative_path }) => ({
          navigation: {
            file_path: relative_path,
            cols: ['name', 'label', 'lines', 'qn'],
            rows: [['put', 'Method', '10-12', 'proj.LocalCache.put']],
            scan: { parse_errors: 0 },
          },
        }),
      }),
      trace_code_path: createTool({
        id: 'trace_code_path', description: 'trace',
        inputSchema: z.object({
          function_name: z.string(), direction: z.string().optional(), depth: z.number().optional(),
          limit: z.number().optional(),
        }),
        execute: async () => ({
          navigation: {
            locations: [{ path: 'AppCacheUtil.java', call_line: 2, name: 'put', qualified_name: 'proj.AppCacheUtil.put' }],
            callees: [],
          },
        }),
      }),
      read_project_file: createTool({
        id: 'read_project_file', description: 'read',
        inputSchema: z.object({
          relative_path: z.string(), start_line: z.number().optional(), end_line: z.number().optional(),
          max_chars: z.number().optional(),
        }),
        execute: async () => READ_RESULT,
      }),
    },
  };
}

async function run(diagnosis: DiagnosisAgent, content: string, toolsets: unknown, navigationPlanning: boolean) {
  const events: DiagnosisStreamEvent[] = [];
  for await (const event of diagnosis.stream({
    conversation: {
      id: 'source-navigation-test', messages: [], evidence_state: {},
      platform: 'android', workspace_path: '/tmp/source-navigation-workspace',
      repository_id: SOURCE_CONTEXT.repository_id, resolved_commit: SOURCE_CONTEXT.resolved_commit,
      source_repositories: [{
        repository_id: SOURCE_CONTEXT.repository_id, repository_name: 'test-repo',
        requested_ref: 'test-ref', resolved_commit: SOURCE_CONTEXT.resolved_commit,
        role: 'shell' as const, mount_path: '',
      }],
    },
    content,
    toolsets: toolsets as never,
    navigationPlanning,
    sourceScopeRouting: false,
  })) events.push(event);
  return events;
}

const JAVA_CHAIN_TURNS: Turn[] = [
  { tool: 'search_code_symbols', args: { query: 'LocalCache' } },
  { tool: 'search_project_text', args: { query: 'class LocalCache' } },
  { tool: 'get_code_outline', args: { relative_path: 'LocalCache.java' } },
  { tool: 'trace_code_path', args: { function_name: 'proj.LocalCache.put', direction: 'outbound' } },
  { tool: 'read_project_file', args: READ_ARGS },
  { text: `判定：信息查询\nAppCacheUtil.put 在源码第 2 行被调用 ${READ_ID}` },
];

test('适配规划建议跨文件问题注入可选导航，control 不注入', async () => {
  const question = '请说明 LocalCache.put 跨文件调用到哪些类和方法。';
  const adaptive = await setup([{ text: '判定：证据不足\n尚未读取源码。' }]);
  const adaptiveEvents = await run(adaptive.diagnosis, question, javaNavigationTools(), true);
  const adaptiveLast = adaptiveEvents.at(-1);
  assert.equal(adaptiveLast?.type, 'completed');
  assert.match(JSON.stringify(adaptive.scripted.prompts[0]), /可选导航建议（非强制）/);
  assert.match(JSON.stringify(adaptive.scripted.prompts[0]), /search_code_symbols/);
  const adaptiveUsage = adaptiveLast?.type === 'completed' ? adaptiveLast.tool_usage : {};
  assert.equal(adaptiveUsage.navigation_suggested, 1);
  assert.equal(adaptiveUsage.navigation_called, 0);

  const control = await setup([{ text: '判定：证据不足\n尚未读取源码。' }]);
  const controlEvents = await run(control.diagnosis, question, javaNavigationTools(), false);
  const controlLast = controlEvents.at(-1);
  assert.equal(controlLast?.type, 'completed');
  assert.doesNotMatch(JSON.stringify(control.scripted.prompts[0]), /可选导航建议（非强制）/);
  const controlUsage = controlLast?.type === 'completed' ? controlLast.tool_usage : {};
  assert.equal(controlUsage.navigation_suggested, 0);
});

test('Java 类名空搜索可走文本定位、outline、qn 导航并回读，生成完整观测字段', async () => {
  const { diagnosis, scripted } = await setup(JAVA_CHAIN_TURNS);
  const events = await run(
    diagnosis,
    '请说明 LocalCache.put 跨文件调用到哪些类和方法。',
    javaNavigationTools(),
    true,
  );
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed', completed?.type === 'failed' ? completed.error : JSON.stringify(completed).slice(0, 2000));
  if (completed?.type !== 'completed') return;
  assert.match(JSON.stringify(scripted.prompts[0]), /可选导航建议（非强制）/);
  assert.equal(completed.tool_usage.navigation_suggested, 1);
  assert.equal(completed.tool_usage.navigation_called, 1);
  assert.equal(completed.tool_usage.navigation_result_nonempty, 1);
  assert.equal(completed.tool_usage.navigation_followed_by_read, 1);
  assert.equal(completed.tool_usage.navigation_claim_used, 1);
  assert.equal(completed.tool_usage.navigation_fallback_to_text, 1);
});
