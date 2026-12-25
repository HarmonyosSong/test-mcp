import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { compare, isProviderQuotaExhausted, parseDataset, runLive, summarize } from '../src/evaluation/live.js';

test('dataset validation retains ordered multi-turn cases and rejects malformed rows', () => {
  const rows = parseDataset('{"id":"case-a","prompts":["one","two"],"expected":[{},{}]}\n');
  assert.equal(rows[0].prompts.length, 2);
  assert.throws(() => parseDataset('{broken'), /line 1/);
  assert.throws(() => parseDataset('{"id":"same","prompts":["x"],"expected":[{}]}\n{"id":"same","prompts":["y"],"expected":[{}]}'), /duplicate id/);
  assert.throws(() => parseDataset('{"id":"case-a","prompts":["one","two"],"expected":[{}]}'), /one expected record/);
  assert.throws(() => parseDataset('{"id":"case-a","files":{"../../escape":"x"},"prompts":["one"],"expected":[{}]}'), /unsafe fixture path/);
  assert.throws(() => parseDataset('{"id":"case-a","prompts":["one"],"expected":[{"verdict":"unknown"}]}'), /invalid verdict assertion/);
});

test('supplemental migration quality dataset retains the legacy scenarios and extends source coverage', async () => {
  const raw = await readFile(new URL('../src/evaluation/datasets/migration-quality.jsonl', import.meta.url), 'utf8');
  const cases = parseDataset(raw);
  assert.deepEqual(cases.map((item) => item.id), [
    'source-report',
    'insufficient-report',
    'business-clarification',
    'legacy-login-insufficient',
    'legacy-login-source',
    'missing-source-insufficient',
  ]);
  assert.equal(cases.reduce((turns, item) => turns + item.prompts.length, 0), 7);
  assert.equal(cases[2]?.prompts.length, 2);
});

test('summary keeps failures, unknown quality, and incomplete cost as unknown', () => {
  const summary = summarize([
    { case_id: 'a:0', status: 'completed', input_tokens: 10, model_requests: 2, correct_location: true, unsupported_conclusion: null },
    { case_id: 'b:0', status: 'failed', input_tokens: null, correct_location: false },
  ]);
  assert.equal(summary.failed, 1);
  assert.deepEqual(summary.correct_location, { assessed: 2, unassessed: 0, rate: 0.5 });
  assert.deepEqual(summary.unsupported_conclusion, { assessed: 0, unassessed: 2, rate: null });
  assert.deepEqual((summary.cost as any).input_tokens, { known_total: 10, unknown_turns: 1, total: null });
  assert.deepEqual((summary.cost as any).model_requests, { known_total: 2, unknown_turns: 1, total: null });
});

test('live evaluation identifies a provider quota exhaustion and leaves unrelated failures alone', () => {
  assert.equal(isProviderQuotaExhausted("You've reached your 5-hour usage limit. Your quota will reset later."), true);
  assert.equal(isProviderQuotaExhausted('HTTP 429: too many requests'), false);
  assert.equal(isProviderQuotaExhausted('Invalid API key'), false);
});

test('live evaluation stops after a provider quota response and records an incomplete artifact', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mastra-eval-quota-'));
  const dataset = join(directory, 'dataset.jsonl');
  const output = join(directory, 'result.json');
  const config = join(directory, 'model-config.json');
  const original = {
    mode: process.env.HARMONY_AGENT_MODE,
    modelConfig: process.env.HARMONY_AGENT_MODEL_CONFIG_FILE,
  };
  let requests = 0;
  const quotaMessage = "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends.";
  const server = createServer((_request, response) => {
    requests += 1;
    response.writeHead(429, { 'content-type': 'application/json' });
    response.end(JSON.stringify({ error: { message: quotaMessage } }));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    const address = server.address() as AddressInfo;
    await writeFile(dataset, `${JSON.stringify({ id: 'quota-case', prompts: ['one', 'two', 'three'], expected: [{}, {}, {}] })}\n`);
    await writeFile(config, JSON.stringify({
      provider: 'openai',
      model_name: 'test-model',
      base_url: `http://127.0.0.1:${address.port}/v1`,
      api_key: 'local-test-key',
      compatibility_mode: 'standard',
    }));
    process.env.HARMONY_AGENT_MODE = 'demo';
    process.env.HARMONY_AGENT_MODEL_CONFIG_FILE = config;

    const artifact = await runLive(dataset, output);
    assert.equal(requests, 1);
    assert.equal(artifact.complete, false);
    assert.equal(artifact.expected_turns, 3);
    assert.equal(artifact.stop_reason, 'provider_quota_exhausted');
    assert.equal(artifact.rows.length, 1);
    assert.equal(artifact.rows[0].status, 'failed');
  } finally {
    if (original.mode === undefined) delete process.env.HARMONY_AGENT_MODE;
    else process.env.HARMONY_AGENT_MODE = original.mode;
    if (original.modelConfig === undefined) delete process.env.HARMONY_AGENT_MODEL_CONFIG_FILE;
    else process.env.HARMONY_AGENT_MODEL_CONFIG_FILE = original.modelConfig;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(directory, { recursive: true, force: true });
  }
});

test('baseline requires matching model, dataset and ordered rows, and leaves unknown deltas null', () => {
  const summary = summarize([{ case_id: 'a:0', status: 'completed', input_tokens: 10 }]);
  const run = { model: { provider: 'test' }, dataset_sha256: 'same', rows: [{ case_id: 'a:0', status: 'completed', input_tokens: 10 }], summary };
  assert.equal(compare(run, run).cost_delta.input_tokens, 0);
  assert.equal(compare({ ...run, rows: [{ case_id: 'a:0', status: 'completed', input_tokens: null }] , summary: summarize([{ case_id: 'a:0', status: 'completed', input_tokens: null }]) }, run).cost_delta.input_tokens, null);
  assert.throws(() => compare({ ...run, model: 'different' }, run), /model/);
  assert.throws(() => compare({ ...run, rows: [] }, run), /ordered cases/);
});

test('live evaluation validates cases and fixture containment before requiring a configured provider', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mastra-eval-test-'));
  const dataset = join(directory, 'dataset.jsonl');
  const output = join(directory, 'out', 'latest.json');
  const originalMode = process.env.HARMONY_AGENT_MODE;
  const originalConfig = process.env.HARMONY_AGENT_MODEL_CONFIG_FILE;
  try {
    await writeFile(dataset, '{"id":"case-a","files":{"../../escape.ets":"x"},"prompts":["x"],"expected":[{}]}\n');
    await assert.rejects(runLive(dataset, output), /fixture path escapes/);
    await writeFile(dataset, '{"id":"case-a","prompts":["x"],"expected":[{}]}\n');
    process.env.HARMONY_AGENT_MODE = 'demo';
    process.env.HARMONY_AGENT_MODEL_CONFIG_FILE = join(directory, 'missing-model-config.json');
    await assert.rejects(runLive(dataset, output), /no configured model/);
    await assert.rejects(readFile(output), /./);
  } finally {
    if (originalMode === undefined) delete process.env.HARMONY_AGENT_MODE;
    else process.env.HARMONY_AGENT_MODE = originalMode;
    if (originalConfig === undefined) delete process.env.HARMONY_AGENT_MODEL_CONFIG_FILE;
    else process.env.HARMONY_AGENT_MODEL_CONFIG_FILE = originalConfig;
    await rm(directory, { recursive: true, force: true });
  }
});

test('live evaluation closes partially initialized runtime and removes scratch data on startup failure', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mastra-eval-startup-failure-'));
  const dataset = join(directory, 'dataset.jsonl');
  const invalidSkillsFile = join(directory, 'skills-file');
  const originalSkills = process.env.HARMONY_MASTRA_SKILLS_DIR;
  const before = new Set((await readdir(tmpdir())).filter((name) => name.startsWith('harmony-mastra-eval-')));
  try {
    await writeFile(dataset, '{"id":"case-a","prompts":["x"],"expected":[{}]}\n');
    await writeFile(invalidSkillsFile, 'not a directory');
    process.env.HARMONY_MASTRA_SKILLS_DIR = invalidSkillsFile;
    await assert.rejects(runLive(dataset, join(directory, 'result.json')), /ENOTDIR|not a directory/i);
    const after = (await readdir(tmpdir())).filter((name) => name.startsWith('harmony-mastra-eval-'));
    assert.deepEqual(after.filter((name) => !before.has(name)), []);
  } finally {
    if (originalSkills === undefined) delete process.env.HARMONY_MASTRA_SKILLS_DIR;
    else process.env.HARMONY_MASTRA_SKILLS_DIR = originalSkills;
    await rm(directory, { recursive: true, force: true });
  }
});

test('跨文件评测只计逐条引用的源码路径，旧基线新增指标保持未知', async () => {
  const { citedSourcePaths } = await import('../src/evaluation/live.js');
  const entry = {kind:'source',source:'mcp:read_project_file',id:'ev-a',cited:true,location:'src/Entry.ets:1'};
  assert.deepEqual([...citedSourcePaths([entry, {...entry,kind:'log',location:'Other.ets:1'},
    {...entry,cited:false,location:'Some.ets:1'}])], ['src/Entry.ets']);
  const raw = await readFile(new URL('../src/evaluation/datasets/investigation.jsonl', import.meta.url), 'utf8');
  assert.equal(parseDataset(raw).length,3);
  assert.throws(() => parseDataset(raw.replace('"required_sources":["Entry.ets"', '"required_sources":["Wrong.ets"')),/required_sources/);
  const rows = [{case_id:'q', peak_reads:2, source_coverage_pass:true}];
  const current = {rows,summary:summarize(rows)};
  assert.equal(compare(current,{rows,summary:{cost:{}}}).cost_delta.peak_reads,null);
});

test('版本值覆盖和追问质量分开统计，空断言不能自动得分', async () => {
  const raw = await readFile(new URL('../src/evaluation/datasets/claim-scope.jsonl', import.meta.url), 'utf8');
  const cases = parseDataset(raw);
  assert.deepEqual(cases[1]?.expected[0]?.required_terms, ['4.1.0', '4.2.0']);
  assert.throws(() => parseDataset(raw.replace('["4.1.0","4.2.0"]', '[]')), /required_terms/);
  assert.throws(() => parseDataset(raw.replace('["4.1.0","4.2.0"]', '[" "]')), /required_terms/);
  const summary = summarize([{ required_terms_pass: true }, { required_terms_pass: false }, {}]);
  assert.deepEqual(summary.required_terms_pass, { assessed: 2, unassessed: 1, rate: 0.5 });
  assert.deepEqual(summary.appropriate_clarification, { assessed: 0, unassessed: 3, rate: null });
});

test('逐题对比能识别总分不变时的退步，反向指标按证据不足的断言计错', async () => {
  const { hasEvaluationFailure } = await import('../src/evaluation/live.js');
  const rows = [
    { case_id:'a:0', status:'completed', source_coverage_pass:true, unsupported_conclusion:false, input_tokens:12 },
    { case_id:'a:1', status:'completed', source_coverage_pass:false, unsupported_conclusion:true, input_tokens:4 },
  ];
  const current = rows.map((row, i) => ({ ...row, source_coverage_pass: !!i, unsupported_conclusion: !i, input_tokens: 8 }));
  const paired = compare({ rows:current, summary:summarize(current) }, { rows, summary:summarize(rows) }).paired;
  assert.equal(paired.improved_turns, 1);
  assert.equal(paired.regressed_turns, 1);
  assert.deepEqual(paired.turns[0].regressions, ['source_coverage_pass', 'unsupported_conclusion']);
  assert.deepEqual(paired.turns[1].improvements, ['source_coverage_pass', 'unsupported_conclusion']);
  assert.equal(paired.turns[0].cost_delta.input_tokens, -4);
  assert.equal(paired.turns[1].cost_delta.input_tokens, 4);
  assert.equal(paired.turns[0].cost_delta.elapsed_ms, null);
  assert.equal(hasEvaluationFailure({ rows:[{ status:'completed', unsupported_conclusion:true }] }), true);
  assert.equal(hasEvaluationFailure({ rows:[{ status:'completed', unsupported_conclusion:null }] }), false);
});

test('丢失判分单列，拒绝把截断报告或重复轮次当作完整基线', async () => {
  const { hasEvaluationFailure } = await import('../src/evaluation/live.js');
  const rows = [{ case_id:'a:0', status:'completed', expected_verdict_pass:true }];
  const run = { rows, summary:summarize(rows) };
  const now = [{ case_id:'a:0', status:'completed', required_terms_pass:true }];
  const paired = compare({ rows:now, summary:summarize(now) }, run).paired;
  assert.deepEqual(paired.turns[0].lost_assessments, ['expected_verdict_pass']);
  assert.deepEqual(paired.turns[0].new_assessments, ['required_terms_pass']);
  assert.equal(paired.lost_assessment_turns, 1);
  assert.equal(paired.improved_turns + paired.regressed_turns, 0);
  assert.throws(() => compare({ ...run, complete:false }, run), /incomplete/);
  assert.throws(() => compare(run, { ...run, expected_turns:2 }), /incomplete/);
  const duplicated = { ...run, rows:[...rows,...rows] };
  assert.throws(() => compare(duplicated, duplicated), /unique IDs/);
  assert.equal(hasEvaluationFailure({ rows, complete:false }), true);
  assert.equal(hasEvaluationFailure({ rows, expected_turns:2 }), true);
  assert.equal(hasEvaluationFailure({ rows:[] }), true);
});

test('多端隔离夹具按实际平台校验，拒绝不存在的平台、空镜像和路径越界', async () => {
  const raw = await readFile(new URL('../src/evaluation/datasets/platform-evidence.jsonl', import.meta.url), 'utf8');
  const cases = parseDataset(raw);
  assert.deepEqual(cases[0].expected[0].required_platforms, ['harmony','android','ios']);
  assert.throws(() => parseDataset(raw.replace('"ios"]', '"other"]')), /required_platforms/);
  assert.throws(() => parseDataset(raw.replace('"ios"]', '"android"]')), /required_platforms/);
  assert.throws(() => parseDataset(raw.replace('"Route.ts"', '"../Route.ts"')), /unsafe fixture/);
  const item = { ...cases[0], platform_files:{ ...cases[0].platform_files, ios:{} } };
  assert.throws(() => parseDataset(JSON.stringify(item)), /files must map/);
  assert.throws(() => parseDataset(JSON.stringify({ ...item, files:{} })), /platform_files/);
  assert.equal((summarize([{ platform_coverage_pass:false }]).platform_coverage_pass as { rate:number }).rate, 0);
});

test('多轮评测按轮统计禁止出现的历史信息，未评测轮不计入通过率', async () => {
  const raw = await readFile(new URL('../src/evaluation/datasets/topic-switch.jsonl', import.meta.url), 'utf8');
  const cases = parseDataset(raw);
  assert.equal(cases.flatMap(item => item.prompts).length, 8);
  assert.throws(() => parseDataset(raw.replace('["MANGO91"]', '[" "]')), /forbidden_terms/);
  const summary = summarize([{ forbidden_terms_pass:false }, { forbidden_terms_pass:true }, {}]);
  assert.deepEqual(summary.forbidden_terms_pass, { assessed:2, unassessed:1, rate:0.5 });
});

test('按完整日志行单独计分，未引用、非目标行、未解析和跨题归档不能得分', async () => {
  const {missingLogLines} = await import('../src/evaluation/live.js');
  const {ObservationRegistry} = await import('../src/diagnosis/observations.js');
  const {ChatMessageSchema} = await import('../src/domain/schemas.js');
  const {investigationFor} = await import('../src/diagnosis/investigation.js');
  const lines = ['ERROR requestId=A DENIED','INFO requestId=B SENT'];
  const question = '对比线上 requestId=A 和 requestId=B\n'+lines.join('\n');
  const item = {id:'case',prompts:[question],expected:[{required_log_lines:lines}]};
  assert.equal(parseDataset(JSON.stringify(item)).length,1);
  for (const required_log_lines of [[],[lines[0],lines[0]],['INFO requestId=B']]) {
    assert.throws(()=>parseDataset(JSON.stringify({...item,expected:[{required_log_lines}]})),/required_log_lines/);
  }
  const registry = new ObservationRegistry({inputTexts:[question]});
  registry.capture('parse_hilog',{log_text:lines.join('\n')},{
    error_lines:[{line:1,excerpt:lines[0]}],request_lines:[{line:2,excerpt:lines[1]}],
  });
  const [a,b] = registry.entries.keys();
  const message = ChatMessageSchema.parse({role:'assistant',content:'判定：已定位\n'+b});
  message.investigation = investigationFor({questionId:'q',message,original:{},current:{evidence_state:registry.snapshot()},
    initialIds:new Set(),verdict:'located'});
  assert.deepEqual(missingLogLines(lines,registry.snapshot(),message),[0]);
  assert.deepEqual(missingLogLines(lines,{...registry.snapshot(),active_ids:[a]},message),[0,1]);
  assert.deepEqual(missingLogLines(lines,{},message),[0,1]);
  assert.deepEqual(summarize([{log_line_coverage_pass:false},{}]).log_line_coverage_pass,{assessed:1,unassessed:1,rate:0});
});

test('逐端核对实际交付并引用的源码行，不用搜索、其他平台、未读页和历史归档补齐', async () => {
  const { missingPlatformLines, hasEvaluationFailure } = await import('../src/evaluation/live.js');
  const { ChatMessageSchema } = await import('../src/domain/schemas.js');
  const raw = await readFile(new URL('../src/evaluation/datasets/caller-pages.jsonl', import.meta.url),'utf8');
  const sample = parseDataset(raw)[0]!;
  const first = sample.expected[0]!.required_platform_lines![0]!;
  for (const bad of [[],[first,first],[{...first,line:0}],[{...first,line:23}],[{...first,line:137}],
      [{...first,platform:'ios'}],[{...first,path:'Other.ets'}]]) {
    assert.throws(()=>parseDataset(JSON.stringify({...sample,expected:[{required_platform_lines:bad}]})),/required_platform_lines/);
  }
  const entries = [1,51,51,51].map((start,i)=>({
    id:'ev-'+String(i).repeat(16),kind:'source',source:i===2?'mcp:search_project_text':'mcp:read_project_file',
    location:'List.ets:'+start,cited:i!==1,observation_context:{delivered_end_line:start+30},
  }));
  const info = ChatMessageSchema.parse({role:'assistant',content:'报告',investigation:{
    question_id:'q',scope:{platform:'harmony',version:null,build:null},verdict:'located',validation:'accepted',
    evidence:entries, platforms:[{platform:'harmony',version:null,build:null,evidence_ids:entries.slice(0,3).map(e=>e.id)}],
    facts:[],fact_evidence:[],hypotheses:[],gaps:[],next_checks:[],scope_changed:false,
  }}).investigation!;
  const last = {...first,line:73};
  assert.deepEqual(missingPlatformLines([first,last],{entries},info),[last]);
  info.evidence[1]!.cited = true;
  assert.deepEqual(missingPlatformLines([first,last],{entries},info),[]);
  assert.deepEqual(missingPlatformLines([last],{entries,active_ids:[entries[0]!.id]},info),[last]);
  assert.equal(hasEvaluationFailure({rows:[{status:'completed',platform_line_coverage_pass:false}]}),true);
});

test('逐平台按文件查覆盖，其他端同名文件或未引用的读取均不能补齐', async () => {
  const {missingPlatformSources,hasEvaluationFailure} = await import('../src/evaluation/live.js');
  const raw = await readFile(new URL('../src/evaluation/datasets/client-comparison.jsonl', import.meta.url),'utf8');
  const cases = parseDataset(raw);
  const example = cases[1]!;
  const required = example.expected[0]!.required_platform_sources!;
  for (const files of [{}, {ios:[]}, {ios:['Other.ts']}, {ios:['Api.ts','Api.ts']}, {other:['Entry.ts']}]) {
    assert.throws(()=>parseDataset(JSON.stringify({...example,expected:[{required_platform_sources:files}]})),/required_platform_sources/);
  }
  const {ChatMessageSchema} = await import('../src/domain/schemas.js');
  const message = ChatMessageSchema.parse({role:'assistant',content:'报告',investigation:{
    question_id:'q',scope:{platform:'android',version:null,build:null},verdict:'located',validation:'accepted',
    evidence:['Entry.ts','Api.ts','Entry.ts','Api.ts'].map((path,i)=>({
      id:'ev-'+String(i).repeat(16),kind:'source',source:'mcp:read_project_file',location:path+':1',cited:i!==3,
    })), platforms:['android','ios'].map((platform,i)=>({platform,version:null,build:null,
      evidence_ids:[0,1].map(n=>'ev-'+String(i*2+n).repeat(16))})),facts:[],fact_evidence:[],hypotheses:[],gaps:[],next_checks:[],scope_changed:false,
  }});
  assert.deepEqual(missingPlatformSources(required,message.investigation),[
    {platform:'harmony',path:'Entry.ts'},{platform:'harmony',path:'Api.ts'},{platform:'ios',path:'Api.ts'},
  ]);
  message.investigation!.evidence[0]!.source = 'mcp:search_project_text';
  assert.deepEqual(missingPlatformSources({android:['Entry.ts']},message.investigation),[
    {platform:'android',path:'Entry.ts'},
  ]);
  assert.equal(hasEvaluationFailure({rows:[{status:'completed',platform_source_coverage_pass:false}]}),true);
});

test('summary exposes source read validation observation counters', () => {
  const summary = summarize([{
    status: 'completed',
    source_read_validation_triggers: 2,
    source_read_validation_retries: 1,
    source_read_validation_recovered: 1,
    source_read_validation_fallbacks: 0,
  }]);
  assert.deepEqual((summary.cost as any).source_read_validation_triggers, { known_total: 2, unknown_turns: 0, total: 2 });
  assert.deepEqual((summary.cost as any).source_read_validation_retries, { known_total: 1, unknown_turns: 0, total: 1 });
  assert.deepEqual((summary.cost as any).source_read_validation_recovered, { known_total: 1, unknown_turns: 0, total: 1 });
  assert.deepEqual((summary.cost as any).source_read_validation_fallbacks, { known_total: 0, unknown_turns: 0, total: 0 });
});

test('summary exposes search AST candidate observation counters', () => {
  const summary = summarize([{
    status: 'completed',
    navigation_candidate_eligible: 1,
    navigation_candidate_attached: 1,
    navigation_candidate_followed_by_read: 1,
    navigation_candidate_used_in_answer: 1,
    navigation_candidate_rejected_or_ignored: 0,
    navigation_candidate_chars: 1140,
    navigation_candidate_token_estimate: 285,
  }]);
  for (const [key, expected] of [
    ['navigation_candidate_eligible', 1],
    ['navigation_candidate_attached', 1],
    ['navigation_candidate_followed_by_read', 1],
    ['navigation_candidate_used_in_answer', 1],
    ['navigation_candidate_rejected_or_ignored', 0],
    ['navigation_candidate_chars', 1140],
    ['navigation_candidate_token_estimate', 285],
  ] as const) {
    assert.deepEqual((summary.cost as any)[key], { known_total: expected, unknown_turns: 0, total: expected });
  }
});

test('summary exposes navigation planning observation counters', () => {
  const summary = summarize([{
    status: 'completed',
    navigation_suggested: 1,
    navigation_called: 1,
    navigation_result_nonempty: 1,
    navigation_followed_by_read: 1,
    navigation_claim_used: 1,
    navigation_fallback_to_text: 0,
  }]);
  for (const [key, expected] of [
    ['navigation_suggested', 1],
    ['navigation_called', 1],
    ['navigation_result_nonempty', 1],
    ['navigation_followed_by_read', 1],
    ['navigation_claim_used', 1],
    ['navigation_fallback_to_text', 0],
  ] as const) {
    assert.deepEqual((summary.cost as any)[key], { known_total: expected, unknown_turns: 0, total: expected });
  }
});

test('summary exposes server consult observation counters', () => {
  const summary = summarize([{
    status: 'completed',
    server_consult_required: 1,
    server_consult_called: 1,
    server_consult_recovered: 1,
    server_consult_fallbacks: 0,
    server_claim_downgraded: 1,
    server_claim_without_remote_evidence: 1,
  }]);
  for (const [key, expected] of [
    ['server_consult_required', 1],
    ['server_consult_called', 1],
    ['server_consult_recovered', 1],
    ['server_consult_fallbacks', 0],
    ['server_claim_downgraded', 1],
    ['server_claim_without_remote_evidence', 1],
  ] as const) {
    assert.deepEqual((summary.cost as any)[key], { known_total: expected, unknown_turns: 0, total: expected });
  }
});
