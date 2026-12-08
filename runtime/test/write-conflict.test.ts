import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';

import type { CapabilityMcp } from '../src/capabilities/mcp.js';
import type { DiagnosisAgent } from '../src/diagnosis/agent.js';
import { runDiagnosisRound, applyRoundDelta, pickBindingSnapshot } from '../src/diagnosis/run-round.js';
import { ChatMessageSchema, type ChatMessage, type ConversationRecord } from '../src/domain/schemas.js';
import type { ModelConfiguration } from '../src/model/configuration.js';
import { ProductStore } from '../src/product/store.js';
import { saveWithRetry } from '../src/product/write-retry.js';

/**
 * 写者交错回归（写路径一致性 Task 3）：轮次写者与 settle 写者对同一会话并发落笔，
 * 旧式整记录覆写会让后到者丢掉先到者的增量；CAS 读-施加合并后两条增量都必须存活。
 */

const fakeCapabilities = {
  async createKnowledgeSession() { return null; },
  async createLogSession() { return null; },
  async createCodeIndexSession() { return null; },
} as unknown as CapabilityMcp;

function completedEvent() {
  return {
    type: 'completed' as const,
    text: '判定：信息查询\n测试结论',
    report: null,
    evidence_state: {},
    messages_state: [],
    input_tokens: null,
    output_tokens: null,
    context_tokens: null,
    context_cache_read_tokens: null,
    tool_usage: {},
  };
}

function makeSettleReceipt(id: string): ChatMessage {
  return ChatMessageSchema.parse({
    id,
    role: 'assistant',
    content: '服务端协查回执',
    status: 'completed',
  });
}

async function waitUntil(check: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('waitUntil 超时');
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function withStore(
  run: (store: ProductStore, directory: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'write-conflict-'));
  const store = new ProductStore(createClient({ url: `file:${join(directory, 'runtime.db')}` }));
  try {
    await run(store, directory);
  } finally {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  }
}

function makeOptions(directory: string) {
  return {
    knowledgeQueryLog: join(directory, 'knowledge-queries.jsonl'),
    caseArchiveDir: join(directory, 'knowledge-cases'),
  };
}

test('轮次终态落库不覆写 settle 追加的回执消息', async () => {
  await withStore(async (store, directory) => {
    const conversation = await store.createConversation();
    let gateOpen!: () => void;
    const gate = new Promise<void>((resolve) => { gateOpen = resolve; });
    const diagnosisAgent = {
      async *stream() {
        yield { type: 'text', delta: '中途文本' };
        await gate;
        yield completedEvent();
      },
    } as unknown as DiagnosisAgent;
    const run = runDiagnosisRound({
      store,
      diagnosisAgent,
      capabilities: fakeCapabilities,
      modelConfiguration: { enabled: true } as ModelConfiguration,
      conversation,
      content: '测试问题',
      options: makeOptions(directory),
    });

    // 等轮次检查点（user+assistant）落库后，settle 写者整记录追加回执。
    await waitUntil(async () => (await store.getConversation(conversation.id)).messages.length >= 2);
    const latest = await store.getConversation(conversation.id);
    latest.messages.push(makeSettleReceipt('msg-settle-receipt'));
    await store.saveConversation(latest);
    gateOpen();

    const result = await run;
    const final = await store.getConversation(conversation.id);
    assert.ok(
      final.messages.some((message) => message.id === 'msg-settle-receipt'),
      'settle 追加的回执消息必须存活到轮次终态之后',
    );
    assert.ok(
      final.messages.some((message) => message.id === result.assistantMessage.id && message.status === 'completed'),
      '轮次自己的 assistant 终态必须存活',
    );
  });
});

test('轮次终态落库不覆盖 settle 已终态的 consultation', async () => {
  await withStore(async (store, directory) => {
    const now = new Date().toISOString();
    const conversation = await store.createConversation({
      consultations: [{
        id: 'consult-1',
        conversation_id: 'placeholder',
        message_id: 'msg-origin',
        run_id: 'run-origin',
        status: 'sent',
        reason: '测试协查',
        outbound_text: '协查正文',
        outbound_digest: 'digest-1',
        redaction_version: 'v1',
        attachment_items: [],
        expires_at: now,
        task_id: null,
        context_id: null,
        restart_notified_at: null,
        created_at: now,
        updated_at: now,
      }],
    } as Partial<ConversationRecord>);
    let gateOpen!: () => void;
    const gate = new Promise<void>((resolve) => { gateOpen = resolve; });
    const diagnosisAgent = {
      async *stream() {
        yield { type: 'text', delta: '中途文本' };
        await gate;
        yield completedEvent();
      },
    } as unknown as DiagnosisAgent;
    const run = runDiagnosisRound({
      store,
      diagnosisAgent,
      capabilities: fakeCapabilities,
      modelConfiguration: { enabled: true } as ModelConfiguration,
      conversation,
      content: '测试问题',
      options: makeOptions(directory),
    });

    await waitUntil(async () => (await store.getConversation(conversation.id)).messages.length >= 2);
    // settle 写者：consultation sent → completed 落库。
    const latest = await store.getConversation(conversation.id);
    const target = latest.consultations.find((item) => item.id === 'consult-1');
    assert.ok(target, '前置 consultation 必须存在');
    target.status = 'completed';
    target.updated_at = new Date().toISOString();
    await store.saveConversation(latest);
    gateOpen();

    await run;
    const final = await store.getConversation(conversation.id);
    assert.equal(
      final.consultations.find((item) => item.id === 'consult-1')?.status,
      'completed',
      '已终态 consultation 不得被轮次检查点退回 sent',
    );
  });
});

/**
 * 终审 Critical 2 回归：同步协查工具在轮次内把 finding 写进轮次工作副本（current），
 * 轮次写通道若只取最新记录（latest）的 external_findings，该外部结论被静默丢弃。
 * 经真实 saveWithRetry + CAS 写通道钉住按 consultation_id 合并语义。
 */
test('轮次内同步协查写入的 external_finding 不被轮次写通道丢弃', async () => {
  await withStore(async (store) => {
    const stored = await store.createConversation();
    // current：轮次工作副本，同步 consult 工具已 upsert finding（latest 快照中没有）。
    const current = await store.getConversation(stored.id);
    current.external_findings.push({
      consultation_id: 'consult-sync-1',
      task_id: 'task-1',
      context_id: null,
      agent_id: 'compass',
      agent_version: null,
      state: 'TASK_STATE_COMPLETED',
      text: '外部结论',
      truncated: false,
      scope: ['current_question', 'correlation'],
      limitations: [],
      request_digest: 'digest-1',
      received_at: new Date().toISOString(),
    });
    await saveWithRetry(store, stored.id, (latest) =>
      applyRoundDelta(latest, current, [], pickBindingSnapshot(current)));
    const final = await store.getConversation(stored.id);
    assert.ok(
      final.external_findings.some((finding) => finding.consultation_id === 'consult-sync-1'),
      '轮次内写入的 finding 必须随 CAS 写通道存活',
    );
  });
});

// ===== compare_sources 按平台 key 合并（设计 2026-12-08-multi-platform-source-slots ②） =====

import { ConversationRecordSchema } from '../src/domain/schemas.js';

function compareBinding(platform: 'harmony' | 'android' | 'ios', commit: string) {
  return {
    platform,
    product_line: 'xueersi',
    form_factor: null,
    version: '7.106.0',
    build: null,
    workspace_path: `/snapshots/${platform}`,
    repository_id: `repo-${platform}`,
    repository_name: `xesapp-${platform}`,
    requested_ref: `ref-${platform}`,
    resolved_commit: commit,
    source_repositories: [],
    source_completeness: null,
    source_limitations: [],
    bound_at: '2026-12-08T00:00:00.000Z',
  };
}

function conversationWith(compareSources: Record<string, unknown> | null) {
  return ConversationRecordSchema.parse({ id: 'conv-merge', compare_sources: compareSources });
}

test('compare_sources 按 key 合并：轮次绑 android 不抹掉 settle 刚补的 ios', () => {
  const current = conversationWith({ android: compareBinding('android', 'a1') });
  const snapshot = pickBindingSnapshot(conversationWith(null));
  const latest = conversationWith({ ios: compareBinding('ios', 'i1') });
  const merged = applyRoundDelta(latest, current, [], snapshot);
  assert.equal(merged.compare_sources?.android?.resolved_commit, 'a1');
  assert.equal(merged.compare_sources?.ios?.resolved_commit, 'i1');
});

test('compare_sources 同 key 轮次优先：轮次重绑 ios 覆盖 latest 旧值', () => {
  const current = conversationWith({ ios: compareBinding('ios', 'new') });
  const snapshot = pickBindingSnapshot(conversationWith({ ios: compareBinding('ios', 'old') }));
  const latest = conversationWith({ ios: compareBinding('ios', 'old'), android: compareBinding('android', 'a1') });
  const merged = applyRoundDelta(latest, current, [], snapshot);
  assert.equal(merged.compare_sources?.ios?.resolved_commit, 'new');
  assert.equal(merged.compare_sources?.android?.resolved_commit, 'a1');
});

test('compare_sources 轮次显式删除的 key 不复活（D5 清理新主端残留条目）', () => {
  const current = conversationWith({ harmony: compareBinding('harmony', 'h1') });
  const snapshot = pickBindingSnapshot(conversationWith({
    harmony: compareBinding('harmony', 'h0'),
    android: compareBinding('android', 'a0'),
  }));
  const latest = conversationWith({
    harmony: compareBinding('harmony', 'h0'),
    android: compareBinding('android', 'a0'),
  });
  const merged = applyRoundDelta(latest, current, [], snapshot);
  assert.equal(merged.compare_sources?.harmony?.resolved_commit, 'h1');
  assert.equal(merged.compare_sources?.android, undefined);
});

test('compare_sources 轮次未变更时保留 latest 原值（settle 增量不被抹）', () => {
  const base = conversationWith({ ios: compareBinding('ios', 'i1') });
  const current = conversationWith({ ios: compareBinding('ios', 'i1') });
  const snapshot = pickBindingSnapshot(base);
  const latest = conversationWith({ ios: compareBinding('ios', 'i1'), android: compareBinding('android', 'a2') });
  const merged = applyRoundDelta(latest, current, [], snapshot);
  assert.equal(merged.compare_sources?.android?.resolved_commit, 'a2');
});
