import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';

import type { RuntimeConfig } from '../src/config.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';
import { turnCaseId } from '../src/eval-lab/badcases.js';
import { createEvalLabModule } from '../src/eval-lab/index.js';
import { reviewCase } from '../src/evaluation/cases.js';
import { legacyReads, observedIds } from '../src/evaluation/reviewed-turn.js';
import { archiveDiagnosisCase } from '../src/observability/cases.js';

const question = '课程打开失败'.repeat(120);
const log = { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'log', source: 'mcp:query', location: 'private-log' };
const review = { reviewer: 'private-reviewer', rootCause: 'private-cause', evidenceIds: [log.id], outcome: 'confirmed' };

async function setup(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'reviewed-drafts-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, 'archive');
  const datasetsDir = join(root, 'datasets');
  await mkdir(dir);
  const { routes } = createEvalLabModule({
    config: { projectRoot: root, caseArchiveDir: dir } as RuntimeConfig, datasetsDir,
  });
  const archive = async (id: string) => archiveDiagnosisCase(dir, ConversationRecordSchema.parse({
    id: 'conv', evidence_state: { entries: [log] }, messages: [
      { id: 'q', role: 'user', content: 'private-history【当前提问】' + question },
      { id, role: 'assistant', status: 'completed', content: 'private-report', investigation: {
        question_id: 'q', scope: { platform: 'ios', version: '7.2.0', build: null },
        verdict: 'probable', validation: 'accepted', facts: [], fact_evidence: [], hypotheses: [],
        next_checks: [], gaps: [], scope_changed: false, evidence: [{ ...log, cited: true }],
      } },
    ],
  }), id);
  const run = async () => {
    const response = await routes.request('/reviewed-drafts', { method: 'POST' });
    assert.equal(response.status, 200);
    return await response.json() as { created: number; existing: number; invalid: number; unconfirmed: number };
  };
  const url = '/datasets/reviewed.yaml/cases';
  const item = url + '/' + turnCaseId('conv', 'a');
  const read = async () => await (await routes.request(item + '?review=true')).json() as Record<string, any>;
  const put = (value: unknown, headers = {}) => routes.request(item, { method: 'PUT', body: JSON.stringify(value), headers });
  return { dir, datasetsDir, routes, archive, run, url, item, read, put };
}

test('按回答去重，复核草稿不泄漏日志、群聊上下文或结论，正式题脱离归档', async t => {
  const { archive, routes, url, item, run, read, put, datasetsDir } = await setup(t);
  await reviewCase(await archive('a'), review);
  await reviewCase(await archive('b'), review);
  const other = { id: turnCaseId('conv', 'b'), question: '手工编辑', gold: { root_cause: '已核实', key_facts: [] } };
  assert.equal((await routes.request('/datasets/manual.yaml/cases', { method: 'POST', body: JSON.stringify(other) })).status, 201);
  const imports = await Promise.all([run(), run()]);
  assert.deepEqual(imports.map(x => x.created).sort(), [0, 1]);
  assert.equal((await run()).existing, 2);
  assert.doesNotMatch(await readFile(join(datasetsDir, 'reviewed.yaml'), 'utf8'), /private-/);
  const listed = await (await routes.request(url)).text();
  assert.doesNotMatch(listed, /课程|private-|draft_source/);
  assert.equal(JSON.parse(listed).cases.length, 0);
  assert.doesNotMatch(await (await routes.request(item)).text(), /private-cause/);
  const { case: draft, reviewed_cause } = await read();
  assert.equal(reviewed_cause, review.rootCause);
  assert.equal(draft.question, question);
  assert.deepEqual(draft.expected_scope, { platform: 'ios', version: '7.2.0' });
  assert.equal(draft.gold.trace, undefined);
  assert.equal((await put({ ...draft, question: '人工补充', draft_source: undefined })).status, 200);
  await run();
  const updated = await read();
  assert.equal(updated.case.question, '人工补充');
  assert.equal(updated.reviewed_cause, review.rootCause);
  assert.equal((await put({ ...updated.case, gold: { root_cause: reviewed_cause, key_facts: [] } })).status, 200);
  assert.equal((await run()).created, 0);
  const active = await read();
  assert.equal(active.status, 'active');
  assert.equal(active.case.draft_source, undefined);
  assert.equal(active.reviewed_cause, undefined);
});

test('撤销或修改复核后不能直接采纳旧结论，可重新核对后独立填写', async t => {
  const { archive, run, read, put } = await setup(t);
  const path = await archive('a');
  await reviewCase(path, review);
  await run();
  const { case: draft, reviewed_cause } = await read();
  const payload = { ...draft, gold: { root_cause: reviewed_cause, key_facts: [] } };
  await reviewCase(path, { ...review, rootCause: '更正' });
  assert.equal((await read()).reviewed_cause, null);
  assert.equal((await put(payload)).status, 409);
  await reviewCase(path, { ...review, outcome: 'rejected' });
  assert.equal((await read()).reviewed_cause, null);
  assert.equal((await put(payload)).status, 409);
  assert.equal((await put({ ...payload, gold: { root_cause: '独立核实', key_facts: [] } }, { 'X-Review-Mode': 'manual' })).status, 200);
});

test('拒绝未确认、缺观测、错轮、超长、损坏及链接归档，多端不推测范围', async t => {
  const { dir, run, archive, read } = await setup(t);
  await archive('pending');
  await reviewCase(await archive('rejected'), { ...review, outcome: 'rejected' });
  await writeFile(join(dir, 'invalid.json'), '{');
  await symlink(join(dir, 'invalid.json'), join(dir, 'link.json'));
  for (const id of ['a', 'unobserved', 'wrong', 'long', 'broken', 'empty']) {
    const path = await archive(id);
    await reviewCase(path, review);
    const value = JSON.parse(await readFile(path, 'utf8'));
    if (id === 'a') {
      value.message.investigation.platforms = ['ios', 'android'].map(platform =>
        ({ platform, version: null, build: null, evidence_ids: [] }));
    }
    if (id === 'unobserved') value.evidence_state.entries = [];
    if (id === 'wrong') value.message.id = 'other';
    if (id === 'long') value.input = 'x'.repeat(20001);
    if (id === 'broken') value.message.investigation = {};
    if (id === 'empty') value.review.reviewer = ' ';
    await writeFile(path, JSON.stringify(value));
  }
  assert.deepEqual(await run(), { file: 'reviewed.yaml', created: 1, existing: 0, unconfirmed: 2, invalid: 7 });
  assert.equal((await read()).case.expected_scope, undefined);
});

test('旧归档只接受本轮引用、成功读码且绑定当前提交的源码或完整日志', () => {
  const source = { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'source', source: 'mcp:read_project_file',
    location: 'src/Player.ets:41', source_context: { repository_id: 'app', resolved_commit: 'commit-a', path: 'src/Player.ets' } };
  const log = { id: 'ev-bbbbbbbbbbbbbbbb', kind: 'log', source: 'mcp:query', location: 'player.log:9' };
  const base = {
    id: 'conv-a', conversation_id: 'conv', message_id: 'a', input: '课程闪退', repository_id: 'app', commit: 'commit-a',
    evidence_state: { registry_version: 1, entries: [source, log] },
    message: { id: 'a', role: 'assistant', status: 'completed', content: '判定：已定位 [ev-aaaaaaaaaaaaaaaa] [ev-bbbbbbbbbbbbbbbb]', report: null,
      steps: [
        { tool: 'read_project_file', status: 'completed', arguments_summary: 'path: src/Player.ets', result_summary: 'src/Player.ets:41 ev-aaaaaaaaaaaaaaaa' },
        { tool: 'query', status: 'completed', arguments_summary: 'request_id: redacted', result_summary: 'player.log:9 ev-bbbbbbbbbbbbbbbb' },
      ] },
  };
  assert.deepEqual(legacyReads(base).map(item => item.id), [source.id, log.id]);
  assert.deepEqual([...observedIds(base)], [source.id, log.id]);
  assert.deepEqual(legacyReads({ ...base, message: { ...base.message,
    steps: base.message.steps.map((step, index) => index ? step : { ...step, status: 'failed' }) } }).map(item => item.id), [log.id]);
  assert.deepEqual(legacyReads({ ...base, message: { ...base.message, content: '判定：已定位 [ev-bbbbbbbbbbbbbbbb]' } }).map(item => item.id), [log.id]);
  assert.ok(!legacyReads({ ...base, commit: 'commit-old' }).some(item => item.id === source.id));
  assert.ok(!legacyReads({ ...base, message: { ...base.message,
    steps: base.message.steps.map(step => ({ ...step, result_summary: 'read completed' })) } }).length);
  assert.ok(!legacyReads({ ...base, evidence_state: { ...base.evidence_state, entries: [...base.evidence_state.entries, source] } }).some(item => item.id === source.id));
});
