import { FollowupCapacity } from '../src/orchestration/compass-budget.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createClient } from '@libsql/client';
import { MastraLanguageModelV2Mock } from '@mastra/core/test-utils/llm-mock';
import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import type { ConversationRecord } from '../src/domain/schemas.js';
import { createConversationRoutes } from '../src/http/conversations.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { InMemoryRunAdmission } from '../src/orchestration/admission.js';
import type { AgentSlotRegistry, CapabilityResult } from '../src/orchestration/agent-slot-registry.js';
import { ProductStore } from '../src/product/store.js';

function binding(version: string): Partial<ConversationRecord> {
  const shell = { repository_id: 'r', repository_name: 'r', requested_ref: version, resolved_commit: version };
  return {
    ...shell, platform: 'android', version, workspace_path: '/mock/' + version,
    source_repositories: [{ ...shell, role: 'shell', mount_path: '' }],
  };
}

type Round = {
  content: string;
  conversation: ConversationRecord;
  toolsets: { round: { request_compass_followup: { execute: (args: unknown, ctx: unknown) => Promise<unknown> } } };
};

test('Web 首轮终态释放名额、保留改名，迟到回执仅分析原快照且不覆盖追问', { timeout: 10_000 }, async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'followup-lifecycle-'));
  const store = new ProductStore(createClient({ url: ':memory:' }));
  const followupCapacity = new FollowupCapacity(1);
  const admission = new InMemoryRunAdmission(1);
  let resolveRemote!: (result: CapabilityResult) => void;
  const remote = new Promise<CapabilityResult>((resolve) => { resolveRemote = resolve; });
  const slotRegistry = { resolve: async () => ({}), invoke: () => remote } as unknown as AgentSlotRegistry;
  const opened: string[] = [];
  const capabilities = {
    async createRepositorySession(_: string, path: string) {
      opened.push(path);
      return { client: { disconnect: async () => {} }, toolsets: {} };
    },
  } as unknown as CapabilityMcp;
  const agent = {
    async *stream({ content, conversation, toolsets }: Round) {
      if (content === 'A' || content === 'fast') {
        await toolsets.round.request_compass_followup.execute({ question: content, key_evidence: ['fixture'] }, {});
      }
      if (content === 'A') {
        const patched = await app.request('/conversations/' + conversation.id, {
          method: 'PATCH', body: JSON.stringify({ title: 'renamed' }),
        });
        assert.equal(patched.status, 200);
      } else if (content === 'B') {
        Object.assign(conversation, binding('B'));
      }
      yield {
        type: 'completed', text: '判定：信息查询\n' + content, verdict: 'info_lookup',
        messages_state: [], evidence_state: {}, input_tokens: 1, output_tokens: 1, tool_usage: {},
      };
    },
  } as unknown as DiagnosisAgent;
  let modelCalls = 0;
  const app = createConversationRoutes(store, agent, capabilities, {
    enabled: true, languageModel: async () => {
      if (++modelCalls === 1) throw new Error('fixture: no external model');
      return new MastraLanguageModelV2Mock({
        doStream: async () => ({ stream:new ReadableStream({start(controller) {
          controller.enqueue({type:'stream-start',warnings:[]});
          controller.enqueue({type:'text-start',id:'text'});
          controller.enqueue({type:'text-delta',id:'text',delta:'无需客户端分析。'});
          controller.enqueue({type:'text-end',id:'text'});
          controller.enqueue({type:'finish',finishReason:'stop',usage:{inputTokens:51,outputTokens:6,totalTokens:57}});
          controller.close();
        }}) }),
      });
    },
  } as unknown as ModelConfiguration, {
    admission, followupCapacity, slotRegistry, compassAvailable: true,
    knowledgeQueryLog: join(directory, 'query.jsonl'), caseArchiveDir: join(directory, 'cases'),
  });
  const send = (id: string, content: string) => app.request('/conversations/' + id + '/messages', {
    method: 'POST', body: JSON.stringify({ content }),
  });
  const conversation = await store.createConversation({ ...binding('A'), title: 'original' });
  const response = await send(conversation.id, 'A');
  const reader = response.body!.getReader();
  t.after(async () => {
    await reader.cancel();
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const decoder = new TextDecoder();
  let received = '';
  while (!received.includes('event: FOLLOWUP_PENDING')) {
    const chunk = await reader.read();
    assert.equal(chunk.done, false, received);
    received += decoder.decode(chunk.value);
  }
  assert.ok(received.includes('event: RUN_FINISHED'));
  assert.equal(admission.activeRunCount, 0);
  assert.equal(followupCapacity.inUse, 1);
  assert.equal((await store.getConversation(conversation.id)).title, 'renamed');
  const unrelated = await send((await store.createConversation()).id, 'unrelated');
  assert.equal(unrelated.status, 200);
  assert.match(await unrelated.text(), /event: RUN_FINISHED/);
  const followup = await send(conversation.id, 'B');
  assert.equal(followup.status, 200);
  assert.match(await followup.text(), /event: RUN_FINISHED/);
  assert.equal((await store.getConversation(conversation.id)).workspace_path, '/mock/B');
  opened.length = 0;
  resolveRemote({
    data: { state: 'TASK_STATE_COMPLETED', text: 'A 回执', taskId: 't', contextId: 'c' },
    truncated: false, limitations: [],
  });
  assert.equal((await reader.read()).done, true, '旧 SSE 不下发迟到快照');
  assert.equal(followupCapacity.inUse, 0);
  assert.deepEqual(opened, ['/mock/A']);
  const saved = await store.getConversation(conversation.id);
  assert.equal(saved.workspace_path, '/mock/B');
  assert.equal(saved.consultations[0]?.status, 'completed');
  assert.match(saved.messages.at(-1)?.content ?? '', /A 回执/);
  const aUser = saved.messages.find((item) => item.role === 'user' && item.content === 'A')!;
  const aAssistant = saved.messages.find((item) => item.role === 'assistant'
    && item.investigation?.question_id === aUser.id)!;
  assert.deepEqual(aAssistant.response_context, {
    intent: 'unknown', stage: 'preliminary', question_message_id: aUser.id,
  });
  const supplement = saved.messages.at(-1)!;
  assert.deepEqual(supplement.response_context, {
    intent: 'unknown', stage: 'supplement',
    question_message_id: aUser.id, parent_message_id: aAssistant.id,
  });
  const receipt = supplement.followup_evidence!;
  assert.equal(receipt.question_id, saved.messages[0]!.id);
  assert.equal(receipt.scope.version, 'A');
  assert.equal(receipt.consultation_id, saved.consultations[0]!.id);
  assert.equal(receipt.entries[0]!.kind, 'external');
  assert.deepEqual(receipt.gaps,['客户端补充分析执行失败，请核实客户端实现。']);
  assert.ok(saved.messages.at(-1)!.content.includes(receipt.entries[0]!.id));
  assert.deepEqual(saved.evidence_state, {}, '迟到回执不能修改当前轮注册表');
  assert.equal(saved.title, 'renamed');

  // 复用已完成的远端 Promise，验证快速回执也必须排在主轮终态之后。
  const next = await store.createConversation({ ...binding('A'), title:'skip' });
  const fast = await send(next.id, 'fast');
  const events = [...(await fast.text()).matchAll(/event: (\w+)/g)].map((match) => match[1]);
  assert.deepEqual(events, ['RUN_STARTED', 'STATE_SNAPSHOT', 'RUN_FINISHED', 'FOLLOWUP_PENDING', 'STATE_SNAPSHOT']);
  const skipped = (await store.getConversation(next.id)).messages.at(-1)!;
  assert.equal(skipped.tool_usage?.followup_model_rounds,1);
  assert.equal(skipped.tool_usage?.followup_analysis,undefined);
  assert.equal(skipped.input_tokens,51);
  assert.equal(skipped.output_tokens,6);
  assert.deepEqual(skipped.followup_evidence?.gaps,[]);
});
