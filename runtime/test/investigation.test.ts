import assert from 'node:assert/strict';
import test from 'node:test';
import { checkProgress, isRelevantObservation, priorProgress, type Progress } from '../src/diagnosis/investigation.js';
import type { ObservationEntry } from '../src/diagnosis/observations.js';
import type { ChatMessage, Investigation } from '../src/domain/schemas.js';

const source = (commit: string): ObservationEntry => ({
  id: `ev-${commit.slice(0,16)}`, kind: 'source', source: 'mcp:read_project_file', location: 'src/a.ts:1',
  source_context: { repository_id: 'app', resolved_commit: commit, path: 'src/a.ts' },
});
const shell = (commit: string) => [{ repository_id: 'app', resolved_commit: commit }];

test('源码证据只能在仓库与 commit 一致时继续引用', () => {
  const old = source('a'.repeat(40));
  assert.equal(isRelevantObservation(old, { source_repositories: shell('a'.repeat(40)) }), true);
  assert.equal(isRelevantObservation(old, { source_repositories: shell('b'.repeat(40)) }), false);
  assert.equal(isRelevantObservation(old, { source_repositories: [{ repository_id: 'other', resolved_commit: 'a'.repeat(40) }] }), false);
});

test('pending hypotheses may have no evidence, supported and rejected hypotheses require scoped evidence', () => {
  const e = source('a'.repeat(40));
  const base = { facts: [], gaps: [], next_checks: [] };
  const progress = (status: 'pending'|'supported'|'rejected', evidence_ids: string[]): Progress => ({
    ...base, hypotheses: [{ text: 'candidate', status, evidence_ids }],
  });
  const get = (id: string) => id === e.id ? e : undefined;
  assert.equal(checkProgress(progress('pending', []), get, { source_repositories: shell('a'.repeat(40)) }), true);
  assert.equal(checkProgress(progress('supported', [e.id]), get, { source_repositories: shell('a'.repeat(40)) }), true);
  assert.equal(checkProgress(progress('rejected', []), get, { source_repositories: shell('a'.repeat(40)) }), false);
  assert.equal(checkProgress(progress('supported', [e.id]), get, { source_repositories: shell('b'.repeat(40)) }), false);
  assert.equal(checkProgress(progress('supported', ['ev-0000000000000000']), get, { source_repositories: shell('a'.repeat(40)) }), false);
});

test('scope-correct prior investigation can be resumed without promoting its claims to observations', () => {
  const prior: Investigation = {
    question_id: 'q1', scope: { platform: 'android', version: '9.4.5', build: null }, verdict: 'probable',
    validation: 'accepted', evidence: [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'log', source: 'mcp:query', location: 'pay [2]', cited: true }],
    gaps: ['service response pending'], facts: [], fact_evidence: [], hypotheses: [], next_checks: ['check response'], scope_changed: false,
  };
  const message = { id: 'a1', role: 'assistant', content: '判定：可能定位', status: 'completed', investigation: prior } as ChatMessage;
  assert.match(priorProgress([message], { platform: 'android', version: '9.4.5' }), /references/);
  assert.match(priorProgress([message], { platform: 'android', version: '9.5.0' }), /重新取证/);
});

test('范围从未知补齐为已知时标记变化，避免复用旧结论', async () => {
  const { investigationFor } = await import('../src/diagnosis/investigation.js');
  const { ChatMessageSchema } = await import('../src/domain/schemas.js');
  const message = ChatMessageSchema.parse({ role: 'assistant', status: 'completed', content: '判定：可能定位' });
  const info = investigationFor({
    questionId: 'q',
    original: { platform: null, version: null, build: null },
    current: { platform: 'android', version: '9.4.5', build: null, evidence_state: { entries: [] } },
    initialIds: new Set(), message, verdict: 'probable',
  });
  assert.equal(info.scope_changed, true);
  assert.match(info.gaps.join(' '), /范围已更改/);
});

test('旧调查范围缺少平台时，当前平台补齐会触发重新取证提示', () => {
  const prior: Investigation = {
    question_id: 'q1', scope: { platform: null, version: null, build: null }, verdict: 'probable',
    validation: 'accepted', evidence: [], gaps: [], facts: [], fact_evidence: [], hypotheses: [], next_checks: [], scope_changed: false,
  };
  const message = { id: 'a1', role: 'assistant', content: '旧结论', status: 'completed', investigation: prior } as ChatMessage;
  assert.match(priorProgress([message], { platform: 'android', version: null, build: null }), /重新取证/);
});

test('混用新旧证据、无证据定因、仅用户描述和失败协查都被拒绝', async () => {
  const { validateFinalAnswer } = await import('../src/diagnosis/final-answer-validator.js');
  const { ObservationRegistry } = await import('../src/diagnosis/observations.js');
  const a = source('a'.repeat(40));
  const b = source('b'.repeat(40));
  const registry = ObservationRegistry.restore({entries:[a,b]}, {inputTexts:['白屏']});
  const scope = { source_repositories: shell('b'.repeat(40)) };
  const user = registry.registerUserTexts()[0]!.id;
  for (const ref of ['', user, a.id, a.id + ' ' + b.id, 'ev-0000000000000000']) {
    assert.equal(validateFinalAnswer('判定：已定位\n白屏原因见 ' + ref, registry, {scope}).ok, false);
  }
  assert.equal(validateFinalAnswer('判定：可能定位\n见 ' + b.id, registry, {scope}).ok, true);
  assert.equal(validateFinalAnswer('判定：证据不足\n已请求协查',registry,{
    calledTools:['cloud_search'],consultationRequested:true,
  }).ok,false);
  assert.equal(validateFinalAnswer('判定：证据不足\n已请求协查',registry,{
    calledTools:['request_compass_followup'],consultationRequested:true,
  }).ok,true);
});

test('双侧日志必须匹配 UID 和时间窗，部分失败、截断、空扫描不能作未登录证明', async () => {
  const { ResultCoverage } = await import('../src/diagnosis/result-coverage.js');
  const sample = {logcenter:{scanned_services:1}, cloud:{scanned_topics:1}};
  const args = {time:'3d',query:'123456',cloud:{}};
  const claim = 'UID：123456 最近3天未登录';
  for (const value of [{...sample,partial_failures:[{side:'cloud'}]}, {...sample,truncated:{services_skipped:1}},
    {...sample,cloud:{scanned_topics:0}}, {...sample,logcenter:null}]) {
    const partial = new ResultCoverage();
    partial.observe('search_both_logs',args,value);
    assert.equal(partial.covers(claim),false);
  }
  const coverage = new ResultCoverage();
  coverage.observe('search_both_logs',args,sample);
  assert.equal(coverage.covers(claim),true);
  assert.equal(coverage.covers('UID：999999 最近3天未登录'),false);
  assert.equal(coverage.covers('UID：123456 最近7天未登录'),false);
});

test('iOS HD 别名已由打包记录精确绑定时跳过 tag 反查', async t => {
  const { resolvePlatformComponents } = await import('../src/capabilities/component-resolution.js');
  const { mkdtemp, rm, writeFile } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const root = await mkdtemp(join(tmpdir(),'ios-scope-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  await writeFile(join(root,'Podfile'),"pod 'CloudLearning_Online_NewHD', '5.18.5'\npod 'CloudLearning_Online_BaseLibHD', '5.20.71'");
  const ids = ['peiyou_online_app/CloudLearning_Online','peiyou_online_app/cloudlearning_online_baselib'];
  const result = await resolvePlatformComponents({
    platform:'ios', shellWorkspacePath:root, contractsDir:new URL('../contracts',import.meta.url).pathname,
    gitlabBaseUrl:'https://example.invalid', client:null, packageExactRepoIds:new Set(ids),
    selectionRepositories:ids.map(repository_id => ({repository_id,role:'component',ref:'release',expected_commit:'c'.repeat(40)})),
  });
  assert.equal(result.componentRepositories.length,2);
  assert.doesNotMatch(result.limitations.join(' '),/未挂载/);
});

test('多端工作台逐端匹配版本，H5、过期仓库与未取证平台不会串用', async () => {
  const { investigationFor } = await import('../src/diagnosis/investigation.js');
  const { ChatMessageSchema } = await import('../src/domain/schemas.js');
  const main = source('a'.repeat(40));
  const compare = source('b'.repeat(40));
  const h5 = source('c'.repeat(40));
  const stale = source('d'.repeat(40));
  const current = {
    platform:'harmony', source_repositories:shell('a'.repeat(40)), h5_sources:shell('c'.repeat(40)),
    compare_sources:{ios:{version:'5.1',source_repositories:shell('b'.repeat(40))},android:{source_repositories:[]}},
    evidence_state:{entries:[main, compare, h5, stale]},
  };
  const info = investigationFor({ questionId:'q', original:current, current, initialIds:new Set(),
    message:ChatMessageSchema.parse({role:'assistant',status:'completed'}), verdict:'insufficient_evidence' });
  assert.deepEqual(info.platforms?.map(item => [item.platform, item.version, item.evidence_ids]), [
    ['harmony',null,[main.id]],['ios','5.1',[compare.id]],['android',null,[]],
  ]);
  assert.equal(info.evidence.length,3);
});

test('日志缺口仅由对应查询成功补齐，查询顺序不改变归属', async () => {
  const { ResultCoverage } = await import('../src/diagnosis/result-coverage.js');
  const coverage = new ResultCoverage();
  coverage.observe('query',{query:'123',time:'3d'},{truncated:true});
  coverage.observe('query',{time:'3d',query:'456'},{logs:[]});
  assert.equal(coverage.logIncomplete,true);
  coverage.observe('query',{time:'3d',query:'123'},{logs:[]});
  assert.equal(coverage.logIncomplete,false);
  assert.equal(coverage.gaps.size,0);
});

test('调查决策提示优先响应预算、跨端缺口和候选分歧', async () => {
  const { investigationHint } = await import('../src/diagnosis/investigation-plan.js');
  const base = { callsLeft:10, failuresLeft:5, observed:true, missing:[], logIncomplete:false, stalled:false };
  assert.equal(investigationHint(base),'');
  assert.match(investigationHint({...base,missing:['ios']}),/ios.*不能从其他端外推/);
  assert.match(investigationHint({...base,logIncomplete:true}),/日志覆盖不完整/);
  assert.match(investigationHint({...base,stalled:true}),/换用独立来源/);
  assert.match(investigationHint({...base,millisecondsLeft:1000}),/预算紧张/);
  assert.match(investigationHint({...base,callsLeft:0,stalled:true}),/用现有证据收尾/);
  assert.match(investigationHint({...base,progress:{facts:[],gaps:[],next_checks:[],hypotheses:[
    {text:'a',status:'supported',evidence_ids:['ev-aaaaaaaaaaaaaaaa']},
    {text:'b',status:'pending',evidence_ids:[]},
  ]}}),/保留分歧/);
});

test('调查摘要超过 48 条时保留正文引用和每端至少一份已查阅观测', async () => {
  const { investigationFor } = await import('../src/diagnosis/investigation.js');
  const { ChatMessageSchema } = await import('../src/domain/schemas.js');
  const many = Array.from({ length:60 }, (_, index) => ({
    ...source('a'.repeat(40)), id:'ev-' + index.toString(16).padStart(16,'0'),
  }));
  const last = source('b'.repeat(40));
  const current = {
    platform:'android', source_repositories:shell('a'.repeat(40)),
    compare_sources:{ios:{source_repositories:shell('b'.repeat(40))}},
    evidence_state:{entries:[...many,last]},
  };
  const info = investigationFor({
    questionId:'q', original:current, current, initialIds:new Set(), verdict:'insufficient_evidence',
    message:ChatMessageSchema.parse({role:'assistant',status:'completed',content:'见 ' + many[50].id}),
  });
  assert.equal(info.evidence.length, 48);
  assert.equal(info.evidence[0].id, many[50].id);
  assert.deepEqual(info.platforms?.find(p => p.platform === 'ios')?.evidence_ids,[last.id]);
});


test('investigationFor 不再把单个失败工具机械写进用户「待核实」，首次填 resolved_commit 不算调查范围更改', async () => {
  const { investigationFor } = await import('../src/diagnosis/investigation.js');
  const { ChatMessageSchema } = await import('../src/domain/schemas.js');
  const message = ChatMessageSchema.parse({
    role: 'assistant', status: 'completed', content: '判定：可能定位\n已核实。',
    steps: [{ id: 's1', tool: 'read_project_file', status: 'failed', summary: '参数重叠失败', created_at: new Date().toISOString() }],
  });
  const info = investigationFor({
    questionId: 'q',
    original: { platform: 'android', version: '7.106', build: null, resolved_commit: null },
    current: { platform: 'android', version: '7.106', build: null, resolved_commit: 'a'.repeat(40), evidence_state: { entries: [] } },
    initialIds: new Set(), message, verdict: 'probable',
  });
  assert.equal(info.scope_changed, false, '仅 resolved_commit 补齐不判调查范围更改');
  assert.deepEqual(info.gaps, [], '失败工具步骤不注入「未能完成/待核实」文案');
});
