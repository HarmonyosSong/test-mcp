import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { badcaseDetailOf, extractBadcases } from '../src/eval-lab/badcases.js';
import { createEvalLabModule } from '../src/eval-lab/index.js';
import type { RuntimeConfig } from '../src/config.js';

/** badcase 导入（2026-12-04）：归档「失败/模糊」的会话 → 评测题草稿。 */

test('extractBadcases：failed/vague 会话提取（同会话取最新反馈），correct/无反馈/坏数据跳过', () => {
  const conversations: unknown[] = [
    {
      id: 'c1', title: '招行支付', updated_at: '2026-12-01T00:00:00Z',
      messages: [
        { role: 'user', content: '安卓招行支付拉不起来' },
        { role: 'assistant', content: '答A', analysis_feedback: { verdict: 'failed', at: '2026-12-01T01:00:00Z', by_name: '宋老师' } },
      ],
    },
    {
      id: 'c2', title: '多轮', updated_at: '2026-12-02T00:00:00Z',
      messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: 'A1', analysis_feedback: { verdict: 'vague', at: '2026-12-02T02:00:00Z' } },
        { role: 'assistant', content: 'A2', analysis_feedback: { verdict: 'failed', at: '2026-12-02T03:00:00Z' } },
      ],
    },
    {
      id: 'c3', title: '正确',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'correct', at: '2026-12-03T04:00:00Z' } },
      ],
    },
    { id: 'c4', title: '无反馈', messages: [{ role: 'user', content: 'q' }] },
    { id: 'c5' }, // 旧数据无 messages 字段
    'garbage',
  ];
  const items = extractBadcases(conversations);
  assert.equal(items.length, 2);
  // feedback_at 倒序：c2 最新在前；同会话多条反馈取最新（failed 覆盖 vague）
  assert.equal(items[0]!.conversation_id, 'c2');
  assert.equal(items[0]!.verdict, 'failed');
  assert.equal(items[0]!.question, '第一问');
  assert.equal(items[1]!.conversation_id, 'c1');
  assert.equal(items[1]!.verdict, 'failed');
  assert.equal(items[1]!.feedback_by, '宋老师');
});

test('extractBadcases：知音楼拼装文本优先取【当前提问】之后的真实提问', () => {
  const wrapped = '【群聊近期上下文】\n谭启超: 在吗\n助手: 在的\n【当前提问】\n帮我查下当前群id';
  const items = extractBadcases([
    {
      id: 'c1', title: 'IM群', updated_at: '2026-11-27T00:00:00Z',
      messages: [
        { role: 'user', content: wrapped },
        { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'vague', at: '2026-11-27T07:13:25Z' } },
      ],
    },
  ]);
  assert.equal(items.length, 1);
  assert.equal(items[0]!.question, '帮我查下当前群id');
});

test('GET /badcases：未接入会话数据源 → 503；接入后返回 badcase 列表', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-badcases-'));
  try {
    const noSource = createEvalLabModule({ config: { projectRoot: '/nonexistent' } as RuntimeConfig, datasetsDir: dir });
    const unavailable = await noSource.routes.request('/badcases');
    assert.equal(unavailable.status, 503);

    const withSource = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      datasetsDir: dir,
      listConversationData: async () => [
        {
          id: 'c1', title: '招行支付', updated_at: '2026-12-01T00:00:00Z',
          messages: [
            { role: 'user', content: '安卓招行支付拉不起来' },
            { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'failed', at: '2026-12-01T01:00:00Z' } },
          ],
        },
      ],
    });
    const ok = await withSource.routes.request('/badcases');
    assert.equal(ok.status, 200);
    const body = await ok.json() as { badcases: Array<{ conversation_id: string; question: string }> };
    assert.equal(body.badcases.length, 1);
    assert.equal(body.badcases[0]!.conversation_id, 'c1');
    assert.equal(body.badcases[0]!.question, '安卓招行支付拉不起来');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/** badcase_fetch（2026-12-09）：题干 + 完整排查链路一次取回，供本地 MCP 导入成评测题。 */

test('badcaseDetailOf：单轮终稿提取 question/verdict/feedback_at 与 completed steps 链路', () => {
  const conversations: unknown[] = [
    {
      id: 'conv-c1', title: '招行支付', updated_at: '2026-12-01T00:00:00Z',
      messages: [
        { id: 'm1', role: 'user', content: '安卓招行支付拉不起来', status: 'completed', steps: [] },
        {
          id: 'm2', role: 'assistant', content: '判定：已定位', status: 'completed',
          analysis_feedback: { verdict: 'failed', at: '2026-12-01T01:00:00Z', by_name: '宋老师' },
          steps: [
            { tool: 'prepare_source', status: 'completed', arguments_summary: '{"platform":"android","version":"9.1.0"}' },
            // class_name 字符串 'null' 是模型误传，当空值过滤
            { tool: 'search_code', status: 'completed', arguments_summary: '{"query":"招行","class_name":"null"}' },
            { tool: 'read_file', status: 'completed', arguments_summary: '{"path":"pay/CmbPlugin.java"}' },
            // 非 completed 步骤不进链路
            { tool: 'grep_log', status: 'failed', arguments_summary: '{"pattern":"cmb"}' },
            // 无参数摘要 / JSON 损坏 / 无白名单键 → 退回裸工具名
            { tool: 'list_dir', status: 'completed', arguments_summary: null },
            { tool: 'bad_json', status: 'completed', arguments_summary: '{不是 JSON' },
            { tool: 'no_key', status: 'completed', arguments_summary: '{"foo":"bar"}' },
          ],
        },
      ],
    },
  ];
  const detail = badcaseDetailOf(conversations, 'conv-c1');
  assert.deepEqual(detail, {
    conversation_id: 'conv-c1',
    message_id: 'm2',
    question: '安卓招行支付拉不起来',
    verdict: 'failed',
    feedback_at: '2026-12-01T01:00:00Z',
    trace: [
      'prepare_source(platform=android version=9.1.0)',
      'search_code(query=招行)',
      'read_file(path=pay/CmbPlugin.java)',
      'list_dir',
      'bad_json',
      'no_key',
    ],
  });
});

test('badcaseDetailOf：多轮终稿按序提取并插【第 N 轮】分隔行', () => {
  const detail = badcaseDetailOf([
    {
      id: 'conv-multi', title: '多轮', updated_at: '2026-12-02T00:00:00Z',
      messages: [
        { role: 'user', content: '第一问', status: 'completed', steps: [] },
        {
          role: 'assistant', content: '判定：证据不足', status: 'completed',
          steps: [{ tool: 'prepare_source', status: 'completed', arguments_summary: '{"platform":"ios"}' }],
        },
        { role: 'user', content: '第二问', status: 'completed', steps: [] },
        {
          role: 'assistant', content: '判定：已定位', status: 'completed',
          analysis_feedback: { verdict: 'vague', at: '2026-12-02T03:00:00Z' },
          steps: [
            { tool: 'read_file', status: 'completed', arguments_summary: '{"path":"a.m"}' },
            { tool: 'search_code', status: 'completed', arguments_summary: '{"query":"pay"}' },
          ],
        },
      ],
    },
  ], 'conv-multi');
  assert.equal(detail?.question, '第一问');
  assert.equal(detail?.verdict, 'vague');
  assert.deepEqual(detail?.trace, [
    '【第 1 轮】',
    'prepare_source(platform=ios)',
    '【第 2 轮】',
    'read_file(path=a.m)',
    'search_code(query=pay)',
  ]);
});

test('badcaseDetailOf：协查消息与非 completed 终稿整条排除，且不计入轮次', () => {
  const detail = badcaseDetailOf([
    {
      id: 'conv-consult', title: '协查', updated_at: '2026-12-03T00:00:00Z',
      messages: [
        { role: 'user', content: 'q', status: 'completed', steps: [] },
        {
          role: 'assistant', content: '【服务端协查结果】\n远端结论：无异常', status: 'completed',
          steps: [{ tool: 'remote_lookup', status: 'completed', arguments_summary: '{"target":"pay"}' }],
        },
        {
          role: 'assistant', content: '还在流式输出', status: 'streaming',
          steps: [{ tool: 'half_done', status: 'completed', arguments_summary: null }],
        },
        {
          role: 'assistant', content: '判定：证据不足', status: 'completed',
          analysis_feedback: { verdict: 'failed', at: '2026-12-03T05:00:00Z' },
          steps: [{ tool: 'prepare_source', status: 'completed', arguments_summary: '{"platform":"harmony"}' }],
        },
      ],
    },
  ], 'conv-consult');
  // 只剩一条终稿 → 单轮，不插分隔行；协查/流式消息的工具都不出现
  assert.deepEqual(detail?.trace, ['prepare_source(platform=harmony)']);
});

test('badcaseDetailOf：会话不存在/无失败模糊反馈 → null；终稿无成功步骤 → trace 空数组', () => {
  const conversations: unknown[] = [
    {
      id: 'conv-correct', title: '正确',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'a', analysis_feedback: { verdict: 'correct', at: '2026-12-03T04:00:00Z' } },
      ],
    },
    { id: 'conv-nofb', title: '无反馈', messages: [{ role: 'user', content: 'q' }] },
    {
      id: 'conv-nosteps', title: '无步骤',
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: '判定：工具异常', status: 'completed', steps: [], analysis_feedback: { verdict: 'failed', at: '2026-12-04T00:00:00Z' } },
      ],
    },
    { id: 'conv-broken' }, // 旧数据无 messages
    'garbage',
  ];
  assert.equal(badcaseDetailOf(conversations, 'conv-missing'), null);
  assert.equal(badcaseDetailOf(conversations, 'conv-correct'), null);
  assert.equal(badcaseDetailOf(conversations, 'conv-nofb'), null);
  assert.equal(badcaseDetailOf(conversations, 'conv-broken'), null);
  assert.deepEqual(badcaseDetailOf(conversations, 'conv-nosteps')?.trace, []);
});

test('badcaseDetailOf：question 提取口径与清单共用（知音楼拼装文本取【当前提问】之后）', () => {
  const wrapped = '【群聊近期上下文】\n谭启超: 在吗\n助手: 在的\n【当前提问】\n帮我查下当前群id';
  const conversations: unknown[] = [
    {
      id: 'conv-im', title: 'IM群', updated_at: '2026-11-27T00:00:00Z',
      messages: [
        { role: 'user', content: wrapped },
        { role: 'assistant', content: 'a', status: 'completed', steps: [], analysis_feedback: { verdict: 'vague', at: '2026-11-27T07:13:25Z' } },
      ],
    },
  ];
  assert.equal(badcaseDetailOf(conversations, 'conv-im')?.question, '帮我查下当前群id');
});

test('badcaseDetailOf：详情题干全量保留（>500 字符不截断），列表 question 仍 500 截断', () => {
  // 长题干现场（如重建后的微信支付题 597 字符）：详情喂评测导入，静默截短会改变回归题语义。
  const longQuestion = `微信支付重建后拉不起来。${'现场日志与复现步骤描述。'.repeat(50)}尾标记`;
  assert.ok(longQuestion.length > 500, '夹具题干必须超过列表 500 截断口径');
  const conversations: unknown[] = [
    {
      id: 'conv-long', title: '微信支付', updated_at: '2026-12-08T00:00:00Z',
      messages: [
        { role: 'user', content: longQuestion },
        { role: 'assistant', content: '判定：已定位', status: 'completed', steps: [], analysis_feedback: { verdict: 'failed', at: '2026-12-08T01:00:00Z' } },
      ],
    },
  ];
  // 详情：逐字全量（含尾标记，证明没被截）
  assert.equal(badcaseDetailOf(conversations, 'conv-long')?.question, longQuestion);
  // 回归守卫：列表展示口径不变，仍是前 500 字符
  const listed = extractBadcases(conversations)[0]!;
  assert.equal(listed.question.length, 500);
  assert.equal(listed.question, longQuestion.slice(0, 500));
});

test('badcaseDetailOf：【当前提问】之后的长题干同样全量保留（两路共用提取逻辑）', () => {
  const longQuestion = `帮我查下当前群id。${'群成员与消息上下文补充。'.repeat(50)}尾标记`;
  assert.ok(longQuestion.length > 500, '夹具题干必须超过列表 500 截断口径');
  const conversations: unknown[] = [
    {
      id: 'conv-imlong', title: 'IM群', updated_at: '2026-12-08T00:00:00Z',
      messages: [
        { role: 'user', content: `【群聊近期上下文】\n谭启超: 在吗\n【当前提问】\n${longQuestion}` },
        { role: 'assistant', content: '判定：证据不足', status: 'completed', steps: [], analysis_feedback: { verdict: 'vague', at: '2026-12-08T02:00:00Z' } },
      ],
    },
  ];
  assert.equal(badcaseDetailOf(conversations, 'conv-imlong')?.question, longQuestion);
  assert.equal(extractBadcases(conversations)[0]!.question, longQuestion.slice(0, 500));
});

test('GET /badcases/:id：200 返回题干+链路；未知 id → 404；未接入数据源 → 503', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-lab-badcase-detail-'));
  try {
    const noSource = createEvalLabModule({ config: { projectRoot: '/nonexistent' } as RuntimeConfig, datasetsDir: dir });
    assert.equal((await noSource.routes.request('/badcases/conv-c1')).status, 503);

    const withSource = createEvalLabModule({
      config: { projectRoot: '/nonexistent' } as RuntimeConfig,
      datasetsDir: dir,
      listConversationData: async () => [
        {
          id: 'conv-c1', title: '招行支付', updated_at: '2026-12-01T00:00:00Z',
          messages: [
            { role: 'user', content: '安卓招行支付拉不起来' },
            {
              role: 'assistant', content: '判定：已定位', status: 'completed',
              analysis_feedback: { verdict: 'failed', at: '2026-12-01T01:00:00Z' },
              steps: [{ tool: 'prepare_source', status: 'completed', arguments_summary: '{"platform":"android"}' }],
            },
          ],
        },
      ],
    });
    const missing = await withSource.routes.request('/badcases/conv-nope');
    assert.equal(missing.status, 404);

    const ok = await withSource.routes.request('/badcases/conv-c1');
    assert.equal(ok.status, 200);
    const body = await ok.json() as { badcase: { conversation_id: string; question: string; trace: string[] } };
    assert.equal(body.badcase.conversation_id, 'conv-c1');
    assert.equal(body.badcase.question, '安卓招行支付拉不起来');
    assert.deepEqual(body.badcase.trace, ['prepare_source(platform=android)']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('按反馈回答提取长问题和本轮工具，排除前后其他轮次', () => {
  const ask = '问题'.repeat(400);
  const record = {id:'conv-x',messages:[
    {id:'q1',role:'user',content:'第一问'},
    {id:'a1',role:'assistant',status:'completed',steps:[{status:'completed',tool:'other'}]},
    {id:'q2',role:'user',content:ask},
    {id:'a2',role:'assistant',status:'completed',investigation:{question_id:'q2'},
      analysis_feedback:{verdict:'failed',at:'2026-12-14',actual_cause:'复核结论',failure_reason:'scope'},steps:[{status:'completed',tool:'query'}]},
    {id:'q3',role:'user',content:'未来问题'},
    {id:'a3',role:'assistant',status:'completed',steps:[{status:'completed',tool:'later'}]},
  ]};
  const detail = badcaseDetailOf([record],record.id);
  assert.equal(detail?.message_id,'a2');
  assert.equal(detail?.actual_cause,'复核结论');
  assert.equal(detail?.question,ask);
  assert.deepEqual(detail?.trace,['query']);
  const item = extractBadcases([record])[0]!;
  assert.equal(item.question.length,500);
  assert.equal(item.failure_reason,'scope');
  assert.equal(item.has_reviewed_cause,true);
  assert.doesNotMatch(JSON.stringify(item), /复核结论/);
});

test('历史反馈按回答就近取问题，时间相同也不串根因，后续观察不进入详情', () => {
  const feedback = { verdict: 'failed', at: '2026-12-14', actual_cause: '旧原因' };
  const messages = [
    { id: 'q1', role: 'user', content: '第一问' },
    { id: 'a1', role: 'assistant', status: 'completed', analysis_feedback: feedback },
    { id: 'q2', role: 'user', content: '第二问' },
    { id: 'a2', role: 'assistant', status: 'completed', steps: [{ status: 'completed', tool: 'read' }] },
    { id: 'q3', role: 'user', content: '后续问题' },
    { id: 'a3', role: 'assistant', status: 'completed', steps: [{ status: 'completed', tool: 'later' }] },
    { id: 'followup', role: 'assistant', status: 'completed', tool_usage: { parent_message_id: 'a2' },
      analysis_feedback: { ...feedback, actual_cause: '本轮根因' } },
  ];
  const record = { id: 'c', messages };
  assert.deepEqual(badcaseDetailOf([record], 'c'), {
    conversation_id: 'c', message_id: 'a2', question: '第二问', verdict: 'failed',
    feedback_at: feedback.at, actual_cause: '本轮根因', trace: ['read'],
  });
  assert.equal(badcaseDetailOf([{ ...record, messages: messages.filter(m => m.id !== 'a2') }], 'c'), null);
});

test('没有消息标识的旧记录最多提取到被反馈的回答', () => {
  const detail = badcaseDetailOf([{ id: 'c', messages: [
    { role: 'user', content: '问题' },
    { role: 'assistant', status: 'completed', analysis_feedback: { verdict: 'failed', at: '2026-12-14' },
      steps: [null, { status: 'completed', tool: 'read' }] },
    { role: 'assistant', status: 'completed', steps: [{ status: 'completed', tool: 'later' }] },
  ] }], 'c');
  assert.deepEqual(detail?.trace, ['read']);
  assert.equal(detail?.message_id, undefined);
});

test('逐轮清单合并父回答与协查，精确取回同时间戳反馈，未知回答不回退', async () => {
  const feedback = { at: '2026-12-14T00:00:00Z', verdict: 'vague' };
  const messages = [
    { id: 'q1', role: 'user', content: '旧问题' },
    { id: 'a1', role: 'assistant', analysis_feedback: { ...feedback, actual_cause: '旧原因' } },
    { id: 'q2', role: 'user', content: '新问题' },
    { id: 'a2', role: 'assistant', analysis_feedback: feedback },
    { id: 'extra', role: 'assistant', tool_usage: { parent_message_id: 'a2' },
      analysis_feedback: { ...feedback, verdict: 'failed', actual_cause: '补充原因' } },
  ];
  const { routes } = createEvalLabModule({
    config: { projectRoot: '/nonexistent' } as RuntimeConfig,
    listConversationData: async () => [{ id: 'conv-c', messages }],
  });
  const list = async (suffix: string) => (await (await routes.request('/badcases' + suffix)).json() as {
    badcases: Array<{ message_id: string; suggested_case_id?: string }>;
  }).badcases;
  assert.equal((await list('')).length, 1);
  const turns = await list('?scope=turn');
  assert.deepEqual(turns.map(item => item.message_id), ['a2', 'a1']);
  assert.notEqual(turns[0]?.suggested_case_id, turns[1]?.suggested_case_id);
  assert.match(turns[1]!.suggested_case_id!, /^badcase-turn-[a-f0-9]{24}$/);
  for (const [id, cause] of [['a1', '旧原因'], ['a2', '补充原因']]) {
    const res = await routes.request('/badcases/conv-c?message_id=' + id);
    assert.equal((await res.json() as { badcase: { actual_cause: string } }).badcase.actual_cause, cause);
  }
  assert.equal((await routes.request('/badcases/conv-c?message_id=missing')).status, 404);
  assert.equal((await routes.request('/badcases/conv-c?message_id=')).status, 404);
  messages[1]!.analysis_feedback!.at = '2026-12-16T00:00:00Z';
  assert.equal((await list('?scope=turn'))[0]?.suggested_case_id, turns[1]?.suggested_case_id);
});
