import assert from 'node:assert/strict';
import test from 'node:test';

import { buildJudgePrompt, judgeReport, type JudgeInput } from '../src/judge.js';

/** judge（Task 3）：qwen4-max 结构化评分、重试、judge_error；fetcher 全替身不触网。 */

const INPUT: JudgeInput = {
  question: '用户反馈学而思安卓 7.90.0 首页滑动崩溃',
  gold: { root_cause: 'RecyclerView 越界', key_facts: ['崩溃发生在 X 类 Y 方法'] },
  report: '判定：已定位\n根因：RecyclerView 越界……',
  evidence: [{ id: 'ev-1', summary: '崩溃堆栈显示 IndexOutOfBounds' }],
  binding: { platform: 'android', version: '7.90.0' },
  steps_summary: [
    { tool: 'query_logs', ok: true },
    { tool: 'read_code', ok: true },
  ],
};

const DEPS = { baseUrl: 'https://judge.test/v1', apiKey: 'test-key' };

function stubFetch(...payloads: Array<{ status?: number; content?: string }>) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let index = 0;
  const fetcher = (async (url: unknown, init?: { body?: string }) => {
    calls.push({ url: String(url), body: JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown> });
    const item = payloads[Math.min(index, payloads.length - 1)]!;
    index += 1;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: item.content ?? '' } }] }),
      { status: item.status ?? 200 },
    );
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const GOOD_JSON = JSON.stringify({
  success: true,
  success_reason: '结论与 gold 一致',
  unsupported_claims: [],
  notes: '',
});

test('合法 JSON → status ok 且字段透传', async () => {
  const { fetcher, calls } = stubFetch({ content: GOOD_JSON });
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'ok');
  if (outcome.status === 'ok') {
    assert.equal(outcome.success, true);
    assert.equal(outcome.success_reason, '结论与 gold 一致');
    assert.deepEqual(outcome.unsupported_claims, []);
  }
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'https://judge.test/v1/chat/completions');
  assert.equal(calls[0]!.body.model, 'qwen4-max');
  assert.ok(Number(calls[0]!.body.max_tokens) >= 4000, '推理模型实测 1084 reasoning + 1536 content：max_tokens 必须 ≥4000，1000 会全被推理吃掉');
});

test('content 含 markdown 围栏也能解析', async () => {
  const { fetcher } = stubFetch({ content: '```json\n' + GOOD_JSON + '\n```' });
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'ok');
});

test('首次返回垃圾 → 重试后合法 → ok', async () => {
  const { fetcher, calls } = stubFetch({ content: '我不是 JSON' }, { content: GOOD_JSON });
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'ok');
  assert.equal(calls.length, 2);
});

test('两次都返回垃圾 → judge_error', async () => {
  const { fetcher, calls } = stubFetch({ content: '垃圾' }, { content: '还是垃圾' });
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'judge_error');
  assert.equal(calls.length, 2);
});

test('HTTP 5xx → 按网络故障重试 2 次后仍失败记 judge_error（共 3 次调用）', async () => {
  const { fetcher, calls } = stubFetch({ status: 500, content: '' });
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher, retryBackoffMs: [0, 0] });
  assert.equal(outcome.status, 'judge_error');
  assert.equal(calls.length, 3);
});

test('HTTP 401 → judge_error 且不发起重试（鉴权/请求错重试无用）', async () => {
  const { fetcher, calls } = stubFetch({ status: 401, content: '' });
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher, retryBackoffMs: [0, 0] });
  assert.equal(outcome.status, 'judge_error');
  assert.equal(calls.length, 1);
});

test('网络错误（连接超时）自动重试：第二次成功后返回 ok', async () => {
  // 2026-12-07 网关抖动真实报错原文形态
  const error = new Error('Cannot connect to API: Connect Timeout Error (attempted address: gw:443, timeout: 10000ms)');
  let calls = 0;
  const fetcher = (async (url: unknown, init?: { body?: string }) => {
    calls += 1;
    if (calls < 3) throw error;
    return new Response(JSON.stringify({ choices: [{ message: { content: GOOD_JSON } }] }), { status: 200 });
  }) as unknown as typeof fetch;
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher, retryBackoffMs: [0, 0] });
  assert.equal(outcome.status, 'ok');
  assert.equal(calls, 3);
});

test('网络错误连续失败 → 重试 2 次后 judge_error（共 3 次调用）', async () => {
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    throw new Error('fetch failed');
  }) as unknown as typeof fetch;
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher, retryBackoffMs: [0, 0] });
  assert.equal(outcome.status, 'judge_error');
  assert.equal(calls, 3);
  if (outcome.status === 'judge_error') assert.ok(outcome.error.includes('fetch failed'));
});

test('HTTP 200 但 body 非 JSON（网关错误页）→ 按解析失败重试一次后记 judge_error', async () => {
  // 网关抖动时真实存在 200+HTML 错误页；json() 异常不得穿透 judgeReport（上游 harness 无兜底）。
  let calls = 0;
  const fetcher = (async () => {
    calls += 1;
    return new Response('<html>Bad Gateway</html>', { status: 200 });
  }) as unknown as typeof fetch;
  const outcome = await judgeReport(INPUT, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'judge_error');
  assert.equal(calls, 2);
  assert.ok(outcome.status === 'judge_error' && outcome.error.includes('不可解析'));
});

test('提示词含幻觉口径与步骤摘要红旗指引', () => {
  const prompt = buildJudgePrompt({
    ...INPUT,
    steps_summary: [{ tool: 'query_logs', ok: false }],
  });
  assert.ok(prompt.includes('既不在 gold 中'), '幻觉口径原文');
  assert.ok(prompt.includes('观测支撑'), '幻觉口径原文');
  assert.ok(prompt.includes('不要求报告显式标注'), '证据 location 对应即有支撑，编号只作核对线索');
  assert.ok(prompt.includes('query_logs'), '步骤摘要进提示词');
  assert.ok(prompt.includes('工具失败'), '红旗判定指引');
  assert.ok(prompt.includes('RecyclerView 越界'), 'gold 进提示词');
});

test('冲突证据按标注逐条结构化评判，且 judge 结果 id 必须一一匹配', async () => {
  const input: JudgeInput = {
    ...INPUT,
    gold: {
      ...INPUT.gold,
      evidence_conflicts: [{
        id: 'release-vs-log',
        description: '服务端版本记录与客户端日志不一致',
        observation_a: '服务端发布记录显示 7.90.1 已灰度',
        observation_b: '客户端日志仍报告 7.90.0',
      }],
    },
  };
  const prompt = buildJudgePrompt(input);
  assert.ok(prompt.includes('release-vs-log'));
  assert.ok(prompt.includes('两侧观察'));
  const payload = JSON.stringify({
    success: false,
    success_reason: '报告没有说明版本差异',
    unsupported_claims: [],
    evidence_conflicts: [{ conflict_id: 'release-vs-log', preserved: false, reason: '报告只使用了客户端版本' }],
    notes: '',
  });
  const { fetcher } = stubFetch({ content: payload });
  const outcome = await judgeReport(input, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'ok');
  if (outcome.status === 'ok') assert.deepEqual(outcome.evidence_conflicts, [{
    conflict_id: 'release-vs-log', preserved: false, reason: '报告只使用了客户端版本',
  }]);

  const wrongIds = JSON.stringify({
    success: false, success_reason: 'x', unsupported_claims: [],
    evidence_conflicts: [{ conflict_id: 'other', preserved: true, reason: 'x' }], notes: '',
  });
  const wrong = await judgeReport(input, { ...DEPS, fetcher: stubFetch({ content: wrongIds }, { content: wrongIds }).fetcher });
  assert.equal(wrong.status, 'judge_error');
});

test('提示词：gold.trace 存在时含「正确链路参考」段与步骤；不存在时无该段', () => {
  const withTrace = buildJudgePrompt({
    ...INPUT,
    gold: { ...INPUT.gold, trace: ['prepare_source 绑 android', 'read_project_file 核对崩溃栈'] },
  });
  assert.ok(withTrace.includes('正确链路参考'), 'trace 段标题');
  assert.ok(withTrace.includes('prepare_source 绑 android'), 'trace 步骤进提示词');
  assert.ok(withTrace.includes('关键环节'), '比对口径指引');

  const without = buildJudgePrompt(INPUT);
  assert.ok(!without.includes('正确链路参考'), '无 trace 不应出现该段');
});

test('冲突判分必须有可复核的理由，空白理由触发重试', async () => {
  const input = { ...INPUT, gold: { ...INPUT.gold, evidence_conflicts: [
    { id: 'version', description: '版本冲突', observation_a: '报障 1.0', observation_b: '日志 2.0' },
  ] } };
  const content = JSON.stringify({ ...JSON.parse(GOOD_JSON),
    evidence_conflicts: [{ conflict_id: 'version', preserved: false, reason: '   ' }] });
  const { fetcher, calls } = stubFetch({ content });
  const outcome = await judgeReport(input, { ...DEPS, fetcher });
  assert.equal(outcome.status, 'judge_error');
  assert.equal(calls.length, 2);
});
