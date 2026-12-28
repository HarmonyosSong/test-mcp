import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadRuntimeConfig } from '../src/config.js';
import { linkCase, listCases, resolveCasePath, reviewCase } from '../src/evaluation/cases.js';

const sample = {
  id: 'case-sample',
  input: '页面进入后闪退',
  evidence_state: { registry_version: 1, entries: [{
    id: 'source-1', kind: 'source', source: 'mcp:read_project_file', location: 'Entry.ets:1',
    source_context: { repository_id: 'repo-1', resolved_commit: 'commit-1', path: 'Entry.ets' },
  }] },
  message: {
    role: 'assistant', status: 'completed', content: '已确认。',
    investigation: { question_id: 'q-sample', scope: { platform: null, version: null, build: null },
      verdict: 'located', validation: 'accepted', evidence: [{
        id: 'source-1', kind: 'source', source: 'mcp:read_project_file', location: 'Entry.ets:1',
        cited: true, repository_id: 'repo-1', commit: 'commit-1',
      }], gaps: [], facts: [], fact_evidence: [], hypotheses: [], next_checks: [], scope_changed: false },
    report: { evidence: [
      { id: 'source-1', kind: 'source', excerpt: 'name!.toUpperCase()', location: 'Entry.ets' },
      { id: 'knowledge-1', kind: 'tool', excerpt: 'a static lead' },
    ] },
  },
  review: null,
  knowledge_entry: null,
};

test('case path rejects directory traversal and nested case paths', () => {
  assert.throws(() => resolveCasePath('../outside.json', '/tmp/cases'), /directly inside/);
  assert.throws(() => resolveCasePath('nested/case.json', '/tmp/cases'), /directly inside/);
  assert.equal(resolveCasePath('case.json', '/tmp/cases'), '/tmp/cases/case.json');
});

test('review requires observed source/log evidence for confirmation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mastra-cases-review-'));
  try {
    const path = join(directory, 'case.json');
    await writeFile(path, JSON.stringify(sample));
    await assert.rejects(reviewCase(path, { outcome: 'confirmed', rootCause: 'confirmed', reviewer: 'reviewer', evidenceIds: ['knowledge-1'] }), /源码或日志观测/);
    await assert.rejects(reviewCase(path, { outcome: 'confirmed', rootCause: 'confirmed', reviewer: 'reviewer', evidenceIds: [] }), /必须关联实际观测证据/);
    await reviewCase(path, { outcome: 'confirmed', rootCause: 'source dereference', reviewer: 'reviewer', evidenceIds: ['source-1'] });
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.deepEqual(saved.review.evidence_ids, ['source-1']);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('新会话按轮归档原问与观测，只能用该轮登记的日志和源码确认根因', async t => {
  const { archiveDiagnosisCase } = await import('../src/observability/cases.js');
  const { ConversationRecordSchema } = await import('../src/domain/schemas.js');
  const directory = await mkdtemp(join(tmpdir(),'round-review-'));
  t.after(()=>rm(directory,{recursive:true,force:true}));
  const log = { id:'ev-aaaaaaaaaaaaaaaa', kind:'log', source:'mcp:query', location:'test' };
  const old = { ...log, id:'ev-bbbbbbbbbbbbbbbb' };
  const conversation = ConversationRecordSchema.parse({
    id:'example', evidence_state:{entries:[old,log]}, messages:[
      {id:'q',role:'user',content:'当前原问'},
      {id:'late',role:'assistant',content:'其他协查回执'},
      {id:'a',role:'assistant',content:'判定：可能定位',investigation:{
        question_id:'q',scope:{platform:null,version:null,build:null},verdict:'probable',validation:'accepted',
        facts:[],fact_evidence:[],hypotheses:[],next_checks:[],gaps:[],scope_changed:false,
        evidence:[{ ...log, cited:true }],
      }},
    ],
  });
  const path = await archiveDiagnosisCase(directory,conversation,'a');
  const saved = JSON.parse(await readFile(path,'utf8'));
  assert.equal(saved.input,'当前原问');
  assert.deepEqual(saved.evidence_state.entries,[log]);
  const review = {outcome:'confirmed',rootCause:'经核实',reviewer:'test'};
  await assert.rejects(reviewCase(path,{...review,evidenceIds:[old.id]}),/源码或日志/);
  await reviewCase(path,{...review,evidenceIds:[log.id]});
  assert.equal(JSON.parse(await readFile(path,'utf8')).review.outcome,'confirmed');
});

test('已确认案例保留 knowledge_entry 统计标签（不依赖知识库目录），根因变更或撤销确认时清空', async t => {
  const { readdir } = await import('node:fs/promises');
  const dir = await mkdtemp(join(tmpdir(),'case-knowledge-field-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,'case.json');
  await writeFile(file, JSON.stringify(sample));
  await assert.rejects(linkCase(file,'custom-stat-topic-1'),/只有确认案例/);
  const review = { outcome:'confirmed', reviewer:'tester', rootCause:'根因A', evidenceIds:['source-1'] };
  await reviewCase(file, review);
  await assert.rejects(linkCase(file,'Bad Slug'),/kebab-case/);
  await linkCase(file,'custom-stat-topic-1');
  let saved = JSON.parse(await readFile(file,'utf8'));
  assert.equal(saved.knowledge_entry, 'custom-stat-topic-1');
  assert.ok(saved.linked_at);
  assert.equal(await readdir(join(dir,'reviewed-links')).catch(()=>null), null, '不再生成 reviewed-links 死索引');
  assert.equal((await listCases(dir))[0]?.knowledge_entry, 'custom-stat-topic-1');

  await reviewCase(file, review);
  assert.equal(JSON.parse(await readFile(file,'utf8')).knowledge_entry, 'custom-stat-topic-1', '相同复核重复提交保留标签');

  await reviewCase(file,{...review,rootCause:'根因B'});
  assert.equal(JSON.parse(await readFile(file,'utf8')).knowledge_entry, null, '根因变化清空旧标签');

  await linkCase(file,'custom-stat-topic-2');
  await reviewCase(file,{...review,outcome:'rejected'});
  saved = JSON.parse(await readFile(file,'utf8'));
  assert.equal(saved.knowledge_entry, null, '撤销确认清空标签');
});
