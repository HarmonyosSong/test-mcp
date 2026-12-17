import assert from 'node:assert/strict';
import test from 'node:test';
import { ATTEMPT_CATEGORY_LABEL, attemptCategoryLabel, attemptWhy, caseFormToEvalCase, extractFirstUserQuestion, extractTraceFromAiEntries, extractTraceFromTraceJson, formatElapsed, formatLocatedReview, formatPercent, isSavableFinalMessage, parseFinalVerdict, suggestBadcaseId, suggestCaseId, summarizeAttemptCategories } from '../src/eval-lab/utils.ts';

/** eval-lab 页面纯函数（Task 4）：表单 → EvalCase 序列化、指标展示格式化。 */

test('caseFormToEvalCase：空可选字段省略、key_facts 按行拆分去空行', () => {
  const full = caseFormToEvalCase({
    id: 'case-a',
    question: '  学而思安卓 7.106 闪退  ',
    platform: 'android',
    version: '7.106.0',
    platforms_text: '',
    verdict: '已定位',
    root_cause: 'X 空指针',
    key_facts_text: '事实一\n\n事实二\n',
    trace_text: '',
    evidence_conflicts_text: '',
    evidence_valid_until: '2099-01-01',
  });
  assert.deepEqual(full, {
    id: 'case-a',
    question: '学而思安卓 7.106 闪退',
    expected_scope: { platform: 'android', version: '7.106.0' },
    gold: { verdict: '已定位', root_cause: 'X 空指针', key_facts: ['事实一', '事实二'] },
    evidence_valid_until: '2099-01-01',
  });

  const minimal = caseFormToEvalCase({
    id: 'case-b',
    question: '问题',
    platform: '',
    version: '',
    platforms_text: '',
    verdict: '',
    root_cause: '根因',
    key_facts_text: '',
    trace_text: '',
    evidence_conflicts_text: '',
    evidence_valid_until: '',
  });
  assert.deepEqual(minimal, {
    id: 'case-b',
    question: '问题',
    gold: { root_cause: '根因', key_facts: [] },
  });
});

test('caseFormToEvalCase：只填 platform 不填 version 也只带 platform', () => {
  const result = caseFormToEvalCase({
    id: 'case-c',
    question: '问题',
    platform: 'android',
    version: ' ',
    platforms_text: '',
    verdict: '',
    root_cause: '根因',
    key_facts_text: '',
    trace_text: '',
    evidence_conflicts_text: '',
    evidence_valid_until: '',
  });
  assert.deepEqual(result.expected_scope, { platform: 'android' });
});

test('formatPercent / formatElapsed 展示格式化', () => {
  assert.equal(formatPercent(0.6), '60%');
  assert.equal(formatPercent(0.255), '25.5%');
  assert.equal(formatPercent(1), '100%');
  assert.equal(formatElapsed(137235), '2分17秒');
  assert.equal(formatElapsed(9500), '9.5秒');
  assert.equal(formatElapsed(800), '0.8秒');
});

test('caseFormToEvalCase：platforms 逗号/空白分隔进 expected_scope；trace 按行拆分去空行、空则省略', () => {
  const result = caseFormToEvalCase({
    id: 'm1',
    question: '对比三端登录续期',
    platform: '',
    version: '',
    platforms_text: 'harmony, android  ios',
    verdict: '',
    root_cause: '根因',
    key_facts_text: '',
    trace_text: 'prepare_source 绑 android\n\nprepare_source 对照绑 ios\n',
    evidence_conflicts_text: JSON.stringify([{ id: 'versions', description: '版本不一致', observation_a: 'a', observation_b: 'b' }]),
    evidence_valid_until: '',
  });
  assert.deepEqual(result.expected_scope, { platforms: ['harmony', 'android', 'ios'] });
  assert.deepEqual(result.gold.trace, ['prepare_source 绑 android', 'prepare_source 对照绑 ios']);
  assert.deepEqual(result.gold.evidence_conflicts, [{ id: 'versions', description: '版本不一致', observation_a: 'a', observation_b: 'b' }]);

  const noTrace = caseFormToEvalCase({
    id: 'm2', question: 'q', platform: '', version: '', platforms_text: '', verdict: '',
    root_cause: 'r', key_facts_text: '', trace_text: '', evidence_conflicts_text: '', evidence_valid_until: '',
  });
  assert.equal(noTrace.gold.trace, undefined);
  assert.equal(noTrace.expected_scope, undefined);
});

test('extractTraceFromTraceJson：提取终稿成功步骤（带关键参数白名单），排除协查消息与失败步骤，截断参数退回裸工具名', () => {
  const trace = JSON.stringify({
    case_id: 'c1',
    conversation: {
      messages: [
        { role: 'user', content: '对比三端' },
        {
          role: 'assistant', content: '判定：信息查询', status: 'completed',
          steps: [
            { tool: 'prepare_source', status: 'completed', arguments_summary: '{"platform":"android"}' },
            { tool: 'prepare_source', status: 'failed', arguments_summary: '{"platform":"harmony"}' },
            { tool: 'read_project_file', status: 'completed', arguments_summary: '{"path":"src/a.ts","target":"compare"}' },
            { tool: 'query_logs', status: 'completed', arguments_summary: '{"limit":5}' },
            { tool: 'prepare_source', status: 'completed', arguments_summary: '{"platform":"ios","hint":"很长被截断…' },
          ],
        },
        { role: 'assistant', content: '【服务端协查结果】…', status: 'completed' },
      ],
    },
    outcome: {},
  });
  assert.deepEqual(extractTraceFromTraceJson(trace), [
    'prepare_source(platform=android)',
    'read_project_file(path=src/a.ts target=compare)',
    'query_logs',
    'prepare_source',
  ]);
});

test('extractTraceFromTraceJson：坏 JSON / 无终稿 / 无成功步骤分别抛中文错误', () => {
  assert.throws(() => extractTraceFromTraceJson('not json'), /合法 JSON/);
  assert.throws(() => extractTraceFromTraceJson('{"conversation":{"messages":[]}}'), /终稿/);
  assert.throws(
    () => extractTraceFromTraceJson(JSON.stringify({ conversation: { messages: [{ role: 'assistant', content: 'x', status: 'completed', steps: [] }] } })),
    /没有成功的工具调用/,
  );
});

test('extractTraceFromTraceJson：AI 调试面板导出格式——倒序轮次转正序、event 条目排除、失败工具过滤、孤儿工具带上', () => {
  const aiExport = JSON.stringify([
    // 导出入口按时间倒序：最新一轮在前
    {
      summary: { ts: '2026-12-04T10:05:00Z', trace_id: 't2' },
      detail: {
        trace_id: 't2',
        steps: [
          { step_index: 2, tools: [{ name: 'read_project_file', success: true, input_preview: '{"path":"src/b.ts","target":"compare"}' }] },
          { step_index: 1, tools: [{ name: 'prepare_source', success: true, input_preview: '{"platform":"ios"}' }] },
        ],
      },
    },
    {
      summary: { ts: '2026-12-04T10:00:00Z', trace_id: 't1' },
      detail: {
        trace_id: 't1',
        steps: [
          { step_index: 1, tools: [
            { name: 'prepare_source', success: true, input_preview: '{"platform":"android"}' },
            { name: 'search_project_text', success: false, input_preview: '{"query":"TokenRefresher"}' },
          ] },
        ],
        orphan_tools: [{ name: 'query_logs', success: null, input_preview: '{"limit":5}' }],
      },
    },
    { summary: { ts: '2026-12-04T10:06:00Z', trace_id: 'e1' }, detail: { entry_type: 'event', kind: 'compass_followup_sent' } },
  ]);
  assert.deepEqual(extractTraceFromTraceJson(aiExport), [
    '【第 1 轮】',
    'prepare_source(platform=android)',
    'query_logs',
    '【第 2 轮】',
    'prepare_source(platform=ios)',
    'read_project_file(path=src/b.ts target=compare)',
  ]);
});

test('extractTraceFromTraceJson：无法识别的结构 → 报支持的两种格式', () => {
  assert.throws(() => extractTraceFromTraceJson('{"foo":1}'), /支持的格式/);
});

test('extractTraceFromTraceJson：真实导出格式的参数键（relative_path/class_name/name）与字符串 "null" 过滤', () => {
  const aiExport = JSON.stringify([
    {
      summary: { ts: '2026-11-27T02:31:46Z', trace_id: 't1', entry_type: 'trace' },
      detail: {
        trace_id: 't1',
        steps: [
          { step_index: 0, tools: [
            { name: 'load_skill', success: true, input_preview: '{"name":"query-platform-logs"}' },
            { name: 'read_project_file', success: true, input_preview: '{"relative_path":"app/build.gradle","start_line":455,"target":"incident"}' },
            { name: 'decompile_binary', success: true, input_preview: '{"class_name":"null","search":"cmb.pb"}' },
          ] },
        ],
      },
    },
  ]);
  assert.deepEqual(extractTraceFromTraceJson(aiExport), [
    'load_skill(name=query-platform-logs)',
    'read_project_file(relative_path=app/build.gradle target=incident)',
    'decompile_binary(search=cmb.pb)',
  ]);
});

test('extractTraceFromAiEntries：直接吃 AI trace 条目数组（badcase 导入路径复用）', () => {
  const entries = [
    { summary: { ts: '2026-12-01T10:00:00Z' }, detail: { steps: [
      { step_index: 0, tools: [{ name: 'prepare_source', success: true, input_preview: '{"platform":"harmony"}' }] },
    ] } },
  ];
  assert.deepEqual(extractTraceFromAiEntries(entries), ['prepare_source(platform=harmony)']);
});

test('suggestBadcaseId：badcase-反馈日期-会话短码，符合题 id 正则', () => {
  const id = suggestBadcaseId('conv-032f1cebe5', '2026-12-04T08:52:40Z');
  assert.equal(id, 'badcase-20261204-032f1cebe5');
  assert.match(id, /^[A-Za-z0-9][A-Za-z0-9._-]*$/);
  // 无 conv- 前缀的 id 也稳
  assert.match(suggestBadcaseId('abc123', '2026-01-01T00:00:00Z'), /^badcase-20260101-abc123$/);
});

test('summarizeAttemptCategories：按归因分类计数（保持固定顺序）', () => {
  const attempt = (category) => ({
    case_id: 'case-a',
    success: category === 'success',
    failure_category: category,
    verdict: null,
    judge_status: 'ok',
    rule_failures: [],
    judge_reason: null,
    judge_error: null,
    unsupported_claims: [],
    steps: [],
    elapsed_ms: 0,
  });
  const summary = summarizeAttemptCategories([
    attempt('success'), attempt('success'), attempt('rule'), attempt('judge_fail'),
    attempt('judge_error'), attempt('incomplete'), attempt('rule'),
  ]);
  assert.deepEqual(summary, [
    { category: 'success', count: 2 },
    { category: 'rule', count: 2 },
    { category: 'judge_fail', count: 1 },
    { category: 'judge_error', count: 1 },
    { category: 'incomplete', count: 1 },
  ]);
});

test('ATTEMPT_CATEGORY_LABEL：归因分类中文标签齐全', () => {
  assert.deepEqual(ATTEMPT_CATEGORY_LABEL, {
    success: '成功',
    rule: '规则门失败',
    judge_fail: 'judge 判失败',
    judge_error: 'judge 调用失败',
    incomplete: '诊断未完成',
  });
});

test('attemptWhy：旧服务响应缺归因字段时不崩（返回空详情）', () => {
  // 旧版 runtime 的 attempts 没有 rule_failures/judge_reason/judge_error/unsupported_claims，
  // 前端直接 .length 会白屏——helper 必须容错。
  const legacy = { case_id: 'case-a', success: false, verdict: null, judge_status: 'judge_error', steps: [], elapsed_ms: 0 };
  assert.deepEqual(attemptWhy(legacy), {
    rule_failures: [],
    judge_error: null,
    judge_reason: null,
    unsupported_claims: [],
    evidence_conflicts: [],
  });
  const full = {
    ...legacy,
    rule_failures: ['缺 android'],
    judge_error: 'HTTP 502',
    judge_reason: '方向相反',
    unsupported_claims: [{ claim: '编造约定', why: 'gold 无' }],
    evidence_conflicts: [{ conflict_id: 'v1', preserved: false, reason: '漏掉一侧' }],
  };
  assert.deepEqual(attemptWhy(full), {
    rule_failures: ['缺 android'],
    judge_error: 'HTTP 502',
    judge_reason: '方向相反',
    unsupported_claims: [{ claim: '编造约定', why: 'gold 无' }],
    evidence_conflicts: [{ conflict_id: 'v1', preserved: false, reason: '漏掉一侧' }],
  });
});

test('attemptCategoryLabel：未知归因分类兜底为成功/失败（旧服务无 failure_category）', () => {
  assert.equal(attemptCategoryLabel({ success: true }), '成功');
  assert.equal(attemptCategoryLabel({ success: false }), '失败');
  assert.equal(attemptCategoryLabel({ success: false, failure_category: 'rule' }), '规则门失败');
});

test('suggestCaseId：case-<日期>-<会话短码>，conv- 前缀剔除', () => {
  assert.equal(suggestCaseId('conv-032f1cebe5', new Date('2026-12-08T10:00:00Z')), 'case-20261208-032f1cebe5');
});

test('extractFirstUserQuestion：【当前提问】提取；>500 字符不截断；无用户消息返回空', () => {
  const long = 'x'.repeat(600);
  assert.equal(extractFirstUserQuestion([{ role: 'user', content: `群聊包装【当前提问】${long}` }]), long);
  assert.equal(extractFirstUserQuestion([{ role: 'assistant', content: 'x' }]), '');
  assert.equal(extractFirstUserQuestion([{ role: 'user', content: '  普通提问  ' }]), '普通提问');
});

test('parseFinalVerdict：五词全认；（初步）排除；无锚点 null', () => {
  assert.equal(parseFinalVerdict('判定：信息查询\n…'), '信息查询');
  assert.equal(parseFinalVerdict('判定: 已定位 （初步）'), null);
  assert.equal(parseFinalVerdict('没有锚点'), null);
  for (const term of ['已定位', '可能定位', '证据不足', '工具异常', '信息查询']) {
    assert.equal(parseFinalVerdict(`判定：${term}`), term);
  }
});

test('isSavableFinalMessage：completed+五词锚点才 true；streaming/failed/协查/初步全 false', () => {
  const ok = { role: 'assistant', status: 'completed', content: '判定：信息查询' };
  assert.equal(isSavableFinalMessage(ok), true);
  assert.equal(isSavableFinalMessage({ ...ok, status: 'streaming' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, status: 'failed' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, content: '【服务端协查结果】\n判定：已定位' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, content: '判定：已定位（初步）' }), false);
  assert.equal(isSavableFinalMessage({ ...ok, role: 'user' }), false);
});

test('CASE_VERDICT_OPTIONS：五词表与判定锚点同源', async () => {
  const { CASE_VERDICT_OPTIONS } = await import('../src/eval-lab/utils.ts');
  assert.deepEqual([...CASE_VERDICT_OPTIONS], ['已定位', '可能定位', '证据不足', '工具异常', '信息查询']);
});

test('traceNoteForExtractError：零成功步骤不支去导出上传；网络/其他错误才是拉取失败', async () => {
  const { traceNoteForExtractError } = await import('../src/eval-lab/utils.ts');
  const noSteps = traceNoteForExtractError(new Error('导出里没有成功的工具调用步骤'));
  assert.ok(noSteps.includes('无成功工具步骤'), noSteps);
  assert.ok(!noSteps.includes('导出上传'), '零步骤时导出上传同样为空，不得误导');
  const network = traceNoteForExtractError(new Error('fetch failed'));
  assert.ok(network.includes('拉取失败'), network);
  assert.ok(traceNoteForExtractError('字符串错误').includes('拉取失败'));
});

// ---- api 层 ETag/If-Match 接线（spec §6.1：网页与 MCP 都走乐观锁约定） ----
// stub globalThis.fetch：捕获请求（url/method/headers），返回可控 Response。
// authenticatedFetch 会把 headers 归一成 Headers 实例，断言用 headers.get。

function stubFetch(t, respond) {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init) => {
    calls.push({ url: String(input), init });
    return respond(calls.length - 1);
  };
  t.after(() => {
    globalThis.fetch = realFetch;
  });
  return calls;
}

const CASE_PAYLOAD = { id: 'case-a', question: '问题', gold: { root_cause: '根因', key_facts: [] } };

test('fetchCases：暴露响应 ETag（供后续 If-Match）；无 ETag 头 → null', async (t) => {
  const { fetchCases } = await import('../src/eval-lab/api.ts');
  const calls = stubFetch(t, () => new Response(
    JSON.stringify({ cases: [], skipped: [] }),
    { status: 200, headers: { ETag: '"hash-1"' } },
  ));
  const result = await fetchCases('a.yaml');
  assert.deepEqual(result.cases, []);
  assert.deepEqual(result.skipped, []);
  assert.equal(result.etag, '"hash-1"');
  assert.ok(calls[0].url.endsWith('/api/eval-lab/datasets/a.yaml/cases'));

  globalThis.fetch = async () => new Response(JSON.stringify({ cases: [], skipped: [] }), { status: 200 });
  const noEtag = await fetchCases('a.yaml');
  assert.equal(noEtag.etag, null);
});

test('updateCase：带 ifMatch → If-Match 头原样透传；不带 → 无 If-Match 头', async (t) => {
  const { updateCase } = await import('../src/eval-lab/api.ts');
  const calls = stubFetch(t, () => new Response(JSON.stringify({ case: CASE_PAYLOAD }), { status: 200 }));
  await updateCase('a.yaml', 'case-a', CASE_PAYLOAD, '"hash-1"');
  assert.equal(calls[0].init.method, 'PUT');
  assert.ok(calls[0].url.endsWith('/api/eval-lab/datasets/a.yaml/cases/case-a'));
  assert.equal(calls[0].init.headers.get('If-Match'), '"hash-1"');

  await updateCase('a.yaml', 'case-a', CASE_PAYLOAD);
  assert.equal(calls[1].init.headers.get('If-Match'), null);
});

test('deleteCase：带 ifMatch → If-Match 头原样透传；不带 → 无 If-Match 头', async (t) => {
  const { deleteCase } = await import('../src/eval-lab/api.ts');
  const calls = stubFetch(t, () => new Response(JSON.stringify({ ok: true }), { status: 200 }));
  await deleteCase('a.yaml', 'case-a', '"hash-1"');
  assert.equal(calls[0].init.method, 'DELETE');
  assert.equal(calls[0].init.headers.get('If-Match'), '"hash-1"');

  await deleteCase('a.yaml', 'case-a');
  assert.equal(calls[1].init.headers.get('If-Match'), null);
});

test('api 错误携带 HTTP status：409 可被页面识别为乐观锁冲突（服务端原消息保留）', async (t) => {
  const { updateCase } = await import('../src/eval-lab/api.ts');
  stubFetch(t, () => new Response(
    JSON.stringify({ error: '题目已被他人修改，请重取再改' }),
    { status: 409, headers: { 'Content-Type': 'application/json' } },
  ));
  await assert.rejects(
    () => updateCase('a.yaml', 'case-a', CASE_PAYLOAD, '"old"'),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.message, '题目已被他人修改，请重取再改');
      return true;
    },
  );
});

test('syncPull：POST /eval-lab/sync-pull，返回同步统计；400 透传服务端消息', async (t) => {
  const { syncPull } = await import('../src/eval-lab/api.ts');
  const calls = stubFetch(t, () => new Response(
    JSON.stringify({ sync: { files: [{ file: 'seed.yaml', case_count: 3 }] } }),
    { status: 200 },
  ));
  const result = await syncPull();
  assert.deepEqual(result.files, [{ file: 'seed.yaml', case_count: 3 }]);
  assert.ok(calls[0].url.endsWith('/api/eval-lab/sync-pull'));
  assert.equal(calls[0].init.method, 'POST');

  globalThis.fetch = async () => new Response(JSON.stringify({ error: '未配置 EVAL_REMOTE_BASE_URL/EVAL_SERVICE_TOKEN，无法从线上同步' }), { status: 400 });
  await assert.rejects(syncPull(), /未配置/);
});

// ---- 日志 fixture 捕获/摘要（Task 5：建题自动捕获接线的 api 层） ----

test('captureLogFixtures：POST capture-log-fixtures，body 为 {conversation_id}，返回 fixtures 计数', async (t) => {
  const { captureLogFixtures } = await import('../src/eval-lab/api.ts');
  const captureResult = { fixtures: { entries: [{ tool: 'query_logs' }], full_count: 1, truncated_count: 2, dropped_count: 1 } };
  const calls = stubFetch(t, () => new Response(JSON.stringify(captureResult), { status: 200 }));
  const result = await captureLogFixtures('a.yaml', 'case-a', 'conv-1');
  assert.ok(calls[0].url.endsWith('/api/eval-lab/datasets/a.yaml/cases/case-a/capture-log-fixtures'));
  assert.equal(calls[0].init.method, 'POST');
  assert.deepEqual(JSON.parse(calls[0].init.body), { conversation_id: 'conv-1' });
  assert.deepEqual(result, captureResult);
});

test('captureLogFixtures：503 透传服务端消息并携带 status（保存后 fire-and-forget 仅提示用）', async (t) => {
  const { captureLogFixtures } = await import('../src/eval-lab/api.ts');
  stubFetch(t, () => new Response(
    JSON.stringify({ error: '会话观测数据未接入（eval-lab 模块未配置 observabilityDir/offloadDir）' }),
    { status: 503 },
  ));
  await assert.rejects(
    () => captureLogFixtures('a.yaml', 'case-a', 'conv-1'),
    (error) => {
      assert.equal(error.status, 503);
      assert.equal(error.message, '会话观测数据未接入（eval-lab 模块未配置 observabilityDir/offloadDir）');
      return true;
    },
  );
});

test('fetchFixtureSummary：GET log-fixtures；有 fixture 返回摘要，无 fixture 返回 null', async (t) => {
  const { fetchFixtureSummary } = await import('../src/eval-lab/api.ts');
  const summary = { full_count: 3, truncated_count: 1, dropped_count: 0, captured_at: '2026-12-10T08:00:00Z' };
  const calls = stubFetch(t, (index) => new Response(
    JSON.stringify({ fixtures: index === 0 ? summary : null }),
    { status: 200 },
  ));
  const hit = await fetchFixtureSummary('a.yaml', 'case-a');
  assert.ok(calls[0].url.endsWith('/api/eval-lab/datasets/a.yaml/cases/case-a/log-fixtures'));
  assert.equal(calls[0].init.method ?? 'GET', 'GET');
  assert.deepEqual(hit.fixtures, summary);

  const miss = await fetchFixtureSummary('a.yaml', 'case-b');
  assert.equal(miss.fixtures, null);
});

test('评测题绑定所选答案的原问，空轮次分隔不算有效轨迹', async () => {
  const { questionForAnswer } = await import('../src/eval-lab/utils.ts');
  const msgs = ['Q1','A1','Q2','A2'].map(id => ({ id, content: id, role: id.startsWith('Q') ? 'user' : 'assistant' }));
  assert.equal(questionForAnswer(msgs, 'A2'), 'Q2');
  assert.equal(questionForAnswer(msgs, 'A1', 'Q1'), 'Q1');
  assert.equal(questionForAnswer(msgs, 'A1', 'Q2'), '');
  assert.throws(() => extractTraceFromAiEntries([{detail:{steps:[]}},{detail:{steps:[]}}]), /没有成功/);
});

test('已定位复核区分未评估和零风险标记，兼容旧报告', () => {
  assert.equal(formatLocatedReview(undefined), '');
  assert.equal(formatLocatedReview({ total: 0, assessed: 0, flagged: 0, rate: null }), '');
  assert.equal(formatLocatedReview({ total: 3, assessed: 0, flagged: 0, rate: null }), '已定位待复核 暂无有效样本 · 有效判分 0/3');
  assert.equal(formatLocatedReview({ total: 3, assessed: 2, flagged: 0, rate: 0 }), '已定位待复核 0/2（0%） · 有效判分 2/3');
  assert.equal(formatLocatedReview({ total: 5, assessed: 3, flagged: 1, rate: 1/3 }), '已定位待复核 1/3（33.3%） · 有效判分 3/5');
});

test('冲突标注误填对象时阻止提交，避免静默清空原标注', () => {
  const form = { id: 'case', question: 'q', platform: '', version: '', platforms_text: '', verdict: '',
    root_cause: 'r', key_facts_text: '', trace_text: '', evidence_valid_until: '' };
  const conflict = { id: 'version', description: '版本不同', observation_a: 'A', observation_b: 'B' };
  for (const invalid of ['{}', 'null', 'false', JSON.stringify(conflict)]) {
    assert.throws(() => caseFormToEvalCase({ ...form, evidence_conflicts_text: invalid }), /JSON 数组/);
  }
  assert.deepEqual(caseFormToEvalCase({ ...form, evidence_conflicts_text: JSON.stringify([conflict]) }).gold.evidence_conflicts, [conflict]);
});

test('草稿只采用会话、回答和时间均匹配的反馈', async () => {
  const { matchesDraftSource } = await import('../src/eval-lab/utils.ts');
  const source = { conversation_id: 'c', message_id: 'a', feedback_at: 'now' };
  assert.equal(matchesDraftSource(source, { ...source, actual_cause: '原因' }), true);
  for (const key of Object.keys(source)) assert.equal(matchesDraftSource(source, { ...source, [key]: 'other' }), false);
  assert.equal(matchesDraftSource(source, { ...source, message_id: undefined }), false);
});
