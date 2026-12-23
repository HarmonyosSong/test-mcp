import assert from 'node:assert/strict';
import test from 'node:test';

import { findArchivableMessage, isFaultFinalAnswer } from '../src/channels/yach/archive.js';
import { answerStrengthIssue, fabricatedComparisonPageIssue } from '../src/diagnosis/final-answer-validator.js';
import { synthesizeYachFollowupReply } from '../src/diagnosis/followup-analysis.js';
import { classifyResponseIntent } from '../src/diagnosis/response-context.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';
import { CONV_2CE81E6CC2_REGRESSION as F } from './fixtures/conv-2ce81e6cc2.js';

const timestamp = '2026-12-22T10:36:50.000Z';

const conversation = ConversationRecordSchema.parse({
  id: F.conversationId,
  title: '离线回归样本（只读摘录）',
  channel: 'yach_im',
  messages: [
    { id: F.questionMessageId, role: 'user', content: F.question, created_at: timestamp },
    {
      id: F.preliminaryMessageId,
      role: 'assistant',
      content: F.historicalPreliminaryText,
      response_context: {
        intent: 'incident',
        stage: 'preliminary',
        question_message_id: F.questionMessageId,
      },
      created_at: timestamp,
    },
    {
      id: F.supplementMessageId,
      role: 'assistant',
      content: F.historicalSupplementText,
      response_context: {
        intent: 'incident',
        stage: 'answer',
        question_message_id: F.questionMessageId,
        parent_message_id: F.preliminaryMessageId,
      },
      created_at: timestamp,
    },
  ],
  created_at: timestamp,
  updated_at: timestamp,
});

const availableEvidence = [
  ...F.sourceEvidenceIds.map((id) => ({
    id,
    kind: 'source' as const,
    source: 'mcp:read_project_file',
  })),
  {
    id: F.receiptEvidenceId,
    kind: 'external' as const,
    source: 'compass:compass_followup',
    receipt: true,
  },
];

function synthesisInput(runRound: (prompt: string) => Promise<{
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
} | null>) {
  return {
    modelConfiguration: null as never,
    conversation,
    outcome: {
      state: 'completed' as const,
      text: '历史样本回执：聚合接口 DTO 中 kuabaoStatus 为 Integer，上游为字符串 "4"。',
      taskId: 'historical-task',
      contextId: 'historical-context',
      truncated: false,
      limitations: [],
      durationMs: 93_000,
    },
    question: F.question,
    originalQuestion: F.question,
    intent: 'incident' as const,
    availableEvidence,
    receiptEvidenceIds: [F.receiptEvidenceId],
    preliminaryMessageId: F.preliminaryMessageId,
    runRound,
  };
}

test('历史样本原问题应识别为真实异常并可归档到最终答复', () => {
  assert.equal(classifyResponseIntent(F.question), 'incident');
  assert.equal(isFaultFinalAnswer(F.historicalSupplementText, 'incident'), true);
  assert.equal(findArchivableMessage(conversation.messages)?.id, F.supplementMessageId);
});

test('历史样本服务端主张未引用本次完成态回执时被拒绝', async () => {
  const receiptMissingText = '判定：信息查询\n服务端成功记录接口返回的 kuabaoStatus 为数字 4（ev-e5b2fca2e2a7ba71）。';
  const result = await synthesizeYachFollowupReply(synthesisInput(async () => ({
    text: receiptMissingText,
    inputTokens: 1,
    outputTokens: 1,
  })));
  assert.equal(result, null, '服务端确定主张不能只引用客户端读取页');
});

test('历史样本把未确认解析链写成已定位根因时被拒绝（保留历史失败）', async () => {
  const withReceipt = F.historicalSupplementText.replace(
    '（ev-e5b2fca2e2a7ba71）',
    `（ev-e5b2fca2e2a7ba71、${F.receiptEvidenceId}）`,
  );
  assert.notEqual(withReceipt, F.historicalSupplementText);
  assert.ok(answerStrengthIssue(withReceipt, 'located'), '应识别已定位与未确认解析链的矛盾');
  const result = await synthesizeYachFollowupReply(synthesisInput(async () => ({
    text: withReceipt,
    inputTokens: 1,
    outputTokens: 1,
  })));
  assert.equal(result, null);
});

test('历史样本虚构普通列表实际展示时被拒绝', async () => {
  const issue = fabricatedComparisonPageIssue(
    F.historicalPreliminaryText,
    () => ({ kind: 'source' }),
  );
  assert.ok(issue, '历史首轮虚构另一页面实际展示应被识别');

  const fabricated = '判定：信息查询\n两页判据不同，同一笔记录在普通跨报列表能看到入口、在成功记录页看不到'
    + `（${F.receiptEvidenceId}）。`;
  const result = await synthesizeYachFollowupReply(synthesisInput(async () => ({
    text: fabricated,
    inputTokens: 1,
    outputTokens: 1,
  })));
  assert.equal(result, null, '远端回执不是另一个页面实际展示的现场日志');
});

test('历史样本的候选版式与回执引用可以通过综合校验', async () => {
  const candidate = [
    '判定：可能定位',
    '',
    `目前优先怀疑是 kuabaoStatus 的类型不一致，导致「去结算」的显示条件没有满足（${F.receiptEvidenceId}）。`,
    '',
    '两端源码对这个状态值的类型预期不同。如果客户端收到数字后没有做转换，就可能出现你描述的现象。',
    `还需要核对实际返回数据和客户端解析结果，才能确认本次原因（${F.receiptEvidenceId}）。`,
  ].join('\n');
  const result = await synthesizeYachFollowupReply(synthesisInput(async () => ({
    text: candidate,
    inputTokens: 1,
    outputTokens: 1,
  })));
  assert.ok(result);
  assert.match(result!.text, new RegExp(F.receiptEvidenceId));
  assert.match(result!.text, /优先怀疑/);
  assert.doesNotMatch(result!.text, /根因是/);
});
