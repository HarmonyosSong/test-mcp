import assert from 'node:assert/strict';
import test from 'node:test';

import { formatYachDisplayReply, truncateYachMessage } from '../src/channels/yach/display.js';
import { IM_MESSAGE_LIMIT } from '../src/channels/yach/cli.js';

test('展示适配移除首行判定锚点与已注册引用，保留事实、否定、数字和缺口', () => {
  const text = '判定：信息查询\n当前版本读取失败会返回 `null`（ev-aaaaaaaaaaaaaaaa），**不会**继续重试（【ev-bbbbbbbbbbbbbbbb】）。\n仍需补充：生产版本是否一致。';
  const display = formatYachDisplayReply(text, {
    knownEvidenceIds: ['ev-aaaaaaaaaaaaaaaa', 'ev-bbbbbbbbbbbbbbbb'],
    intent: 'explanation',
  });
  assert.doesNotMatch(display, /判定：/);
  assert.doesNotMatch(display, /ev-[ab]{16}/);
  assert.match(display, /读取失败会返回 `null`/);
  assert.match(display, /\*\*不会\*\*继续重试/);
  assert.match(display, /仍需补充：生产版本是否一致/);
});

test('用户讨论的证据编号、代码块与未注册编号不被误删', () => {
  const text = '判定：信息查询\n你问的 ev-aaaaaaaaaaaaaaaa 是注册引用；未注册的 ev-cccccccccccccccc 保留。\n```text\nev-aaaaaaaaaaaaaaaa 在代码块里\n```\n注册引用（ev-aaaaaaaaaaaaaaaa）应移除。';
  const display = formatYachDisplayReply(text, {
    knownEvidenceIds: ['ev-aaaaaaaaaaaaaaaa'],
    question: '请解释日志里的 ev-aaaaaaaaaaaaaaaa 是什么意思',
    intent: 'explanation',
  });
  assert.match(display, /你问的 ev-aaaaaaaaaaaaaaaa 是注册引用/);
  assert.match(display, /未注册的 ev-cccccccccccccccc 保留/);
  assert.match(display, /```text\nev-aaaaaaaaaaaaaaaa 在代码块里\n```/);
  assert.doesNotMatch(display, /注册引用（ev-aaaaaaaaaaaaaaaa）应移除/);
  assert.match(display, /注册引用应移除/);
});

test('短答少于 120 字也能正常展示，不裁成空；空正文按意图降级且不编造链接', () => {
  assert.equal(formatYachDisplayReply('判定：信息查询\n返回 null。', { intent: 'explanation' }), '返回 null。');
  const empty = formatYachDisplayReply('判定：信息查询\n（ev-aaaaaaaaaaaaaaaa）', {
    knownEvidenceIds: ['ev-aaaaaaaaaaaaaaaa'],
    intent: 'explanation',
  });
  assert.match(empty, /已核实/);
  assert.doesNotMatch(empty, /http|yach:\/\//);
  const incident = formatYachDisplayReply('没有锚点的回答', { intent: 'incident' });
  assert.match(incident, /还不能|结论|工作台/);
});

test('长消息在段落/行边界截断，不留下未闭合代码块，整体不超 IM 上限', () => {
  const paragraph = '这是完整结论与关键否定：不会自动重试。\n';
  const withCode = `判定：信息查询\n${paragraph.repeat(300)}\n\`\`\`java\n${'System.out.println("x");\n'.repeat(200)}`;
  const display = formatYachDisplayReply(withCode, { intent: 'explanation' });
  assert.ok(display.length <= IM_MESSAGE_LIMIT, `len=${display.length}`);
  assert.match(display, /已截断/);
  const fences = display.match(/^```/gm)?.length ?? 0;
  assert.equal(fences % 2, 0, '不得留下未闭合代码块');
  assert.match(display, /不会自动重试/);
});

test('truncateYachMessage 不切半个表格行或未闭合代码块', () => {
  const table = '| 字段 | 说明 |\n| --- | --- |\n' + '| id | 学员标识 |\n'.repeat(300);
  const out = truncateYachMessage(table, 500);
  assert.ok(out.length <= 500);
  assert.match(out, /已截断/);
  for (const line of out.split('\n')) {
    if (line.startsWith('|')) assert.ok(line.trimEnd().endsWith('|'), `半行: ${line}`);
  }
});

test('展示清理逐字符保留行内代码与代码块中的括号、缩进和函数调用', () => {
  const input = '判定：信息查询\n调用 `getSign()`，空列表为 `[]`，空对象为 `{}`。\n\n```ts\nfunction getSign() {\n  return {};\n}\n```';
  const expected = '调用 `getSign()`，空列表为 `[]`，空对象为 `{}`。\n\n```ts\nfunction getSign() {\n  return {};\n}\n```';
  assert.equal(formatYachDisplayReply(input), expected);
});

test('首段即为长代码块时截断补闭合围栏，极短上限也不留未闭合围栏', () => {
  const firstBlock = '```ts\n' + 'const value = 1;\n'.repeat(50) + '```';
  for (const limit of [120, 40, 20, 10]) {
    const output = truncateYachMessage(firstBlock, limit);
    assert.ok(output.length <= limit, `limit=${limit} len=${output.length}`);
    const fences = output.match(/^```/gm)?.length ?? 0;
    assert.equal(fences % 2, 0, `limit=${limit} fences=${fences} output=${output}`);
  }
  const long = truncateYachMessage(firstBlock, 120);
  assert.match(long, /```\n…（已截断）|```\n```\n/);
});

test('老师侧展示隐藏代码来源与版本提示，保留结论、字段表与限制', () => {
  const text = [
    '判定：可能定位',
    '',
    '**服务端字段实际值（多退少补跨报成功、未结算记录）**',
    '',
    '| 字段 | 服务端实际返回值 |',
    '|---|---|',
    '| `kuabaoStatus` | `4`（未结算） |',
    '',
    '**结论：不是服务端字段口径问题，是客户端判定条件与字段类型不一致。**',
    '',
    '说明：未取得现场请求日志。',
    '',
    '代码来源：`backstage-aggregation` · 引用 `refs/tags/26.12.01-2`（提交 1c838cc8）',
    '',
    '**版本提示**　取码时主集群部署与最新成功构建不一致，本次以部署版本为准。',
    '- `trade-regist-prod` 主集群部署 `153dffff`，最新成功构建 `c66afcae`',
  ].join('\n');
  const display = formatYachDisplayReply(text, { intent: 'incident' });
  assert.doesNotMatch(display, /代码来源|版本提示|主集群|最新成功构建|backstage-aggregation|refs\/tags|153dffff|c66afcae/);
  assert.match(display, /服务端字段实际值/);
  assert.match(display, /`kuabaoStatus` \| `4`（未结算）/);
  assert.match(display, /不是服务端字段口径问题/);
  assert.match(display, /未取得现场请求日志/);
});

test('展示清理综合稿内部判定锚点标签，不留空括号', () => {
  const text = '判定：可能定位\n\n优先怀疑客户端字段类型不一致（判定锚点：ev-aaaaaaaaaaaaaaaa）。';
  const display = formatYachDisplayReply(text, {
    knownEvidenceIds: ['ev-aaaaaaaaaaaaaaaa'],
    intent: 'incident',
  });
  assert.match(display, /^优先怀疑客户端字段类型不一致。/);
  assert.doesNotMatch(display, /判定锚点|（\s*）|ev-aaaaaaaaaaaaaaaa/);
});
