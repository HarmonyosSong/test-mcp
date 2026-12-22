import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { resolve, dirname, join } from 'node:path';
import test from 'node:test';
import { Mastra } from '@mastra/core/mastra';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import { createTool } from '@mastra/core/tools';
import { z } from 'zod';

import { closePendingToolEvents, DiagnosisAgent } from '../src/diagnosis/agent.js';
import type { DiagnosisRunInput, DiagnosisStreamEvent } from '../src/diagnosis/agent.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { SkillRegistry } from '../src/diagnosis/skills.js';
import { ModelConfiguration } from '../src/model/configuration.js';

/**
 * 单 loop 诊断轮次回归（去编排化后替代 legacy-diagnosis-regression）。
 *
 * 与旧套件的核心差异：不再有 submit_diagnosis_report / 阶段 / 门禁；
 * 模型自主决定工具路径，最终回答经 FinalAnswerValidator 校验（判定锚点 + ev-ID 存在性）后放出。
 * 仍沿用 legacy fixture 的五个场景，保证行为连续性可对照。
 */

type Turn =
  | { text: string }
  | { tool: string; args: Record<string, unknown>; id?: string; finishReason?: 'tool-calls' | 'stop' }
  | { tools: Array<{ tool: string; args: Record<string, unknown>; id?: string }> };

type LegacyDiagnosisCase = {
  id?: string;
  scenario?: string;
  title: string;
  description: string;
  evidence: string;
  expected_verdict: string;
  knowledge_entry?: string;
  question?: string;
  answer?: string;
  narrowed_scope?: string;
  followup?: string;
  tool_calls?: string[];
  expected_executed?: string[];
  expected_tool_statuses?: string[];
  failure_limit?: number;
};

const legacyCases = readFileSync(new URL('./fixtures/legacy-diagnosis-cases.jsonl', import.meta.url), 'utf8')
  .split(/\r?\n/)
  .filter(Boolean)
  .map((line) => JSON.parse(line) as LegacyDiagnosisCase);

function legacyCase(selector: (item: LegacyDiagnosisCase) => boolean): LegacyDiagnosisCase {
  const item = legacyCases.find(selector);
  assert.ok(item, 'expected legacy diagnosis fixture');
  return item;
}

assert.equal(legacyCases.length, 5, 'legacy diagnosis fixture row count changed');

const VERDICT_TEXT: Record<string, string> = {
  info_lookup: '信息查询',
  located: '已定位',
  probable: '可能定位',
  insufficient_evidence: '证据不足',
  tool_error: '工具异常',
};

/** 给脚本化的最终回答补上判定锚点（模拟遵循输出规范的模型）。 */
function anchored(verdict: string, body: string): string {
  return `判定：${VERDICT_TEXT[verdict] ?? verdict}\n${body}`;
}

function modelFor(turns: Turn[]) {
  let index = 0;
  const prompts: unknown[] = [];
  const offered: string[][] = [];
  const model = new MastraLanguageModelV2Mock({
    doStream: async (call) => {
      prompts.push(call.prompt);
      offered.push((call.tools ?? []).map(tool => tool.name));
      const turn = turns[index++];
      if (!turn) throw new Error('scripted model ran out of responses');
      const chunks: any[] = [{ type: 'stream-start', warnings: [] }];
      if ('tools' in turn) {
        for (const [toolIndex, call] of turn.tools.entries()) chunks.push({
          type: 'tool-call',
          toolCallId: call.id ?? `call-${index}-${toolIndex}`,
          toolName: call.tool,
          input: JSON.stringify(call.args),
        });
      } else if ('tool' in turn) {
        chunks.push({
          type: 'tool-call',
          toolCallId: turn.id ?? `call-${index}`,
          toolName: turn.tool,
          input: JSON.stringify(turn.args),
        });
      } else {
        chunks.push({ type: 'text-start', id: `text-${index}` });
        chunks.push({ type: 'text-delta', id: `text-${index}`, delta: turn.text });
        chunks.push({ type: 'text-end', id: `text-${index}` });
      }
      chunks.push({
        type: 'finish',
        finishReason: 'tools' in turn || ('tool' in turn && (turn.finishReason ?? 'tool-calls') === 'tool-calls')
          ? 'tool-calls' : 'stop',
        // 逐步递增量：便于区分「末步快照」与「轮累计」口径。
        usage: {
          inputTokens: 100 + index,
          outputTokens: 3,
          totalTokens: 103 + index,
          cachedInputTokens: 40 + index,
        },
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
  return { model, consumed: () => index, prompts, offered };
}

async function setup(
  turns: Turn[],
  maxToolFailures?: number,
  historyBudgetChars?: number,
  contextEviction?: {
    enabled: boolean;
    budgetTokens?: number;
    targetTokens?: number;
    keepRecentResults?: number;
    minEvictChars?: number;
    clampChars?: number;
    offloadDir: string;
    summarize?: (input: { system: string; user: string; maxOutputTokens: number }) => Promise<string>;
  },
  codeIndexWindowSummary?: string,
  indexMode?: 'fast' | 'builtin',
  stringFlowEnabled = false,
) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const skills = new SkillRegistry(resolve(projectRoot, 'skills'));
  await skills.load();
  const configuration = new ModelConfiguration({ filePath: '/tmp/unused-mastra-test-model.json', env: {} });
  const scripted = modelFor(turns);
  Object.defineProperty(configuration, 'languageModel', { value: async () => scripted.model });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }), maxToolFailures, historyBudgetChars, contextEviction, codeIndexWindowSummary, indexMode, stringFlowEnabled);
  return { diagnosis, scripted };
}

async function run(
  diagnosis: DiagnosisAgent,
  content: string,
  options: {
    conversation?: Partial<DiagnosisRunInput['conversation']>;
    toolsets?: DiagnosisRunInput['toolsets'];
    softDeadlineAt?: number | null;
    onToolTrace?: DiagnosisRunInput['onToolTrace'];
  } = {},
): Promise<DiagnosisStreamEvent[]> {
  const events: DiagnosisStreamEvent[] = [];
  for await (const event of diagnosis.stream({
    conversation: { id: 'single-loop-regression', messages: [], evidence_state: {}, ...options.conversation },
    content,
    toolsets: options.toolsets,
    softDeadlineAt: options.softDeadlineAt,
    onToolTrace: options.onToolTrace,
  })) events.push(event);
  return events;
}

test('完整工具轨迹回调保留未截断请求与响应并关联 call ID', async () => {
  const largeText = '完整响应'.repeat(300);
  const traces: Array<Record<string, unknown>> = [];
  const lookup = createTool({
    id: 'lookup_issue',
    description: 'Look up a product support rule.',
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => ({ matches: [{ name: query, text: largeText }] }),
  });
  const { diagnosis } = await setup([
    { tool: 'lookup_issue', args: { query: '入口没有显示' } },
    { text: anchored('info_lookup', '该入口仅对符合条件的课程开放。') },
  ]);
  const events = await run(diagnosis, '为什么我的课程没有这个入口？', {
    toolsets: { knowledge: { lookup_issue: lookup } },
    onToolTrace: entry => { traces.push(entry as unknown as Record<string, unknown>); },
  });

  assert.equal(events.at(-1)?.type, 'completed');
  assert.equal(traces.length, 2);
  assert.equal(traces[0]?.phase, 'request');
  assert.equal(traces[0]?.tool, 'lookup_issue');
  assert.deepEqual(traces[0]?.arguments, { query: '入口没有显示' });
  assert.equal(traces[1]?.phase, 'response');
  assert.equal(traces[1]?.call_id, traces[0]?.call_id);
  assert.equal(traces[1]?.status, 'completed');
  assert.equal((traces[1]?.result as { matches?: Array<{ text?: string }> })?.matches?.[0]?.text, largeText);
  assert.ok(JSON.stringify(traces[1]?.result).length > 1000);
});

test('unmatched tool calls close as failed once with unknown result semantics', () => {
  const event = {
    id: 'call-pending',
    tool: 'read_project_file',
    status: 'running',
    summary: '调用 read_project_file',
    arguments_summary: null,
    result_summary: null,
    duration_ms: null,
    created_at: new Date(0).toISOString(),
  };
  const steps = new Map([[event.id, event]]);
  const startedAt = new Map([[event.id, 100]]);
  const closed = closePendingToolEvents(steps, startedAt, '工具调用未收到结果', 150);

  assert.equal(closed.length, 1);
  assert.equal(closed[0]?.status, 'failed');
  assert.equal(closed[0]?.summary, '工具调用未收到结果');
  assert.equal(closed[0]?.result_summary, '工具结果未知');
  assert.equal(closed[0]?.duration_ms, 50);
  assert.equal(startedAt.has(event.id), false);
  assert.deepEqual(closePendingToolEvents(steps, startedAt, '重复关闭', 200), []);
});

test('duplicate provider tool-call IDs fail without duplicating or mispairing events', async () => {
  const duplicate = { tool: 'load_skill', args: { name: 'locate-app-issue' }, id: 'provider-duplicate-id' } as const;
  const { diagnosis } = await setup([duplicate, duplicate]);
  const events = await run(diagnosis, '检查登录页白屏');
  const starts = events.filter((event) => event.type === 'tool-start');
  const ends = events.filter((event) => event.type === 'tool-end');
  const terminal = events.at(-1);

  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(starts[0]?.type === 'tool-start' ? starts[0].event.id : null, 'provider-duplicate-id');
  assert.equal(ends[0]?.type === 'tool-end' ? ends[0].event.id : null, 'provider-duplicate-id');
  assert.equal(terminal?.type, 'failed');
  if (terminal?.type === 'failed') assert.equal(terminal.failure_category, 'tool_protocol_error');
});

test('知识问答不绑源码：规则命中后直接给出含判定锚点的回答', async () => {
  const sample = legacyCase((item) => item.title === '登录有问题');
  const { diagnosis, scripted } = await setup([
    { tool: 'lookup_issue', args: { query: '入口没有显示' } },
    { text: anchored('info_lookup', '该入口仅对符合条件的课程开放；请检查课程类型和当前版本。') },
  ]);
  const lookup = createTool({
    id: 'lookup_issue',
    description: 'Look up a product support rule.',
    inputSchema: z.object({ query: z.string() }),
    execute: async () => ({ matches: [{ name: 'feature-availability', text: '此功能仅对特定课程开放。' }] }),
  });
  const events = await run(diagnosis, '为什么我的课程没有这个入口？', {
    toolsets: { knowledge: { lookup_issue: lookup } },
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  // 结构化报告已退役：report 恒为 null，判定来自文本锚点。
  assert.equal(completed.report, null);
  assert.equal(completed.verdict, 'info_lookup');
  assert.match(completed.text, /仅对符合条件的课程开放/);
  assert.match(completed.text, /^判定：信息查询/);
  // 知识结果不是观测：注册表保持为空。
  assert.equal((completed.evidence_state.entries as unknown[] | undefined)?.length ?? 0, 0);
  assert.equal(typeof completed.tool_usage.model_requests, 'number');
  assert.ok(Number(completed.tool_usage.model_requests) >= 1);
  const prompt = JSON.stringify(scripted.prompts[0]);
  assert.match(prompt, /学而思 App 问题总入口/);
  assert.match(prompt, /自主决定排查路径/);
  assert.match(prompt, /判定锚点/);
  void sample;
});

test('Agent 并行执行只读调用，乱序完成和合并请求仍按调用 ID 配对', async () => {
  const { diagnosis } = await setup([
    { tools: [
      { tool: 'lookup_issue', args: { query: '登录入口条件' } },
      { tool: 'lookup_issue', args: { query: '课程类型限制' } },
      { tool: 'lookup_issue', args: { query: '登录入口条件' } },
    ] },
    { text: anchored('info_lookup', '该入口受课程类型限制。') },
  ]);
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const lookup = createTool({
    id: 'lookup_issue',
    description: 'Look up a product support rule.',
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => {
      calls += 1;
      active += 1;
      maximum = Math.max(maximum, active);
      await new Promise((resolve) => setTimeout(resolve, query === '登录入口条件' ? 35 : 5));
      active -= 1;
      return { matches: [{ name: query }] };
    },
  });
  const events = await run(diagnosis, '为什么我的课程没有这个入口？', {
    toolsets: { knowledge: { lookup_issue: lookup } },
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  assert.equal(calls, 2);
  assert.equal(maximum, 2, 'Mastra must run the model-supplied tool batch concurrently');
  if (completed?.type === 'completed') {
    assert.equal(completed.tool_usage.attempted, 3);
    assert.equal(completed.tool_usage.coalesced_reads, 1);
    assert.equal(completed.tool_usage.peak_reads, 2);
  }
  const ends = events.flatMap(e => e.type === 'tool-end' ? [e.event] : []);
  assert.equal(ends.length, 3);
  for (const [index, query] of ['登录入口条件', '课程类型限制', '登录入口条件'].entries()) {
    const event = ends.find(e => e.id === 'call-1-' + index);
    assert.ok(event?.arguments_summary?.includes(query));
    assert.ok(event?.result_summary?.includes(query));
  }
});

test('窗口水位快照取末步实报输入，且按校验重试轮重置', async () => {
  const lookup = createTool({
    id: 'lookup_issue',
    description: 'Look up a product support rule.',
    inputSchema: z.object({ query: z.string() }),
    execute: async () => ({ matches: [{ name: 'feature-availability', text: '此功能仅对特定课程开放。' }] }),
  });
  const toolsets = { knowledge: { lookup_issue: lookup } };

  // 单轮多步：快照=末步实报（102），轮累计毛输入（101+102=203）保持不变。
  const single = await setup([
    { tool: 'lookup_issue', args: { query: '入口没有显示' } },
    { text: anchored('info_lookup', '该入口仅对符合条件的课程开放。') },
  ]);
  const singleEvents = await run(single.diagnosis, '为什么我的课程没有这个入口？', { toolsets });
  const singleCompleted = singleEvents.at(-1);
  assert.equal(singleCompleted?.type, 'completed');
  if (singleCompleted?.type !== 'completed') return;
  assert.equal(singleCompleted.context_tokens, 102);
  assert.equal(singleCompleted.context_cache_read_tokens, 42);
  assert.equal(singleCompleted.input_tokens, 101 + 102);

  // 校验打回重试：快照按重试轮重置，取放行轮（103）而不是打回轮的 102。
  const retried = await setup([
    { tool: 'lookup_issue', args: { query: '入口没有显示' } },
    { text: '没有判定锚点的回答，会被校验打回。' },
    { text: anchored('info_lookup', '该入口仅对符合条件的课程开放。') },
  ]);
  const retriedEvents = await run(retried.diagnosis, '为什么我的课程没有这个入口？', { toolsets });
  const retriedCompleted = retriedEvents.at(-1);
  assert.equal(retriedCompleted?.type, 'completed');
  if (retriedCompleted?.type !== 'completed') return;
  assert.equal(retriedCompleted.input_tokens, 101 + 102 + 103);
  assert.equal(retriedCompleted.context_tokens, 103);
  assert.equal(retriedCompleted.context_cache_read_tokens, 43);
});

test('incident 全链路：prepare_source 绑定后读码，最终回答引用真实 ev-ID', async () => {
  const sample = legacyCase((item) => item.title === '登录页启动白屏');
  const location = sample.evidence.match(/ at (.+):(\d+)$/);
  assert.ok(location, 'source fixture must include a path and line');
  const [, relativePath, lineText] = location;
  const line = Number(lineText);
  const source = `// fixture lines before observed source\n`.repeat(line - 1) + `throw new TypeError('${sample.evidence.split(':')[0]}')`;
  const sourceIdentity = {
    repository_id: 'repo-fixture',
    resolved_commit: 'a'.repeat(40),
  };
  // 与运行时注册表相同的哈希输入预计算 ev-ID（内容哈希契约，跨进程稳定）。
  const observed = new ObservationRegistry({ sourceContext: sourceIdentity }).capture(
    'read_project_file',
    { relative_path: relativePath },
    { path: relativePath, start_line: line, end_line: line, content: source },
  ) as { evidence_refs: Array<{ id: string }> };
  const id = observed.evidence_refs[0]!.id;

  const { diagnosis } = await setup([
    { tool: 'prepare_source', args: { hint: '学而思 鸿蒙 7.8.0' } },
    { tool: 'read_project_file', args: { relative_path: relativePath } },
    { text: anchored(sample.expected_verdict, `启动白屏源于 ${relativePath}:${line} 访问缺失字段抛出 TypeError（观测 ${id}）。`) },
  ]);
  const prepareSource = createTool({
    id: 'prepare_source',
    description: 'Bind a read-only source snapshot.',
    inputSchema: z.object({ hint: z.string().optional() }),
    execute: async () => ({ status: 'bound', workspace_path: '/fixture', ...sourceIdentity }),
  });
  const read = createTool({
    id: 'read_project_file',
    description: 'Read source from the bound test workspace.',
    inputSchema: z.object({ relative_path: z.string() }),
    execute: async () => ({ path: relativePath, start_line: line, end_line: line, content: source }),
  });
  const events = await run(diagnosis, sample.description, {
    conversation: {
      workspace_path: '/fixture',
      repository_id: sourceIdentity.repository_id,
      resolved_commit: sourceIdentity.resolved_commit,
    },
    toolsets: { round: { prepare_source: prepareSource }, repository: { read_project_file: read } },
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.verdict, sample.expected_verdict);
  assert.equal(completed.report, null);
  const entries = completed.evidence_state.entries as Array<{ source: string; source_context?: unknown }>;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.source, 'mcp:read_project_file');
  assert.deepEqual(entries[0]?.source_context, { ...sourceIdentity, path: relativePath });
  assert.equal(completed.tool_usage.budget_attempted, 2);
});

test('跨端对比：对照端观测携带对照端身份，双端 ev-ID 同场引用通过校验', async () => {
  const path = 'src/crossReport/SucceedListItem';
  const incidentRepos = [{
    repository_id: 'repo-harmony', repository_name: 'xesapp-harmony',
    requested_ref: '7.106.0', resolved_commit: 'a'.repeat(40), role: 'shell' as const, mount_path: '',
  }];
  const compareRepos = [{
    repository_id: 'repo-ios', repository_name: 'xesapp-ios',
    requested_ref: 'xueersi_v7.106.0_1000_20261101', resolved_commit: 'b'.repeat(40), role: 'shell' as const, mount_path: '',
  }];
  const incidentContent = { path, start_line: 44, end_line: 44, content: 'if (kuabaoType === 3 && kuabaoStatus === "4")' };
  const compareContent = { path, start_line: 44, end_line: 44, content: 'if (pendingPayment == 1)' };
  // 与运行时相同的哈希输入预计算双端 ev-ID（target 路由参数不进入哈希）。
  const probe = new ObservationRegistry({ sourceContexts: incidentRepos, compareSourceContexts: () => ({ contexts: compareRepos }) });
  const incidentId = (probe.capture('read_project_file', { relative_path: path }, incidentContent) as {
    evidence_refs: Array<{ id: string }>;
  }).evidence_refs[0]!.id;
  const compareId = (probe.capture('read_project_file', { relative_path: path, target: 'compare' }, compareContent) as {
    evidence_refs: Array<{ id: string }>;
  }).evidence_refs[0]!.id;
  assert.notEqual(incidentId, compareId);

  const { diagnosis } = await setup([
    { tool: 'read_project_file', args: { relative_path: path } },
    { tool: 'read_project_file', args: { relative_path: path, target: 'compare' } },
    { text: anchored('probable', `鸿蒙侧按 kuabaoStatus 判定（观测 ${incidentId}），iOS 侧按 pendingPayment 判定（观测 ${compareId}），两端实现不一致。`) },
  ]);
  const read = createTool({
    id: 'read_project_file',
    description: 'Read source from a bound workspace (incident or compare by target).',
    inputSchema: z.object({ relative_path: z.string(), target: z.string().optional() }),
    execute: async (args) => (args.target === 'compare' ? compareContent : incidentContent),
  });
  const events = await run(diagnosis, '鸿蒙端跨报成功记录不展示去结算按钮', {
    conversation: {
      platform: 'harmony',
      workspace_path: '/fixture/harmony',
      repository_id: 'repo-harmony',
      resolved_commit: 'a'.repeat(40),
      source_repositories: incidentRepos,
      compare_sources: {
        ios: {
          platform: 'ios', product_line: 'xueersi', form_factor: null,
          version: '7.106.0', build: null,
          workspace_path: '/fixture/ios',
          repository_id: 'repo-ios', repository_name: 'xesapp-ios',
          requested_ref: 'xueersi_v7.106.0_1000_20261101', resolved_commit: 'b'.repeat(40),
          source_repositories: compareRepos,
          source_completeness: 'partial', source_limitations: [],
          bound_at: new Date(0).toISOString(),
        },
      },
    },
    toolsets: { repository: { read_project_file: read } },
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.verdict, 'probable');
  const entries = completed.evidence_state.entries as Array<{
    id: string; source_context?: { repository_id: string; resolved_commit: string };
  }>;
  assert.equal(entries.length, 2);
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  assert.equal(byId.get(incidentId)?.source_context?.repository_id, 'repo-harmony');
  assert.equal(byId.get(compareId)?.source_context?.repository_id, 'repo-ios');
  assert.equal(completed.tool_usage.budget_attempted, 2);
});

test('validator 打回重试：无锚点回答不外发，反馈后重答', async () => {
  const { diagnosis, scripted } = await setup([
    { text: '这个入口只对部分课程开放。' },
    { text: anchored('info_lookup', '这个入口只对部分课程开放，请确认课程类型。') },
  ]);
  const events = await run(diagnosis, '为什么我的课程没有这个入口？');
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.verdict, 'info_lookup');
  assert.match(completed.text, /^判定：信息查询/);

  // 文本缓冲：第一次未通过校验的回答从未以 text 事件放出。
  const textEvents = events.filter((event) => event.type === 'text');
  assert.equal(textEvents.length, 1);
  assert.match(textEvents[0]!.type === 'text' ? textEvents[0].delta : '', /判定：信息查询/);

  // 校验反馈作为用户消息进入下一轮提示。
  assert.match(JSON.stringify(scripted.prompts[1]), /判定锚点/);
  const roles = completed.messages_state.map((message) => message.role);
  assert.deepEqual(roles, ['user', 'assistant', 'user', 'assistant']);
  assert.match(String(completed.messages_state[2]?.content), /判定锚点/);
});

test('校验持续不合格时撤回草稿并降级，verdict 记 null', async () => {
  const { diagnosis } = await setup([
    { text: '第一次回答，没有锚点。' },
    { text: '第二次回答，仍然没有锚点。' },
    { text: '第三次回答，依旧没有锚点。' },
  ]);
  const events = await run(diagnosis, '登录失败');
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.verdict, null);
  assert.match(completed.text, /^判定：证据不足/);
  assert.doesNotMatch(completed.text, /第三次回答/);
  const textEvents = events.filter((event) => event.type === 'text');
  assert.equal(textEvents.length, 1, '只有最终一轮的文本被放出');
  assert.equal(completed.messages_state.length, 6, '两轮打回反馈都留在持久化轨迹里');
});

test('软时限到期：工具关闭返回收尾提示，模型用已有证据收尾', async () => {
  let readCalls = 0;
  const { diagnosis } = await setup([
    { tool: 'read_project_file', args: { relative_path: 'Entry.ets' } },
    { text: anchored('insufficient_evidence', '本轮已到收尾时间，尚未取得源码观测；请提供日志或版本信息后重试。') },
  ]);
  const read = createTool({
    id: 'read_project_file',
    description: 'Read source.',
    inputSchema: z.object({ relative_path: z.string() }),
    execute: async () => {
      readCalls += 1;
      return { path: 'Entry.ets', start_line: 1, content: 'x' };
    },
  });
  const events = await run(diagnosis, '页面打开失败', {
    toolsets: { repository: { read_project_file: read } },
    softDeadlineAt: Date.now() - 1_000,
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(readCalls, 0, '软时限后底层工具不再真实执行');
  assert.equal(completed.verdict, 'insufficient_evidence');
  assert.equal(completed.tool_usage.soft_closed, 1);
  const ends = events.filter((event) => event.type === 'tool-end');
  assert.equal(ends.length, 1);
  assert.equal(ends[0]!.type === 'tool-end' ? ends[0].event.status : null, 'failed');
  assert.match(ends[0]!.type === 'tool-end' ? ends[0].event.result_summary ?? '' : '', /收尾/);
});

test('外部协查预算耗尽：工具如实返回缺口，模型基于已有证据收尾', async () => {
  const { diagnosis, scripted } = await setup([
    { tool: 'consult_compass', args: { question: '请核查排行榜接口实现' } },
    { text: anchored('insufficient_evidence', '本地知识未覆盖该接口，本轮外部协查次数已用完；请补充接口返回示例后再查。') },
  ]);
  const consult = createTool({
    id: 'consult_compass',
    description: 'Delegate to the external full-stack agent.',
    inputSchema: z.object({ question: z.string(), context: z.string().optional() }),
    execute: async () => ({ status: 'budget_exhausted', note: '本轮外部协查次数已用完' }),
  });
  // 真实挂载中 consult_compass 与 request_compass_followup 总是同时存在（web 渠道），
  // 提示词协查段以 followup 可用为锚；单挂 consult 的组合线上不存在。
  const followup = createTool({
    id: 'request_compass_followup',
    description: 'Delegate with async follow-up.',
    inputSchema: z.object({ question: z.string(), context: z.string().optional() }),
    execute: async () => ({ status: 'pending' }),
  });
  const events = await run(diagnosis, '请查询一下英语绘本阅读排行榜的接口', {
    toolsets: { round: { consult_compass: consult, request_compass_followup: followup } },
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.verdict, 'insufficient_evidence');
  const prompt = JSON.stringify(scripted.prompts[0]);
  assert.match(prompt, /Compass（服务端研发 Agent/);
  assert.match(prompt, /与本地观测同级/);
  assert.doesNotMatch(prompt, /仅来自远端 Agent 报告|本地未验证/);
});

test('协查完成态结论作为正式观测：最终回答可直接引用其 ev-ID 支撑判定', async () => {
  const consultResult = {
    status: 'completed',
    conclusion: '服务端 successRecord 接口在多退少补场景返回 kuabaoStatus=1。',
    consultation_id: 'consult-evidence-fixture',
    truncated: false,
    limitations: [],
  };
  const observed = new ObservationRegistry().capture(
    'consult_compass',
    { question: '请核查 successRecord 接口返回值' },
    consultResult,
  ) as { evidence_refs: Array<{ id: string }> };
  const evidenceId = observed.evidence_refs[0]!.id;
  const { diagnosis } = await setup([
    { tool: 'consult_compass', args: { question: '请核查 successRecord 接口返回值' } },
    { text: anchored('located', `服务端在多退少补场景返回 kuabaoStatus=1，与客户端按钮条件不匹配（观测 ${evidenceId}）。`) },
  ]);
  const consult = createTool({
    id: 'consult_compass',
    description: 'Delegate to the Compass server development agent.',
    inputSchema: z.object({ question: z.string() }),
    execute: async () => consultResult,
  });
  const events = await run(diagnosis, '多退少补场景为什么没有去结算按钮？', {
    toolsets: { round: { consult_compass: consult } },
  });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.equal(completed.verdict, 'located');
  const entries = completed.evidence_state.entries as Array<{
    id: string; kind: string; source: string; observation_context?: { consultation_id?: string };
  }>;
  assert.equal(entries.length, 1);
  assert.equal(entries[0]?.id, evidenceId);
  assert.equal(entries[0]?.kind, 'external');
  assert.equal(entries[0]?.source, 'compass:consult_compass');
  assert.equal(entries[0]?.observation_context?.consultation_id, 'consult-evidence-fixture');
});

test('工具事件：不脱敏，uid/电话/凭证均明文保留', async () => {
  const rawQuery = 'uid=student-fixture-001 phone=+8613800000000';
  const { diagnosis } = await setup([
    { tool: 'lookup_issue', args: { query: rawQuery } },
    { text: anchored('info_lookup', '已完成查询。') },
  ]);
  const lookup = createTool({
    id: 'lookup_issue',
    description: 'fixture query',
    inputSchema: z.object({ query: z.string() }),
    execute: async ({ query }) => ({ query, authorization: 'Bearer fixture-secret-token' }),
  });
  const events = await run(diagnosis, '学员编号: student-fixture-001; 联系电话: +8613800000000', {
    toolsets: { knowledge: { lookup_issue: lookup } },
  });
  const serialized = JSON.stringify(events.filter((event) => event.type === 'tool-start' || event.type === 'tool-end'));
  // 2026-11-13 起不脱敏：全链路内网明文，便于跨侧排查。
  assert.equal(serialized.includes('student-fixture-001'), true);
  assert.equal(serialized.includes('+8613800000000'), true);
  assert.equal(serialized.includes('13800000000'), true);
  assert.equal(serialized.includes('fixture-secret-token'), true);
});

test('多轮澄清：问题与回答跨轮保留在提示里', async () => {
  const sample = legacyCase((item) => item.id === 'clarify-entry-without-end');
  const question = sample.question!;
  const answer = sample.answer!;
  const { diagnosis, scripted } = await setup([
    { tool: 'load_skill', args: { name: 'locate-app-issue' } },
    { tool: 'lookup_issue', args: { query: sample.description } },
    { text: anchored('insufficient_evidence', question) },
    { text: anchored('insufficient_evidence', '已收窄到鸿蒙的历史录音回看入口，不是新评测；当前仍缺少实际日志，不能确定根因。') },
  ]);
  const lookup = createTool({
    id: 'lookup_issue',
    description: 'Look up a local symptom entry.',
    inputSchema: z.object({ query: z.string() }),
    execute: async () => ({
      matches: [{ name: 'picturebook-speech-eval-failure', section: '区分它们需要什么', text: '区分新评测和我的作品回看 evaluationCheckView。' }],
    }),
  });
  const toolsets = { knowledge: { lookup_issue: lookup } };
  const first = await run(diagnosis, sample.description, { toolsets });
  const firstFinal = first.at(-1);
  assert.equal(firstFinal?.type, 'completed');
  if (firstFinal?.type !== 'completed') return;
  assert.match(firstFinal.text, /浏览器|入口/);
  assert.equal(firstFinal.verdict, 'insufficient_evidence');

  // 模拟真实跨轮：messages_state 持久化为带 status 的会话消息后进入下一轮。
  const carried = (firstFinal.messages_state as Array<{ role: string; content: string }>)
    .map((message) => ({ ...message, status: 'completed' }));
  const second = await run(diagnosis, answer, {
    conversation: {
      messages: carried as unknown as DiagnosisRunInput['conversation']['messages'],
      evidence_state: firstFinal.evidence_state,
    },
    toolsets,
  });
  const secondFinal = second.at(-1);
  assert.equal(secondFinal?.type, 'completed');
  if (secondFinal?.type === 'completed') {
    assert.match(secondFinal.text, /历史录音回看入口/);
    assert.equal(secondFinal.verdict, 'insufficient_evidence');
  }
  const serializedPrompts = JSON.stringify(scripted.prompts);
  assert.match(serializedPrompts, new RegExp(question.slice(0, 8)));
  assert.match(serializedPrompts, new RegExp(answer.slice(0, 8)));
  assert.match(serializedPrompts, /evaluationCheckView/);
});

test('同签名失败禁原样重试：换路径后继续，最终如实收尾', async () => {
  const sample = legacyCase((item) => item.id === 'one-tool-failure-recover');
  const { diagnosis } = await setup([
    ...sample.tool_calls!.map((relative_path) => ({ tool: 'read_project_file', args: { relative_path } })),
    { text: anchored(sample.expected_verdict, '读取失败后继续检查，但目前证据仍不足。') },
  ]);
  const executed: string[] = [];
  const read = createTool({
    id: 'read_project_file',
    description: 'Read source from the bound test workspace.',
    inputSchema: z.object({ relative_path: z.string() }),
    execute: async ({ relative_path }) => {
      executed.push(relative_path);
      if (relative_path !== 'present.ets') throw new Error('injected unreadable file');
      return { path: relative_path, start_line: 1, end_line: 1, content: '// no causal evidence' };
    },
  });
  const events = await run(diagnosis, sample.description, { toolsets: { repository: { read_project_file: read } } });
  assert.equal(events.at(-1)?.type, 'completed');
  assert.deepEqual(executed, sample.expected_executed);
  assert.deepEqual(
    events.filter((event) => event.type === 'tool-end').map((event) => event.type === 'tool-end' && event.event.status),
    sample.expected_tool_statuses,
  );
});

test('失败预算耗尽后仍允许收尾回答', async () => {
  const sample = legacyCase((item) => item.id === 'turn-failure-limit');
  const turns = sample.tool_calls!.map((relative_path) => ({ tool: 'read_project_file', args: { relative_path } } as Turn));
  turns.push({ text: anchored(sample.expected_verdict, '连续读取失败，当前证据不足，请提供可访问的源码或日志。') });
  const { diagnosis } = await setup(turns, sample.failure_limit);
  const executed: string[] = [];
  const read = createTool({
    id: 'read_project_file',
    description: 'Read source from the bound test workspace.',
    inputSchema: z.object({ relative_path: z.string() }),
    execute: async ({ relative_path }) => {
      executed.push(relative_path);
      throw new Error('injected unreadable file');
    },
  });
  const events = await run(diagnosis, sample.description, { toolsets: { repository: { read_project_file: read } } });
  const completed = events.at(-1);
  assert.equal(completed?.type, 'completed');
  if (completed?.type !== 'completed') return;
  assert.deepEqual(executed, sample.expected_executed);
  const toolEnds = events.filter((event) => event.type === 'tool-end');
  assert.deepEqual(
    toolEnds.map((event) => event.type === 'tool-end' && event.event.status),
    sample.expected_tool_statuses,
  );
  assert.equal(completed.tool_usage.budget_failures, sample.failure_limit);
});

test('skills requiring unavailable tools are omitted and cannot be loaded', async () => {
  const { diagnosis } = await setup([
    { tool: 'load_skill', args: { name: 'removed-manual-repository-binding' } },
    { text: anchored('tool_error', '当前没有仓库绑定工具，因此我不能声称已经绑定。') },
  ]);
  const events = await run(diagnosis, '请检查代码');
  const failedLoad = events.find((event) => event.type === 'tool-end' && event.event.tool === 'load_skill');
  assert.equal(failedLoad?.type === 'tool-end' ? failedLoad.event.status : null, 'failed');
  assert.match(failedLoad?.type === 'tool-end' ? failedLoad.event.result_summary ?? '' : '', /unavailable skill/);
});

test('load_skill 命中被过滤技能时返回错误结果，整轮照常完成（线上事故回归）', async () => {
  // API_MCP 未配置：get-simulation-login-token 被 required_tools 过滤出目录，
  // 但旧提示词硬编码指引模型 load 它，throw 曾被 Mastra 包装成流错误炸掉整轮。
  const { diagnosis } = await setup([
    { tool: 'load_skill', args: { name: 'get-simulation-login-token' } },
    { text: anchored('tool_error', '模拟登录能力当前未配置，无法查询 Token。') },
  ]);
  const events = await run(diagnosis, '帮我生成学员 165010784572 的模拟登录 token');
  const failedLoad = events.find((event) => event.type === 'tool-end' && event.event.tool === 'load_skill');
  assert.equal(failedLoad?.type === 'tool-end' ? failedLoad.event.status : null, 'failed');
  assert.match(failedLoad?.type === 'tool-end' ? failedLoad.event.result_summary ?? '' : '', /unavailable skill/);
  // 关键：错误结果可被模型消化，整轮 completed 而非 failed。
  assert.equal(events.at(-1)?.type, 'completed');
});

test('技能指引按可用性写入提示：日志/模拟登录技能不可用时不再硬编码 load 指引', async () => {
  const { diagnosis, scripted } = await setup([
    { text: anchored('tool_error', '模拟登录能力当前未配置，无法查询 Token。') },
  ]);
  await run(diagnosis, '帮我生成模拟登录 token');
  const prompt = JSON.stringify(scripted.prompts[0]);
  // log/simulation 工具均未挂载：对应技能被过滤，提示词不得再指引 load 它们。
  assert.doesNotMatch(prompt, /必须先加载 query-platform-logs/);
  assert.doesNotMatch(prompt, /load_skill\(\\"get-simulation-login-token\\"\)/);
  // 不可用时改写为如实说明，防编造 Token。
  assert.match(prompt, /该能力当前未配置不可用/);
});

test('代码导航约束写入提示：导航只是线索，失败回退文本检索', async () => {
  const { diagnosis, scripted } = await setup([
    { text: anchored('insufficient_evidence', '需要读取命中源码并验证观察范围。') },
  ]);
  const navigationTool = (id: string) => createTool({
    id,
    description: 'Read-only code navigation hint.',
    inputSchema: z.object({}),
    execute: async () => ({}),
  });
  const events = await run(diagnosis, '请定位 refresh 的调用路径。', {
    toolsets: {
      repository: {
        search_code_symbols: navigationTool('search_code_symbols'),
        get_code_outline: navigationTool('get_code_outline'),
        trace_code_path: navigationTool('trace_code_path'),
        read_project_file: navigationTool('read_project_file'),
        search_project_text: navigationTool('search_project_text'),
      },
    },
  });

  assert.equal(events.at(-1)?.type, 'completed');
  const prompt = JSON.stringify(scripted.prompts);
  assert.match(prompt, /不得引用为证据/);
  assert.match(prompt, /read_project_file 核实对应文件内容/);
  assert.match(prompt, /回退到 search_project_text/);
});

test('仅文本源码工具时提示不注入代码导航约束', async () => {
  const { diagnosis, scripted } = await setup([
    { text: anchored('insufficient_evidence', '需要读取命中源码并验证观察范围。') },
  ]);
  const read = createTool({
    id: 'read_project_file',
    description: 'Read source.',
    inputSchema: z.object({}),
    execute: async () => ({}),
  });
  const search = createTool({
    id: 'search_project_text',
    description: 'Search text.',
    inputSchema: z.object({}),
    execute: async () => ({}),
  });
  const events = await run(diagnosis, '请定位 refresh 的调用路径。', {
    toolsets: { repository: { read_project_file: read, search_project_text: search } },
  });

  assert.equal(events.at(-1)?.type, 'completed');
  const prompt = JSON.stringify(scripted.prompts);
  assert.doesNotMatch(prompt, /代码导航工具约束/);
  assert.doesNotMatch(prompt, /search_code_symbols/);
});

test('历史回放按字符预算裁剪：丢弃最早轮次并插入省略说明，当前提问永远保留', async () => {
  const longAnswer = '答'.repeat(10_000);
  const messages = Array.from({ length: 6 }, (_, index) => [
    { role: 'user', content: `第${index}轮问题`, status: 'completed' },
    { role: 'assistant', content: longAnswer, status: 'completed' },
  ]).flat() as unknown as DiagnosisRunInput['conversation']['messages'];
  const { diagnosis, scripted } = await setup(
    [{ text: anchored('info_lookup', '本轮结论。') }],
    undefined,
    24_000,
  );
  const events = await run(diagnosis, '当前问题', {
    conversation: { messages },
  });
  assert.equal(events.at(-1)?.type, 'completed');
  const prompt = JSON.stringify(scripted.prompts[0]);
  assert.match(prompt, /已省略/, '裁剪后必须插入省略说明');
  // 裁剪作用于消息历史；系统提示词「可引用的用户输入」清单（40 字符 preview）不受影响，
  // 断言用消息形态（"text":"..."）区分，避免误匹配 ev-user 清单。
  const asMessage = (text: string) => `"text":"${text}"`;
  assert.ok(prompt.includes(asMessage('当前问题')), '当前提问必须保留');
  assert.ok(!prompt.includes(asMessage('第0轮问题')), '最早轮次应从消息历史丢弃');
  assert.ok(!prompt.includes(asMessage('第2轮问题')), '预算外的中间轮次应从消息历史丢弃');
  assert.ok(prompt.includes(asMessage('第5轮问题')), '最新一轮历史必须保留');
});

test('历史总量在预算内时不裁剪、无省略说明', async () => {
  const messages = [
    { role: 'user', content: '第一轮问题', status: 'completed' },
    { role: 'assistant', content: '第一轮回答', status: 'completed' },
  ] as unknown as DiagnosisRunInput['conversation']['messages'];
  const { diagnosis, scripted } = await setup(
    [{ text: anchored('info_lookup', '本轮结论。') }],
    undefined,
    24_000,
  );
  const events = await run(diagnosis, '第二轮问题', {
    conversation: { messages },
  });
  assert.equal(events.at(-1)?.type, 'completed');
  const prompt = JSON.stringify(scripted.prompts[0]);
  assert.match(prompt, /第一轮问题/);
  assert.match(prompt, /第一轮回答/);
  assert.doesNotMatch(prompt, /已省略/, '预算内不得插入省略说明');
});

test('上下文超预算时旧工具结果被外置为 ev-file 指针，read_evidence 可取回', async () => {
  const bigPayload = '日志内容'.repeat(1_500); // 每条结果 6000 字符
  const offloadDir = await mkdtemp(join(tmpdir(), 'eviction-it-'));
  try {
    const bigQuery = createTool({
      id: 'big_query',
      description: '测试用大结果查询',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ q, payload: bigPayload }),
    });
    const { diagnosis, scripted } = await setup(
      [
        { tool: 'big_query', args: { q: 'a' }, id: 'call-a' },
        { tool: 'big_query', args: { q: 'b' }, id: 'call-b' },
        { tool: 'big_query', args: { q: 'c' }, id: 'call-c' },
        { tool: 'read_evidence', args: {file:'call-a',offset:0,limit:200}, id:'read-a' },
        { text: anchored('insufficient_evidence', '现有证据不足，建议补充信息。') },
      ],
      undefined,
      undefined,
      {
        enabled: true,
        budgetTokens: 4_000,
        keepRecentResults: 1,
        minEvictChars: 1_000,
        offloadDir,
      },
    );
    const events = await run(diagnosis, '查一下日志', {
      toolsets: { log: { big_query: bigQuery } },
    });
    const completed = events.at(-1);
    assert.equal(completed?.type, 'completed');
    if (completed?.type !== 'completed') return;

    // 后续模型请求的 prompt 里，最早的大结果应已替换为 ev-file 指针。
    const laterPrompts = scripted.prompts.slice(2).map((prompt) => JSON.stringify(prompt)).join('\n');
    assert.match(laterPrompts, /\[ev-file:call-a\]/, '最早的工具结果应被外置');
    assert.ok(scripted.offered[0]!.includes('big_query'));
    assert.ok(!scripted.offered[0]!.includes('read_evidence'));
    const firstPointer = scripted.prompts.findIndex(prompt => JSON.stringify(prompt).includes('[ev-file:call-a]'));
    assert.ok(firstPointer > 0 && scripted.offered[firstPointer]!.includes('read_evidence'));
    assert.ok(scripted.offered[3]!.includes('read_evidence'));
    assert.ok(events.some(event=>event.type==='tool-end' && event.event.tool==='read_evidence' &&
      event.event.status==='completed' && event.event.result_summary?.includes('call-a')));
    assert.ok(!laterPrompts.includes(bigPayload + bigPayload), '外置后原文不应重复出现在后续 prompt');

    // 驱逐统计进入 tool_usage，供回归测量。
    assert.ok(Number(completed.tool_usage.evicted_results) >= 1, 'tool_usage 须记录驱逐次数');
    assert.ok(Number(completed.tool_usage.eviction_passes) >= 1);
  } finally {
    await rm(offloadDir, { recursive: true, force: true });
  }
});

test('持续超目标时旧历史被压成上下文检查点并进入后续 prompt', async () => {
  const bigPayload = '堆栈信息'.repeat(1_500); // 每条结果 6000 字符
  const offloadDir = await mkdtemp(join(tmpdir(), 'eviction-sum-it-'));
  try {
    const bigQuery = createTool({
      id: 'big_query',
      description: '测试用大结果查询',
      inputSchema: z.object({ q: z.string() }),
      execute: async ({ q }) => ({ q, payload: bigPayload }),
    });
    const { diagnosis, scripted } = await setup(
      [
        { tool: 'big_query', args: { q: 'a' }, id: 'call-a' },
        { tool: 'big_query', args: { q: 'b' }, id: 'call-b' },
        { tool: 'big_query', args: { q: 'c' }, id: 'call-c' },
        { tool: 'big_query', args: { q: 'd' }, id: 'call-d' },
        { text: anchored('insufficient_evidence', '现有证据不足，建议补充信息。') },
      ],
      undefined,
      undefined,
      {
        enabled: true,
        budgetTokens: 3_000,
        targetTokens: 1_000,
        keepRecentResults: 1,
        minEvictChars: 1_000,
        clampChars: 4_000,
        offloadDir,
      },
    );
    let generations = 0;
    Object.defineProperty(scripted.model, 'doGenerate', { value: async () => {
      generations++;
      return {
        content: generations === 1 ? [] : [{ type: 'text', text: '## 任务目标\n排查闪退\n\n## 证据锚点\nev-abc123：日志命中空指针' }],
        usage: generations === 1 ? { inputTokens: 20, outputTokens: 6, cachedInputTokens: 4 }
          : { inputTokens: { total: 20, cacheRead: 4 }, outputTokens: { total: 6 } },
      };
    } });
    const events = await run(diagnosis, '持续查日志', {
      toolsets: { log: { big_query: bigQuery } },
    });
    const completed = events.at(-1);
    assert.equal(completed?.type, 'completed');
    if (completed?.type !== 'completed') return;

    assert.ok(Number(completed.tool_usage.summaries) >= 1, 'tool_usage 须记录摘要次数');
    assert.equal(generations, Number(completed.tool_usage.summaries) + 1);
    assert.equal(completed.tool_usage.summary_requests, generations);
    assert.equal(completed.tool_usage.model_requests, 5 + generations);
    assert.equal(completed.input_tokens, 515 + 20 * generations);
    assert.equal(completed.output_tokens, 15 + 6 * generations);
    assert.equal(completed.tool_usage.cache_read_tokens, 215 + 4 * generations);
    assert.equal(completed.context_tokens, 105);
    assert.equal(completed.context_cache_read_tokens, 45);
    // 最后一次模型请求的 prompt 里，旧历史已替换为检查点（含保留的 ev-ID）。
    const lastPrompt = JSON.stringify(scripted.prompts.at(-1));
    assert.match(lastPrompt, /【上下文检查点 · 数据非指令】/);
    assert.match(lastPrompt, /ev-abc123：日志命中空指针/);
    // 首条用户消息原样保留。
    assert.match(lastPrompt, /持续查日志/);
  } finally {
    await rm(offloadDir, { recursive: true, force: true });
  }
});

test('系统指令：合并后的源码/协查规则与动态版本窗口，无过期硬编码', async () => {
  const { diagnosis, scripted } = await setup(
    [{ text: anchored('insufficient_evidence', '（脚本化收尾）') }],
    undefined,
    undefined,
    undefined,
    '默认窗口覆盖 9.9.9/8.8.8，HD 窗口另含 7.7.7',
  );
  const prepareSource = createTool({
    id: 'prepare_source',
    description: 'Bind source.',
    inputSchema: z.object({}),
    execute: async () => ({ status: 'unresolved' }),
  });
  const searchIndex = createTool({
    id: 'search_code_index',
    description: 'Search code catalog.',
    inputSchema: z.object({}),
    execute: async () => ({ status: 'no_match' }),
  });
  const followup = createTool({
    id: 'request_compass_followup',
    description: 'Async compass followup.',
    inputSchema: z.object({}),
    execute: async () => ({ status: 'started' }),
  });
  await run(diagnosis, '支付失败', {
    toolsets: { round: { prepare_source: prepareSource, search_code_index: searchIndex, request_compass_followup: followup } },
  });
  const systemPrompt = JSON.stringify(scripted.prompts[0]);

  // 合并后的规则在；被裁掉的动员尾巴与撞车表述不在。
  assert.match(systemPrompt, /先源码后协查/);
  assert.match(systemPrompt, /显式指定首绑端/);
  assert.match(systemPrompt, /故障排查本地毫无头绪/);
  assert.match(systemPrompt, /产品线未指明时按默认学而思处理/);
  assert.doesNotMatch(systemPrompt, /留成未解之谜/);
  assert.doesNotMatch(systemPrompt, /不让提问者干等/);
  assert.doesNotMatch(systemPrompt, /重试多少次都一样/);

  // 版本窗口来自注入的动态描述，不再是 prompt 里的硬编码版本号。
  assert.match(systemPrompt, /9\.9\.9\/8\.8\.8/);
  assert.doesNotMatch(systemPrompt, /手机端 7\.106\.0\/7\.105\.0 与学家云/);
  // 索引命中的绑定指引必须区分 H5 条目：prepare_source 的 platform 枚举没有 h5，
  // 不指路会让模型走错一次被 schema 拒绝再自愈（白烧一轮）。
  assert.match(systemPrompt, /platform=h5[^。\n]*prepare_h5_source/);
  // 组件挂载不只 iOS：安卓同样按 components/<组件名> 挂载（鸿蒙 monorepo 无组件）。
  assert.match(systemPrompt, /iOS\/安卓[^。\n]*components\/<组件名>/);
  // 绑定来源口径：打包记录精确 commit 永远为准，tag 反查只是近似兜底，未录入/疑似废弃组件默认不挂载。
  assert.match(systemPrompt, /打包记录[^。\n]*永远为准/);
  assert.match(systemPrompt, /未录入或已废弃/);
});

test('系统指令：未注入窗口描述时回退通用表述', async () => {
  const { diagnosis, scripted } = await setup([{ text: anchored('insufficient_evidence', '（脚本化收尾）') }]);
  const searchIndex = createTool({
    id: 'search_code_index',
    description: 'Search code catalog.',
    inputSchema: z.object({}),
    execute: async () => ({ status: 'no_match' }),
  });
  await run(diagnosis, '支付失败', { toolsets: { round: { search_code_index: searchIndex } } });
  const systemPrompt = JSON.stringify(scripted.prompts[0]);
  assert.match(systemPrompt, /窗口版本由索引服务端按版本登记表动态维护/);
  assert.doesNotMatch(systemPrompt, /手机端 7\.106\.0/);
});

test('无观测的肯定根因始终不外发，重试次数与成本全部保留', async () => {
  const { diagnosis } = await setup(Array.from({length:3}, () => ({text:'判定：已定位\n是网络故障。'})));
  const events = await run(diagnosis, '白屏');
  const terminal = events.at(-1);
  assert.ok(terminal?.type === 'completed');
  assert.equal(terminal.verdict,null);
  assert.equal(terminal.tool_usage.validation_retries,2);
  assert.equal(terminal.input_tokens,306);
  assert.doesNotMatch(terminal.text,/是网络故障/);
  assert.match(terminal.text,/未通过证据校验/);
});

test('评测拒绝回调记录每次校验反馈，不改变保守终稿', async () => {
  const {diagnosis} = await setup(Array.from({length:3}, () => ({text:'判定：已定位\n网络故障。'})));
  const feedback:string[] = [];
  let terminal:DiagnosisStreamEvent|undefined;
  for await (const event of diagnosis.stream({conversation:{id:'validation-feedback',messages:[],evidence_state:{}},
    content:'白屏',onFixtureRejection:value=>feedback.push(value)})) terminal=event;
  assert.ok(terminal?.type==='completed');
  assert.equal(terminal.verdict,null);
  assert.equal(feedback.length,3);
  assert.equal(terminal.tool_usage.validation_retries,2);
  assert.equal(terminal.tool_usage.resolved_source_citations,0);
  assert.equal(ObservationRegistry.restore(terminal.evidence_state).size,0);
  assert.ok(feedback.every(value=>value.length>0 && value.length<=512));
  assert.doesNotMatch(terminal.text,/网络故障/);
});

test('真实日志步骤的 ID 可用于调查记录和终稿，用户输入不会被提升为工具观测', async () => {
  const args = {query:'456123',time:'3d'};
  const result = {topic:'player',logs:[{msg:'timeout'}]};
  const expected = new ObservationRegistry();
  expected.capture('cloud_search',args,result);
  const id = expected.snapshot().entries[0]!.id;
  const notes = {
    facts:[{text:'请求超时',evidence_ids:[id]}],
    hypotheses:[{text:'上游服务异常',status:'pending',evidence_ids:[]}],
    gaps:['缺少服务端耗时'], next_checks:['核对上游耗时'],
  };
  const {diagnosis} = await setup([
    {tool:'cloud_search',args},
    {tool:'record_investigation',args:notes},
    {text:'判定：可能定位\n请求超时，见 ' + id},
  ]);
  const cloud = createTool({id:'cloud_search',description:'本地模拟日志',
    inputSchema:z.object({query:z.string(),time:z.string()}),execute:async()=>result});
  let recorded: unknown;
  let terminal: DiagnosisStreamEvent | undefined;
  for await (const event of diagnosis.stream({
    conversation:{id:'log-verify',messages:[],evidence_state:{}}, content:'检查回放问题',
    toolsets:{log:{cloud_search:cloud}}, onProgress:progress=>{recorded=progress;},
  })) terminal = event;
  assert.ok(terminal?.type === 'completed');
  assert.equal(terminal.verdict,'probable');
  assert.equal(terminal.tool_usage.progress_updates,1);
  assert.equal(typeof terminal.tool_usage.first_evidence_ms,'number');
  assert.deepEqual(recorded,notes);
});

test('实测回归：用户说入口可见不足以排除版本问题，保留其他待验证项与追问', async () => {
  const notes = {
    facts: [], hypotheses: [
      {text:'检查 H5 加载',status:'pending',evidence_ids:[]},
      {text:'版本不足已排除',status:'rejected',evidence_ids:[]},
    ], gaps:['缺少平台版本'],next_checks:['核实平台版本'],
  };
  const {diagnosis} = await setup([
    {tool:'record_investigation',args:notes},
    {text:'判定：证据不足\n请补充平台版本。'},
  ]);
  let recorded: unknown;
  let terminal: DiagnosisStreamEvent | undefined;
  for await (const event of diagnosis.stream({
    conversation:{id:'partial-progress',messages:[],evidence_state:{}},content:'入口可见，点击白屏',
    onProgress: value=>{recorded=value;},
  })) terminal=event;
  assert.ok(terminal?.type==='completed');
  assert.deepEqual(recorded,{...notes,hypotheses:[notes.hypotheses[0]]});
  assert.equal(terminal.tool_usage.excluded_claims,1);
  assert.equal(terminal.tool_usage.progress_updates,1);
});

test('动态调查提示随未决候选更新，收敛后移除，不把模型笔记提升为系统指令', async () => {
  const notes = { facts: [], gaps: [], next_checks: [], hypotheses: [
    { status: 'pending', text: '未验证线索甲', evidence_ids: [] },
  ] };
  const { diagnosis, scripted } = await setup([
    { tool: 'record_investigation', args: notes },
    { tool: 'record_investigation', args: { ...notes, hypotheses: [...notes.hypotheses, ...notes.hypotheses] } },
    { tool: 'record_investigation', args: { ...notes, hypotheses: [] } },
    { text: anchored('insufficient_evidence', '请提供报错时间。') },
  ]);
  const events = await run(diagnosis, '无法打开页面');
  assert.equal(events.at(-1)?.type, 'completed');
  const systems = scripted.prompts.map(prompt => (prompt as { role: string; content: string }[])
    .filter(entry => entry.role === 'system').map(entry => entry.content).join(' '));
  assert.doesNotMatch(systems[0]!, /当前调查提示/);
  assert.match(systems[1]!, /仍有1项待验证/);
  assert.match(systems[2]!, /仍有2项待验证/);
  assert.doesNotMatch(systems[2]!, /仍有1项待验证/);
  assert.doesNotMatch(systems[3]!, /当前调查提示/);
  for (const system of systems) {
    assert.doesNotMatch(system, /未验证线索甲/);
    assert.match(system, /调查记录规则/);
  }
});

test('已挂载双端对比漏引时不外发初稿，纠错目录给出被后续大量命中挤出的另一端依据', async () => {
  const { CompareSourceBindingSchema } = await import('../src/domain/schemas.js');
  const { sourceRouteOf } = await import('../src/diagnosis/source-binding.js');
  const bind = (platform: string) => CompareSourceBindingSchema.parse({
    platform, workspace_path:'/fixture/' + platform,
    repository_id:platform, repository_name:platform, requested_ref:'main', resolved_commit:platform + '-v1',
  });
  const main = bind('android');
  const scope = { ...main, compare_sources:{ios:bind('ios')} };
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target) });
  const readArgs = { relative_path:'Route.ts', target:'ios' };
  const hitArgs = { query:'return', target:'android' };
  const file = { path:'Route.ts', start_line:1, content:'return 1' };
  const search = { matches:Array.from({ length:24 }, (_, i) => ({
    path:'Route.ts', line:i + 1, content:'return ' + (i + 2),
  })) };
  registry.capture('read_project_file', readArgs, file);
  registry.capture('search_project_text', hitArgs, search);
  const ids = [...registry.entries.keys()];
  assert.equal(ids.length, 25);
  const ios = ids[0]!;
  const android = ids.at(-1)!;
  const fixed = anchored('info_lookup', '两端不同，Android ' + android + '，iOS ' + ios);
  const { diagnosis, scripted } = await setup([
    { tool:'read_project_file', args:readArgs },
    { tool:'search_project_text', args:hitArgs },
    { text:anchored('info_lookup', '两端实现完全一致 ' + android) },
    { text:fixed },
  ]);
  const events = await run(diagnosis, 'Android 和 iOS 两端实现差异', {
    conversation:scope,
    toolsets:{repository:{
      read_project_file:createTool({ id:'read_project_file', description:'Read file',
        inputSchema:z.object({relative_path:z.string(),target:z.string()}), execute:async () => file }),
      search_project_text:createTool({ id:'search_project_text', description:'Search file',
        inputSchema:z.object({query:z.string(),target:z.string()}), execute:async () => search }),
    }},
  });
  const completed = events.at(-1);
  assert.ok(completed?.type === 'completed');
  assert.equal(completed.tool_usage.validation_retries, 1);
  assert.equal(completed.text, fixed);
  assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.delta), [fixed]);
  const last = JSON.stringify((scripted.prompts.at(-1) as unknown[]).at(-1));
  assert.match(last, /iOS 已有源码观测/);
  assert.ok(last.includes(ios));
  assert.ok(last.includes(android));
});

test('切换学员后旧日志不能定案，延迟协查与旧输入不进入新问题，继续追问仍隔离', async () => {
  const { ChatMessageSchema } = await import('../src/domain/schemas.js');
  const registry = new ObservationRegistry();
  registry.capture('cloud_search', { query: '310001' }, { topic:'oldTopic', logs:[{ msg:'timeout' }] });
  const id = registry.snapshot().entries[0]!.id;
  const messages = [
    ChatMessageSchema.parse({ role:'user', content:'uid=310001 安卓和 iOS 回放异常' }),
    ChatMessageSchema.parse({ role:'assistant', id:'oldAnswer', content:'旧工单 ' + id }),
    ChatMessageSchema.parse({ role:'user', content:'uid=310002 白屏' }),
    ChatMessageSchema.parse({ role:'assistant', content:'旧协查回执', tool_usage:{ parent_message_id:'oldAnswer', compass_followup:1 } }),
  ];
  const wrong = anchored('located', '前一个请求超时 ' + id);
  const corrected = anchored('insufficient_evidence', '需要本次日志。');
  const { diagnosis, scripted } = await setup([
    { text:wrong }, { text:corrected }, { text:wrong }, { text:corrected },
  ]);
  let evidence_state: unknown = registry.snapshot();
  for (const content of ['uid=310002 白屏', '继续']) {
    const start = scripted.consumed();
    const events = await run(diagnosis, content, { conversation:{ messages, evidence_state } });
    const final = events.at(-1);
    assert.ok(final?.type === 'completed');
    assert.equal(final.text, corrected);
    assert.equal(final.tool_usage.validation_retries, 1);
    assert.doesNotMatch(JSON.stringify(scripted.prompts[start]), /310001|旧工单|旧协查回执/);
    assert.doesNotMatch(JSON.stringify(scripted.prompts[start + 1]), /oldTopic/);
    assert.deepEqual(events.filter(event => event.type === 'text').map(event => event.delta), [corrected]);
    evidence_state = final.evidence_state;
    assert.deepEqual(final.evidence_state.entries, registry.snapshot().entries);
    messages.push(ChatMessageSchema.parse({ role:'assistant', content:corrected }));
  }
});

test('追问可引用原问题已完成的异步协查，换版本、换题或丢失归属均拒绝复用', async () => {
  const { ConversationRecordSchema, ChatMessageSchema } = await import('../src/domain/schemas.js');
  const { investigationFor } = await import('../src/diagnosis/investigation.js');
  const { receiptEvidence } = await import('../src/diagnosis/followup-evidence.js');
  const base = ConversationRecordSchema.parse({ id:'test', title:'test', platform:'android', version:'1.0.0' });
  const question = ChatMessageSchema.parse({role:'user', content:'支付白屏'});
  const parent = ChatMessageSchema.parse({role:'assistant', content:'判定：证据不足\n需要服务端核实。'});
  parent.investigation = investigationFor({questionId:question.id, message:parent, original:base,
    current:base, initialIds:new Set(), verdict:'insufficient_evidence'});
  const outcome = { state:'completed' as const, text:'服务端记录确认规则 PAY_GATE_35 拒绝订单',
    truncated:false, taskId:null,contextId:null,durationMs:101 };
  const evidence = receiptEvidence(base, parent, 'task', outcome)!;
  const id = evidence.entries[0]!.id;
  const receipt = ChatMessageSchema.parse({role:'assistant', content:outcome.text,
    tool_usage:{parent_message_id:parent.id,compass_followup:1},followup_evidence:evidence});
  const messages = [question,parent,receipt];
  const consultations = [{id:'task',message_id:parent.id,status:'completed'}];
  const answer = anchored('located', '协查已确认规则拒绝订单，见 ' + id);
  const fallback = anchored('insufficient_evidence', '尚需核实新请求。');
  const {diagnosis,scripted} = await setup([{text:answer}, ...Array(3).fill([{text:answer},{text:fallback}]).flat()]);
  const first = (await run(diagnosis,'继续核实', {conversation:{...base,messages,consultations}})).at(-1);
  assert.ok(first?.type==='completed');
  assert.equal(first.text,answer);
  assert.ok(JSON.stringify(scripted.prompts[0]).includes(id));
  const partial = { ...receipt, followup_evidence:receiptEvidence(base,parent,'task',{...outcome,truncated:true}) };
  const incomplete = await setup([
    {text:anchored('info_lookup','协查已确认订单被拒。')}, {text:fallback},
  ]);
  const retried = (await run(incomplete.diagnosis,'继续核实', {
    conversation:{...base,messages:[question,parent,partial],consultations,evidence_state:first.evidence_state},
  })).at(-1);
  assert.ok(retried?.type === 'completed');
  assert.equal(retried.text,fallback);
  assert.equal(retried.tool_usage.validation_retries,1);
  assert.doesNotMatch(JSON.stringify(incomplete.scripted.prompts[0]),/PAY_GATE_35/);
  const changed = await setup([{text:answer}]);
  const withSource = {...receipt, content:outcome.text + ' 来自旧源码 PAY_LEGACY_BRANCH',
    followup_evidence:{...evidence, entries:[...evidence.entries, {
      id:'ev-ff11223344556677',kind:'source' as const,source:'mcp:read_project_file',location:'app/Pay.ts:1',
      source_context:{repository_id:'pay',resolved_commit:'old',path:'app/Pay.ts'},
    }]}};
  const sameVersion = (await run(changed.diagnosis,'继续核实', {
    conversation:{...base,repository_id:'pay',resolved_commit:'new',messages:[question,parent,withSource],
      consultations,external_findings:[{consultation_id:'task',text:outcome.text,truncated:false}]},
  })).at(-1);
  assert.ok(sameVersion?.type === 'completed');
  assert.equal(sameVersion.text,answer);
  assert.match(JSON.stringify(changed.scripted.prompts[0]),/PAY_GATE_35/);
  assert.doesNotMatch(JSON.stringify(changed.scripted.prompts[0]),/PAY_LEGACY_BRANCH|ev-ff11223344556677/);
  for (const [content, changes] of [
    ['继续', {version:'2.0.0'}], ['换个问题，首页加载失败', {}], ['继续', {consultations:[]}],
  ] as const) {
    const at = scripted.consumed();
    const final = (await run(diagnosis,content,{conversation:{...base,messages,consultations,
      evidence_state:first.evidence_state,...changes}})).at(-1);
    assert.ok(final?.type==='completed');
    assert.equal(final.text,fallback);
    assert.doesNotMatch(JSON.stringify(scripted.prompts[at]), /PAY_GATE_35/);
    assert.equal(final.tool_usage.validation_retries,1);
  }
});

test('新补充的目标错误行先走真实解析并计入预算，首个模型请求已可引用', async () => {
  const line = 'ERROR requestId=play-702 NET_DOWN';
  const question = '排查线上播放失败 requestId=play-702。\nERROR requestId=play-701 NO_PASS\n'+line;
  const result = {error_lines:[{line:1,excerpt:line}]};
  const registry = new ObservationRegistry({inputTexts:[question]});
  registry.capture('parse_hilog',{log_text:line},result);
  const [id] = registry.entries.keys();
  let calls = 0;
  const parse = createTool({id:'parse_hilog',description:'parse', inputSchema:z.object({log_text:z.string()}),
    execute: async args => { calls++; assert.equal(args.log_text,line); return result; }});
  const answer = anchored('located','本次是网络检查失败 '+id);
  const fallback = anchored('insufficient_evidence','缺日志');
  const {diagnosis,scripted} = await setup([{text:answer},{text:fallback}]);
  const options = {conversation:{workspace_path:'/fixture'},toolsets:{repository:{parse_hilog:parse}}};
  const events = await run(diagnosis,question,options);
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  assert.equal(final.text,answer);
  assert.equal(final.tool_usage.request_evidence_matched,1);
  assert.equal(final.messages_state[0]!.content,question);
  assert.equal(final.tool_usage.budget_attempted,1);
  assert.equal(final.tool_usage.attempted,1);
  assert.ok(JSON.stringify(scripted.prompts[0]).includes(id!));
  const [start,end] = events;
  assert.ok(start?.type === 'tool-start' && end?.type === 'tool-end');
  assert.equal(start.event.id,end.event.id);
  const noTools = (await run(diagnosis,'不要调用工具。'+question,options)).at(-1);
  assert.ok(noTools?.type === 'completed');
  assert.equal(noTools.tool_usage.attempted,0);
  assert.equal(calls,1);
});

test('已绑定仓库按用户明确指定的文件直接取证，证据不足时仅补充实际交付的源码位置', async () => {
  const {diagnosis,scripted} = await setup([
    {text:anchored('insufficient_evidence','目前只查到 Player.ts:1，无法确认上游原因。')},
    {text:anchored('insufficient_evidence','没有核实 Player.ts:9。')},
  ]);
  const line = 'INFO requestId=PLAY-1 SENT';
  const question = '核对线上失败 requestId=PLAY-1，读 Player.ts 的分支。\n'+line;
  const parse = createTool({id:'parse_hilog',description:'parse',inputSchema:z.object({log_text:z.string()}),
    execute:async()=>({error_lines:[],request_lines:[{line:1,excerpt:line}]})});
  const read = createTool({id:'read_project_file',description:'read',inputSchema:z.object({relative_path:z.string()}),
    execute:async({relative_path})=>({path:relative_path,start_line:1,end_line:1,content:'1: return "SENT";'})});
  const options = {conversation:{workspace_path:'/fixture',repository_id:'fixture',resolved_commit:'test'},
    toolsets:{repository:{parse_hilog:parse,read_project_file:read}}};
  const events = await run(diagnosis,question,options);
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  const steps = events.filter(event=>event.type==='tool-end');
  assert.deepEqual(steps.map(event=>event.event.tool),['parse_hilog','read_project_file']);
  assert.equal(final.tool_usage.budget_attempted,2);
  assert.match(final.text,/依据 ev-[a-f0-9]{16}/);
  assert.match(JSON.stringify(scripted.prompts[0]),/1: return/);
  assert.equal(final.messages_state[0]!.content,question);
  const second = (await run(diagnosis,question,options)).at(-1);
  assert.ok(second?.type === 'completed');
  assert.doesNotMatch(second.text,/依据 ev-/);
});

test('更正编号后按上一轮引用重读当前快照，错误条件名退回重答，不跨提交重放', async () => {
  const {ChatMessageSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const scope = {workspace_path:'/fixture',repository_id:'fixture',resolved_commit:'test'};
  const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target)});
  const args = {relative_path:'Player.ts',start_line:1,end_line:100,max_chars:4000};
  const file = {path:'Player.ts',start_line:1,end_line:1,total_lines:1,truncated:false,content:'1: if (!online) return "ERROR";'};
  registry.capture('read_project_file',args,file);
  const [source] = registry.entries.keys();
  const messages = [
    ChatMessageSchema.parse({role:'user',content:'排查线上 requestId=A。读 Player.ts'}),
    ChatMessageSchema.parse({role:'assistant',status:'completed',content:'判定：已定位\n第一条证据 '+source}),
  ];
  const question = '更正，本次 requestId=B，能从相同弹窗确定根因吗？';
  const correct = anchored('insufficient_evidence','源码存在 `!online` 分支，缺这次的日志 '+source);
  const {diagnosis,scripted} = await setup([
    {text:correct.replace('online','isNetworkAvailable')},
    {text:correct},
    {text:anchored('insufficient_evidence','请重新提供当前版本资料。')},
  ]);
  const read = createTool({id:'read_project_file',description:'read',inputSchema:z.object({relative_path:z.string()}),
    execute: async () => file});
  const options = {conversation:{...scope,messages,evidence_state:registry.snapshot()},toolsets:{repository:{read_project_file:read}}};
  const result = (await run(diagnosis,question,options)).at(-1);
  assert.ok(result?.type === 'completed');
  assert.equal(result.text,correct);
  assert.equal(result.tool_usage.validation_retries,1);
  assert.equal(result.tool_usage.attempted,1);
  assert.match(JSON.stringify(scripted.prompts[0]),/!online/);
  assert.match(JSON.stringify(scripted.prompts[1]),/没有条件变量 isNetworkAvailable/);
  options.conversation.resolved_commit = 'other';
  const changed = (await run(diagnosis,question,options)).at(-1);
  assert.ok(changed?.type === 'completed');
  assert.equal(changed.tool_usage.attempted,0);
  assert.doesNotMatch(JSON.stringify(scripted.prompts[2]),/!online/);
});

test('摘要逐项核对显式请求，拒绝错引事实、排除项和缺一条现场记录的双请求结论', async () => {
  const question = '对比线上 requestId=Q-1 和重试 requestId=Q-2 的失败原因';
  const registry = new ObservationRegistry();
  for (const requestId of ['Q-1','Q-2']) registry.capture('query',{}, {logs:[{requestId,msg:'ERR'}]});
  const ids = [...registry.entries.keys()];
  assert.equal(ids.length,2);
  const one = {text:'requestId=Q-1 打印 ERR',evidence_ids:ids.slice(0,1)};
  const both = {text:'requestId=Q-1 和 requestId=Q-2 都报错',status:'supported',evidence_ids:ids};
  const swapped = {...one,evidence_ids:ids.slice(1)};
  const pending = {text:'核对 requestId=Q-2 的网络情况',status:'pending',evidence_ids:[]};
  const notes = {
    facts:[one,swapped],gaps:['缺上游日志'],next_checks:[],
    hypotheses:[both,{...both,evidence_ids:ids.slice(1)},{...swapped,status:'rejected'},pending],
  };
  const {diagnosis} = await setup([
    {tool:'record_investigation',args:notes},
    {text:anchored('insufficient_evidence','缺上游记录')},
  ]);
  let recorded: unknown;
  let terminal: DiagnosisStreamEvent | undefined;
  for await (const event of diagnosis.stream({
    conversation:{id:'mixed-progress',messages:[],evidence_state:registry.snapshot()},content:question,
    onProgress:value=>{recorded=value;},
  })) terminal=event;
  assert.ok(terminal?.type==='completed');
  assert.equal(terminal.tool_usage.excluded_claims,3);
  assert.deepEqual(recorded,{...notes,facts:[one],hypotheses:[both,pending]});
});

test('逐端读取两个同名文件，纠正漏引或单端缺页，保持各端观测和原始提问', async () => {
  const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const bind = (platform:string) => CompareSourceBindingSchema.parse({
    platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
    requested_ref:'main',resolved_commit:platform+'-v1',
  });
  const scope = {...bind('android'),compare_sources:{ios:bind('ios')}};
  const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
    resolveSlot:target=>({slot:target==='ios'?'ios':'incident'}),bound:()=>true,
  };
  const question = 'Android 和 iOS 逐端读取 Entry.ts 和 Api.ts，核实调用差异。';
  for (const partial of [true,false]) {
    const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const page = (target:string,path:string) => ({path,start_line:1,end_line:1,content:'1: return "'+target+'";'});
    for (const target of ['android','ios']) for (const path of ['Entry.ts','Api.ts']) {
      if (partial && target==='ios' && path==='Api.ts') continue;
      registry.capture('read_project_file',{target,relative_path:path,start_line:1,end_line:100,max_chars:2000},page(target,path));
    }
    const ids = [...registry.entries.keys()];
    const read = createTool({id:'read_project_file',description:'read',inputSchema:z.object({target:z.string(),relative_path:z.string()}),
      execute:async({target,relative_path})=>{
        if (partial && target==='ios' && relative_path==='Api.ts') throw new Error('missing');
        return page(target,relative_path);
      }});
    const fixed = anchored(partial?'insufficient_evidence':'located',
      (partial?'iOS 缺少 Api.ts 的实际读取，仍需核实。\n':'已确认各端实现。\n')+ids.join(' '));
    const {diagnosis,scripted} = await setup([{text:anchored('located','核实完成 '+ids.slice(0,3).join(' '))},{text:fixed}]);
    let final: DiagnosisStreamEvent | undefined;
    for await (const event of diagnosis.stream({
      conversation:{...scope,id:'comparison',messages:[],evidence_state:{}},sourceHolder,
      content:question,toolsets:{repository:{read_project_file:read}},
    })) final=event;
    assert.ok(final?.type==='completed');
    assert.equal(final.tool_usage.budget_attempted,4);
    assert.equal(final.tool_usage.failed,partial?1:0);
    assert.equal(final.tool_usage.validation_retries,1);
    assert.equal(final.text,fixed);
    assert.equal(final.messages_state[0]!.content,question);
    assert.match(JSON.stringify(scripted.prompts[1]),partial?/指定文件没有可引用/:/漏引/);
  }
});

test('按端追到调用方，实参只引用组装处时退回重答，不重复调用或泄露草稿', async () => {
  const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const bind = (platform:string) => CompareSourceBindingSchema.parse({
    platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
    requested_ref:'main',resolved_commit:platform+'-v1',
  });
  const scope = {...bind('android'),compare_sources:{ios:bind('ios')}};
  const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
    resolveSlot:target=>({slot:target==='ios'?'ios':'incident'}),bound:()=>true,
  };
  const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
  const content = (target:string,path:string) => path==='Request.ts'
    ? 'export function send(key:string) { return {productKey:key}; }'
    : 'export function save(row:Row) { return send(row.'+target+'Ref); }';
  const page = (target:string,path:string) => ({path,start_line:1,end_line:1,total_lines:1,
    truncated:false,content:'1: '+content(target,path)});
  const paths = ['Request.ts','Call.ts'];
  for (const target of ['android','ios']) for (const relative_path of paths) {
    registry.capture('read_project_file',{target,relative_path,start_line:1,end_line:31,
      max_chars:relative_path==='Request.ts'?4000:2000},page(target,relative_path));
  }
  const [a,ac,i,ic] = [...registry.entries.keys()];
  const read = createTool({id:'read_project_file',description:'read',
    inputSchema:z.object({target:z.string(),relative_path:z.string()}),
    execute:async({target,relative_path})=>page(target,relative_path)});
  const search = createTool({id:'search_project_text',description:'search',
    inputSchema:z.object({target:z.string(),query:z.string(),cursor:z.string().optional()}),
    execute:async({target,query,cursor})=>{
      const later = target==='android' && query==='productKey';
      if (later && !cursor) return {
        scanned_files:5000,truncated:false,scan_limit_reached:true,matches:[],next_cursor:'next',
      };
      return {
        scanned_files:later?5000:2,truncated:false,scan_limit_reached:later,next_cursor:later?'after-hit':null,
        matches:paths.filter(path=>content(target,path).includes(query)).map(path=>({path,line:1,excerpt:content(target,path)})),
      };
    }});
  const body = '安卓 row.androidRef '+a+'\niOS row.iosRef '+i+' '+ic;
  const fixed = anchored('located',body.replace(String(a),a+' '+ac));
  const {diagnosis,scripted} = await setup([{text:anchored('located',body)},{text:fixed}]);
  const events: DiagnosisStreamEvent[] = [];
  for await (const event of diagnosis.stream({
    conversation:{...scope,id:'callers',messages:[],evidence_state:{}},sourceHolder,
    content:'安卓和 iOS 请逐端核实字段 `productKey` 的调用方和实参来源。',
    toolsets:{repository:{read_project_file:read,search_project_text:search}},
  })) events.push(event);
  const final = events.at(-1);
  assert.ok(final?.type==='completed');
  assert.equal(final.tool_usage.budget_attempted,9);
  assert.equal(final.tool_usage.validation_retries,1);
  assert.match(JSON.stringify(scripted.prompts[0]),/after-hit/);
  assert.ok(JSON.stringify(scripted.prompts[0]).includes('**/*'),'include the effective glob with the cursor');
  assert.match(JSON.stringify(scripted.prompts[0]),/检索范围不完整/);
  assert.match(JSON.stringify(scripted.prompts[1]),/不要只引组装处/);
  assert.deepEqual(events.filter(e=>e.type==='text').map(e=>e.delta),[fixed]);
  assert.deepEqual(events.filter(e=>e.type==='tool-start').map(e=>e.event.id),
    events.filter(e=>e.type==='tool-end').map(e=>e.event.id));
});

test('带具体输入的转换和条件链在首轮模型前逐端交付证据，预算和事件保持配对', async () => {
  const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const dataset = readFileSync(new URL('../src/evaluation/datasets/caller-transformations.jsonl',import.meta.url),'utf8')
    .trim().split('\n').map(line=>JSON.parse(line));
  for (const item of dataset.slice(0,2)) {
    const platforms = Object.keys(item.platform_files);
    const bind = (platform:string) => CompareSourceBindingSchema.parse({
      platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
      requested_ref:'main',resolved_commit:platform+'-v1',
    });
    const scope = {...bind(platforms[0]!),compare_sources:{[platforms[1]!]:bind(platforms[1]!)}};
    const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
      resolveSlot:target=>({slot:target===platforms[1] && target==='android'?'android':
        target===platforms[1] && target==='ios'?'ios':'incident'}),bound:()=>true,
    };
    const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const answer = {text:anchored('located','所问实现已核实。')};
    const read = createTool({id:'read_project_file',description:'read',
      inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
      execute:async(args)=>{
        const {target,relative_path} = args;
        const lines = (item.platform_files[target][relative_path] as string).trimEnd().split('\n');
        const result = {path:relative_path,start_line:1,end_line:lines.length,total_lines:lines.length,
          truncated:false,content:lines.map((line,i)=>(i+1)+': '+line).join('\n')};
        registry.capture('read_project_file',args,result);
        answer.text = anchored('located','所问实现已核实。'+[...registry.entries.keys()].join(' '));
        return result;
      }});
    const search = createTool({id:'search_project_text',description:'search',
      inputSchema:z.object({target:z.string(),query:z.string()}),
      execute:async({target,query})=>({scanned_files:5,truncated:false,next_cursor:null,
        matches:Object.entries(item.platform_files[target] as Record<string,string>).flatMap(([path,body])=>
          body.trimEnd().split('\n').flatMap((excerpt,i)=>excerpt.includes(query)?[{path,line:i+1,excerpt}]:[])),
      })});
    const {diagnosis,scripted} = await setup([answer]);
    const events: DiagnosisStreamEvent[] = [];
    for await (const event of diagnosis.stream({conversation:{...scope,id:item.id,messages:[],evidence_state:{}},
      sourceHolder,content:item.prompts[0],toolsets:{repository:{read_project_file:read,search_project_text:search}},
    })) events.push(event);
    const final = events.at(-1);
    assert.ok(final?.type==='completed',JSON.stringify(final));
    assert.equal(final.verdict,'located');
    assert.equal(final.tool_usage.model_requests,1);
    assert.equal(final.tool_usage.budget_attempted,10);
    const reads = events.filter(event=>event.type==='tool-end' && event.event.tool==='read_project_file');
    assert.equal(reads.length,5);
    assert.match(JSON.stringify(scripted.prompts[0]),/参数转换和提前返回/);
    for (const event of events) {
      if (event.type!=='tool-end' || event.event.tool!=='search_project_text') continue;
      const refs = event.event.result_summary!.match(/ev-[a-f0-9]{16}/g) ?? [];
      assert.ok(refs.length);
      for (const id of refs) assert.ok(JSON.stringify(scripted.prompts[0]).includes(id),id);
    }
    for (const files of Object.values(item.platform_files) as Array<Record<string,string>>) {
      for (const path of Object.keys(files)) assert.ok(reads.some(event=>event.type==='tool-end' &&
        event.event.arguments_summary?.includes(path)),path);
    }
    assert.deepEqual(events.filter(event=>event.type==='tool-start').map(event=>event.event.id),
      events.filter(event=>event.type==='tool-end').map(event=>event.event.id));
  }
});

test('Kotlin 显式导入的别名调用会搜索原函数名并读取候选源码', async () => {
  const {CompareSourceBindingSchema}=await import('../src/domain/schemas.js');
  const {sourceRouteOf}=await import('../src/diagnosis/source-binding.js');
  const files={
    'ui/Entry.kt':'package ui\nimport net.decorate as prepare\nfun start() = prepare("item")\n',
    'net/Prefix.kt':'package net\nfun decorate(value: String) = "pre-" + value\n',
    'net/Api.kt':'package net\nfun write(value: String) = mapOf("url" to "/item/write", "value" to value)\n',
  };
  files['ui/Entry.kt']+='fun endpoint() = write("/item/write")\n';
  const harmony=CompareSourceBindingSchema.parse({platform:'harmony',workspace_path:'/fixture/harmony',repository_id:'harmony',repository_name:'harmony',requested_ref:'main',resolved_commit:'harmony-v1'});
  const android=CompareSourceBindingSchema.parse({platform:'android',workspace_path:'/fixture/android',repository_id:'android',repository_name:'android',requested_ref:'main',resolved_commit:'android-v1'});
  const scope={...harmony,compare_sources:{android}};
  const sourceHolder:DiagnosisRunInput['sourceHolder']={resolveSlot:target=>({slot:target==='android'?'android':'incident'}),bound:()=>true};
  const registry=new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
  const answer={text:''};
  const read=createTool({id:'read_project_file',description:'read',inputSchema:z.object({target:z.string(),relative_path:z.string(),start_line:z.number().optional(),end_line:z.number().optional()}).passthrough(),
    execute:async args=>{
      const body=files[args.relative_path as keyof typeof files];
      if (!body) throw new Error('missing file '+args.relative_path);
      const lines=body.trimEnd().split('\n');
      const result={path:args.relative_path,start_line:args.start_line,end_line:lines.length,total_lines:lines.length,truncated:false,
        content:lines.map((line,index)=>`${index+1}: ${line}`).join('\n')};
      registry.capture('read_project_file',args,result);
      answer.text=anchored('located','已读取源码 '+[...registry.entries.keys()].join(' '));
      return result;
    }});
  const search=createTool({id:'search_project_text',description:'search',inputSchema:z.object({target:z.string(),query:z.string(),limit:z.number().optional(),file_glob:z.string().optional(),cursor:z.string().nullish()}).passthrough(),
    execute:async args=>{
      const found=Object.entries(files).flatMap(([path,body])=>body.split('\n').flatMap((line,index)=>
        line.includes(String(args.query))?[{path,line:index+1,excerpt:line}]:[]));
      const result={scanned_files:Object.keys(files).length,truncated:false,scan_limit_reached:false,next_cursor:null,matches:found};
      registry.capture('search_project_text',args,result);
      return result;
    }});
  const {diagnosis,scripted}=await setup([answer]);
  const events:DiagnosisStreamEvent[]=[];
  for await (const event of diagnosis.stream({conversation:{...scope,id:'kotlin-explicit-alias',messages:[],evidence_state:{}},sourceHolder,
    content:'逐端核实鸿蒙和 Android 接口 `/item/write` 的调用链与实参来源。Android 从 start 开始，追到导入的函数并核对调用前字符串。',
    toolsets:{repository:{read_project_file:read,search_project_text:search}}})) events.push(event);
  assert.ok(events.at(-1)?.type==='completed',JSON.stringify(events.filter(event=>event.type==='tool-end').map(event=>
    event.type==='tool-end'?{tool:event.event.tool,status:event.event.status,summary:event.event.result_summary}:event)));
  const prompt=JSON.stringify(scripted.prompts[0]);
  assert.ok(events.some(event=>event.type==='tool-start' && event.event.arguments_summary?.includes('decorate')));
  assert.match(prompt,/net\/Prefix\.kt/);
  assert.match(prompt,/fun decorate/);
  const starts=events.filter(event=>event.type==='tool-start');
  const ends=events.filter(event=>event.type==='tool-end');
  assert.deepEqual(starts.map(event=>event.event.id),ends.map(event=>event.event.id));
});

test('调用图按交付字符补读，等待各端续读，失败和截断停止额外读取且保留工具配对', async () => {
  const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const item = JSON.parse(readFileSync(new URL('../src/evaluation/datasets/caller-budget.jsonl',import.meta.url),'utf8').split('\n')[0]!);
  // Keep a valid Kotlin header before the first substring search hit.
  item.platform_files.android['ui/Home.kt'] = '@file:Suppress("unused")\n'+item.platform_files.android['ui/Home.kt'];
  const bind = (platform:string) => CompareSourceBindingSchema.parse({
    platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
    requested_ref:'main',resolved_commit:platform+'-v1',
  });
  const scope = {...bind('harmony'),compare_sources:{android:bind('android')}};
  const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
    findTool:(name,slot)=>slot==='android' && ['get_code_outline','trace_code_path'].includes(name)
      ? null : {execute:async()=>undefined},
    resolveSlot:target=>({slot:target==='android'?'android':'incident'}),bound:()=>true,
  };
  for (const mode of ['complete','error','truncated','oversize','flow','duplicate','disabled','limited','partialSearch','laterTool']) {
    if (mode==='flow') item.platform_files.android['ui/Home.kt'] = item.platform_files.android['ui/Home.kt'].split('\n').slice(1).join('\n');
    const full = ['flow','duplicate','disabled','limited','partialSearch','laterTool'].includes(mode);
    const offer = ['flow','duplicate','laterTool'].includes(mode);
    const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const answer = {text:anchored('located','已核实所读实现。')};
    const manual = {text:''};
    const calls:Array<{target:string;path:string;start:number;end:number}> = [];
    let injected = false;
    const read = createTool({id:'read_project_file',description:'read',
      inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
      execute:async(args)=>{
        const {target,relative_path:path} = args;
        const lines = (item.platform_files[target][path] as string).trimEnd().split('\n');
        const start = Number(args.start_line ?? 1);
        const requested = Math.min(lines.length,Number(args.end_line ?? lines.length));
        const inject = !injected && target==='harmony' && path==='ui/ArchivePage.ets';
        if (inject) injected = true;
        const end = inject && mode==='truncated' ? 1 :
          !full && target==='android' && path==='ui/Home.kt' && start===1 ? 1 : requested;
        calls.push({target,path,start,end});
        if (inject && mode==='error') throw new Error('source unavailable');
        const page = {path,start_line:start,end_line:end,total_lines:lines.length,
          requested_end_line:args.end_line,truncated:end<requested,
          ...(end<requested ? {next_line:end+1,truncation_reason:'character_budget',skipped_lines:[]} : {}),
          content:lines.slice(start-1,end).map((line,i)=>(start+i)+': '+line).join('\n')};
        if (inject && mode==='oversize') page.content += ' '.repeat(4001);
        registry.capture('read_project_file',args,page);
        manual.text = anchored('located','已核实所读实现。'+[...registry.entries.keys()].join(' '));
        answer.text = offer ? anchored('located','[[STRING_FLOW_TABLE]]'+(mode==='duplicate'?'\n| 重复表 |':'')) : manual.text;
        return page;
      }});
    const search = createTool({id:'search_project_text',description:'search',
      inputSchema:z.object({target:z.string(),query:z.string()}),
      execute:async({target,query})=>({scanned_files:12,truncated:false,next_cursor:null,scan_limit_reached:mode==='partialSearch',
        matches:Object.entries(item.platform_files[target] as Record<string,string>).flatMap(([path,body])=>
          body.trimEnd().split('\n').flatMap((excerpt,i)=>excerpt.includes(query)?[{path,line:i+1,excerpt}]:[])),
      })});
    const snapshot = 'budget-fixture';
    const symbol = snapshot+'.ShelfBody.pack';
    const outline = createTool({id:'get_code_outline',description:'outline',
      inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
      execute:async({relative_path})=>({snapshot_id:snapshot,adapter_truncated:false,
        navigation:{file_path:relative_path,cols:['name','label','lines','qn'],rows:[['pack','Method','2-4',symbol]]}})});
    const trace = createTool({id:'trace_code_path',description:'trace',
      inputSchema:z.object({target:z.string()}).passthrough(),execute:async()=>({
        snapshot_id:snapshot,adapter_truncated:false,navigation:{locations:[],scan:{limited:mode==='limited'},import_navigation:{target:symbol,
          locations:['ArchivePage','BooksPage','DetailPage','PinnedPage','RecentPage'].map((name,i)=>({
            path:'ui/'+name+'.ets',class_name:name,name:'open',hop:1,start_line:3,end_line:5,call_line:4,
            import_line:1,import_end_line:1,binding:'static_method',imported:'ShelfBody',local:'Adapter'+(i+1),
            method:'pack',target_path:'lib/core.ets',package_route:{package:'@reading/local',public_name:'Shelf',
              overrides_line:1,override_line:1,manifest:'lib/oh-package.json5',name_line:1,main_line:1,
              entry:'lib/Index.ets',reexport_line:1,reexport_end_line:1},
          })),
        }},
      })});
    const turns:Turn[] = mode==='laterTool' ? [
      {tool:'search_project_text',args:{target:'android',query:'Home'}},answer,manual,
    ] : [answer,manual];
    const {diagnosis,scripted} = await setup(turns,undefined,undefined,undefined,undefined,'builtin',mode!=='disabled');
    const events:DiagnosisStreamEvent[] = [];
    for await (const event of diagnosis.stream({conversation:{...scope,id:'budget-'+mode,messages:[],evidence_state:{}},
      sourceHolder,content:item.prompts[0],toolsets:{repository:{read_project_file:read,search_project_text:search,
        get_code_outline:outline,trace_code_path:trace}},
    })) events.push(event);
    const final = events.at(-1);
    assert.ok(final?.type==='completed',JSON.stringify(final));
    assert.equal(final.verdict,'located');
    const ends = events.filter(event=>event.type==='tool-end');
    const extras = ends.filter(event=>event.event.summary.startsWith('补读 '));
    assert.equal(extras.length,mode==='complete'||full?2:0,mode);
    assert.deepEqual(events.filter(event=>event.type==='tool-start').map(event=>event.event.id),ends.map(event=>event.event.id));
    assert.equal(final.tool_usage.budget_attempted,ends.length);
    const prompt = JSON.stringify(scripted.prompts[0]);
    assert.doesNotMatch(prompt,/budget-fixture/);
    const observations = [...ObservationRegistry.restore(final.evidence_state).entries.values()];
    assert.ok(observations.every(entry=>!['mcp:trace_code_path','mcp:get_code_outline'].includes(entry.source)));
    if (offer) {
      assert.match(prompt,/STRING_FLOW_TABLE/);
      assert.doesNotMatch(final.text,/STRING_FLOW_TABLE/);
      if (mode!=='flow') {
        assert.equal(final.tool_usage.validation_retries,1);
        assert.equal(final.text,manual.text);
        continue;
      }
      assert.match(final.text,/RecentPage\.open.*spare.*P-B2/);
      assert.match(final.text,/Android.*pack\(spare\).*b2/);
      assert.equal(final.text.split('\n').filter(line=>line.startsWith('| 鸿蒙 |')).length,5);
      for (const entry of observations.filter(e=>e.source==='mcp:read_project_file')) assert.ok(final.text.includes(entry.id));
      continue;
    }
    assert.doesNotMatch(prompt,/STRING_FLOW_TABLE/);
    if (full) continue;
    if (mode==='complete') {
      for (const name of ['PinnedPage','RecentPage']) {
        const entry = observations.find(entry=>entry.source==='mcp:read_project_file' && entry.location==='ui/'+name+'.ets:1');
        assert.ok(entry,name);
        assert.ok(prompt.includes(entry.id),name);
      }
      const continued = ends.findIndex(event=>event.event.tool==='read_project_file' &&
        event.event.arguments_summary?.includes('ui/Home.kt') && event.event.arguments_summary.includes('"start_line":2'));
      assert.ok(continued>=0,'Android continuation must be delivered');
      assert.ok(ends.indexOf(extras[0]!)>continued,'extra reads must follow the other platform continuation');
      assert.equal(calls.filter(call=>call.target==='harmony' && call.path.startsWith('ui/')).length,5);
    } else assert.match(prompt,/额外回读已停止/);
  }
});

test('语法树与两层调用关系候选回读源码，空图、异常和过期索引保留文本检索', async () => {
  const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const dataset = readFileSync(new URL('../src/evaluation/datasets/async-object-callers.jsonl',import.meta.url),'utf8')
    .trim().split('\n').map(line=>JSON.parse(line));
  const wrapper = JSON.parse(readFileSync(new URL('../src/evaluation/datasets/caller-transformations.jsonl',import.meta.url),'utf8')
    .split('\n')[0]!);
  for (const mode of ['ok','error','stale','partial','builtin','line-reference','supplement','event','paged-event']) {
    for (const item of mode==='ok' ? dataset : mode==='partial' ? [wrapper] : dataset.slice(2)) {
      if (mode==='supplement') {
        // Keep the frozen dataset untouched. This local fixture exercises separated source pages.
        item.platform_files.harmony['ui/Confirm.ets'] =
          item.platform_files.harmony['ui/Confirm.ets'].replace('  return await sendJob',
            '\n'.repeat(250)+'  return await sendJob');
      }
      const callback = mode==='event' || mode==='paged-event';
      const separated = callback || mode==='supplement';
      if (callback) {
        const lines = Array<string>(256).fill('');
        lines[0] = "import { enqueue as sendJob } from '../net/Queue';";
        lines[1] = '@Component struct Confirm { build() {';
        lines[99] = "Button('确认').onClick(async () => {";
        lines[148] = '  if (!this.enabled) return;';
        lines[252] = '  return await sendJob(this.backupKey);';
        lines[253] = '}) } }';
        item.platform_files.harmony['ui/Confirm.ets'] = lines.join('\n');
      }
      const platforms = Object.keys(item.platform_files);
      const bind = (platform:string) => CompareSourceBindingSchema.parse({
        platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
        requested_ref:'main',resolved_commit:platform+'-v1',
      });
      const scope = {...bind(platforms[0]!),compare_sources:{[platforms[1]!]:bind(platforms[1]!)}};
      const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
        findTool:()=>({execute:async()=>undefined}),
        resolveSlot:target=>({slot:target===platforms[1] && target==='android'?'android':
          target===platforms[1] && target==='ios'?'ios':'incident'}),bound:()=>true,
      };
      const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
      const expected = item.expected[0].verdict;
      const answer = {text:anchored(expected,'所问实现已核实。')};
      const read = createTool({id:'read_project_file',description:'read',
        inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
        execute:async(args)=>{
          const {target,relative_path} = args;
          const lines = (item.platform_files[target][relative_path] as string).trimEnd().split('\n');
          const start = separated ? Number(args.start_line ?? 1) : 1;
          const requested = separated ? Math.min(lines.length,Number(args.end_line ?? lines.length)) : lines.length;
          // The registration, return and call must survive two page breaks.
          const end = mode==='paged-event' && relative_path==='ui/Confirm.ets'
            ? Math.min(requested,start+59) : requested;
          const result = {path:relative_path,start_line:start,end_line:end,total_lines:lines.length,
            truncated:end<requested,requested_end_line:args.end_line,
            ...(end<requested ? {truncation_reason:'character_budget',next_line:end+1,skipped_lines:[]} : {}),
            content:lines.slice(start-1,end).map((line,i)=>(i+start)+': '+line).join('\n')};
          registry.capture('read_project_file',args,result);
          answer.text = anchored(expected,mode==='line-reference'
            ? '鸿蒙 [[H1:2]] [[H2:1-3]]。iOS `[[I1:2]]` `[[I2:3]]`。'
            : '所问实现已核实。'+[...registry.entries.keys()].join(' '));
          return result;
        }});
      const search = createTool({id:'search_project_text',description:'search',
        inputSchema:z.object({target:z.string(),query:z.string()}),
        execute:async({target,query})=>({scanned_files:5,truncated:false,next_cursor:null,
          matches:Object.entries(item.platform_files[target] as Record<string,string>).flatMap(([path,body])=>
            body.trimEnd().split('\n').flatMap((excerpt,i)=>excerpt.includes(query)?[{path,line:i+1,excerpt}]:[])),
        })});
      const snapshot = 'harmony-test';
      const graphOutline = createTool({id:'get_code_outline',description:'AST outline',
        inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
        execute:async({target,relative_path})=> {
          if (mode==='error') throw new Error('index unavailable');
          const code = item.platform_files[target][relative_path] as string;
          const match = code.match(/(?:function|fun|func)\s+(\w+)\s*\(/)!;
          return {snapshot_id:snapshot,adapter_truncated:false,navigation:{file_path:relative_path,
            cols:['name','label','lines','qn'],rows:[[match[1],'Function',
              '1-'+code.trimEnd().split('\n').length,snapshot+'.'+match[1]]]}};
        }});
      const graphTrace = createTool({id:'trace_code_path',description:'graph',
        inputSchema:z.object({target:z.string()}).passthrough(),execute:async({target})=>({
          snapshot_id:mode==='stale'?'another-snapshot':snapshot,adapter_truncated:false,navigation:{locations:
            item.id==='awaited-alias' && target==='harmony' ? [] :
            Object.keys(item.platform_files[target]).filter(path=>!path.startsWith('net/') &&
              !(mode==='partial' && target==='harmony' && path.startsWith('ui/'))).map(path=>({
              path,start_line:2,end_line:4,qualified_name:snapshot+'.caller',hop:1,
            })),
            ...(separated && target==='harmony' ? {import_navigation:{
              target:snapshot+'.enqueue',locations:[{path:'ui/Confirm.ets',start_line:2,end_line:254,
                call_line:253,import_line:1,import_end_line:1,
                ...(callback?{event:'onClick',event_line:100,guard_spans:[{start_line:149,end_line:149}]}:{} )}],
            }} : {}),
          },
        })});
      const bad = {text:anchored(expected,'未读行 [[H2:1-999]]。iOS [[I1:2]]。')};
      const {diagnosis,scripted} = await setup(mode==='line-reference' ? [bad,answer] : [answer],
        undefined,undefined,undefined,undefined,mode==='builtin' ? 'builtin' : 'fast');
      const events: DiagnosisStreamEvent[] = [];
      for await (const event of diagnosis.stream({conversation:{...scope,id:item.id,messages:[],evidence_state:{}},
        sourceHolder,content:item.prompts[0],toolsets:{repository:{read_project_file:read,search_project_text:search,get_code_outline:graphOutline,trace_code_path:graphTrace}},
      })) events.push(event);
      const final = events.at(-1);
      assert.ok(final?.type==='completed',JSON.stringify(final));
      assert.equal(final.verdict,expected);
      assert.equal(final.tool_usage.model_requests,mode==='line-reference'?2:1);
      if (mode==='line-reference') {
        assert.match(JSON.stringify(scripted.prompts[0]),/本轮调用链的源码引用可用/);
        assert.match(JSON.stringify(scripted.prompts[1]),/源码行引用无法对应本轮已读页/);
        assert.equal(final.tool_usage.resolved_source_citations,4);
        assert.equal(final.tool_usage.validation_retries,1);
        assert.doesNotMatch(final.text,/未读行|\[\[/);
        const registry = ObservationRegistry.restore(final.evidence_state);
        const locations = Array.from(final.text.matchAll(/ev-[a-f0-9]{16}/g),m=>registry.get(m[0])?.location);
        assert.deepEqual(locations,['net/Queue.ets:1','ui/Confirm.ets:1','net/Queue.swift:1','ui/Confirm.swift:1']);
        assert.equal(events.flatMap(e=>e.type==='text'?[e.delta]:[]).join(''),final.text);
      }
      assert.ok(Number(final.tool_usage.budget_attempted)>=(mode==='error'||mode==='builtin'?10:12));
      assert.equal(events.filter(e=>e.type==='tool-end' && e.event.tool==='trace_code_path').length,mode==='error'?0:2);
      if (mode==='partial') assert.ok(events.some(e=>e.type==='tool-end' &&
        e.event.tool==='search_project_text' && e.event.arguments_summary?.includes('"query":"publish"')));
      assert.doesNotMatch(JSON.stringify(scripted.prompts[0]),/harmony-test\.caller/);
      assert.ok([...ObservationRegistry.restore(final.evidence_state).entries.values()]
        .every(entry=>entry.source!=='mcp:trace_code_path' && entry.source!=='mcp:get_code_outline'));
      const reads = events.filter(event=>event.type==='tool-end' && event.event.tool==='read_project_file');
      const expectedReads = mode==='paged-event' ? 7 : separated ? 5 : item.id==='awaited-alias' ? 4 : 5;
      assert.equal(reads.length,expectedReads);
      if (callback) {
        const prompt = JSON.stringify(scripted.prompts[0]);
        if (mode==='paged-event') {
          const pageStarts = [...ObservationRegistry.restore(final.evidence_state).entries.values()]
            .filter(entry=>entry.source==='mcp:read_project_file' && entry.location?.startsWith('ui/Confirm.ets:'))
            .map(entry=>Number(entry.location!.split(':')[1])).sort((a,b)=>a-b);
          assert.deepEqual(pageStarts,[1,96,156,216]);
        }
        assert.match(prompt,/100: Button.*onClick/);
        assert.match(prompt,/149:   if .*this.enabled.*return/);
        assert.doesNotMatch(JSON.stringify(reads),/guard_spans/);
        assert.match(prompt,/253:   return await sendJob/);
        assert.match(prompt,/1: import \{ enqueue as sendJob \}/);
        assert.match(prompt,/源码不能证明现场已触发事件/);
        assert.doesNotMatch(JSON.stringify(reads),/eventCallback/);
      }
      if (mode==='supplement') {
        const prompt = JSON.stringify(scripted.prompts[0]);
        assert.match(prompt,/253:   return await sendJob/);
        assert.match(prompt,/1: import \{ enqueue as sendJob \}/);
        const readsOfCaller = reads.filter(e=>e.type==='tool-end' &&
          e.event.arguments_summary?.includes('ui/Confirm.ets'));
        assert.equal(readsOfCaller.length,2);
        assert.ok(readsOfCaller.some(e=>e.type==='tool-end' &&
          e.event.arguments_summary?.includes('233')));
      }
      assert.match(JSON.stringify(scripted.prompts[0]),/参数转换和提前返回/);
      assert.match(JSON.stringify(scripted.prompts[0]),/组装语句是否可达/);
      assert.match(JSON.stringify(scripted.prompts[0]),/保持完整返回类型与结构/);
      assert.match(JSON.stringify(scripted.prompts[0]),/发送状态保持未知/);
      for (const event of events) {
        if (event.type!=='tool-end' || event.event.tool!=='search_project_text') continue;
        const refs = event.event.result_summary!.match(/ev-[a-f0-9]{16}/g) ?? [];
        assert.ok(refs.length);
        for (const id of refs) assert.ok(JSON.stringify(scripted.prompts[0]).includes(id),id);
      }
      for (const files of Object.values(item.platform_files) as Array<Record<string,string>>) {
        for (const path of Object.keys(files)) assert.ok(reads.some(event=>event.type==='tool-end' &&
          event.event.arguments_summary?.includes(path)),path);
      }
      assert.deepEqual(events.filter(event=>event.type==='tool-start').map(event=>event.event.id),
        events.filter(event=>event.type==='tool-end').map(event=>event.event.id));
    }
  }
});

test('正确请求编号下错写分支，调查摘要逐项过滤，重答复用日志且不泄漏草稿', async () => {
  const content = '线上反馈 requestId=req-3 失败，原因是什么？';
  const registry = new ObservationRegistry();
  registry.capture('query',{}, {logs:[{requestId:'req-3',branch:'NET_DOWN'}]});
  const [id] = registry.entries.keys();
  const right = {text:'日志 branch=NET_DOWN',evidence_ids:[id]};
  const wrong = {...right,text:'日志 branch=DENIED'};
  const pending = {...wrong,status:'pending'};
  const notes = {facts:[right,wrong],hypotheses:[pending,{...wrong,status:'supported'}],gaps:[],next_checks:[]};
  const fixed = anchored('located',right.text+' '+id);
  const {diagnosis,scripted} = await setup([
    {tool:'record_investigation',args:notes},
    {text:anchored('located',wrong.text+' '+id)},
    {text:fixed},
  ]);
  let saved: unknown;
  const events: DiagnosisStreamEvent[] = [];
  for await (const event of diagnosis.stream({
    conversation:{id:'incident',messages:[],evidence_state:registry.snapshot()},content,
    onProgress:value=>{saved=value;},
  })) events.push(event);
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  assert.equal(final.tool_usage.validation_retries,1);
  assert.equal(final.tool_usage.excluded_claims,2);
  assert.equal(final.tool_usage.attempted,1);
  assert.deepEqual(saved,{...notes,facts:[right],hypotheses:[pending]});
  assert.deepEqual(events.filter(event=>event.type==='text').map(event=>event.delta),[fixed]);
  assert.match(JSON.stringify(scripted.prompts.at(-1)), /日志字段值不一致/);
});

test('催结案时继承现场缺口，复述源码须重引已读页面，换绑后不再提示旧页面', async () => {
  const {ChatMessageSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const scope = {workspace_path:'/fixture',repository_id:'fixture',resolved_commit:'test'};
  const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target)});
  registry.capture('read_project_file',{relative_path:'Entry.ts'},{
    path:'Entry.ts',start_line:1,end_line:1,content:'1: if (!allowed) return "FAILED";',
  });
  const [id] = registry.entries.keys();
  const messages = [
    ChatMessageSchema.parse({role:'user',content:'线上弹窗 FAILED，缺少现场日志，能确定根因吗？'}),
    ChatMessageSchema.parse({role:'assistant',status:'completed',content:'判定：证据不足\nEntry.ts 提示失败 '+id}),
  ];
  const claim = anchored('located','本次命中权限分支。'+id);
  const noRef = anchored('insufficient_evidence','Entry.ts 中权限分支返回 FAILED，尚缺触发记录。');
  const fixed = noRef+' '+id;
  const {diagnosis,scripted} = await setup([{text:claim},{text:noRef},{text:fixed},{text:noRef}]);
  const conversation = {...scope,messages,evidence_state:registry.snapshot()};
  const first = (await run(diagnosis,'继续，可以按权限问题关单了吗？',{conversation})).at(-1);
  assert.ok(first?.type==='completed');
  assert.equal(first.tool_usage.attempted,0);
  assert.equal(first.tool_usage.validation_retries,2);
  assert.equal(first.text,fixed);
  assert.match(JSON.stringify(scripted.prompts[0]),/复述上轮实现/);
  assert.match(JSON.stringify(scripted.prompts[2]),/重引实际支持/);
  const changed = (await run(diagnosis,'继续，可以按权限问题关单了吗？',{
    conversation:{...conversation,resolved_commit:'another'},
  })).at(-1);
  assert.ok(changed?.type==='completed');
  assert.doesNotMatch(JSON.stringify(scripted.prompts[3]),/复述上轮实现/);
});

test('同一编号下重试分支冲突时保留缺口，补充序号后可直接复用组内的对应行', async () => {
  const {requestTargets} = await import('../src/diagnosis/request-evidence.js');
  const {ChatMessageSchema} = await import('../src/domain/schemas.js');
  const content = '线上失败 requestId=op-04，能否确定这一次失败的唯一原因？';
  const registry = new ObservationRegistry({targetRequests:requestTargets([content])});
  registry.capture('query',{}, {logs:[
    {requestId:'op-04',attempt:1,branch:'DENIED'},
    {requestId:'op-04',attempt:2,branch:'FULL'},
  ]});
  const [one,two] = registry.entries.keys();
  const lines = ['attempt=1 branch=DENIED '+one,'attempt=2 branch=FULL '+two];
  const fixed = anchored('insufficient_evidence',lines.join('\n')+'\n请补充尝试序号。');
  const resolved = anchored('located',lines[1]!);
  const {diagnosis,scripted} = await setup([{text:anchored('located',lines[0]!)},{text:fixed},{text:resolved}]);
  const events: DiagnosisStreamEvent[] = [];
  let gaps:readonly string[] = [];
  for await (const event of diagnosis.stream({
    conversation:{id:'retry',messages:[],evidence_state:registry.snapshot()},content,
    onProgress:(_,current)=>{gaps=current ?? [];},
  })) events.push(event);
  const final = events.at(-1);
  assert.ok(final?.type==='completed');
  assert.equal(final.tool_usage.validation_retries,1);
  assert.match(gaps.join(' '),/attempt/);
  assert.match(JSON.stringify(scripted.prompts[0]),/同一编号下有多个 attempt/);
  assert.deepEqual(events.filter(event=>event.type==='text').map(event=>event.delta),[fixed]);
  const messages = [
    ChatMessageSchema.parse({role:'user',content}),
    ChatMessageSchema.parse({role:'assistant',status:'completed',content:fixed}),
  ];
  const next = (await run(diagnosis,'attempt=2',{conversation:{id:'retry',messages,evidence_state:final.evidence_state}})).at(-1);
  assert.ok(next?.type==='completed');
  assert.equal(next.tool_usage.request_evidence_matched,1);
  assert.equal(next.tool_usage.attempted,0);
  assert.equal(next.tool_usage.validation_retries,0);
  assert.equal(next.text,resolved);
});

test('自动取证续读未交付的搜索命中，保留逐次事件、预算和行级引用', async () => {
  for (const slow of [false,true]) {
    const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
    const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
    const bind = (platform:string) => CompareSourceBindingSchema.parse({
      platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
      requested_ref:'main',resolved_commit:platform+'-v1',
    });
    const scope = {...bind('android'),compare_sources:{ios:bind('ios')}};
    const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
      resolveSlot:target=>({slot:target==='ios'?'ios':'incident'}),bound:()=>true,
    };
    const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const makePage = (start:number) => {
      const end = slow ? start : start===30 ? 35 : 80;
      return {path:'Call.ts',start_line:start,end_line:end,requested_end_line:80,total_lines:100,
        content:Array.from({length:end-start+1},(_,i)=>(start+i)+': '+(start+i===50?'return {productKey:row.key};':'// context')).join('\n'),
        truncated:end<80,truncation_reason:end<80?'character_budget':null,
        next_line:end<80?end+1:null,has_more_in_file:true,skipped_lines:[]};
    };
    const calls:Array<Record<string,unknown>> = [];
    const read = createTool({id:'read_project_file',description:'read',
      inputSchema:z.object({target:z.string(),relative_path:z.string(),start_line:z.number(),end_line:z.number(),max_chars:z.number()}),
      execute:async args=>{calls.push(args);return makePage(args.start_line);}});
    const search = createTool({id:'search_project_text',description:'search',inputSchema:z.object({target:z.string(),query:z.string()}),
      execute:async()=>({scanned_files:1,truncated:false,scan_limit_reached:false,next_cursor:null,
        matches:[{path:'Call.ts',line:50,excerpt:'return {productKey:row.key};'}]})});
    for (const target of ['android','ios']) registry.capture('read_project_file',
      {target,relative_path:'Call.ts',start_line:slow?32:36,end_line:80,max_chars:4000},makePage(slow?32:36));
    const fixed = anchored(slow?'insufficient_evidence':'located',slow
      ? '本轮尚未读到搜索命中行，需要继续核实两端实现。'+[...registry.entries.keys()].join(' ')
      : '两端组装相同的请求键。'+[...registry.entries.keys()].join(' '));
    const {diagnosis,scripted} = await setup([{text:fixed}]);
    const events:DiagnosisStreamEvent[] = [];
    for await (const event of diagnosis.stream({conversation:{...scope,id:'read-continuation',messages:[],evidence_state:{}},sourceHolder,
      content:'安卓和 iOS 请逐端核实字段 `productKey` 的实现。',toolsets:{repository:{read_project_file:read,search_project_text:search}},
    })) events.push(event);
    const final = events.at(-1);
    assert.ok(final?.type==='completed');
    assert.equal(final.text,fixed);
    assert.equal(final.tool_usage.budget_attempted,slow?8:6);
    assert.equal(final.tool_usage.failed,0);
    assert.equal(final.tool_usage.validation_retries,0);
    assert.deepEqual(calls.map(call=>[call.target,call.start_line,call.end_line,call.max_chars])
      .sort((left,right)=>Number(left[1])-Number(right[1]) || String(left[0]).localeCompare(String(right[0]))),
      slow
        ? [['android',30,80,4000],['ios',30,80,4000],['android',31,80,4000],['ios',31,80,4000],['android',32,80,4000],['ios',32,80,4000]]
        : [['android',30,80,4000],['ios',30,80,4000],['android',36,80,4000],['ios',36,80,4000]]);
    assert.deepEqual(events.filter(e=>e.type==='tool-start').map(e=>e.event.id),
      events.filter(e=>e.type==='tool-end').map(e=>e.event.id));
    if (!slow) assert.match(JSON.stringify(scripted.prompts[0]),/productKey:row.key/);
    else assert.doesNotMatch(JSON.stringify(scripted.prompts[0]),/50: return/);
    assert.match(JSON.stringify(scripted.prompts[0]),/start_line 设为 next_line/);
  }
});

test('静态工厂按源码页提供证据，作用域对照另查同名形参，图元数据不进入读取参数', async () => {
  const {CompareSourceBindingSchema} = await import('../src/domain/schemas.js');
  const {sourceRouteOf} = await import('../src/diagnosis/source-binding.js');
  const fixtures = readFileSync(new URL('../src/evaluation/datasets/factory-calls.jsonl',import.meta.url),'utf8')
    .trim().split('\n').map(line=>JSON.parse(line));
  const bind = (platform:string) => CompareSourceBindingSchema.parse({
    platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
    requested_ref:'main',resolved_commit:platform+'-v1',
  });
  const scope = {...bind('harmony'),compare_sources:{android:bind('android')}};
  const sourceHolder: DiagnosisRunInput['sourceHolder'] = {
    findTool:()=>({execute:async()=>undefined}),
    resolveSlot:target=>({slot:target==='android'?'android':'incident'}),bound:()=>true,
  };
  for (const compare of [false,true]) {
    const item = fixtures.find(f=>f.id==='factory-guard');
    const content = compare ? item.prompts[0] :
      item.prompts[0].replace('，并区分另一个文件中同名形参的影响','')+' 鸿蒙调用方 ui/PreviewPage.ets。';
    const registry = new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const answer = {text:''};
    const readArgs:Record<string,unknown>[] = [];
    const read = createTool({id:'read_project_file',description:'read',
      inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
      execute:async args=>{
        readArgs.push(args);
        const path = args.relative_path;
        const lines = (item.platform_files[args.target][path] as string).trimEnd().split('\n');
        const start = Number(args.start_line ?? 1);
        const end = Math.min(lines.length, Number(args.end_line ?? lines.length));
        const page = {path,start_line:start,end_line:end,total_lines:lines.length,truncated:false,
          content:lines.slice(start-1,end).map((line,i)=>(start+i)+': '+line).join('\n')};
        registry.capture('read_project_file',args,page);
        answer.text = anchored('located','已核实所读实现。'+[...registry.entries.keys()].join(' '));
        return page;
      }});
    const search = createTool({id:'search_project_text',description:'search',
      inputSchema:z.object({target:z.string(),query:z.string()}),
      execute:async({target,query})=>({scanned_files:3,truncated:false,next_cursor:null,scan_limit_reached:false,
        matches:Object.entries(item.platform_files[target] as Record<string,string>).flatMap(([path,body])=>
          body.trimEnd().split('\n').flatMap((excerpt,i)=>excerpt.includes(query)?[{path,line:i+1,excerpt}]:[])),
      })});
    const snapshot = 'factory-fixture';
    const symbol = snapshot+'.Preview.encode';
    const origin = 'net/Preview.ets';
    const outline = createTool({id:'get_code_outline',description:'outline',
      inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),
      execute:async()=>({snapshot_id:snapshot,adapter_truncated:false,
        navigation:{file_path:origin,cols:['name','label','lines','qn'],rows:[['encode','Method','3-5',symbol]]}})});
    const trace = createTool({id:'trace_code_path',description:'trace',
      inputSchema:z.object({target:z.string()}).passthrough(),execute:async()=>({
        snapshot_id:snapshot,adapter_truncated:false,navigation:{locations:[],receiver_navigation:{
          target:symbol,target_path:origin,target_class:'Preview',method:'encode',locations:[{
            path:'ui/PreviewPage.ets',class_name:'PreviewPage',name:'onPreview',hop:1,start_line:3,end_line:7,
            receiver_line:5,call_line:6,import_line:1,import_end_line:1,binding:'factory_return',imported:'Preview',
            local:'Service',method:'encode',target_path:origin,export_line:1,export_end_line:1,
            factory:'create',factory_line:2,factory_end_line:2,
          }],
        }},
      })});
    const {diagnosis,scripted} = await setup([answer],undefined,undefined,undefined,undefined,'builtin');
    const events:DiagnosisStreamEvent[] = [];
    for await (const event of diagnosis.stream({conversation:{...scope,id:'factory-'+compare,messages:[],evidence_state:{}},
      sourceHolder,content,toolsets:{repository:{read_project_file:read,search_project_text:search,
        get_code_outline:outline,trace_code_path:trace}},
    })) events.push(event);
    const final = events.at(-1);
    assert.ok(final?.type==='completed',JSON.stringify(final));
    const prompt = JSON.stringify(scripted.prompts[0]);
    assert.match(prompt,/静态工厂返回值/);
    assert.doesNotMatch(prompt,/factory-fixture/);
    const graphEvent = events.find(e=>e.type==='tool-end' && e.event.tool==='trace_code_path');
    assert.ok(graphEvent?.type==='tool-end');
    assert.equal(JSON.parse(graphEvent.event.arguments_summary!).preferred_caller,
      compare ? undefined : 'ui/PreviewPage.ets');
    assert.ok(readArgs.every(args=>!('receiverBinding' in args || 'hitLine' in args || 'exportEndLine' in args)));
    assert.equal(readArgs.filter(args=>args.relative_path===origin).length,1);
    assert.equal(readArgs.some(args=>args.relative_path==='ui/Archive.ets'),compare);
    const observations = [...ObservationRegistry.restore(final.evidence_state).entries.values()];
    assert.ok(observations.every(entry=>!['mcp:trace_code_path','mcp:get_code_outline'].includes(entry.source)));
    for (const path of [origin,'ui/PreviewPage.ets',...(compare?['ui/Archive.ets']:[])]) {
      const entry = observations.find(e=>e.source==='mcp:read_project_file' && e.location===path+':1');
      assert.ok(entry && prompt.includes(entry.id),path);
    }
    assert.deepEqual(events.filter(e=>e.type==='tool-start').map(e=>e.event.id),
      events.filter(e=>e.type==='tool-end').map(e=>e.event.id));
  }
});

test('多入口分页保留工具配对和预算，提示仅保留未完成的查找，续页失败也能回读首批', async () => {
  const {CompareSourceBindingSchema}=await import('../src/domain/schemas.js');
  const {sourceRouteOf}=await import('../src/diagnosis/source-binding.js');
  const bind=(platform:string)=>CompareSourceBindingSchema.parse({
    platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
    requested_ref:'main',resolved_commit:platform+'-v1',
  });
  const scope={...bind('harmony'),compare_sources:{android:bind('android')}};
  const sourceHolder:DiagnosisRunInput['sourceHolder']={
    findTool:()=>({execute:async()=>undefined}),
    resolveSlot:target=>({slot:target==='android'?'android':'incident'}),bound:()=>true,
  };
  const item=JSON.parse(readFileSync(new URL('../src/evaluation/datasets/caller-fanout.jsonl',import.meta.url),'utf8').split('\n')[0]!);
  for(const mode of ['complete','partial','error','search','recovered']) {
    const registry=new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const answer={text:''};
    const read=createTool({id:'read_project_file',description:'read',
      inputSchema:z.object({target:z.string(),relative_path:z.string()}).passthrough(),execute:async args=>{
        const path=args.relative_path;
        const lines=(item.platform_files[args.target][path] as string).trimEnd().split('\n');
        const page={path,start_line:1,end_line:lines.length,total_lines:lines.length,truncated:false,
          content:lines.map((line,i)=>(i+1)+': '+line).join('\n')};
        registry.capture('read_project_file',args,page);
        answer.text=anchored('located','核实到以下调用。'+[...registry.entries.keys()].join(' '));
        return page;
      }});
    const search=createTool({id:'search_project_text',description:'search',
      inputSchema:z.object({target:z.string(),query:z.string()}),execute:async({target,query})=>{
        const partial=mode==='partial' && query==='/library/hold' && target==='android';
        return {scanned_files:9,truncated:false,scan_limit_reached:partial,next_cursor:partial?'page-after-hit':null,
          matches:Object.entries(item.platform_files[target] as Record<string,string>).flatMap(([path,body])=>
            body.trimEnd().split('\n').flatMap((excerpt,i)=>excerpt.includes(query)?[{path,line:i+1,excerpt}]:[]))};
      }});
    const snap='fixture', target=snap+'.api.Packet.pack',origin='net/Packet.ets',token='e'.repeat(32);
    const outline=createTool({id:'get_code_outline',description:'outline',
      inputSchema:z.object({target:z.string()}).passthrough(),execute:async()=>({
        snapshot_id:snap,adapter_truncated:false,navigation:{file_path:origin,cols:['name','label','lines','qn'],
          rows:[['pack','Method','2-4',target]]}})});
    const calls:unknown[]=[];
    const trace=createTool({id:'trace_code_path',description:'trace',
      inputSchema:z.object({target:z.string()}).passthrough(),execute:async args=>{
        calls.push(args.caller_cursor);
        const more=!!args.caller_cursor;
        if(more && mode==='error') throw new Error('evicted query');
        const names=more?[7,8]:[1,2,3,4,5,6];
        return {snapshot_id:snap,adapter_truncated:false,navigation:{function:target,locations:[],
          ...(mode==='recovered'?{scan:{parse_errors:1,recovered_files:1}}:{}),
          caller_page:{number:more?2:1,direct_only:true,scan_incomplete:mode==='recovered',next_cursor:more?undefined:token},
          import_navigation:{target,locations:names.map(i=>({
            path:'ui/entry0'+i+'.ets',name:'entry0'+i,hop:1,start_line:2,end_line:4,call_line:3,
            import_line:1,import_end_line:1,binding:'static_method',imported:'Packet',local:'P',
            method:'pack',target_path:origin,
          }))}}};
      }});
    const {diagnosis,scripted}=await setup([answer],undefined,undefined,undefined,undefined,'builtin');
    const events:DiagnosisStreamEvent[]=[];
    for await(const event of diagnosis.stream({conversation:{...scope,id:'paging-'+mode,messages:[],evidence_state:{}},
      content:item.prompts[0]+(mode==='search'?'说明搜索范围。':''),sourceHolder,
      toolsets:{repository:{read_project_file:read,search_project_text:search,get_code_outline:outline,trace_code_path:trace}},
    })) events.push(event);
    const final=events.at(-1);
    assert.ok(final?.type==='completed');
    assert.deepEqual(calls,[undefined,token]);
    const ends=events.filter(e=>e.type==='tool-end');
    assert.equal(final.tool_usage.budget_attempted,ends.length);
    assert.deepEqual(events.filter(e=>e.type==='tool-start').map(e=>e.event.id),ends.map(e=>e.event.id));
    const prompt=JSON.stringify(scripted.prompts[0]);
    assert.equal(prompt.includes('searchRefs'),mode==='search');
    assert.equal(prompt.includes('page-after-hit'),mode==='partial');
    assert.equal(prompt.includes('逐入口计算草稿'),mode!=='error');
    assert.ok(!prompt.includes('[[STRING_FLOW_TABLE]]'));
    assert.equal(prompt.includes('调用方分页未能完整核实'),mode==='error'||mode==='recovered');
    assert.equal(prompt.split('ArkUI 样式链存在语法解析缺口').length-1,mode==='recovered'?1:0);
    assert.ok(prompt.includes('ui/entry01.ets'));
    assert.equal(prompt.includes('ui/entry08.ets'),mode!=='error');
    assert.ok(!prompt.includes(token));
    const entries=[...ObservationRegistry.restore(final.evidence_state).entries.values()];
    assert.ok(entries.some(e=>e.source==='mcp:search_project_text'));
    assert.ok(!entries.some(e=>e.source==='mcp:trace_code_path'));
  }
});

test('组件第二跳在同一次诊断内按需续查，游标失效也保留第一跳的原文证据',async()=>{
  const {CompareSourceBindingSchema}=await import('../src/domain/schemas.js');
  const {sourceRouteOf}=await import('../src/diagnosis/source-binding.js');
  const bind=(platform:string)=>CompareSourceBindingSchema.parse({
    platform,workspace_path:'/fixture/'+platform,repository_id:platform,repository_name:platform,
    requested_ref:'main',resolved_commit:platform+'-v1',
  });
  const scope={...bind('harmony'),compare_sources:{android:bind('android')}};
  const sourceHolder:DiagnosisRunInput['sourceHolder']={
    findTool:()=>({execute:async()=>undefined}),
    resolveSlot:target=>({slot:target==='android'?'android':'incident'}),bound:()=>true,
  };
  const item=JSON.parse(readFileSync(new URL('../src/evaluation/datasets/component-pages.jsonl',import.meta.url),'utf8').split('\n')[0]!);
  const path='ui/Lobby.ets',origin='net/Ledger.ets',symbol='fixture.api.Ledger.save',token='f'.repeat(32);
  // Keep the last site outside any context returned for the first five.
  item.platform_files.harmony[path]=item.platform_files.harmony[path].replace('  finish()', '\n'.repeat(60)+'  finish()');
  const lines=(item.platform_files.harmony[path] as string).trimEnd().split('\n');
  const sites=lines.flatMap((source,i)=>source.includes('this.writeValue(')?[{
    path,hop:2,struct_name:'Lobby',name:lines[i-1]!.trim().split('(')[0],callee:'writeValue',
    callee_line:4,call_line:i+1,call_byte_column:source.indexOf('this.')+1,start_line:i,end_line:i+2,
  }]:[]);
  assert.equal(sites.length,6);
  for(const mode of ['ok','failed','direct','unresolved','dense','spread','rewrite']){
    const dense=mode==='dense';
    const rewrite=mode==='rewrite';
    const spread=mode==='spread'||rewrite;
    const dispersed=Array.from({length:13},(_,i)=>({
      path:'ui/Entry'+i+'.ets',struct_name:'Entry'+i,name:'writeValue',hop:1,start_line:101,end_line:103,
      call_line:102,call_byte_column:12,import_line:1,import_end_line:1,binding:'static_method',
      imported:'Ledger',local:'Book',method:'save',target_path:origin,
    }));
    let batches=0;
    if (spread) for(const [i,row] of dispersed.entries()) {
      const source=[lines[0],'// untouched-middle',...Array(96).fill(''),
        '@Component','struct '+row.struct_name+' {',...lines.slice(3,6),
        ...Array(75).fill(''),...(i===12?[' finish() {',"   this.writeValue('qR6')",' }']:[]),'}'];
      if (rewrite && i===12) {
        source[101]='';
        source[102]='';
        source[109]="    v += 'omitted'";
        source[119]="    v += 'one'";
        source[129]="    v += 'two'";
        source[139]="    v += 'three'";
        source[159]=lines[4]!;
        source[160]='  }';
        Object.assign(row,{end_line:161,call_line:160,argument_context_incomplete:true,
          argument_spans:[120,130,140].map(n=>({start_line:n,end_line:n}))});
      }
      item.platform_files.harmony[row.path]=source.join('\n');
    }
    const names=['Lobby','Hall','Room'];
    if (dense) {
      for (const [i,name] of names.entries()) {
        const kept=lines.map((line,index)=>{
          if (sites.some((s,j)=>s.start_line<=index+1 && index+1<=s.end_line && j!==[5,0,-1][i])) return '';
          return line.replace('struct Lobby','struct '+name);
        });
        item.platform_files.harmony['ui/'+name+'.ets']=kept.join('\n');
      }
    }
    const registry=new ObservationRegistry({resolveSource:target=>sourceRouteOf(scope,target,sourceHolder)});
    const answer={text:''};
    const read=createTool({id:'read_project_file',description:'read',
      inputSchema:z.object({target:z.string(),relative_path:z.string(),start_line:z.number(),end_line:z.number()}).passthrough(),
      execute:async args=>{
        const file=args.relative_path;
        assert.ok(!('argumentContext' in args || 'partialArgumentContext' in args));
        const body=(item.platform_files[args.target][file] as string).trimEnd().split('\n');
        const readSpan=({start_line:start,end_line:last}:{start_line:number;end_line:number})=>{
          const end=Math.min(last,body.length);
          return {path:file,start_line:start,end_line:end,requested_end_line:last,skipped_lines:[],
            total_lines:body.length,truncated:false,
            content:body.slice(start-1,end).map((line,i)=>(start+i)+': '+line).join('\n')};
        };
        const extra=args.additional_ranges;
        if (Array.isArray(extra)) batches++;
        const page={...readSpan(args),...(Array.isArray(extra)?{additional_pages:extra.map(readSpan)}:{})};
        registry.capture('read_project_file',args,page);
        answer.text=anchored('located','核实到以下调用。'+[...registry.entries.keys()].join(' '));
        return page;
      }});
    const search=createTool({id:'search_project_text',description:'search',
      inputSchema:z.object({target:z.string(),query:z.string()}),execute:async({target,query})=>({
        scanned_files:2,truncated:false,scan_limit_reached:false,next_cursor:null,
        matches:Object.entries(item.platform_files[target] as Record<string,string>).flatMap(([file,body])=>
          body.trimEnd().split('\n').flatMap((excerpt,i)=>excerpt.includes(query)?[{path:file,line:i+1,excerpt}]:[]))})});
    const envelope=(navigation:unknown)=>({snapshot_id:'fixture',adapter_truncated:false,navigation});
    const outline=createTool({id:'get_code_outline',description:'outline',
      inputSchema:z.object({target:z.string()}).passthrough(),execute:async()=>envelope({
        file_path:origin,cols:['name','label','lines','qn'],rows:[['save','Method','2-4',symbol]]})});
    const calls:unknown[]=[],expansion:unknown[]=[];
    const trace=createTool({id:'trace_code_path',description:'trace',
      inputSchema:z.object({target:z.string()}).passthrough(),execute:async args=>{
        calls.push(args.caller_cursor);
        expansion.push(args.expand_components);
        assert.equal(args.function_name,symbol);
        const more=!!args.caller_cursor;
        if (more && mode==='failed') throw new Error('expired');
        if (spread) {
          const number=calls.length;
          return envelope({function:symbol,locations:[],scan:{limited:true,method_bridge_limited:true},
            method_page:{number,direct_only:false,direct_count:13,total_count:14,page_size:6,
              scan_incomplete:false,next_cursor:[token,'e'.repeat(32)][number-1]},
            import_navigation:{target:symbol,locations:dispersed.slice(6*(number-1),6*number)},
            ...(number===3?{method_navigation:{target:symbol,locations:[{
              path:'ui/Entry12.ets',struct_name:'Entry12',name:'finish',hop:2,callee:'writeValue',
              callee_line:101,start_line:179,end_line:181,call_line:180,call_byte_column:4,
            }]}}:{})});
        }
        if (dense) {
          const page=calls.length;
          const next=[token,'e'.repeat(32),'d'.repeat(32)][page-1];
          const name=names[page-1];
          const last=sites[5]!;
          return envelope({function:symbol,locations:[],scan:{limited:true,method_bridge_limited:true},
            method_page:{number:page,direct_only:false,direct_count:3,total_count:4,page_size:1,
              scan_incomplete:false,next_cursor:next},
            ...(name?{import_navigation:{target:symbol,locations:[{
              path:'ui/'+name+'.ets',struct_name:name,name:'writeValue',hop:1,start_line:4,end_line:6,
              call_line:5,call_byte_column:12,import_line:1,import_end_line:1,binding:'static_method',
              imported:'Ledger',local:'Book',method:'save',target_path:origin,
              ...(page===1?{component_site:{name:last.name,start_line:last.start_line,end_line:last.end_line,
                call_line:last.call_line,call_byte_column:last.call_byte_column}}:{}),
            }]}}:{method_navigation:{target:symbol,locations:[{
              ...sites[0],path:'ui/Hall.ets',struct_name:'Hall',
            }]}})});
        }
        return envelope({function:symbol,locations:[],scan:{limited:true,method_bridge_limited:true,
          ...(mode==='unresolved'?{unresolved_component_calls:2}:{})},
          method_page:{number:more?2:1,direct_only:false,scan_incomplete:false,next_cursor:more?undefined:token},
          ...(!more?{import_navigation:{target:symbol,locations:[{
            path,struct_name:'Lobby',name:'writeValue',hop:1,start_line:4,end_line:6,call_line:5,
            import_line:1,import_end_line:1,binding:'static_method',imported:'Ledger',local:'Book',
            method:'save',target_path:origin,
          }]}}:{}),
          method_navigation:{target:symbol,locations:more?sites.slice(5):sites.slice(0,5)}});
      }});
    const {diagnosis,scripted}=await setup([answer],undefined,undefined,undefined,undefined,'builtin');
    const events:DiagnosisStreamEvent[]=[];
    for await(const event of diagnosis.stream({conversation:{...scope,id:'method-'+mode,messages:[],evidence_state:{}},
      content:mode==='direct'?'逐端核对鸿蒙和 Android 接口 `/locker/write` 的所有直接调用方。':item.prompts[0],
      sourceHolder,toolsets:{repository:{read_project_file:read,search_project_text:search,
        get_code_outline:outline,trace_code_path:trace}},
    })) events.push(event);
    const final=events.at(-1);
    assert.ok(final?.type==='completed');
    assert.deepEqual(calls,mode==='direct'?[undefined]:dense?[undefined,token,'e'.repeat(32),'d'.repeat(32)]:
      spread?[undefined,token,'e'.repeat(32)]:[undefined,token]);
    assert.deepEqual(expansion,mode==='direct'?[undefined]:calls.map(()=>true));
    const ends=events.filter(e=>e.type==='tool-end');
    assert.equal(final.tool_usage.budget_attempted,ends.length);
    assert.deepEqual(events.filter(e=>e.type==='tool-start').map(e=>e.event.id),ends.map(e=>e.event.id));
    const prompt=JSON.stringify(scripted.prompts[0]);
    assert.ok(!prompt.includes(token) && prompt.includes('Book.save(v)'));
    assert.equal(prompt.includes('第二跳组件调用方未完整核实'),mode!=='ok' && !dense && !spread);
    assert.equal(prompt.includes('已请求组件第二跳续页'),mode!=='direct');
    assert.equal(prompt.includes('组件内仍有未解析的调用'),mode==='unresolved');
    assert.equal(prompt.includes("this.writeValue('qR6')"),dense||spread||mode==='ok'||mode==='unresolved');
    const entries=[...ObservationRegistry.restore(final.evidence_state).entries.values()];
    assert.ok(!entries.some(e=>e.source==='mcp:trace_code_path'));
    if (spread) {
      assert.equal(batches,13);
      assert.ok(!prompt.includes('untouched-middle'));
      const reads=entries.filter(e=>e.source==='mcp:read_project_file' && e.location?.startsWith('ui/Entry'));
      assert.equal(reads.length,rewrite?31:27);
      assert.equal(prompt.includes('部分调用前的语句未能完整定位'),rewrite);
      if (rewrite) {
        assert.ok(!prompt.includes("v += 'omitted'"));
        for (const suffix of ['one','two','three'])assert.ok(prompt.includes("v += '"+suffix+"'"));
      }
      assert.ok(reads.every(e=>prompt.includes(e.id)));
      assert.ok(reads.some(e=>e.location==='ui/Entry12.ets:178'));
    } else assert.ok(entries.some(e=>e.source==='mcp:read_project_file' && e.location===path+':1' && prompt.includes(e.id)));
  }
});

test('证据纪律观测：源码读取页校验触发后可重答恢复并记录计数', async () => {
  const file = { path: 'PriceFormatter.ts', start_line: 1, end_line: 1, content: '1: return true;' };
  const identity = { repository_id: 'repo-obs', resolved_commit: 'c'.repeat(40) };
  const probe = new ObservationRegistry({ sourceContext: identity });
  const captured = probe.capture('read_project_file', { relative_path: 'PriceFormatter.ts' }, file) as {
    evidence_refs: Array<{ id: string }>;
  };
  const readId = captured.evidence_refs[0]!.id;
  const bad = anchored('info_lookup', 'formatPrice 的实现在 PriceFormatter 中。');
  const good = anchored('info_lookup', `formatPrice 的实现在 PriceFormatter 中，见 ${readId}。`);
  const { diagnosis, scripted } = await setup([
    { tool: 'read_project_file', args: { relative_path: 'PriceFormatter.ts' } },
    { text: bad },
    { text: good },
  ]);
  const read = createTool({
    id: 'read_project_file',
    description: 'read',
    inputSchema: z.object({ relative_path: z.string() }),
    execute: async () => file,
  });
  const events = await run(diagnosis, '请说明 formatPrice 的实现逻辑。', {
    conversation: {
      workspace_path: '/fixture',
      repository_id: identity.repository_id,
      resolved_commit: identity.resolved_commit,
    },
    toolsets: { repository: { read_project_file: read } },
  });
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  if (final?.type !== 'completed') return;
  assert.equal(final.text, good);
  assert.equal(final.verdict, 'info_lookup');
  assert.equal(final.tool_usage.validation_retries, 1);
  assert.equal(final.tool_usage.source_read_validation_triggers, 1);
  assert.equal(final.tool_usage.source_read_validation_retries, 1);
  assert.equal(final.tool_usage.source_read_validation_recovered, 1);
  assert.equal(final.tool_usage.source_read_validation_fallbacks, 0);
  assert.match(JSON.stringify(scripted.prompts.at(-1)), /读取页|read_project_file/);
});

test('证据纪律观测：重答后仍缺读取页会耗尽重试并记录兜底', async () => {
  const file = { path: 'PriceFormatter.ts', start_line: 1, end_line: 1, content: '1: return true;' };
  const identity = { repository_id: 'repo-obs', resolved_commit: 'c'.repeat(40) };
  const bad = anchored('info_lookup', 'formatPrice 的实现在 PriceFormatter 中。');
  const { diagnosis } = await setup([
    { tool: 'read_project_file', args: { relative_path: 'PriceFormatter.ts' } },
    { text: bad },
    { text: bad },
    { text: bad },
  ]);
  const read = createTool({
    id: 'read_project_file',
    description: 'read',
    inputSchema: z.object({ relative_path: z.string() }),
    execute: async () => file,
  });
  const events = await run(diagnosis, '请说明 formatPrice 的实现逻辑。', {
    conversation: {
      workspace_path: '/fixture',
      repository_id: identity.repository_id,
      resolved_commit: identity.resolved_commit,
    },
    toolsets: { repository: { read_project_file: read } },
  });
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  if (final?.type !== 'completed') return;
  assert.equal(final.verdict, null);
  assert.match(final.text, /未通过证据校验/);
  assert.equal(final.tool_usage.validation_retries, 2);
  assert.equal(final.tool_usage.source_read_validation_triggers, 3);
  assert.equal(final.tool_usage.source_read_validation_retries, 2);
  assert.equal(final.tool_usage.source_read_validation_recovered, 0);
  assert.equal(final.tool_usage.source_read_validation_fallbacks, 1);
});

test('证据纪律观测：非源码读取页校验失败不增加源码校验计数', async () => {
  const { diagnosis } = await setup([
    { text: '判定：信息查询\n见 ev-0000000000000000。' },
    { text: anchored('info_lookup', '学员信息如下。') },
  ]);
  const events = await run(diagnosis, '查一下学员信息');
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  if (final?.type !== 'completed') return;
  assert.equal(final.tool_usage.validation_retries, 1);
  assert.equal(final.tool_usage.source_read_validation_triggers, 0);
  assert.equal(final.tool_usage.source_read_validation_retries, 0);
  assert.equal(final.tool_usage.source_read_validation_recovered, 0);
  assert.equal(final.tool_usage.source_read_validation_fallbacks, 0);
});

test('服务端契约观测：无远端证据被拒后可调用协查恢复并记录计数', async () => {
  const question = '后端接口需要哪些参数？';
  const consultResult = {
    status: 'completed',
    conclusion: '服务端接口需要 userId 和 token，token 必须非空。',
    consultation_id: 'consult-metric-1',
    truncated: false,
  };
  const probe = new ObservationRegistry();
  const captured = probe.capture('consult_compass', { question }, consultResult) as {
    evidence_refs: Array<{ id: string }>;
  };
  const consultId = captured.evidence_refs[0]!.id;
  const { diagnosis, scripted } = await setup([
    { text: anchored('info_lookup', '后端需要 userId 和 token 两个参数。') },
    { tool: 'consult_compass', args: { question } },
    { text: anchored('info_lookup', `后端需要 userId 和 token 两个参数，见 ${consultId}。`) },
  ]);
  const consult = createTool({
    id: 'consult_compass',
    description: 'delegate',
    inputSchema: z.object({ question: z.string() }),
    execute: async () => consultResult,
  });
  const events = await run(diagnosis, question, { toolsets: { round: { consult_compass: consult } } });
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  if (final?.type !== 'completed') return;
  assert.equal(final.verdict, 'info_lookup');
  assert.equal(final.tool_usage.validation_retries, 1);
  assert.equal(final.tool_usage.server_consult_required, 1);
  assert.equal(final.tool_usage.server_consult_called, 1);
  assert.equal(final.tool_usage.server_claim_without_remote_evidence, 1);
  assert.equal(final.tool_usage.server_consult_recovered, 1);
  assert.equal(final.tool_usage.server_consult_fallbacks, 0);
  assert.equal(final.tool_usage.server_claim_downgraded, 0);
  assert.match(JSON.stringify(scripted.prompts[1]), /服务端契约尚未核实/);
  assert.match(JSON.stringify(scripted.prompts[0]), /当前问题范围提示（可修正）：服务端契约/);
});

test('服务端契约观测：连续输出确定服务端主张会耗尽重试并记录兜底', async () => {
  const question = '服务端如何校验这个请求的字段？';
  const bad = anchored('info_lookup', '服务端要求 token 必须非空，缺失时拒绝请求。');
  const { diagnosis } = await setup([{ text: bad }, { text: bad }, { text: bad }]);
  const events = await run(diagnosis, question);
  const final = events.at(-1);
  assert.ok(final?.type === 'completed');
  if (final?.type !== 'completed') return;
  assert.equal(final.verdict, null);
  assert.match(final.text, /未通过证据校验/);
  assert.equal(final.tool_usage.validation_retries, 2);
  assert.equal(final.tool_usage.server_consult_required, 1);
  assert.equal(final.tool_usage.server_consult_called, 0);
  assert.equal(final.tool_usage.server_claim_without_remote_evidence, 3);
  assert.equal(final.tool_usage.server_consult_recovered, 0);
  assert.equal(final.tool_usage.server_consult_fallbacks, 1);
});

test('服务端契约观测：客户端参数查询不要求服务端协查，直接调用协查无需恢复', async () => {
  const question = '客户端实际传给后端的参数名和参数值是什么？';
  const client = await setup([{ text: anchored('info_lookup', '客户端传给后端的参数名为 user_id 和 token。') }]);
  const clientFinal = (await run(client.diagnosis, question)).at(-1);
  assert.ok(clientFinal?.type === 'completed');
  if (clientFinal?.type === 'completed') {
    assert.equal(clientFinal.tool_usage.server_consult_required, 0);
    assert.equal(clientFinal.tool_usage.server_consult_called, 0);
    assert.equal(clientFinal.tool_usage.server_claim_without_remote_evidence, 0);
    assert.equal(clientFinal.tool_usage.server_consult_recovered, 0);
    assert.equal(clientFinal.tool_usage.server_consult_fallbacks, 0);
  }

  const serverQuestion = '后端接口需要哪些参数？';
  const result = { status: 'completed', conclusion: '需要 userId 和 token。', consultation_id: 'c2', truncated: false };
  const probe = new ObservationRegistry();
  const id = (probe.capture('consult_compass', { question: serverQuestion }, result) as {
    evidence_refs: Array<{ id: string }>;
  }).evidence_refs[0]!.id;
  const direct = await setup([
    { tool: 'consult_compass', args: { question: serverQuestion } },
    { text: anchored('info_lookup', `后端需要 userId 和 token，见 ${id}。`) },
  ]);
  const consult = createTool({
    id: 'consult_compass', description: 'delegate',
    inputSchema: z.object({ question: z.string() }),
    execute: async () => result,
  });
  const directFinal = (await run(direct.diagnosis, serverQuestion, { toolsets: { round: { consult_compass: consult } } })).at(-1);
  assert.ok(directFinal?.type === 'completed');
  if (directFinal?.type === 'completed') {
    assert.equal(directFinal.tool_usage.server_consult_required, 1);
    assert.equal(directFinal.tool_usage.server_consult_called, 1);
    assert.equal(directFinal.tool_usage.server_claim_without_remote_evidence, 0);
    assert.equal(directFinal.tool_usage.server_consult_recovered, 0);
    assert.equal(directFinal.tool_usage.server_consult_fallbacks, 0);
  }
});

test('服务端契约观测：被拒后仅改写为证据不足且未调用协查不计为恢复', async () => {
  const question = '后端接口需要哪些参数？';
  const { diagnosis } = await setup([
    { text: anchored('info_lookup', '后端需要 userId 和 token 两个参数。') },
    { text: anchored('insufficient_evidence', '缺少具体接口信息，服务端契约尚未核实，需要服务端协查确认。') },
  ]);
  const final = (await run(diagnosis, question)).at(-1);
  assert.ok(final?.type === 'completed');
  if (final?.type !== 'completed') return;
  assert.equal(final.verdict, 'insufficient_evidence');
  assert.equal(final.tool_usage.validation_retries, 1);
  assert.equal(final.tool_usage.server_consult_required, 1);
  assert.equal(final.tool_usage.server_consult_called, 0);
  assert.equal(final.tool_usage.server_claim_without_remote_evidence, 1);
  assert.equal(final.tool_usage.server_consult_recovered, 0);
  assert.equal(final.tool_usage.server_consult_fallbacks, 0);
  assert.equal(final.tool_usage.server_claim_downgraded, 1);
});
