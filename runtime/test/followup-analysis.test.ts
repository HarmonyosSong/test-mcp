import assert from 'node:assert/strict';
import test from 'node:test';

import { analyzeFollowupWithSource, composeYachFollowupFallback, synthesizeYachFollowupReply } from '../src/diagnosis/followup-analysis.js';
import { composeFollowupMessage, type CompassFollowupOutcome } from '../src/capabilities/consult-tool.js';
import { ConversationRecordSchema } from '../src/domain/schemas.js';

const timestamp = '2026-11-19T00:00:00.000Z';

function makeConversation() {
  return ConversationRecordSchema.parse({
    id: 'conv-analysis',
    title: 't',
    workspace_path: '/tmp/workspace',
    messages: [
      { id: 'msg-0', role: 'user', content: '支付过程中出现问题2', created_at: timestamp },
    ],
    created_at: timestamp,
    updated_at: timestamp,
  });
}

function makeOutcome(overrides: Partial<CompassFollowupOutcome> = {}): CompassFollowupOutcome {
  return {
    state: 'completed',
    text: '下游 pay-trade 返回 status=2 orderInfo为空，根因是客户端请求体 orderInfo 传了空字符串。',
    taskId: 'task-1',
    contextId: 'ctx-1',
    truncated: false,
    limitations: [],
    durationMs: 1000,
    ...overrides,
  };
}

function makeInput(runRound: (prompt: string) => Promise<{ text: string; inputTokens: number | null; outputTokens: number | null } | null>) {
  return {
    // runRound 已注入，这两个字段不会被触达。
    modelConfiguration: null as never,
    capabilities: null as never,
    conversation: makeConversation(),
    outcome: makeOutcome(),
    runRound,
  };
}

test('协查为纯服务端原因：模型回哨兵词则不产出分析段', async () => {
  const result = await analyzeFollowupWithSource(
    makeInput(async () => ({ text: '无需客户端分析：orderInfo 由服务端模板渲染时丢失。', inputTokens: 10, outputTokens: 5 })),
  );
  assert.equal(result, null);
});

test('客户端侧原因：返回清洗后的分析正文与 token 用量', async () => {
  const result = await analyzeFollowupWithSource(
    makeInput(async (prompt) => {
      assert.match(prompt, /支付过程中出现问题2/);
      assert.match(prompt, /orderInfo 传了空字符串/);
      return {
        text: 'orderInfo 由收银台 XesAppCashierDeskViewController.ets:1293 拼接课程名生成；订单详情入口（OrderDetailPage.ets:318）赋值被注释，classInfoArray 恒为空。',
        inputTokens: 100,
        outputTokens: 50,
      };
    }),
  );
  assert.ok(result);
  assert.match(result.text, /XesAppCashierDeskViewController\.ets:1293/);
  assert.equal(result.inputTokens, 100);
  assert.equal(result.outputTokens, 50);
});

test('模型违规带判定锚点时剥除该行', async () => {
  const result = await analyzeFollowupWithSource(
    makeInput(async () => ({ text: '判定：已定位\n正文：构造点在某文件。', inputTokens: null, outputTokens: null })),
  );
  assert.ok(result);
  assert.equal(result.text, '正文：构造点在某文件。');
});

test('分析轮抛错/空输出/未完成态一律回退 null，不影响协查转发', async () => {
  assert.equal(await analyzeFollowupWithSource(makeInput(async () => { throw new Error('model down'); })), null);
  assert.equal(await analyzeFollowupWithSource(makeInput(async () => ({ text: '   ', inputTokens: null, outputTokens: null }))), null);
  assert.equal(await analyzeFollowupWithSource(makeInput(async () => null)), null);

  const failed = makeInput(async () => {
    assert.fail('未完成态不应触发分析轮');
  });
  failed.outcome = makeOutcome({ state: 'failed', text: '', error: 'A2A timeout' });
  assert.equal(await analyzeFollowupWithSource(failed), null);
});

test('超长分析按上限截断', async () => {
  const result = await analyzeFollowupWithSource(
    makeInput(async () => ({ text: '长'.repeat(3_000), inputTokens: null, outputTokens: null })),
  );
  assert.ok(result);
  assert.ok(result.text.length <= 1_501);
  assert.ok(result.text.endsWith('…'));
});

// ———— onSkip 跳过原因：观测面板据此区分「为什么没分析」 ————

test('会话未绑定源码快照：不触发模型轮，onSkip 报告未绑定', async () => {
  const skips: string[] = [];
  const input = makeInput(async () => {
    assert.fail('未绑源码不应触发分析轮');
  });
  input.conversation = ConversationRecordSchema.parse({
    id: 'conv-nosource',
    title: 't',
    workspace_path: null,
    messages: [{ id: 'msg-0', role: 'user', content: '支付问题', created_at: timestamp }],
    created_at: timestamp,
    updated_at: timestamp,
  });
  const result = await analyzeFollowupWithSource({ ...input, onSkip: (reason) => skips.push(reason) });
  assert.equal(result, null);
  assert.deepEqual(skips, ['会话未绑定源码快照']);
});

test('onSkip 依次报告：纯服务端原因 / 无产出 / 异常 / 协查未完成', async () => {
  const skips: string[] = [];
  const onSkip = (reason: string) => skips.push(reason);

  await analyzeFollowupWithSource({
    ...makeInput(async () => ({ text: '无需客户端分析：纯服务端配置。', inputTokens: 1, outputTokens: 1 })),
    onSkip,
  });
  await analyzeFollowupWithSource({ ...makeInput(async () => null), onSkip });
  await analyzeFollowupWithSource({
    ...makeInput(async () => {
      throw new Error('model down');
    }),
    onSkip,
  });
  const failed = makeInput(async () => null);
  failed.outcome = makeOutcome({ state: 'failed', text: '', error: 'A2A timeout' });
  await analyzeFollowupWithSource({ ...failed, onSkip });

  assert.deepEqual(skips, [
    '模型判定无需客户端补充分析',
    '分析轮无产出（超时或空输出）',
    '分析轮异常：model down',
    '协查未完成或无结论文本',
  ]);
});

test('composeFollowupMessage 有分析时追加客户端侧段落', () => {
  const text = composeFollowupMessage(makeOutcome(), '构造点在某文件:1293。');
  assert.match(text, /【服务端协查结果】/);
  assert.match(text, /【客户端侧补充分析】\n构造点在某文件:1293。/);
  assert.match(text, /如有冲突以可观测证据为准/);

  const plain = composeFollowupMessage(makeOutcome());
  assert.ok(!plain.includes('客户端侧补充分析'));

  const failed = composeFollowupMessage(makeOutcome({ state: 'failed', text: '', error: 'A2A timeout' }), '不应出现');
  assert.ok(!failed.includes('客户端侧补充分析'));
  assert.match(failed, /协查超时或失败/);
});

// ———— synthesizeYachFollowupReply（知音楼模板 v2 综合终稿） ————

function makeYachConversation() {
  return ConversationRecordSchema.parse({
    id: 'conv-yach',
    title: 'IM群 · 张三',
    channel: 'yach_im',
    messages: [
      { id: 'msg-0', role: 'user', content: '支付过程中出现问题2', created_at: timestamp },
      { id: 'msg-1', role: 'assistant', content: '判定：可能定位（初步）\n**【给支持老师】**初步指向服务端……', created_at: timestamp },
    ],
    created_at: timestamp,
    updated_at: timestamp,
  });
}

function synthesisInput(runRound: (prompt: string) => Promise<{ text: string; inputTokens: number | null; outputTokens: number | null } | null>) {
  return {
    modelConfiguration: null as never,
    conversation: makeYachConversation(),
    outcome: makeOutcome(),
    analysis: 'orderInfo 由收银台拼接课程名，订单详情入口漏赋值。',
    runRound,
  };
}

test('综合答复：材料齐装进入 prompt，自然查询答复与真实证据引用原样返回', async () => {
  const result = await synthesizeYachFollowupReply({
    ...synthesisInput(async (prompt) => {
      assert.match(prompt, /支付过程中出现问题2/);
      assert.match(prompt, /原问题意图：/);
      assert.match(prompt, /初步指向服务端/);
      assert.match(prompt, /orderInfo 传了空字符串/);
      assert.match(prompt, /订单详情入口漏赋值/);
      assert.match(prompt, /ev-aaaaaaaaaaaaaaaa/);
      return {
        text: '判定：信息查询\n\n服务端收到 orderInfo 为空时会返回参数错误（ev-aaaaaaaaaaaaaaaa）。',
        inputTokens: 500,
        outputTokens: 120,
      };
    }),
    originalQuestion: '支付过程中出现问题2',
    intent: 'explanation',
    availableEvidence: [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external', source: 'compass:compass_followup' }],
  });
  assert.ok(result);
  assert.match(result.text, /^判定：信息查询/);
  assert.match(result.text, /ev-aaaaaaaaaaaaaaaa/);
  assert.equal(result.inputTokens, 500);
});

test('综合答复缺判定锚点/空输出/异常一律回退 null（走拼装文案）', async () => {
  assert.equal(await synthesizeYachFollowupReply(synthesisInput(async () => ({ text: '没有锚点的答复', inputTokens: null, outputTokens: null }))), null);
  assert.equal(await synthesizeYachFollowupReply(synthesisInput(async () => ({ text: '  ', inputTokens: null, outputTokens: null }))), null);
  assert.equal(await synthesizeYachFollowupReply(synthesisInput(async () => null)), null);
  assert.equal(await synthesizeYachFollowupReply(synthesisInput(async () => { throw new Error('timeout'); })), null);
});

test('综合答复支持信息查询锚点；禁止伪造/遗漏已有证据编号', async () => {
  const evidence = [{ id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external' as const, source: 'compass:compass_followup' }];
  const ok = await synthesizeYachFollowupReply({
    ...synthesisInput(async () => ({
      text: '判定：信息查询\n\n接口只有一个必填参数（ev-aaaaaaaaaaaaaaaa）。',
      inputTokens: 1, outputTokens: 1,
    })),
    originalQuestion: '这个接口哪些参数必填',
    intent: 'explanation',
    availableEvidence: evidence,
  });
  assert.ok(ok);
  assert.match(ok!.text, /^判定：信息查询/);

  const fabricated = await synthesizeYachFollowupReply({
    ...synthesisInput(async () => ({
      text: '判定：信息查询\n\n答案（ev-bbbbbbbbbbbbbbbb）。', inputTokens: 1, outputTokens: 1,
    })),
    availableEvidence: evidence,
  });
  assert.equal(fabricated, null);

  const missingCitation = await synthesizeYachFollowupReply({
    ...synthesisInput(async () => ({ text: '判定：信息查询\n\n答案没有引用。', inputTokens: 1, outputTokens: 1 })),
    availableEvidence: evidence,
  });
  assert.equal(missingCitation, null);
});

test('协查未完成时不触发综合轮', async () => {
  const input = synthesisInput(async () => {
    assert.fail('未完成态不应触发综合轮');
  });
  input.outcome = makeOutcome({ state: 'failed', text: '', error: 'A2A timeout' });
  assert.equal(await synthesizeYachFollowupReply(input), null);
});

test('张冠李戴防护：协查等待期间用户问了新问题，分析与综合必须锚定原问题与发起轮初步判定', async () => {
  // 审查复刻：协查在途时用户问 Q2 且轮 2 已完成，settle 时 lastUserText 取到 Q2、
  // preliminaryAnswer 取到 A2——Q1 的协查结论被嫁接到 Q2 推送进群（2026-12-03 三方审查 P0）。
  const conversation = ConversationRecordSchema.parse({
    id: 'conv-anchor',
    title: 'IM群 · 张三',
    channel: 'yach_im',
    workspace_path: '/tmp/workspace',
    messages: [
      { id: 'msg-u1', role: 'user', content: 'Q1 支付页面打不开', created_at: timestamp },
      { id: 'msg-a1', role: 'assistant', content: '判定：可能定位（初步）\n初步指向服务端支付接口。', created_at: timestamp },
      { id: 'msg-u2', role: 'user', content: 'Q2 登录验证码收不到', created_at: timestamp },
      { id: 'msg-a2', role: 'assistant', content: '判定：已定位\nQ2 是短信通道问题。', created_at: timestamp },
    ],
    created_at: timestamp,
    updated_at: timestamp,
  });

  // 分析轮：锚定 question 优先于最后一条 user 消息。
  await analyzeFollowupWithSource({
    modelConfiguration: null as never,
    capabilities: null as never,
    conversation,
    outcome: makeOutcome(),
    question: 'Q1 支付页面打不开',
    runRound: async (prompt) => {
      assert.match(prompt, /用户问题原文：Q1 支付页面打不开/);
      assert.ok(!prompt.includes('Q2 登录验证码'), '分析轮不得混入新问题');
      return { text: '无需客户端分析：纯服务端问题。', inputTokens: 1, outputTokens: 1 };
    },
  });

  // 综合轮：question 锚定原问题，preliminaryMessageId 锚定发起轮初步判定（而非最后一条 assistant）。
  const synthesis = await synthesizeYachFollowupReply({
    modelConfiguration: null as never,
    conversation,
    outcome: makeOutcome(),
    question: 'Q1 支付页面打不开',
    preliminaryMessageId: 'msg-a1',
    runRound: async (prompt) => {
      assert.match(prompt, /用户问题原文：Q1 支付页面打不开/);
      assert.match(prompt, /初步指向服务端支付接口/);
      assert.ok(!prompt.includes('Q2 登录验证码'), '综合轮不得混入新问题');
      assert.ok(!prompt.includes('Q2 是短信通道问题'), '综合轮不得混入新一轮判定');
      return {
        text: '判定：可能定位\n\n服务端返回了明确的处理结果。',
        inputTokens: 1,
        outputTokens: 1,
      };
    },
  });
  assert.ok(synthesis);
});

test('未指定锚点时回退会话尾部素材（兼容旧调用方）', async () => {
  const result = await synthesizeYachFollowupReply(
    synthesisInput(async (prompt) => {
      assert.match(prompt, /用户问题原文：支付过程中出现问题2/);
      assert.match(prompt, /初步指向服务端/);
      return {
        text: '判定：可能定位\n\n服务端返回了明确的处理结果。',
        inputTokens: 1,
        outputTokens: 1,
      };
    }),
  );
  assert.ok(result);
});

// ===== D6 综合终稿逻辑查询分支（设计 2026-12-08-multi-platform-source-slots） =====

import { synthesisInstructionsFor } from '../src/diagnosis/followup-analysis.js';

test('综合指令继承单最终答复规范，不依赖初稿标题选择故障/实现模板', () => {
  for (const [preliminary, intent] of [
    ['判定：已定位（初步）\n**【实现说明】**\n鸿蒙端……', 'explanation'],
    ['判定：可能定位（初步）\n**【给支持老师】**\n初步指向安卓端', 'incident'],
    ['', 'unknown'],
  ] as const) {
    const text = synthesisInstructionsFor(intent);
    assert.match(text, /根据老师当前真正想知道的内容/);
    assert.match(text, /老师只会收到一份最终答复/);
    assert.match(text, /输出为本轮唯一最终答复/);
    assert.doesNotMatch(text, /【给支持老师】/);
    assert.doesNotMatch(text, /模板输出，禁止模板外内容/);
    assert.doesNotMatch(text, /你现在根据已完成的服务端核实结果补充回答原问题/);
    // 同一自然规范，不因初稿标题改变；不同意图也不新增旧故障模板。
    assert.equal(synthesisInstructionsFor(intent), synthesisInstructionsFor('lookup'));
    assert.ok(preliminary !== undefined);
  }
});

test('无效父消息或不完整回执不调用模型', async () => {
  let calls = 0;
  const run = async () => { calls++; return null; };
  assert.equal(await synthesizeYachFollowupReply({ ...synthesisInput(run), preliminaryMessageId: 'missing' }), null);
  for (const outcome of [makeOutcome({truncated:true}), makeOutcome({text:'  '})]) {
    assert.equal(await analyzeFollowupWithSource({...makeInput(run),outcome}), null);
    assert.equal(await synthesizeYachFollowupReply({...synthesisInput(run),outcome}), null);
  }
  assert.equal(calls, 0);
});

test('哨兵、空正文和综合格式失败都记录消耗，只有哨兵表示主动跳过', async () => {
  const tokens = {inputTokens:17,outputTokens:4};
  for (const text of ['无需客户端分析。','   ','判定：已定位']) {
    const usages: unknown[] = [], reasons: string[] = [];
    const result = await analyzeFollowupWithSource({
      ...makeInput(async () => ({text,...tokens})),
      onUsage: usage => usages.push(usage), onSkip: reason => reasons.push(reason),
    });
    assert.equal(result,null);
    assert.deepEqual(usages,[tokens]);
    assert.deepEqual(reasons,[text.startsWith('无需') ? '模型判定无需客户端补充分析' : '分析轮无产出（超时或空输出）']);
  }
  for (const text of ['判定：已定位','判定：已定位\n判定：工具异常','判定：已定位\n判定：未知',
    '判定：已定位\n依据 ev-abc123','判定：已定位\n'+'文'.repeat(4500)]) {
    const usages: unknown[] = [];
    const result = await synthesizeYachFollowupReply({
      ...synthesisInput(async () => ({text,...tokens})), onUsage: usage => usages.push(usage),
    });
    assert.equal(result,null);
    assert.deepEqual(usages,[tokens]);
  }
});

test('综合回退按原意图自然表达，不回到故障归属模板', () => {
  const fallback = composeYachFollowupFallback({
    outcome: makeOutcome({ text: '接口只有一个必填参数 stu_id。' }),
    intent: 'explanation',
    analysis: '客户端按 Header 传递。',
    remoteEvidenceId: 'ev-aaaaaaaaaaaaaaaa',
  });
  assert.match(fallback, /^判定：信息查询/);
  assert.doesNotMatch(fallback, /【给支持老师】|【问题原因】/);
  assert.match(fallback, /接口只有一个必填参数/);
});

test('综合稿服务端确定主张必须引用本次协查回执，而非仅引客户端读取页', async () => {
  const evidence = [
    { id: 'ev-1111111111111111', kind: 'source' as const, source: 'repository:read_project_file', location: 'Client.java:1-20' },
    { id: 'ev-2222222222222222', kind: 'external' as const, source: 'compass:compass_followup' },
  ];
  const base = {
    ...synthesisInput(async () => ({
      text: '判定：信息查询\n服务端要求 stu_id 必填，缺失返回参数错误（ev-1111111111111111）。',
      inputTokens: 1, outputTokens: 1,
    })),
    intent: 'explanation' as const,
    availableEvidence: evidence,
  };
  // 只引客户端证据却下服务端确定主张：拒绝。
  assert.equal(await synthesizeYachFollowupReply(base), null);
  // 引用本次回执证据：通过。
  const withReceipt = await synthesizeYachFollowupReply({
    ...base,
    runRound: async () => ({
      text: '判定：信息查询\n服务端要求 stu_id 必填，缺失返回参数错误（ev-2222222222222222）。',
      inputTokens: 1, outputTokens: 1,
    }),
  });
  assert.ok(withReceipt);
  // 仅复述客户端事实、不做服务端确定主张：引客户端证据即可。
  const clientOnly = await synthesizeYachFollowupReply({
    ...base,
    runRound: async () => ({
      text: '判定：信息查询\n客户端通过请求头传 stu_id（ev-1111111111111111）。',
      inputTokens: 1, outputTokens: 1,
    }),
  });
  assert.ok(clientOnly);
  // 明确说明服务端缺口：不需要服务端回执引用。
  const gap = await synthesizeYachFollowupReply({
    ...base,
    runRound: async () => ({
      text: '判定：证据不足\n服务端校验规则尚未核实，客户端只传了 stu_id（ev-1111111111111111）。',
      inputTokens: 1, outputTokens: 1,
    }),
  });
  assert.ok(gap);
});

const SERVER_CONCLUSION_WITH_METADATA = `**服务端字段实际值（多退少补跨报成功、未结算记录）**

| 字段 | 服务端实际返回值 | 类型 |
|---|---|---|
| \`sourceClassPaied\` | \`true\`（原班报名 \`regist.getIsPay() == 1\`） | boolean |
| \`kuabaoType\` | \`3\`（多退少补转班） | number（Java \`Integer\`） |
| \`kuabaoStatus\` | \`4\`（未结算） | number（Java \`Integer\`） |

**结论：不是服务端字段口径问题，是客户端判定条件与字段类型不一致。** 多退少补场景原班已缴费，\`sourceClassPaied\` 为 \`true\`，\`kuabaoStatus === "4"\` 与数字 \`4\` 不成立。

说明：以上为部署镜像对应的源码实现，未取得该学员现场请求日志，实际响应以线上抓包为准。

代码来源：\`backstage-aggregation\` · 引用 \`refs/tags/26.12.01-2\`（提交 1c838cc8）；\`mplat-trade-regist\` · 分支 \`master\`（提交 153dffff）

**版本提示**　取码时主集群部署与最新成功构建不一致，本次以部署版本为准。
- \`trade-regist-prod\` 主集群部署 \`153dffff\`，最新成功构建 \`c66afcae\``;

test('综合回退隐藏内部来源与版本提示，并先结论后服务端关键字段', () => {
  const fallback = composeYachFollowupFallback({
    outcome: makeOutcome({ text: SERVER_CONCLUSION_WITH_METADATA }),
    intent: 'incident',
    parentContent: '判定：可能定位（初步）\n内部初稿。',
    remoteEvidenceId: 'ev-ffffffffffffffff',
  });
  assert.match(fallback, /^判定：可能定位\n\n\*\*结论：不是服务端字段口径问题/);
  const conclusionAt = fallback.indexOf('不是服务端字段口径问题');
  const fieldsAt = fallback.indexOf('服务端字段实际值');
  assert.ok(conclusionAt >= 0 && fieldsAt > conclusionAt, '结论必须出现在服务端字段表之前');
  assert.match(fallback, /\| `kuabaoStatus` \| `4`（未结算） \|/);
  assert.match(fallback, /未取得该学员现场请求日志/);
  assert.match(fallback, /依据 ev-ffffffffffffffff/);
  assert.doesNotMatch(fallback, /代码来源|版本提示|主集群|最新成功构建|backstage-aggregation|refs\/tags|153dffff|c66afcae/);
});

test('综合轮输入剔除内部溯源，结构化结论缺锚点时沿用原轮判定并先结论', async () => {
  let seenPrompt = '';
  const evidence = [
    {
      id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external' as const,
      source: 'compass:compass_followup', receipt: true,
    },
    {
      id: 'ev-1111111111111111', kind: 'source' as const,
      source: 'mcp:read_project_file', location: 'XesOrder/CrossReportSucceedListItem.ets:90',
    },
  ];
  const result = await synthesizeYachFollowupReply({
    ...synthesisInput(async (prompt) => {
      seenPrompt = prompt;
      return {
        text: [
          '## 结论',
          '',
          '优先怀疑客户端判定条件与字段类型不一致（ev-aaaaaaaaaaaaaaaa）。',
          '',
          '## 服务端字段实际值（多退少补跨报成功、未结算记录）',
          '',
          '服务端返回 `kuabaoStatus` 为数字 `4`（ev-aaaaaaaaaaaaaaaa）。',
          '',
          '代码来源：`backstage-aggregation` · 引用 `refs/tags/26.12.01-2`',
          '',
          '**版本提示**　取码时主集群部署与最新成功构建不一致。',
          '- `trade-regist-prod` 主集群部署 `153dffff`，最新成功构建 `c66afcae`',
        ].join('\n'),
        inputTokens: 1,
        outputTokens: 1,
      };
    }),
    outcome: makeOutcome({ text: SERVER_CONCLUSION_WITH_METADATA }),
    intent: 'incident',
    availableEvidence: evidence,
    receiptEvidenceIds: ['ev-aaaaaaaaaaaaaaaa'],
  });
  assert.ok(result);
  assert.match(result!.text, /^判定：可能定位\n\n## 结论/);
  assert.ok(result!.text.indexOf('优先怀疑') < result!.text.indexOf('服务端字段实际值'));
  assert.doesNotMatch(result!.text, /代码来源|版本提示|主集群|最新成功构建|backstage-aggregation|refs\/tags/);
  assert.doesNotMatch(seenPrompt, /代码来源|版本提示|主集群|最新成功构建|backstage-aggregation|refs\/tags/);
  assert.match(seenPrompt, /服务端字段实际值/);
  assert.match(seenPrompt, /【必须引用】[^\n]*ev-aaaaaaaaaaaaaaaa/);
  assert.ok(
    seenPrompt.indexOf('ev-aaaaaaaaaaaaaaaa') < seenPrompt.indexOf('（source /'),
    '回执编号应排在客户端源码证据之前并标注必须引用',
  );
  assert.match(seenPrompt, /服务端协查结论（来源：本轮完成态回执 ev-aaaaaaaaaaaaaaaa/);
});

test('综合轮仍拒绝与可能定位矛盾的确定表述，并规范加粗判定锚点', async () => {
  const evidence = [{
    id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external' as const,
    source: 'compass:compass_followup', receipt: true,
  }];
  const base = {
    ...synthesisInput(async () => ({ text: '', inputTokens: 1, outputTokens: 1 })),
    intent: 'incident' as const,
    availableEvidence: evidence,
    receiptEvidenceIds: ['ev-aaaaaaaaaaaaaaaa'],
  };
  const overdetermined = await synthesizeYachFollowupReply({
    ...base,
    runRound: async () => ({
      text: [
        '## 结论',
        '',
        '已定位为鸿蒙端字段类型判断不一致（ev-aaaaaaaaaaaaaaaa）。',
        '',
        '服务端返回 `kuabaoStatus` 为数字 `4`（ev-aaaaaaaaaaaaaaaa）。',
      ].join('\n'),
      inputTokens: 1,
      outputTokens: 1,
    }),
  });
  assert.equal(overdetermined, null);

  const boldAnchor = await synthesizeYachFollowupReply({
    ...base,
    runRound: async () => ({
      text: '**判定：可能定位。** 优先怀疑客户端字段类型判断不一致（ev-aaaaaaaaaaaaaaaa）。',
      inputTokens: 1,
      outputTokens: 1,
    }),
  });
  assert.ok(boldAnchor);
  assert.match(boldAnchor!.text, /^判定：可能定位\n\n优先怀疑客户端字段类型判断不一致/);
});

test('综合稿仅漏引服务端回执时带反馈重试一次', async () => {
  let calls = 0;
  const prompts: string[] = [];
  const evidence = [
    {
      id: 'ev-1111111111111111', kind: 'source' as const,
      source: 'mcp:read_project_file', location: 'X.ets:1',
    },
    {
      id: 'ev-2222222222222222', kind: 'external' as const,
      source: 'compass:compass_followup', receipt: true,
    },
  ];
  const result = await synthesizeYachFollowupReply({
    ...synthesisInput(async (prompt) => {
      calls += 1;
      prompts.push(prompt);
      return {
        text: calls === 1
          ? '判定：信息查询\n服务端要求 stu_id 必填（ev-1111111111111111）。'
          : '判定：信息查询\n服务端要求 stu_id 必填（ev-1111111111111111、ev-2222222222222222）。',
        inputTokens: 1,
        outputTokens: 1,
      };
    }),
    intent: 'explanation',
    availableEvidence: evidence,
    receiptEvidenceIds: ['ev-2222222222222222'],
  });
  assert.ok(result);
  assert.equal(calls, 2);
  assert.match(prompts[0]!, /【必须引用】[^\n]*ev-2222222222222222/);
  assert.match(prompts[1]!, /上一次综合稿因“服务端主张未引用本次完成态回执编号”被拒绝/);
  assert.match(result!.text, /ev-2222222222222222/);
});
