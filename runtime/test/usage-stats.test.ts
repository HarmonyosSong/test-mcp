import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConversationRecordSchema } from '../src/domain/schemas.js';
import { aggregateUsageStats } from '../src/usage/aggregate.js';
import {
  buildDigestMarkdown,
  buildDigestPageUrl,
  buildDigestTitle,
  rankFeedbackByUser,
} from '../src/usage/digest-push.js';
import { calendarDateInTimeZone, isValidDateYmd, yesterdayYmd } from '../src/usage/day.js';
import { resolveUsageRangePreset } from '../src/usage/routes.js';
import { nextCronFire, parseDailyCron } from '../src/usage/scheduler.js';

const TZ = 'Asia/Shanghai';

function conversation(input: Record<string, unknown>) {
  return ConversationRecordSchema.parse(input);
}

test('isValidDateYmd rejects bad dates', () => {
  assert.equal(isValidDateYmd('2026-11-26'), true);
  assert.equal(isValidDateYmd('2026-13-01'), false);
  assert.equal(isValidDateYmd('nope'), false);
});

test('parseDailyCron accepts minute hour only', () => {
  assert.deepEqual(parseDailyCron('40 9 * * *'), { minute: 40, hour: 9 });
  assert.equal(parseDailyCron('40 9 * * 1'), null);
});

test('nextCronFire schedules after now', () => {
  const from = new Date('2026-11-26T01:00:00.000Z'); // 09:00 Shanghai
  const next = nextCronFire('40 9 * * *', TZ, from);
  assert.ok(next);
  assert.ok(next!.getTime() > from.getTime());
  assert.equal(calendarDateInTimeZone(next!, TZ), '2026-11-26');
});

test('aggregateUsageStats counts users questions verdicts and feedback', () => {
  const day = '2026-11-26';
  const conversations = [
    conversation({
      id: 'c1',
      title: 'web case',
      channel: 'web',
      owner_subject: '347273',
      owner_display_name: '测试用户',
      messages: [
        {
          role: 'user',
          content: '学员打不开直播课',
          created_at: '2026-11-26T02:00:00.000Z',
        },
        {
          role: 'assistant',
          content: '判定：可能定位\n直接原因：示例',
          status: 'completed',
          created_at: '2026-11-26T02:05:00.000Z',
          analysis_feedback: null,
        },
      ],
    }),
    conversation({
      id: 'c2',
      title: 'yach case',
      channel: 'yach_im',
      owner_subject: '10001',
      owner_display_name: '老师甲',
      messages: [
        {
          role: 'user',
          content: '登录失败',
          created_at: '2026-11-26T03:00:00.000Z',
        },
        {
          role: 'assistant',
          content: '判定：已定位\n直接原因：token 过期',
          status: 'completed',
          created_at: '2026-11-26T03:10:00.000Z',
          analysis_feedback: {
            verdict: 'correct',
            by_work_code: '10002',
            by_name: '归档人',
            at: '2026-11-26T04:00:00.000Z',
          },
        },
      ],
    }),
    conversation({
      id: 'c3',
      title: 'other day',
      channel: 'web',
      owner_subject: '999',
      messages: [
        {
          role: 'user',
          content: '昨天的问题',
          created_at: '2026-11-25T02:00:00.000Z',
        },
      ],
    }),
  ];

  const stats = aggregateUsageStats(conversations, day, day, TZ);
  assert.equal(stats.from, day);
  assert.equal(stats.to, day);
  assert.equal(stats.summary.unique_users, 2);
  assert.equal(stats.summary.conversations, 2);
  assert.equal(stats.summary.with_verdict, 2);
  assert.equal(stats.summary.feedback.correct, 1);
  assert.equal(stats.summary.feedback.none, 1);
  assert.equal(stats.items[0]?.owner_display_name, '老师甲');
  assert.equal(stats.items[1]?.verdict, '可能定位');
});

test('同一会话逐轮关联结论与反馈，评测会话不进入使用量', () => {
  const stats = aggregateUsageStats([
    conversation({ id: 'multi', owner_subject: 'u1', messages: [
      { id: 'q1', role: 'user', content: '第一问', created_at: '2026-11-26T02:00:00Z' },
      { id: 'a1', role: 'assistant', content: '判定：可能定位\n初步', status: 'completed', created_at: '2026-11-26T02:01:00Z', investigation: { question_id: 'q1', scope: { platform: null, version: null, build: null }, verdict: 'probable', validation: 'accepted', evidence: [], gaps: [], facts: [], fact_evidence: [], hypotheses: [], next_checks: [], scope_changed: false }, analysis_feedback: { verdict: 'failed', by_work_code: null, by_name: null, at: '2026-11-26T02:02:00Z' } },
      { id: 'q2', role: 'user', content: '第二问', created_at: '2026-11-26T03:00:00Z' },
      { id: 'a2', role: 'assistant', content: '判定：已定位\n结论', status: 'completed', created_at: '2026-11-26T03:01:00Z', investigation: { question_id: 'q2', scope: { platform: null, version: null, build: null }, verdict: 'located', validation: 'accepted', evidence: [], gaps: [], facts: [], fact_evidence: [], hypotheses: [], next_checks: [], scope_changed: false }, analysis_feedback: { verdict: 'correct', by_work_code: null, by_name: null, at: '2026-11-26T03:02:00Z' } },
    ] }),
    conversation({ id: 'eval', eval_bug_id: 'case-1', messages: [
      { role: 'user', content: 'synthetic', created_at: '2026-11-26T03:00:00Z' },
    ] }),
  ], '2026-11-26', '2026-11-26', TZ);
  assert.equal(stats.summary.conversations, 1);
  assert.equal(stats.summary.user_messages, 2);
  assert.deepEqual(stats.items.map(item => [item.message_id, item.verdict, item.feedback]), [
    ['q2', '已定位', 'correct'], ['q1', '可能定位', 'failed'],
  ]);
});

test('digest markdown：归档统计按使用人（含未反馈轮，未评价不进正确率）', () => {
  const stats = aggregateUsageStats([
    conversation({
      id: 'a',
      channel: 'yach_im',
      owner_subject: '10001',
      owner_display_name: '老师甲',
      messages: [
        { role: 'user', content: 'q1', created_at: '2026-11-26T02:00:00.000Z' },
        {
          role: 'assistant',
          content: '判定：已定位\n直接原因：x',
          status: 'completed',
          created_at: '2026-11-26T02:05:00.000Z',
          analysis_feedback: { verdict: 'correct', by_work_code: '20001', by_name: '宋一博', at: '2026-11-26T03:00:00.000Z' },
        },
      ],
    }),
    conversation({
      id: 'b',
      channel: 'yach_im',
      owner_subject: '10001',
      owner_display_name: '老师甲',
      messages: [
        { role: 'user', content: 'q2', created_at: '2026-11-26T03:00:00.000Z' },
        {
          role: 'assistant',
          content: '判定：已定位\n直接原因：y',
          status: 'completed',
          created_at: '2026-11-26T03:05:00.000Z',
          analysis_feedback: { verdict: 'vague', by_work_code: '20001', by_name: '宋一博', at: '2026-11-26T03:30:00.000Z' },
        },
      ],
    }),
    conversation({
      id: 'c',
      channel: 'yach_im',
      owner_subject: '20002',
      owner_display_name: null,
      messages: [
        { role: 'user', content: 'q3', created_at: '2026-11-26T04:00:00.000Z' },
        {
          role: 'assistant',
          content: '判定：已定位\n直接原因：z',
          status: 'completed',
          created_at: '2026-11-26T04:05:00.000Z',
          analysis_feedback: { verdict: 'failed', by_work_code: '20002', by_name: null, at: '2026-11-26T04:30:00.000Z' },
        },
      ],
    }),
    conversation({
      id: 'd',
      channel: 'web',
      owner_subject: '999',
      messages: [
        { role: 'user', content: 'q4 无归档', created_at: '2026-11-26T05:00:00.000Z' },
        {
          role: 'assistant',
          content: '判定：可能定位\n直接原因：w',
          status: 'completed',
          created_at: '2026-11-26T05:05:00.000Z',
          analysis_feedback: null,
        },
      ],
    }),
  ], '2026-11-26', '2026-11-26', TZ);

  const ranks = rankFeedbackByUser(stats.items);
  // 使用人维度：提过问题的人都进表（含未反馈的 999）
  assert.equal(ranks.length, 3);
  assert.equal(ranks[0]?.name, '老师甲');
  assert.equal(ranks[0]?.correct, 1);
  assert.equal(ranks[0]?.vague, 1);
  assert.equal(ranks[0]?.failed, 0);
  assert.equal(ranks[0]?.unconcluded, 0);
  assert.equal(ranks[0]?.total, 2);
  assert.equal(ranks[0]?.accuracy, 0.5);
  // display_name 为空时兜底工号
  assert.equal(ranks[1]?.name, '20002');
  assert.equal(ranks[1]?.failed, 1);
  assert.equal(ranks[1]?.accuracy, 0);
  // 无归档评价的轮次计入「未反馈」，正确率为 null（不参与）
  assert.equal(ranks[2]?.name, '999');
  assert.equal(ranks[2]?.unconcluded, 1);
  assert.equal(ranks[2]?.accuracy, null);

  assert.equal(buildDigestTitle('2026-11-26'), '问题排查助手每日使用统计(2026-11-26)');
  const pageUrl = buildDigestPageUrl(
    { publicBaseUrl: 'https://example.com', appPrefix: '/xesapp-agent' },
    '2026-11-26',
  );
  assert.equal(pageUrl, 'https://example.com/xesapp-agent/usage?date=2026-11-26');
  const md = buildDigestMarkdown(stats, pageUrl);
  assert.match(md, /^\*\*问题排查助手每日使用统计\(2026-11-26\)\*\*/m);
  // 概要行：使用量 + 归档条数（只计已评价）
  assert.match(md, /当日使用 3 人、4 个会话、4 个排查轮；归档反馈 3 轮/);
  // 归档表格：姓名/三档/未反馈/合计/正确率
  assert.match(md, /\| 姓名 \| 分析正确 \| 分析模糊 \| 分析失败 \| 未反馈 \| 合计 \| 正确率 \|/);
  assert.match(md, /\| 老师甲 \| 1 \| 1 \| 0 \| 0 \| 2 \| 50\.0% \|/);
  assert.match(md, /\| 20002 \| 0 \| 0 \| 1 \| 0 \| 1 \| 0\.0% \|/);
  assert.match(md, /\| 999 \| 0 \| 0 \| 0 \| 1 \| 1 \| — \|/);
  // 合计行：正确率 = 正确/已评价 = 1/3（未反馈不进分母）
  assert.match(md, /\| 合计 \| 1 \| 1 \| 1 \| 1 \| 4 \| 33\.3% \|/);
  assert.match(md, /查看详情/);
});

test('digest markdown：当日全部未归档时正确率显示 —', () => {
  const stats = aggregateUsageStats([
    conversation({
      id: 'a',
      channel: 'web',
      owner_subject: '999',
      messages: [
        { role: 'user', content: 'q', created_at: '2026-11-26T02:00:00.000Z' },
        { role: 'assistant', content: '判定：可能定位\nx', status: 'completed', created_at: '2026-11-26T02:05:00.000Z', analysis_feedback: null },
      ],
    }),
  ], '2026-11-26', '2026-11-26', TZ);
  const md = buildDigestMarkdown(stats, 'https://example.com/usage?date=2026-11-26');
  assert.match(md, /归档反馈 0 轮/);
  assert.match(md, /\| 999 \| 0 \| 0 \| 0 \| 1 \| 1 \| — \|/);
  assert.match(md, /\| 合计 \| 0 \| 0 \| 0 \| 1 \| 1 \| — \|/);
});

test('yesterdayYmd differs from today', () => {
  const today = calendarDateInTimeZone(new Date(), TZ);
  const y = yesterdayYmd(TZ);
  assert.notEqual(y, today);
  assert.ok(isValidDateYmd(y));
});

test('resolveUsageRangePreset shifts window by preset', () => {
  const now = new Date('2026-11-27T04:00:00.000Z');
  assert.deepEqual(resolveUsageRangePreset('today', TZ, now), {
    from: '2026-11-27',
    to: '2026-11-27',
  });
  assert.deepEqual(resolveUsageRangePreset('yesterday', TZ, now), {
    from: '2026-11-26',
    to: '2026-11-26',
  });
  assert.deepEqual(resolveUsageRangePreset('3d', TZ, now), {
    from: '2026-11-25',
    to: '2026-11-27',
  });
  assert.deepEqual(resolveUsageRangePreset('7d', TZ, now), {
    from: '2026-11-21',
    to: '2026-11-27',
  });
});

test('跨天回执按原轮归属，旧信息查询保留，降级文案不计为有效判定', () => {
  const day = '2026-12-14';
  const now = day + 'T03:00:00Z';
  const messages = [
    {id:'q1',role:'user',content:'第一问',created_at:now},
    {id:'a1',role:'assistant',content:'判定：可能定位（初步）',created_at:now},
    {id:'q2',role:'user',content:'第二问',created_at:now},
    {id:'a2',role:'assistant',content:'判定：信息查询',created_at:now},
    {id:'q3',role:'user',content:'第三问',created_at:now},
    {id:'a3',role:'assistant',content:'判定：证据不足',created_at:now,investigation:{
      question_id:'q3',scope:{platform:null,version:null,build:null},validation:'degraded',verdict:null,
      evidence:[],facts:[],fact_evidence:[],hypotheses:[],gaps:[],next_checks:[],scope_changed:false,
    }},
    {id:'remote',role:'assistant',content:'判定：已定位',created_at:'2026-12-15T00:01:00Z',
      tool_usage:{compass_followup:1,parent_message_id:'a1'},analysis_feedback:{verdict:'correct',at:'2026-12-15T02:00:00Z'}},
  ];
  const stats = aggregateUsageStats([conversation({messages})],day,day,TZ);
  assert.deepEqual(stats.items.map(item=>[item.question,item.verdict,item.feedback]),
    [['第一问','已定位','correct'],['第二问','信息查询','none'],['第三问',null,'none']]);
  assert.equal(stats.summary.with_verdict,2);
  assert.deepEqual(stats.items.map(item => [item.answer_id, item.diagnostic_verdict]),
    [['remote', 'located'], ['a2', null], [null, null]]);
  assert.equal(stats.summary.quality.all.total, 1);
  assert.equal(stats.summary.quality.located.correct, 1);
  assert.equal(aggregateUsageStats([conversation({messages})], '2026-12-15', '2026-12-15', TZ).summary.quality.all.total, 0);
});

test('诊断质量按判定分组，区分未评价、状态未知、根因未填及零用量', () => {
  const day = '2026-11-26';
  const at = day + 'T03:00:00Z';
  function pair(label: string, feedback?: Record<string, unknown>, usage = {}) {
    return [
      { role: 'user', content: '问题', created_at: at },
      { role: 'assistant', content: '判定：' + label, created_at: at,
        analysis_feedback: feedback && { at, ...feedback }, ...usage },
    ];
  }
  const stats = aggregateUsageStats([conversation({ messages: [
    ...pair('已定位', { verdict: 'correct', actual_cause: '人工记录', resolution_state: 'resolved', failure_reason: 'scope' },
      { input_tokens: 31, output_tokens: 9, tool_usage: { first_evidence_ms: 0 } }),
    ...pair('已定位', { verdict: 'correct', actual_cause: '  ' }, { input_tokens: 0, output_tokens: 0 }),
    ...pair('已定位', { verdict: 'failed', failure_reason: 'reasoning', resolution_state: 'open' },
      { input_tokens: 98, output_tokens: 31, tool_usage: { first_evidence_ms: 240 } }),
    ...pair('已定位', { verdict: 'vague', resolution_state: 'unknown' }),
    ...pair('已定位', undefined, { tool_usage: { first_evidence_ms: '99' } }),
    ...pair('可能定位', { verdict: 'correct' }, { input_tokens: null, output_tokens: 10 }),
    ...pair('可能定位', { verdict: 'correct' }, { input_tokens: 45, output_tokens: -1 }),
    ...pair('证据不足', { verdict: 'failed', failure_reason: 'scope', resolution_state: 'resolved' }),
    ...pair('工具异常', { verdict: 'failed', failure_reason: 'tool' }, { tool_usage: { first_evidence_ms: -1 } }),
    ...pair('信息查询', { verdict: 'failed', failure_reason: 'scope' }),
    ...pair('已定位（初步）', { verdict: 'failed' }),
  ] }), conversation({ eval_bug_id: 'eval', messages: pair('已定位', { verdict: 'failed' }) })], day, day, TZ);
  const { all, located, probable, tool_error, insufficient_evidence } = stats.summary.quality;
  assert.equal(stats.summary.unique_users, 0);
  assert.equal(stats.summary.with_verdict, 10);
  assert.equal(stats.summary.feedback.failed, 4);
  assert.equal(all.total, 9);
  assert.equal(all.failed, 3);
  assert.deepEqual(all.reasons, { unknown: 1, reasoning: 1, tool: 1, scope: 1, communication: 0, missing_evidence: 0 });
  assert.deepEqual(all.resolution, { resolved: 2, open: 1, unknown: 6 });
  assert.deepEqual(all.first_evidence_ms, { samples: 2, sum: 240 });
  assert.deepEqual(all.correct_tokens, { samples: 2, sum: 40 });
  assert.deepEqual([located.total, located.correct, located.correct_with_cause, located.failed, located.vague], [5, 2, 1, 1, 1]);
  assert.deepEqual([probable.total, tool_error.total, insufficient_evidence.total], [2, 1, 1]);
  assert.ok(!JSON.stringify(stats).includes('人工记录'));
});

test('复核线索可重叠且不代填人工原因，同一轮按被评价的回答取观测与用量', () => {
  const at = '2026-11-26T03:00:00Z';
  const failed = { status: 'failed', tool: 'sample', summary: '错误' };
  const messages = ['unknown', 'communication', undefined].flatMap((reason, i) => [
    { id: 'q' + i, role: 'user', created_at: at },
    { id: 'a' + i, role: 'assistant', content: '判定：可能定位', created_at: at, steps: [failed, failed],
      investigation: { question_id: 'q' + i, scope: { platform: null, version: null, build: null },
        verdict: 'located', validation: 'accepted', gaps: ['待查'], facts: [], fact_evidence: [], hypotheses: [],
        next_checks: [], scope_changed: false, evidence: [{ id: 'e', kind: 'log', source: 's', location: null, cited: i === 2 }] },
      analysis_feedback: { at, verdict: 'failed', failure_reason: reason } },
    { role: 'assistant', created_at: at, content: '判定：证据不足',
      tool_usage: { parent_message_id: 'a' + i, first_evidence_ms: 1000 } },
  ]);
  const { all, located } = aggregateUsageStats([conversation({ messages })], '2026-11-26', '2026-11-26', TZ).summary.quality;
  assert.deepEqual(all, located);
  assert.equal(all.failed, 3);
  assert.equal(all.reasons.unknown, 2);
  assert.equal(all.reasons.tool, 0);
  assert.equal(all.first_evidence_ms.samples, 0);
  assert.deepEqual(all.unclassified_signals, { tool_failed: 2, gaps: 2, uncited: 1 });
});
