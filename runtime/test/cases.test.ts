import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadRuntimeConfig } from '../src/config.js';
import { applyDraft, draftCase, linkCase, resolveCasePath, reviewCase } from '../src/evaluation/cases.js';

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

test('Mastra case proposals preserve auto authority and only apply after full knowledge validation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mastra-cases-proposal-'));
  const projectRoot = loadRuntimeConfig().projectRoot;
  const knowledgeRoot = join(directory, 'knowledge');
  const config = { ...loadRuntimeConfig(), projectRoot, knowledgeRoot, knowledgeQueryLog: join(directory, 'knowledge-queries.jsonl') };
  try {
    await cp(join(projectRoot, 'knowledge'), knowledgeRoot, { recursive: true });
    const path = join(directory, 'case.json');
    await writeFile(path, JSON.stringify({ ...sample, input:'【群聊近期上下文】旧消息【当前提问】没让我签合同', review: { outcome: 'confirmed', root_cause: 'verified', evidence_ids: ['source-1'] } }));
    const draft = await draftCase(path, config, 'mastra-case-proposal', 'shared');
    const generated = await readFile(draft, 'utf8');
    assert.match(generated, /authority: auto/);
    assert.match(generated, /请核实适用端后填写 applies_to/);
    assert.ok(JSON.parse(await readFile(path,'utf8')).proposal.similar_entries.includes('cannot-sign-contract'));
    assert.doesNotMatch(generated, /^applies_to:/m, '不得把未知端自动猜成 Harmony');
    await assert.rejects(applyDraft(path, config), /待提炼/);
    const content = generated
      .replaceAll('待提炼', 'reviewed case-derived mapping content')
      .replace('description: "reviewed case-derived mapping content：填写可复用的现象与判据"', 'description: "Reviewed reusable mapping"');
    await writeFile(draft, content);
    const symptomPath = join(knowledgeRoot, 'symptoms', 'app-entry-content-missing.md');
    const originalSymptom = await readFile(symptomPath, 'utf8');
    await writeFile(symptomPath, `${originalSymptom}\n\n## Case proposal regression\n\n- 关联新事实：[[mastra-case-proposal]]。\n`);
    await assert.rejects(applyDraft(path, config), /applies_to/);
    const completed = content.replace('# 请核实适用端后填写 applies_to','applies_to: [ios]');
    await writeFile(draft,completed);
    const target = await applyDraft(path, config);
    assert.equal(await readFile(target,'utf8'),completed);
    assert.equal(target, join(knowledgeRoot, 'facts', 'shared', 'mastra-case-proposal.md'));
    const saved = JSON.parse(await readFile(path, 'utf8'));
    assert.equal(saved.knowledge_entry, 'mastra-case-proposal');
    await linkCase(path, config, 'mastra-case-proposal');
    await reviewCase(path,{outcome:'confirmed',reviewer:'test',rootCause:'changed',evidenceIds:['source-1']});
    await assert.rejects(applyDraft(path,config),/根因或关联证据已变化/);
    assert.equal(await readFile(draft,'utf8'),completed);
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

test('仅已确认并关联事实的案例参与导航，撤销后恢复原检索，不暴露原文或生成证据', async t => {
  const { withReviewedCases } = await import('../src/diagnosis/reviewed-cases.js');
  const { RoundGuard } = await import('../src/diagnosis/round-guard.js');
  const { ObservationRegistry } = await import('../src/diagnosis/observations.js');
  const dir = await mkdtemp(join(tmpdir(),'case-hints-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file = join(dir,'case.json');
  await writeFile(file, JSON.stringify(sample));
  const review = { outcome:'confirmed', reviewer:'private-name', rootCause:'private-text', evidenceIds:['source-1'] };
  const matches = { hits:[{name:'other-domain', references:['coursestate-mapping']}] };
  await reviewCase(file, review);
  assert.equal(await withReviewedCases(dir,matches),matches);
  await linkCase(file,loadRuntimeConfig({}),'coursestate-mapping');
  const observations = new ObservationRegistry();
  const guard = new RoundGuard({observations,caseArchiveDir:dir});
  const tool = guard.wrap(
    { execute:async (_args:object): Promise<unknown> => matches },'knowledge','lookup_issue');
  const result = await tool.execute({query:'test'}) as {hits: unknown; case_hints:{matches:unknown}};
  assert.deepEqual(result.hits,matches.hits);
  assert.deepEqual(result.case_hints.matches,[{knowledge_entry:'coursestate-mapping',reviewed_cases:1}]);
  assert.equal(observations.size,0);
  assert.doesNotMatch(JSON.stringify(result),/private-|case-sample/);
  const cachedResult = await tool.execute({query:'test'}) as {case_hints:{matches:unknown}};
  assert.deepEqual(cachedResult.case_hints.matches,[{knowledge_entry:'coursestate-mapping',reviewed_cases:1}]);
  assert.equal(guard.stats.cacheHits,1);
  await reviewCase(file,{...review,outcome:'rejected'});
  assert.equal(await withReviewedCases(dir,matches),matches);
  const revokedResult = await tool.execute({query:'test'}) as {hits:unknown; case_hints?:unknown};
  assert.deepEqual(revokedResult.hits,matches.hits);
  assert.equal(revokedResult.case_hints,undefined);
  assert.equal(guard.stats.cacheHits,2);
});
