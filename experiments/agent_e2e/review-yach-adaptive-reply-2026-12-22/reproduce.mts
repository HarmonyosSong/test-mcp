import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { formatYachDisplayReply, truncateYachMessage } from '../../../runtime/src/channels/yach/display.js';
import { YachProgressCard } from '../../../runtime/src/channels/yach/progress.js';
import { isFaultFinalAnswer } from '../../../runtime/src/channels/yach/archive.js';
import { classifyResponseIntent } from '../../../runtime/src/diagnosis/response-context.js';
import { assessInvestigationScope } from '../../../runtime/src/diagnosis/investigation-scope.js';
import { synthesizeYachFollowupReply } from '../../../runtime/src/diagnosis/followup-analysis.js';
import { ConversationRecordSchema } from '../../../runtime/src/domain/schemas.js';

// All platform and model calls are injected local mocks. No network requests.
const results: Array<Record<string, unknown>> = [];
const record = (id: string, expected: unknown, actual: unknown) => {
  let reproduced = false;
  try { assert.deepEqual(actual, expected); } catch { reproduced = true; }
  results.push({ id, expected, actual, issue_reproduced: reproduced });
};

const code = '判定：信息查询\n调用 `getSign()`，空列表为 `[]`，空对象为 `{}`。\n\n```ts\nfunction getSign() {\n  return {};\n}\n```';
record('display_preserves_code', code.split('\n').slice(1).join('\n'), formatYachDisplayReply(code));

const questions = [
  '这次支付失败，提示错误码2，是什么意思？',
  '这位学员今天支付失败后怎么处理？',
  '这次支付失败，没有异常日志，帮忙排查一下',
];
for (const question of questions) {
  const scope = assessInvestigationScope(question).scope;
  const intent = classifyResponseIntent(question, { scope });
  record(`intent_${question}`, { scope, intent: 'incident', archivable: true }, {
    scope, intent, archivable: isFaultFinalAnswer('判定：已定位\n已找到本次支付失败原因。', intent),
  });
}

const firstBlock = '```ts\n' + 'const value = 1;\n'.repeat(50) + '```';
const truncated = truncateYachMessage(firstBlock, 120);
record('truncated_initial_code_fence_is_closed', 0, (truncated.match(/^```/gm)?.length ?? 0) % 2);
results[results.length - 1].output = truncated;

const timestamp = '2026-12-22T00:00:00.000Z';
const conversation = ConversationRecordSchema.parse({
  id: 'review-local-only', title: 'Local review', channel: 'yach_im',
  created_at: timestamp, updated_at: timestamp,
  messages: [
    { id: 'q1', role: 'user', content: '这个接口的 stu_id 是否必填？', created_at: timestamp },
    { id: 'a1', role: 'assistant', content: '判定：证据不足（初步）\n客户端会携带该参数，服务端规则待核实。', created_at: timestamp },
  ],
});
const synthesis = await synthesizeYachFollowupReply({
  modelConfiguration: null as never, conversation,
  preliminaryMessageId: 'a1', intent: 'explanation',
  outcome: {
    state: 'completed', text: '服务端规则为 stu_id 必填，未携带返回参数错误。',
    taskId: 'review-task', contextId: 'review-context', truncated: false, limitations: [], durationMs: 1,
  },
  availableEvidence: [
    { id: 'ev-1111111111111111', kind: 'source', source: 'repository:read_project_file', location: 'Client.java:1-20' },
    { id: 'ev-2222222222222222', kind: 'external', source: 'compass:compass_followup' },
  ],
  runRound: async () => ({
    text: '判定：信息查询\n服务端要求 stu_id 必填，缺失返回参数错误（ev-1111111111111111）。',
    inputTokens: 0, outputTokens: 0,
  }),
});
record('server_synthesis_rejects_source_only_citation', null, synthesis?.text ?? null);

const events: string[] = [];
let resolveCreate!: (id: string) => void;
const createPromise = new Promise<string>((resolve) => { resolveCreate = resolve; });
const card = new YachProgressCard({
  createCard: async () => { events.push('create_requested'); return createPromise; },
  pushCard: async (id) => { events.push(`push:${id}`); },
  closeCard: async (id) => { events.push(`close:${id}`); },
}, { toId: 'local-mock', conversationType: '1' }, {
  idlePromptMs: 0, flushMs: 0,
  onInitialDeliveryFailed: () => { events.push('initial_fallback'); },
});
await card.finish('已回复'); // Waits for the internal three-second create timeout.
events.push('finish_resolved');
resolveCreate('late-card');
events.push('create_resolved_late');
await new Promise((resolve) => setTimeout(resolve, 50));
record('late_create_is_closed', true, events.includes('close:late-card'));
results[results.length - 1].events = events;

const output = { product_files_modified: false, external_messages_sent: false, model_calls: 0, results };
await writeFile(fileURLToPath(new URL('./reproduction-results.json', import.meta.url)), JSON.stringify(output, null, 2) + '\n');
console.log(JSON.stringify(output, null, 2));
assert.equal(results.every((result) => result.issue_reproduced), true, 'A reviewed issue no longer reproduces. Recheck findings.');
