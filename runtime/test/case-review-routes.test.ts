import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createClient } from '@libsql/client';
import { Hono } from 'hono';
import type { AuthVariables } from '../src/auth/index.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';
import { collectReviewedDrafts, currentReviewedCause } from '../src/eval-lab/reviewed-drafts.js';
import { reviewCase } from '../src/evaluation/case-review.js';
import { createConversationRoutes } from '../src/http/conversations.js';
import { archiveDiagnosisCase } from '../src/observability/cases.js';
import { ProductStore } from '../src/product/store.js';

const log = { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'log', source: 'mcp:query', location: 'private-log' };
const source = { id: 'ev-bbbbbbbbbbbbbbbb', kind: 'source', source: 'mcp:read_project_file', location: 'index.ets:18' };
const review = { outcome: 'confirmed', diagnosis: 'incorrect', root_cause: '地址过期', evidence_ids: [log.id] };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'case-review-web-'));
  const dir = join(root, 'archive');
  const store = new ProductStore(createClient({ url: 'file:' + join(root, 'store.db') }));
  t.after(async () => {
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const conversation = await store.createConversation(ConversationRecordSchema.parse({
    id: 'conv', owner_subject: 'owner', evidence_state: { entries: [
      log, { ...source, source_context: { repository_id: 'app', resolved_commit: 'other' } },
    ] }, messages: [
      { id: 'q', role: 'user', content: '私有原问' },
      { id: 'a', role: 'assistant', status: 'completed', content: '判定：已定位\n网络中断', investigation: {
        question_id: 'q', scope: { platform: 'ios', version: '7.2.0', build: null },
        verdict: 'located', validation: 'accepted', facts: [], fact_evidence: [], hypotheses: [],
        next_checks: [], gaps: [], scope_changed: false, evidence: [
          { ...log, cited: true }, { ...source, cited: true, repository_id: 'app', commit: 'current' },
        ],
      } },
    ],
  }));
  const file = await archiveDiagnosisCase(dir, conversation, 'a');
  const app = new Hono<{ Variables: AuthVariables }>();
  app.use('*', async (c, next) => {
    c.set('identity', { subject: c.req.header('test-user') ?? 'owner', issuer: 'test', displayName: '内部复核人' });
    await next();
  });
  app.route('/', createConversationRoutes(store, undefined, undefined, undefined, { caseArchiveDir: dir }));
  const path = '/conversations/conv/messages/a/';
  const get = (user = 'owner') => app.request(path + 'case-review', { headers: { 'test-user': user } });
  const put = (body: unknown, user = 'owner') => app.request(path + 'case-review', {
    method: 'PUT', body: JSON.stringify(body), headers: { 'test-user': user, 'Content-Type': 'application/json' },
  });
  const read = async () => JSON.parse(await readFile(file, 'utf8'));
  return { dir, store, app, file, get, put, read, path };
}

test('独立复核允许纠正已定位的错误答案，反馈与复核互不覆盖，撤回停止建题', async t => {
  const { dir, store, app, get, put, read, path } = await setup(t);
  const response = await get();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const initial = await response.json() as any;
  assert.deepEqual(initial.eligible_ids, [log.id]);
  assert.equal(initial.review, null);
  assert.doesNotMatch(JSON.stringify(initial), /私有原问|private-log|内部复核人|网络中断/);
  const payload = { ...review, revision: initial.revision };
  for (const invalid of [{ reviewer: 'forged' }, { evidence_ids: [] }, { evidence_ids: [source.id] },
    { evidence_ids: ['wrong-turn'] }, { root_cause: ' ' }, { outcome: 'uncertain' }]) {
    assert.equal((await put({ ...payload, ...invalid })).status, 422);
  }
  assert.equal((await read()).review, null);
  assert.equal((await put(payload)).status, 200);
  assert.equal((await read()).review.reviewer, 'owner');
  assert.equal((await read()).review.diagnosis, 'incorrect');
  assert.equal((await store.getConversation('conv')).messages[1]!.analysis_feedback, null);
  const [draft] = (await collectReviewedDrafts(dir)).drafts;
  assert.equal(await currentReviewedCause(dir, draft!), review.root_cause);
  assert.equal((await app.request(path + 'feedback', { method: 'POST', body: JSON.stringify({ verdict: 'correct' }) })).status, 200);
  const updated = await (await get()).json() as any;
  assert.deepEqual(updated.review, review);
  assert.equal((await put({ ...payload, revision: updated.revision, outcome: 'uncertain', diagnosis: 'unrated', root_cause: '需要补查' })).status, 200);
  assert.equal(await currentReviewedCause(dir, draft!), undefined);
  assert.deepEqual((await collectReviewedDrafts(dir)).drafts, []);
  assert.equal((await store.getConversation('conv')).messages[1]!.analysis_feedback?.verdict, 'correct');
});

test('协作者可以复核，共享会话须匹配原档，拒绝符号链接', async t => {
  const { get, put, file, read } = await setup(t);
  const original = await read();
  const opened = await (await get('another')).json() as any;
  assert.equal((await put({ ...review, revision: opened.revision }, 'another')).status, 200);
  assert.equal((await read()).review.reviewer, 'another');
  await writeFile(file, JSON.stringify({ ...original, review: null }));

  for (const wrong of [{ input: '不同原问' }, { message_id: 'other' }, { message: { ...original.message, content: '不同回答' } }]) {
    await writeFile(file, JSON.stringify({ ...original, ...wrong }));
    assert.equal((await get()).status, 409);
    assert.equal((await read()).review, null);
  }
  await rm(file);
  assert.equal((await get()).status, 404);
  await writeFile(file + '.copy', JSON.stringify(original));
  await symlink(file + '.copy', file);
  assert.notEqual((await get()).status, 200);
  assert.equal((await read()).review, null);
});

test('旧归档缺失的上下文用量按空值核对，保留显式用量和原始证据校验', async t => {
  const { file, read, get, put } = await setup(t);
  const archive = await read();
  delete archive.message.context_tokens;
  delete archive.message.context_cache_read_tokens;
  delete archive.message.analysis_feedback;
  await writeFile(file, JSON.stringify(archive));
  const response = await get();
  assert.equal(response.status, 200);
  const { revision } = await response.json() as { revision: string };
  assert.equal((await put({ ...review, revision })).status, 200);
  assert.deepEqual((await read()).message, archive.message);
  for (const change of [{ context_tokens: 1 }, { context_cache_read_tokens: 1 },
    { investigation: { ...archive.message.investigation, evidence: [] } }, { content: '判定：已定位\\n另一结论' }]) {
    await writeFile(file, JSON.stringify({ ...archive, message: { ...archive.message, ...change } }));
    assert.equal((await get()).status, 409);
    assert.equal((await put({ ...review, revision })).status, 409);
  }
});

test('并发复核只写入一次，CLI 改动后拒绝旧页面覆盖', async t => {
  const { get, put, file, read } = await setup(t);
  const { revision } = await (await get()).json() as any;
  const requests = await Promise.all(['结论一', '结论二'].map(root_cause => put({ revision, ...review, root_cause })));
  assert.deepEqual(requests.map(r => r.status).sort(), [200, 409]);
  const opened = await (await get()).json() as any;
  await reviewCase(file, { reviewer: 'cli', outcome: 'rejected', rootCause: '重新调查', evidenceIds: [] });
  assert.equal((await put({ revision: opened.revision, ...review })).status, 409);
  assert.equal((await read()).review.reviewer, 'cli');
});

test('只有带证据且明确评价原判断的复核才计入错误率，错误回答的消耗也计入成本', async t => {
  const { dir, file, read } = await setup(t);
  const { reviewQuality } = await import('../src/evaluation/review-quality.js');
  const original = await read();
  const initial = await reviewQuality(dir);
  assert.equal(initial.located.total, 1);
  assert.equal(initial.located.error_rate, null);
  assert.equal(initial.located.tokens_per_correct, null);
  assert.equal(initial.probable.coverage, null);
  await writeFile(file, JSON.stringify({ ...original, message: { ...original.message, input_tokens: 150, output_tokens: 50 } }));
  await reviewCase(file, { reviewer: 'r', outcome: 'confirmed', diagnosis: 'incorrect', rootCause: '证据一', evidenceIds: [log.id] });
  const rated = await read();
  const add = async (id: string, changes: Record<string, unknown> = {}, top: Record<string, unknown> = {}) => {
    const message = { ...rated.message, id, input_tokens: 90, output_tokens: 10, ...changes };
    await writeFile(join(dir, 'conv-' + id + '.json'), JSON.stringify({
      ...rated, id: 'conv-' + id, message_id: id, message, review: { ...rated.review, diagnosis: 'correct' }, ...top,
    }));
  };
  await add('right');
  await add('no-label', {}, { review: { ...rated.review, diagnosis: undefined } });
  await add('incorrectly-linked', {}, { evidence_state: { entries: [] } });
  await add('eval', {}, { evaluation: true });
  await add('pending', { analysis_feedback: { verdict: 'correct' } }, { review: null });
  await add('probable', { content: '判定：可能定位', investigation: { ...rated.message.investigation, verdict: 'probable' } });
  const result = await reviewQuality(dir);
  assert.deepEqual(result.located, {
    total: 5, eligible: 4, confirmed: 3, rated: 2, correct: 1, incorrect: 1, measured: 2,
    coverage: 0.4, error_rate: 0.5, tokens_per_correct: 300,
  });
  assert.equal(result.invalid, 1);
  assert.equal(result.excluded, 1);
  assert.equal(result.probable.error_rate, 0);
  assert.equal(result.probable.tokens_per_correct, 100);
  await add('missing-cost', { input_tokens: null });
  await add('legacy-summary-cost', { tool_usage: { summaries: 2 } });
  const withUnknownCost = await reviewQuality(dir);
  assert.equal(withUnknownCost.located.measured, 2);
  assert.equal(withUnknownCost.located.tokens_per_correct, null);
  assert.equal(result.review_queue_total, 2);
  assert.deepEqual(result.review_queue.map(item => item.message_id), ['no-label', 'pending']);
  assert.doesNotMatch(JSON.stringify(result), /证据一|课程闪退|private-log|reviewer/);
});
