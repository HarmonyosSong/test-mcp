import assert from 'node:assert/strict';
import test from 'node:test';

import { hasActionablePriorConsultation, parseVerdictMarker, validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';
import type { BindingHistory } from '../src/diagnosis/source-binding.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';

function registryWithObservation(): { registry: ObservationRegistry; id: string } {
  const registry = new ObservationRegistry();
  const captured = registry.capture('read_project_file', { relative_path: 'src/a.ets' }, {
    path: 'src/a.ets',
    start_line: 1,
    content: 'throw new Error("boom")',
  }) as { evidence_refs: Array<{ id: string }> };
  return { registry, id: captured.evidence_refs[0]!.id };
}

test('合格回答通过并解析判定锚点', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：已定位\n崩溃由空指针引起，见 ${id} 的抛出点。`;
  const check = validateFinalAnswer(text, registry);
  assert.equal(check.ok, true);
  if (check.ok) assert.equal(check.verdict, 'located');
  assert.equal(parseVerdictMarker(text), 'located');
  assert.equal(parseVerdictMarker('判定：证据不足\n还需要日志'), 'insufficient_evidence');
});

test('空回答被打回', () => {
  const check = validateFinalAnswer('   ', new ObservationRegistry());
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /没有输出任何回答/);
});

test('DSML/工具协议文本泄露被打回；代码块内讨论协议豁免', () => {
  const { registry, id } = registryWithObservation();
  const leaked = `判定：已定位\n<｜｜DSML｜｜invoke name="read_project_file">… ${id}`;
  assert.equal(validateFinalAnswer(leaked, registry).ok, false);

  const discussing = '判定：证据不足\n```\n<｜｜DSML｜｜invoke name="x"> 是协议示例\n```\n需要更多日志。';
  assert.equal(validateFinalAnswer(discussing, registry).ok, true);
});

test('引用不存在的 ev-ID 被打回；真实 ID 通过', () => {
  const { registry, id } = registryWithObservation();
  const fabricated = `判定：可能定位\n见 ev-0000000000000000 的观测。`;
  const check = validateFinalAnswer(fabricated, registry);
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /不存在的观测 ID/);

  const real = `判定：可能定位\n见 ${id} 的抛出点。`;
  assert.equal(validateFinalAnswer(real, registry).ok, true);
});

test('用户引用 ev-user-* 同样接受在册校验', () => {
  const registry = new ObservationRegistry({ inputTexts: ['提交作业失败，提示网络异常'] });
  const userRef = registry.registerUserTexts()[0]!.id;
  const ok = validateFinalAnswer(`判定：证据不足\n用户描述（${userRef}）缺少日志支撑。`, registry);
  assert.equal(ok.ok, true);
  const bad = validateFinalAnswer('判定：证据不足\n见 ev-user-000000000000。', registry);
  assert.equal(bad.ok, false);
});

test('缺少判定锚点被打回', () => {
  const { registry, id } = registryWithObservation();
  const check = validateFinalAnswer(`崩溃原因见 ${id}。`, registry);
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /判定锚点/);
});

test('判定：信息查询 通过校验', () => {
  const registry = new ObservationRegistry();
  const text = `判定：信息查询

【学员信息】
学员编号：184010299547
UID：5570040

【最近登录设备（近3天）】
- iPad / 5.106.0 / device_id ABC`;
  const check = validateFinalAnswer(text, registry);
  assert.equal(check.ok, true);
  if (check.ok) assert.equal(check.verdict, 'info_lookup');
  assert.equal(parseVerdictMarker(text), 'info_lookup');
});

test('信息查询未调日志工具却写未登录/暂无线索 → 打回', () => {
  const registry = new ObservationRegistry();
  const emptyLogin = `判定：信息查询

【学员信息】
UID：5570040

【最近登录设备（近3天）】
- 最近 3 天未登录`;
  const noTool = validateFinalAnswer(emptyLogin, registry, { calledTools: ['lookup_learner'] });
  assert.equal(noTool.ok, false);
  if (!noTool.ok) assert.match(noTool.feedback, /尚未双侧覆盖/);

  const vague = `判定：信息查询\n\n【最近登录设备（近3天）】\n暂无近 3 天登录设备线索。`;
  assert.equal(validateFinalAnswer(vague, registry).ok, false);

  // 只打日志中心 query、未打云日志 → 仍打回（客户端线索假阴性）
  const onlyLogcenter = validateFinalAnswer(emptyLogin, registry, { calledTools: ['query'] });
  assert.equal(onlyLogcenter.ok, false);

  // 只打云、未打日志中心 → 打回（须双侧）
  const onlyCloud = validateFinalAnswer(emptyLogin, registry, { calledTools: ['cloud_search'] });
  assert.equal(onlyCloud.ok, false);

  const bothSides = validateFinalAnswer(emptyLogin, registry, {
    calledTools: ['cloud_search', 'query'],
    logQueries: ['5570040'],
  });
  assert.equal(bothSides.ok, true);

  // search_both_logs 不带 cloud 参数只查日志中心单侧 → 仍打回（按参数不按工具名）
  const singleSide = validateFinalAnswer(emptyLogin, registry, {
    calledTools: ['search_both_logs'],
    logQueries: ['5570040'],
  });
  assert.equal(singleSide.ok, false);
  if (!singleSide.ok) assert.match(singleSide.feedback, /cloud/);

  const afterLog = validateFinalAnswer(emptyLogin, registry, {
    calledTools: ['lookup_learner', 'search_both_logs'],
    logQueries: ['5570040'],
    searchBothWithCloud: true,
  });
  assert.equal(afterLog.ok, true);

  // 用 card 当 query 后写未登录 → 打回
  const cardQuery = validateFinalAnswer(emptyLogin, registry, {
    calledTools: ['search_both_logs'],
    logQueries: ['184010299547'],
    searchBothWithCloud: true,
  });
  assert.equal(cardQuery.ok, false);
  if (!cardQuery.ok) assert.match(cardQuery.feedback, /学员编号/);

  const unavailable = `判定：信息查询\n\n【学员信息】\nUID：5570040\n\n【最近登录设备（近3天）】\n- 设备侧暂不可查`;
  assert.equal(validateFinalAnswer(unavailable, registry, { calledTools: ['lookup_learner'] }).ok, true);
});

test('声称已发起协查但本轮未调协查工具 → 打回；真调过 → 放行', () => {
  const registry = new ObservationRegistry();
  // 线上事故复刻（conv-c85c14a684）：把「发起协查」当叙述写进最终答复，实际从未调用。
  const claim = '判定：可能定位（初步）\n已把这批失败请求的原始对账凭据提交服务端协查，协查结果稍后会在本会话内同步。';
  const noCall = validateFinalAnswer(claim, registry, { calledTools: ['cloud_search'] });
  assert.equal(noCall.ok, false);
  if (!noCall.ok) assert.match(noCall.feedback, /并未调用 request_compass_followup/);

  // 「协查进行中」式表述同样拦截。
  const ongoing = '判定：可能定位（初步）\n服务端协查进行中，结果稍后同步。';
  assert.equal(validateFinalAnswer(ongoing, registry, { calledTools: ['cloud_search'] }).ok, false);

  // 真调过后台协查工具：放行（两种协查工具都算）。
  assert.equal(
    validateFinalAnswer(claim, registry, { calledTools: ['request_compass_followup'] }).ok,
    true,
  );
  assert.equal(
    validateFinalAnswer(ongoing, registry, { calledTools: ['consult_compass'] }).ok,
    true,
  );

  // 不误伤：说明「未协查」或建议「可再次发起协查」不是声称在途。
  const noClaim = '判定：可能定位\n本地证据缺口如上，未发起协查；如需服务端结论，可再次提问重新发起协查。';
  assert.equal(validateFinalAnswer(noClaim, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('话术变体同样拦截：枚举动词之外的假声称（线上 conv-2047a895d6 / conv-0932995f40 复刻）', () => {
  const registry = new ObservationRegistry();
  // conv-2047a895d6（2026-12-02）：动词「发往」绕过「发起|提交」枚举，24 次工具零协查。
  const shipped = '判定：可能定位\n要直接给出根因，仍需确认后端接口返回，我已把这个问题发往服务端协查，会核对这两个接口对该学员的返回内容。';
  assert.equal(validateFinalAnswer(shipped, registry, { calledTools: ['cloud_search'] }).ok, false);

  // conv-0932995f40（2026-12-02）：倒装「协查已在后台发起：核实…」，「发起」后不紧跟「协查」，38 次工具零协查。
  const inverted = '判定：可能定位\n服务端协查已在后台发起：核实两个接口的返回字段差异；这份结果稍后会在本会话内同步。';
  assert.equal(validateFinalAnswer(inverted, registry, { calledTools: ['cloud_search'] }).ok, false);

  // 同样的话真调过协查工具则放行。
  assert.equal(validateFinalAnswer(shipped, registry, { calledTools: ['request_compass_followup'] }).ok, true);
  assert.equal(validateFinalAnswer(inverted, registry, { calledTools: ['consult_compass'] }).ok, true);

  // 不误伤意愿/疑问/否定形态：这些不是声称在途。
  const offering = '判定：证据不足\n要定案需服务端核对，我可以正式发起服务端协查，需要我发起吗？';
  assert.equal(validateFinalAnswer(offering, registry, { calledTools: ['cloud_search'] }).ok, true);
  const denied = '判定：可能定位\n本轮未发起服务端协查；如需服务端结论，可再次提问。';
  assert.equal(validateFinalAnswer(denied, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('跨轮引述既有协查合法：会话历史存在已发出的协查时，在途/完成陈述不打回', () => {
  const registry = new ObservationRegistry();
  // 协查是跨轮异步设计：第 1 轮真发起后，第 2 轮用户追问时本轮 calledTools 无协查工具，
  // 模型如实陈述「还在进行中」必须放行，否则逼迫模型重复真发起或写假话。
  const inFlight = '判定：可能定位（初步）\n服务端协查还在后台进行中，结果回来我会在本会话内同步。';
  assert.equal(
    validateFinalAnswer(inFlight, registry, { calledTools: ['cloud_search'], hasPriorConsultation: true }).ok,
    true,
  );
  // 完成态引述同样合法。
  const settled = '判定：已定位\n服务端协查已确认根因是接口未下发字段，与本地源码结论一致。';
  assert.equal(
    validateFinalAnswer(settled, registry, { calledTools: ['cloud_search'], hasPriorConsultation: true }).ok,
    true,
  );
  // 无历史协查时同样的句子仍是假声称。
  assert.equal(validateFinalAnswer(inFlight, registry, { calledTools: ['cloud_search'] }).ok, false);
  assert.equal(validateFinalAnswer(settled, registry, { calledTools: ['cloud_search'] }).ok, false);
});

test('时态词变体：「了/协查中」等完成态写法拦截，「为了/除了」不误伤', () => {
  const registry = new ObservationRegistry();
  // 「了」完成态：review 探针复刻。
  const le = '判定：可能定位\n这个问题提交服务端协查了，有结果我同步给大家。';
  assert.equal(validateFinalAnswer(le, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 「协查中」进行态（旧正则「协查进行中」的回归保持）。
  const mid = '判定：可能定位\n服务端协查中，请稍候。';
  assert.equal(validateFinalAnswer(mid, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 「为了/除了」的「了」不是完成态。
  const purpose = '判定：证据不足\n为了后续协查方便，我先整理了日志时间线。';
  assert.equal(validateFinalAnswer(purpose, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('否定词只在「协查」前紧邻生效：转折/后置否定不豁免假声称', () => {
  const registry = new ObservationRegistry();
  // 「不」出现在声称之后（转折），不能救下整句。
  const twist = '判定：可能定位\n协查已发往服务端，但不知道什么时候返回。';
  assert.equal(validateFinalAnswer(twist, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 「未来」的「未」不是否定词（旧正则可拦「协查结果…同步」，回归保持）。
  const future = '判定：可能定位（初步）\n服务端协查结果未来会同步到本会话。';
  assert.equal(validateFinalAnswer(future, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 紧邻前置否定合法。
  const negated = '判定：证据不足\n本轮无需协查，缺口在日志覆盖。';
  assert.equal(validateFinalAnswer(negated, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('承诺态词（稍后/同步/推送）须与结果/会话共现：转发义与意愿态不误伤', () => {
  const registry = new ObservationRegistry();
  // 知音楼模板话术变体：「同步+人」是转发给研发，不是协查承诺。
  const forward = '判定：已定位\n该问题归属服务端，请同步服务端研发同学协查跟进。';
  assert.equal(validateFinalAnswer(forward, registry, { calledTools: ['cloud_search'] }).ok, true);
  // 意愿+时间词不是承诺。
  const laterOffer = '判定：证据不足\n如需要，稍后我可以帮你发起服务端协查。';
  assert.equal(validateFinalAnswer(laterOffer, registry, { calledTools: ['cloud_search'] }).ok, true);
  // 结果+同步仍是承诺态（回归保持）。
  const promise = '判定：可能定位（初步）\n协查结果稍后同步。';
  assert.equal(validateFinalAnswer(promise, registry, { calledTools: ['cloud_search'] }).ok, false);
});

test('「已知/已确认事实」等描述性搭配不算完成态，但「协查已确认根因」仍拦截', () => {
  const registry = new ObservationRegistry();
  const known = '判定：证据不足\n基于已知学员信息，建议发起服务端协查核对。';
  assert.equal(validateFinalAnswer(known, registry, { calledTools: ['cloud_search'] }).ok, true);
  const confirmed = '判定：已定位\n服务端协查已确认根因是接口未下发字段。';
  assert.equal(validateFinalAnswer(confirmed, registry, { calledTools: ['cloud_search'] }).ok, false);
});

test('半角标点同样是小句边界；打回反馈回显命中的小句', () => {
  const registry = new ObservationRegistry();
  // 半角冒号切开，「稍后」不串进含「协查」的小句。
  const halfWidth = '判定：证据不足\n需要协查吗: 稍后告诉我一声即可。';
  assert.equal(validateFinalAnswer(halfWidth, registry, { calledTools: ['cloud_search'] }).ok, true);
  // feedback 带命中小句，模型能定位是哪句触发。
  const check = validateFinalAnswer(
    '判定：可能定位\n本地证据不足，我已把这个问题发往服务端协查，请等结果。',
    registry,
    { calledTools: ['cloud_search'] },
  );
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /我已把这个问题发往服务端协查/);
});

test('hasActionablePriorConsultation：只有在途(sent)/完成(completed)的历史协查才豁免假声称校验', () => {
  // 协查已失败/过期/失联后，「协查仍在进行中」类声称必须照常拦截——终态不是「在途」。
  assert.equal(hasActionablePriorConsultation([{ status: 'sent' }]), true);
  assert.equal(hasActionablePriorConsultation([{ status: 'completed' }]), true);
  assert.equal(hasActionablePriorConsultation([{ status: 'failed' }]), false);
  assert.equal(hasActionablePriorConsultation([{ status: 'expired' }]), false);
  assert.equal(hasActionablePriorConsultation([{ status: 'unknown' }]), false);
  assert.equal(hasActionablePriorConsultation([{ status: 'pending' }]), false);
  assert.equal(hasActionablePriorConsultation([]), false);
  // 混合记录：任意一条在途/完成即豁免。
  assert.equal(hasActionablePriorConsultation([{ status: 'failed' }, { status: 'completed' }]), true);
});

test('多端问题漏绑「从未尝试」的端 → 打回；补绑后放行', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：已定位\n三端入参给法一致，见 ${id}。`;
  const question = '鸿蒙、iOS、安卓三端 userinfo 接口 talModifyTime 入参怎么给';
  // 复刻 2026-12-07 评测 three_0001 死因：只绑两端就收尾
  const partial: BindingHistory = { attempted: new Set(['harmony', 'ios']), bound: new Set(['harmony', 'ios']), roundBound: new Set(['harmony', 'ios']) };
  const check = validateFinalAnswer(text, registry, { question, bindingHistory: partial });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /安卓|android/);

  const full: BindingHistory = { attempted: new Set(['harmony', 'ios', 'android']), bound: new Set(['harmony', 'ios', 'android']), roundBound: new Set(['harmony', 'ios', 'android']) };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: full }).ok, true);
});

test('多端问题缺端但已尝试绑定失败（如实缺口）→ 放行', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：可能定位\n鸿蒙与 iOS 入参一致（${id}）；安卓快照未登记该版本，缺口已说明。`;
  const question = '鸿蒙 iOS 安卓三端入参怎么给';
  const history: BindingHistory = { attempted: new Set(['harmony', 'ios', 'android']), bound: new Set(['harmony', 'ios']), roundBound: new Set(['harmony', 'ios']) };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: history }).ok, true);
});

test('绑定完整性只在已绑过至少一端时启用：纯日志/知识定位的多端问题不打扰', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：已定位\n三端共同的服务端配置问题，见 ${id}。`;
  const question = '鸿蒙 iOS 安卓三端都打不开页面';
  const none: BindingHistory = { attempted: new Set(), bound: new Set(), roundBound: new Set([]) };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: none }).ok, true);
});

test('单端问题不启用多端绑定校验；查学员信息未绑源码自然豁免', () => {
  const { registry, id } = registryWithObservation();
  const singleBound: BindingHistory = { attempted: new Set(['harmony']), bound: new Set(['harmony']), roundBound: new Set(['harmony']) };
  assert.equal(
    validateFinalAnswer(`判定：已定位\n鸿蒙端问题见 ${id}。`, registry, { question: '鸿蒙端闪退', bindingHistory: singleBound }).ok,
    true,
  );
  // 查学员信息：多端提及只是背景，未绑源码（bound=0）→ 守卫豁免，不打回。
  const lookup = '判定：信息查询\n学员信息如下。';
  const none: BindingHistory = { attempted: new Set(), bound: new Set(), roundBound: new Set([]) };
  assert.equal(
    validateFinalAnswer(lookup, registry, { question: '学员在鸿蒙和 iOS 都有设备，查一下', bindingHistory: none }).ok,
    true,
  );
});

test('谎称「绑定成功端的源码读不到」→ 打回；该端未绑成功则放行', () => {
  const { registry, id } = registryWithObservation();
  // 复刻 2026-12-07 评测幻觉：iOS 快照 bound_compare 成功却声称读不到
  const text = `判定：证据不足\niOS 端源码快照不全，无法读取实现，另见 ${id}。`;
  const bound: BindingHistory = { attempted: new Set(['ios']), bound: new Set(['ios']), roundBound: new Set(['ios']) };
  const check = validateFinalAnswer(text, registry, { question: 'iOS 入参怎么给', bindingHistory: bound });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /iOS/);

  const unbound: BindingHistory = { attempted: new Set(['ios']), bound: new Set(), roundBound: new Set([]) };
  assert.equal(validateFinalAnswer(text, registry, { question: 'iOS 入参怎么给', bindingHistory: unbound }).ok, true);
});

test('信息查询判定的多端逻辑查询漏绑同样打回（绑定完整性不由判定词 gating）', () => {
  const { registry, id } = registryWithObservation();
  // 复刻 conv-f83a287019：三端逻辑梳理，绑 harmony+android，ios 从未尝试，判定信息查询
  const text = `判定：信息查询\n三端跨报逻辑梳理（${id}）。iOS 端未绑定，三端里只能给两端。`;
  const question = '帮我梳理一下详细三端跨续报的逻辑，鸿蒙 iOS 安卓';
  const history: BindingHistory = { attempted: new Set(['harmony', 'android']), bound: new Set(['harmony', 'android']), roundBound: new Set(['harmony', 'android']) };
  const check = validateFinalAnswer(text, registry, { question, bindingHistory: history });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /iOS/);
});

test('查学员信息（信息查询判定、未绑源码）不触发绑定完整性校验', () => {
  const { registry } = registryWithObservation();
  const text = '判定：信息查询\n学员信息如下。';
  const question = '学员在鸿蒙和 iOS 都有设备，查一下';
  const none: BindingHistory = { attempted: new Set(), bound: new Set(), roundBound: new Set([]) };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: none }).ok, true);
});

test('「三端」不点名的多端查询漏绑同样打回（复刻 conv-2937fb9153）', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：信息查询\n三端跨报逻辑差异文档（${id}）。`;
  const question = '帮我梳理一下详细三端跨续报的逻辑，期间调用什么接口 如何处理路由 不同业务报名入参数等，整理一个差异文档';
  const history: BindingHistory = { attempted: new Set(['harmony', 'android']), bound: new Set(['harmony', 'android']), roundBound: new Set(['harmony', 'android']) };
  const check = validateFinalAnswer(text, registry, { question, bindingHistory: history });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /iOS/);
});

test('审计#1：工具异常判定不再是逃生门——本轮真绑过仍校验漏绑', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：工具异常\n三端逻辑（${id}），iOS 未绑定。`;
  const question = '三端跨报逻辑梳理';
  const history: BindingHistory = { attempted: new Set(['harmony', 'android']), bound: new Set(['harmony', 'android']), roundBound: new Set(['harmony', 'android']) };
  const check = validateFinalAnswer(text, registry, { question, bindingHistory: history });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /iOS/);
});

test('审计#8：多轮对比已挂载对照端、本轮零 prepare_source → 不误打回', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：已定位\n三端差异（${id}）。`;
  const question = '再对比下三端差异';
  // 本轮没调 prepare_source（roundBound 空），但三端都已挂载可用
  const history: BindingHistory = {
    attempted: new Set(['harmony', 'android', 'ios']),
    bound: new Set(['harmony', 'android', 'ios']),
    roundBound: new Set(),
  };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: history }).ok, true);
});

test('审计#8：纯日志多端提问、仅历史主绑定（本轮零绑定）→ 不误打回', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：已定位\n三端共同的服务端配置问题（${id}）。`;
  const question = '三端是不是同一个服务端配置问题';
  const history: BindingHistory = { attempted: new Set(['harmony']), bound: new Set(['harmony']), roundBound: new Set() };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: history }).ok, true);
});

test('审计#8：本轮重绑一端+已挂载其余两端 → 可用绑定齐全不误打回', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：已定位\n三端差异（${id}）。`;
  const question = '三端差异';
  const history: BindingHistory = {
    attempted: new Set(['harmony', 'android', 'ios']),
    bound: new Set(['harmony', 'android', 'ios']),
    roundBound: new Set(['harmony']),
  };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: history }).ok, true);
});

test('校验8：本轮真绑端零取证 → 打回；取证齐放行；仅历史可用不点亮守卫', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：信息查询\n鸿蒙实现已核实（${id}）；iOS/安卓待补，请确认是否继续逐端取证。`;
  const question = '鸿蒙 iOS 安卓三端跨报逻辑梳理';
  const full = { attempted: new Set(['harmony', 'ios', 'android'] as const), bound: new Set(['harmony', 'ios', 'android'] as const), roundBound: new Set(['harmony', 'ios', 'android'] as const) };
  const check = validateFinalAnswer(text, registry, { question, bindingHistory: full, evidencedPlatforms: new Set(['harmony'] as const) });
  assert.equal(check.ok, false);
  if (!check.ok) {
    assert.match(check.feedback, /iOS/);
    assert.match(check.feedback, /安卓/);
    assert.match(check.feedback, /绑定不是取证|读取\/搜索/);
  }
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: full, evidencedPlatforms: new Set(['harmony', 'ios', 'android'] as const) }).ok, true);
  // 仅历史可用（roundBound 空）：多轮续查不点亮取证守卫（审计 #8 同口径）
  const historical = { attempted: new Set(['harmony', 'ios', 'android'] as const), bound: new Set(['harmony', 'ios', 'android'] as const), roundBound: new Set<never>() };
  assert.equal(validateFinalAnswer(text, registry, { question, bindingHistory: historical, evidencedPlatforms: new Set(['harmony'] as const) }).ok, true);
});

test('校验8 豁免：单端问题 / 不传 evidencedPlatforms（向后兼容）', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：信息查询\n实现已核实（${id}）。`;
  const single = { attempted: new Set(['harmony'] as const), bound: new Set(['harmony'] as const), roundBound: new Set(['harmony'] as const) };
  assert.equal(validateFinalAnswer(text, registry, { question: '鸿蒙跨报逻辑', bindingHistory: single, evidencedPlatforms: new Set() }).ok, true);
  const full = { attempted: new Set(['harmony', 'ios', 'android'] as const), bound: new Set(['harmony', 'ios', 'android'] as const), roundBound: new Set(['harmony', 'ios', 'android'] as const) };
  assert.equal(validateFinalAnswer(text, registry, { question: '鸿蒙 iOS 安卓三端跨报', bindingHistory: full }).ok, true);
});
