import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { extractBadcases } from '../src/eval-lab/badcases.js';
import { createEvalLabModule } from '../src/eval-lab/index.js';
import type { RuntimeConfig } from '../src/config.js';

/** badcase 导入（2026-12-04）：归档「失败/模糊」的会话 → 评测题草稿。 */

test('extractBadcases：failed/vague 会话提取（同会话取最新反馈），correct/无反馈/坏数据跳过', () => {
  const conversations: unknown[] = [
    {
      id: 'c1', title: '招行支付', updated_at: '2026-12-01T00:00:00Z',
      messages: [
        { role: 'user', content: '安卓招行支付拉不起来' },
        { role: 'assistant', content: '答A', analysis_feedback: { verdict: 'failed', at: '2026-12-01T01:00:00Z', by_name: '宋老师' } },
      ],
    },
    {
      id: 'c2', title: '多轮', updated_at: '2026-12-02T00:00:00Z',
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: 'A1', analysis_feedback: { verdict: 'vague', at: '2026-12-02T02:00:00Z' } },
        { role: 'assistant', content: 'A2', analysis_feedback: { verdict: 'failed', at: '2026-12-02T03:00:00Z' } },
      ],
    },
    {
      id: 'c3', title: '正确',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'correct', at: '2026-12-03T04:00:00Z' } },
      ],
    },
    { id: 'c4', title: '无反馈', messages: [{ role: 'user', content: 'q' }] },
    { id: 'c5' }, // 旧数据无 messages 字段
    'garbage',
  ];
  const items = extractBadcases(conversations);
  assert.equal(items.length, 2);
  // feedback_at 倒序：c2 最新在前；同会话多条反馈取最新（failed 覆盖 vague）
  assert.equal(items[0]!.conversation_id, 'c2');
  assert.equal(items[0]!.verdict, 'failed');
  assert.equal(items[0]!.question, '第一问');
  assert.equal(items[1]!.conversation_id, 'c1');
  assert.equal(items[1]!.verdict, 'failed');
  assert.equal(items[1]!.feedback_by, '宋老师');
});

test('extractBadcases：知音楼拼装文本优先取【当前提问】之后的真实提问', () => {
  const wrapped = '【群聊近期上下文】\n谭启超: 在吗\n助手: 在的\n【当前提问】\n帮我查下当前群id';
  const items = extractBadcases([
    {
      id: 'c1', title: 'IM群', updated_at: '2026-11-27T00:00:00Z',
      messages: [
        { role: 'user', content: wrapped },
        { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'vague', at: '2026-11-27T07:13:25Z' } },
      ],
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.question, '帮我查下当前群id');
});

test('GET /badcases：未接入会话数据源 → 503；接入后返回 badcase 列表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-badcases-'));
  try {
    const noSource = createEvalLabModule({ config: { projectRoot: '/nonexistent' } as RuntimeConfig, datasetsDir: dir });
    const unavailable = await noSource.routes.request('/badcases');
    assert.equal(unavailable.status, 503);

    const withSource = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      datasetsDir: dir,
      listConversationData: async () => [
        {
          id: 'c1', title: '招行支付', updated_at: '2026-12-01T00:00:00Z',
          messages: [
            { role: 'user', content: '安卓招行支付拉不起来' },
            { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'failed', at: '2026-12-01T01:00:00Z' } },
          ],
        },
      ],
    });
    const ok = await withSource.routes.request('/badcases');
    assert.equal(ok.status, 200);
    const body = await ok.json() as { badcases: Array<{ conversation_id: string; question: string }> };
    assert.equal(body.badcases.length, 1);
    assert.equal(body.badcases[0]!.conversation_id, 'c1');
    assert.equal(body.badcases[0]!.question, '安卓招行支付拉不起来');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
