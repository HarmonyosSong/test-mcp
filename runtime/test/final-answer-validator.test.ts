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

test('确定性本地复现与一般实现说明分别判定', () => {
  const {registry,id} = registryWithObservation();
  const question = '最小复现 submit(null) 为什么报错？';
  const answer = '判定：信息查询\n提交时一定走到空值分支 '+id;
  assert.equal(validateFinalAnswer(answer,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(answer.replace('信息查询','已定位'),registry,{question}).ok,true);
  assert.equal(validateFinalAnswer(answer,registry,{question:'只问实现，submit(null) 返回什么？'}).ok,true);
  assert.equal(validateFinalAnswer(answer,registry,{question:'为什么线上报错？'}).ok,true);
  for (const claim of ['会命中 **第一个分支**','只会走第一个分支','只会触发权限判断']) {
    assert.equal(validateFinalAnswer('判定：信息查询\n'+claim+' '+id,registry,{question}).ok,false);
  }
  for (const claim of ['不一定会命中第一个分支','未必只会触发权限判断','可能会进入某个分支']) {
    assert.equal(validateFinalAnswer('判定：信息查询\n'+claim+' '+id,registry,{question}).ok,true);
  }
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
  const claim = '判定：证据不足（初步）\n已把这批失败请求的原始对账凭据提交服务端协查，协查结果稍后会在本会话内同步。';
  const noCall = validateFinalAnswer(claim, registry, { calledTools: ['cloud_search'] });
  assert.equal(noCall.ok, false);
  if (!noCall.ok) assert.match(noCall.feedback, /并未调用 request_compass_followup/);

  // 「协查进行中」式表述同样拦截。
  const ongoing = '判定：证据不足（初步）\n服务端协查进行中，结果稍后同步。';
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
  const noClaim = '判定：证据不足\n本地证据缺口如上，未发起协查；如需服务端结论，可再次提问重新发起协查。';
  assert.equal(validateFinalAnswer(noClaim, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('话术变体同样拦截：枚举动词之外的假声称（线上 conv-2047a895d6 / conv-0932995f40 复刻）', () => {
  const registry = new ObservationRegistry();
  // conv-2047a895d6（2026-12-02）：动词「发往」绕过「发起|提交」枚举，24 次工具零协查。
  const shipped = '判定：证据不足\n要直接给出根因，仍需确认后端接口返回，我已把这个问题发往服务端协查，会核对这两个接口对该学员的返回内容。';
  assert.equal(validateFinalAnswer(shipped, registry, { calledTools: ['cloud_search'] }).ok, false);

  // conv-0932995f40（2026-12-02）：倒装「协查已在后台发起：核实…」，「发起」后不紧跟「协查」，38 次工具零协查。
  const inverted = '判定：证据不足\n服务端协查已在后台发起：核实两个接口的返回字段差异；这份结果稍后会在本会话内同步。';
  assert.equal(validateFinalAnswer(inverted, registry, { calledTools: ['cloud_search'] }).ok, false);

  // 同样的话真调过协查工具则放行。
  assert.equal(validateFinalAnswer(shipped, registry, { calledTools: ['request_compass_followup'] }).ok, true);
  assert.equal(validateFinalAnswer(inverted, registry, { calledTools: ['consult_compass'] }).ok, true);

  // 不误伤意愿/疑问/否定形态：这些不是声称在途。
  const offering = '判定：证据不足\n要定案需服务端核对，我可以正式发起服务端协查，需要我发起吗？';
  assert.equal(validateFinalAnswer(offering, registry, { calledTools: ['cloud_search'] }).ok, true);
  const denied = '判定：证据不足\n本轮未发起服务端协查；如需服务端结论，可再次提问。';
  assert.equal(validateFinalAnswer(denied, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('跨轮引述既有协查合法：会话历史存在已发出的协查时，在途/完成陈述不打回', () => {
  const registry = new ObservationRegistry();
  // 协查是跨轮异步设计：第 1 轮真发起后，第 2 轮用户追问时本轮 calledTools 无协查工具，
  // 模型如实陈述「还在进行中」必须放行，否则逼迫模型重复真发起或写假话。
  const inFlight = '判定：证据不足（初步）\n服务端协查还在后台进行中，结果回来我会在本会话内同步。';
  assert.equal(
    validateFinalAnswer(inFlight, registry, { calledTools: ['cloud_search'], hasPriorConsultation: true }).ok,
    true,
  );
  // 完成态引述同样合法。
  const settled = '判定：证据不足\n服务端协查已确认根因是接口未下发字段，与本地源码结论一致。';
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
  const le = '判定：证据不足\n这个问题提交服务端协查了，有结果我同步给大家。';
  assert.equal(validateFinalAnswer(le, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 「协查中」进行态（旧正则「协查进行中」的回归保持）。
  const mid = '判定：证据不足\n服务端协查中，请稍候。';
  assert.equal(validateFinalAnswer(mid, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 「为了/除了」的「了」不是完成态。
  const purpose = '判定：证据不足\n为了后续协查方便，我先整理了日志时间线。';
  assert.equal(validateFinalAnswer(purpose, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('否定词只在「协查」前紧邻生效：转折/后置否定不豁免假声称', () => {
  const registry = new ObservationRegistry();
  // 「不」出现在声称之后（转折），不能救下整句。
  const twist = '判定：证据不足\n协查已发往服务端，但不知道什么时候返回。';
  assert.equal(validateFinalAnswer(twist, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 「未来」的「未」不是否定词（旧正则可拦「协查结果…同步」，回归保持）。
  const future = '判定：证据不足（初步）\n服务端协查结果未来会同步到本会话。';
  assert.equal(validateFinalAnswer(future, registry, { calledTools: ['cloud_search'] }).ok, false);
  // 紧邻前置否定合法。
  const negated = '判定：证据不足\n本轮无需协查，缺口在日志覆盖。';
  assert.equal(validateFinalAnswer(negated, registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('承诺态词（稍后/同步/推送）须与结果/会话共现：转发义与意愿态不误伤', () => {
  const registry = new ObservationRegistry();
  // 知音楼模板话术变体：「同步+人」是转发给研发，不是协查承诺。
  const forward = '判定：证据不足\n该问题归属服务端，请同步服务端研发同学协查跟进。';
  assert.equal(validateFinalAnswer(forward, registry, { calledTools: ['cloud_search'] }).ok, true);
  // 意愿+时间词不是承诺。
  const laterOffer = '判定：证据不足\n如需要，稍后我可以帮你发起服务端协查。';
  assert.equal(validateFinalAnswer(laterOffer, registry, { calledTools: ['cloud_search'] }).ok, true);
  // 结果+同步仍是承诺态（回归保持）。
  const promise = '判定：证据不足（初步）\n协查结果稍后同步。';
  assert.equal(validateFinalAnswer(promise, registry, { calledTools: ['cloud_search'] }).ok, false);
});

test('「已知/已确认事实」等描述性搭配不算完成态，但「协查已确认根因」仍拦截', () => {
  const registry = new ObservationRegistry();
  const known = '判定：证据不足\n基于已知学员信息，建议发起服务端协查核对。';
  assert.equal(validateFinalAnswer(known, registry, { calledTools: ['cloud_search'] }).ok, true);
  const confirmed = '判定：证据不足\n服务端协查已确认根因是接口未下发字段。';
  assert.equal(validateFinalAnswer(confirmed, registry, { calledTools: ['cloud_search'] }).ok, false);
});

test('半角标点同样是小句边界；打回反馈回显命中的小句', () => {
  const registry = new ObservationRegistry();
  // 半角冒号切开，「稍后」不串进含「协查」的小句。
  const halfWidth = '判定：证据不足\n需要协查吗: 稍后告诉我一声即可。';
  assert.equal(validateFinalAnswer(halfWidth, registry, { calledTools: ['cloud_search'] }).ok, true);
  // feedback 带命中小句，模型能定位是哪句触发。
  const check = validateFinalAnswer(
    '判定：证据不足\n本地证据不足，我已把这个问题发往服务端协查，请等结果。',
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

test('同名文件逐端引用，删去任一端、仅放在代码块或拿日志代替均会打回', async () => {
  const { sourceRouteOf, platformReferences } = await import('../src/diagnosis/source-binding.js');
  const mount = (platform: string) => [{ repository_id: platform, resolved_commit:'v1', mount_path:'' }];
  const scope = {
    platform:'harmony', source_repositories:mount('harmony'),
    compare_sources:{
      ios:{ platform:'ios', bound_at:'1', source_repositories:mount('ios') },
      android:{ platform:'android', bound_at:'2', source_repositories:mount('android') },
    },
  };
  const registry = new ObservationRegistry({ resolveSource: target => sourceRouteOf(scope, target) });
  const platforms = ['harmony','android','ios'] as const;
  for (const target of platforms) {
    registry.capture('read_project_file', { target }, { path:'Route.ts', content:'return true;' });
  }
  registry.capture('query', {}, { logs:[{ message:'example' }] });
  const refs = platformReferences(registry.entries.values(), scope);
  const context = { scope, question:'三端差异', platformReferences:refs,
    bindingHistory:{ attempted:new Set(platforms), bound:new Set(platforms), roundBound:new Set<never>() } };
  const ids = [...registry.entries.keys()];
  const check = (body: string) => validateFinalAnswer('判定：信息查询\n' + body, registry, context);
  assert.equal(check(ids.join(' ') + '\n"word" (3 字符)').ok,false);
  assert.equal(check(ids.join(' ') + '\n"word" (4 字符)').ok,true);
  const skippedHits = platforms.map(platform => ({platform,path:'Route.ts',line:50}));
  const unsupported = validateFinalAnswer('判定：证据不足\n取值逻辑只可能在第 50 行。' + ids.join(' '),
    registry, {...context,skippedHits});
  assert.equal(unsupported.ok,false);
  if (!unsupported.ok) assert.match(unsupported.feedback,/未读取/);
  assert.equal(check(ids.join(' ')).ok, true);
  for (const [i, label] of ['鸿蒙','安卓','iOS'].entries()) {
    const omitted = ids.filter((_, n) => n !== i).join(' ');
    const result = check(omitted + '\n```ts\n' + ids[i] + '\n```');
    assert.equal(result.ok, false);
    if (!result.ok) assert.ok(result.feedback.includes(label));
  }
  // Searching an unimplemented side can succeed with no matches and no ID.
  refs.delete('ios');
  assert.equal(check(ids.slice(0,2).join(' ')).ok, true);
  assert.equal(validateFinalAnswer('判定：证据不足\n仅安卓', registry, { ...context, question:'安卓' }).ok, true);
});

test('缺少现场信息时要求澄清判定，正常信息查询和有结果但有次要缺口的回答保留', () => {
  const { registry, id } = registryWithObservation();
  const context = { incidentReported:true, question:'这次故障的设备型号和版本号是什么？' };
  const missing = '判定：信息查询\n仅凭这段描述，无法判断现场设备型号。';
  const result = validateFinalAnswer(missing, registry, context);
  assert.ok(!result.ok);
  assert.match(result.feedback, /证据不足/);
  assert.ok(validateFinalAnswer(missing.replace('信息查询','证据不足'), registry, context).ok);
  assert.ok(validateFinalAnswer(missing, registry, { ...context, incidentReported:false }).ok);
  assert.ok(validateFinalAnswer('判定：信息查询\n设备型号为 X，版本号未提供。', registry, context).ok);
  assert.ok(validateFinalAnswer(missing + '已核实该版本实现 ' + id, registry, context).ok);
});

test('现场原因缺日志且正文承认无法确认时，单凭源码不得判定已定位或可能定位', () => {
  const { registry, id } = registryWithObservation();
  const question = '没有现场日志，能确定昨晚线上白屏的直接原因吗？';
  for (const verdict of ['已定位','可能定位']) {
    const body = '判定：' + verdict + '\n仅凭源码无法确定现场分支 ' + id;
    const check = validateFinalAnswer(body, registry, { question });
    assert.ok(!check.ok);
    assert.match(check.feedback, /证据不足/);
    assert.ok(validateFinalAnswer(body, registry, { question:'请解释本地复现的原因。' }).ok);
    assert.ok(validateFinalAnswer(body.replace(verdict, '证据不足'), registry, { question }).ok);
  }
});

test('指定现场请求时，同秒其他请求可作对照，不能支撑根因判定', () => {
  const lines = ['ERROR requestId=play-9050 NET_DOWN','ERROR requestId=play-906 NET_DOWN','ERROR requestId=play-905 NO_PASS'];
  const question = '本次线上故障 requestId=play-905，判断播放失败原因。\n' + lines.join('\n');
  const registry = new ObservationRegistry({inputTexts:[question]});
  const {evidence_refs:refs} = registry.capture('parse_hilog', {log_text:lines.join('\n')},
    {error_lines:lines.map((excerpt,i) => ({line:i+1,excerpt}))}) as { evidence_refs: {id:string}[] };
  const restored = ObservationRegistry.restore(registry.snapshot());
  const wrong = refs.slice(0,2).map(ref=>ref.id).join('、');
  for (const verdict of ['已定位','可能定位']) {
    const claim = '判定：'+verdict+'\n断网，见 '+wrong;
    const check = validateFinalAnswer(claim,restored,{question});
    assert.equal(check.ok,false);
    assert.match(check.ok ? '' : check.feedback,/requestId/);
  }
  assert.ok(validateFinalAnswer('判定：证据不足\n其他请求 '+wrong,restored,{question}).ok);
  assert.ok(validateFinalAnswer('判定：已定位\n权限不足 '+refs[2]!.id+'，对照 '+wrong,restored,{question}).ok);
  assert.doesNotMatch(JSON.stringify(registry.snapshot()), /play-90|NET_DOWN|NO_PASS/);
});

test('明确报障和设备日志冲突时，两种版本必须完整保留且不能对调', () => {
  const {registry,id} = registryWithObservation();
  const question = '鸿蒙，报障填写 3.5.1，设备日志显示 3.6.0。线上出现异常，缺少对应入参，能确认原因吗？';
  const check = (text:string) => validateFinalAnswer('判定：证据不足\n'+text+' '+id,registry,{question}).ok;
  assert.equal(check('报障填写 3.5.1，设备日志显示 3.6.0。'),true);
  assert.equal(check('报障填写 3.6.0，设备日志显示 3.5.1。'),false);
  assert.equal(check('报障填写 3.5.10，日志实际 3.6.0。'),false);
  assert.equal(check('日志实际 3.6.0。'),false);
  assert.equal(validateFinalAnswer('判定：信息查询\n当前平台是鸿蒙。',registry,{
    question:'刚才是哪个平台？',platformQuestion:question,
  }).ok,true);
  assert.equal(check('日志实际 3.6.0。\n```\n3.5.1\n```'),false);
  const text = '判定：可能定位\n报障填写 3.5.1，设备日志显示 3.6.0。仅凭源码无法确认线上原因。'+id;
  assert.equal(validateFinalAnswer(text,registry,{question}).ok,false);
});

test('仅有多端源码差异且问题明确缺现场请求时，不能用可能定位替代证据不足', () => {
  const {registry} = registryWithObservation();
  registry.capture('read_project_file',{relative_path:'Other.ts'},{path:'Other.ts',content:'return {}'});
  const ids = [...registry.entries.keys()];
  assert.equal(ids.length,2);
  const question = '已挂载 Android 和 iOS。能据此确认昨晚用户订单失败是这个差异导致的吗？没有现场请求或日志。';
  const body = '判定：可能定位\n代码差异存在，但不能据此认定订单失败由它导致。' + ids.join(' ');
  assert.equal(validateFinalAnswer(body,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(body.replace('可能定位','证据不足'),registry,{question}).ok,true);
});

test('问能否确认现场推测且没有日志，仅源码和明确承认无法核实的推测需要保留缺口',()=>{
  const {registry,id} = registryWithObservation();
  const question = '线上一直显示请刷新，怀疑从未同步，读 Catalog.ts 判断能否确认。现场没有日志。';
  const reply = '判定：可能定位\n仅凭源码不能确认从未同步。'+id;
  assert.equal(validateFinalAnswer(reply,registry,{question}).ok,false);
  assert.equal(validateFinalAnswer(reply.replace('可能定位','证据不足'),registry,{question}).ok,true);
});

test('未指定请求编号时也不能用客户端源码证明服务端实际结果', () => {
  const {registry,id} = registryWithObservation();
  const text = '判定：已定位（仅客户端，远端证据不足）\n客户端调用已核实 '+id;
  for (const question of ['核实调用链，能否确认服务端已保存？','这次后端是否已经写入订单？',
    '服务器收到数据了吗？','本次服务侧是否成功受理？']) {
    const check = validateFinalAnswer(text,registry,{question});
    assert.ok(!check.ok && check.feedback.includes('服务端实际结果'),question);
    assert.equal(validateFinalAnswer('判定：可能定位\n服务端已保存 '+id,registry,{question}).ok,false);
    assert.equal(validateFinalAnswer('判定：证据不足\n仅核实客户端 '+id,registry,{question}).ok,true);
  }
  for (const question of ['不问服务端是否已保存，只看客户端实参','假设服务器已收到，如何实现回调？',
    '后端是否支持保存？','只问后端保存逻辑是否已经实现','确认客户端成功后服务端保存接口如何调用？']) {
    assert.equal(validateFinalAnswer('判定：已定位\n实现见 '+id,registry,{question}).ok,true,question);
  }
  registry.capture('query',{}, {logs:[{message:'服务端订单确已写入'}]});
  const log = [...registry.entries.values()].find(entry=>entry.kind==='log')!;
  const question = '这次后端是否已经写入订单？';
  assert.equal(validateFinalAnswer('判定：已定位\n写入记录 '+log.id,registry,{question}).ok,true);
  for (const marker of ['projection','truncated']) {
    const partial = {...log,observation_context:{[marker]:true}};
    assert.equal(validateFinalAnswer('判定：已定位\n写入记录 '+log.id,
      {has:()=>true,get:()=>partial},{question}).ok,false);
  }
});

test('已挂载端明确要求逐端核实，漏查时退回，零命中和失败不要求编造引用',()=>{
  const {registry,id} = registryWithObservation();
  const text = '判定：证据不足\n鸿蒙见 '+id+'，安卓尚无可引用原文。';
  const platforms = new Set(['harmony','android'] as const);
  const options = {
    question:'逐端核对鸿蒙和 Android 的调用链。',
    bindingHistory:{bound:platforms,attempted:platforms,roundBound:new Set<never>()},
    comparisonTargets:platforms,evidencedPlatforms:new Set(['harmony'] as const),
  };
  const check = validateFinalAnswer(text,registry,options);
  assert.equal(check.ok,false);
  if (!check.ok) assert.match(check.feedback,/安卓.*读取\/搜索/);
  assert.ok(validateFinalAnswer(text,registry,{...options,evidencedPlatforms:platforms}).ok);
  assert.ok(validateFinalAnswer(text,registry,{...options,comparisonTargets:new Set(['harmony'])}).ok);
});

test('已挂载的快照不能说成不存在，区分具体文件、条件和其它版本',()=>{
  const {registry,id} = registryWithObservation();
  const platforms = new Set(['android'] as const);
  const check=(line:string)=>validateFinalAnswer('判定：证据不足\n'+line+' 见 '+id,registry,{
    bindingHistory:{bound:platforms,attempted:platforms,roundBound:new Set()},
  });
  assert.equal(check('当前工作区没有 Android 端的源码快照——还需补充。').ok,false);
  for (const line of ['如果没有 Android 端的源码快照，无法核实。','没有 Android 端源码快照中的对应文件。',
    '当前工作区没有 Android 旧版本的快照。','安卓快照已挂载，读取失败。']) assert.ok(check(line).ok,line);
});

test('已绑定平台仍可说明检索覆盖不全，继续拦截端级快照缺失',()=>{
  const {registry,id}=registryWithObservation();
  const platforms=new Set(['harmony'] as const);
  const check=(line:string)=>validateFinalAnswer('判定：证据不足\n'+line+' 见 '+id,registry,{
    bindingHistory:{bound:platforms,attempted:platforms,roundBound:new Set()},
  });
  for (const line of ['Harmony 端源码检索结果不完整','鸿蒙源码的搜索范围不全','鸿蒙代码扫描覆盖不完整']) {
    assert.ok(check(line).ok,line);
  }
  for (const line of ['鸿蒙源码不完整','鸿蒙源码检索后发现快照不全','鸿蒙代码无法读取',
    'Harmony 端源码检索结果不完整，鸿蒙快照缺失']) assert.equal(check(line).ok,false,line);
});

function sourceRead(registry: ObservationRegistry, path: string): string {
  const captured = registry.capture('read_project_file', { relative_path: path }, {
    path,
    start_line: 1,
    content: 'export function run() { return true; }',
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

function sourceSearch(registry: ObservationRegistry, path: string, line = 1): string {
  const captured = registry.capture('search_project_text', { query: 'run' }, {
    matches: [{ path, line, excerpt: 'return true;' }],
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

test('单端源码信息查询：缺读取页引用被打回，有效读取页引用通过', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  assert.equal(
    validateFinalAnswer('判定：信息查询\nformatPrice 的实现在 PriceFormatter 中。', registry, {
      question: '请说明 formatPrice 的实现逻辑。',
    }).ok,
    false,
  );
  const missing = validateFinalAnswer('判定：信息查询\nformatPrice 的实现在 PriceFormatter 中。', registry, {
    question: '请说明 formatPrice 的实现逻辑。',
  });
  if (!missing.ok) assert.match(missing.feedback, /读取页|read_project_file/);

  assert.equal(
    validateFinalAnswer(`判定：信息查询\nformatPrice 的实现在 PriceFormatter 中，见 ${readId}。`, registry, {
      question: '请说明 formatPrice 的实现逻辑。',
    }).ok,
    true,
  );
});

test('单端源码信息查询：只引用搜索命中不能代替读取页回读', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const searchId = sourceSearch(registry, 'src/PriceFormatter.ts');
  assert.notEqual(readId, searchId);
  const check = validateFinalAnswer(`判定：信息查询\nformatPrice 的实现在 PriceFormatter 中，见搜索 ${searchId}。`, registry, {
    question: '请说明 formatPrice 的实现逻辑。',
  });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /搜索|读取页|read_project_file/);
});

test('单端源码信息查询：提及已读目标文件却只引用无关文件读取页被打回', () => {
  const registry = new ObservationRegistry();
  const targetRead = sourceRead(registry, 'src/PriceFormatter.ts');
  const unrelatedRead = sourceRead(registry, 'src/UnrelatedHelper.ts');
  const check = validateFinalAnswer(`判定：信息查询\n实现见 ${unrelatedRead}。`, registry, {
    question: '请说明 PriceFormatter 的实现逻辑。',
  });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /PriceFormatter/);
  assert.equal(
    validateFinalAnswer(`判定：信息查询\nPriceFormatter 的实现见 ${targetRead}。`, registry, {
      question: '请说明 PriceFormatter 的实现逻辑。',
    }).ok,
    true,
  );
});

test('单端源码信息查询：范围不匹配的读取页不算有效读取页', () => {
  const registry = new ObservationRegistry({
    sourceContext: { repository_id: 'repo-a', resolved_commit: 'commit-a' },
  });
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const scope = {
    platform: 'harmony',
    source_repositories: [{ repository_id: 'repo-b', resolved_commit: 'commit-b' }],
  };
  const check = validateFinalAnswer(`判定：信息查询\n实现见 ${readId}。`, registry, {
    question: '请说明 PriceFormatter 的实现逻辑。',
    scope,
  });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /范围|读取页/);
});

test('单端源码信息查询：引用搜索命中加无关读取页、漏目标读取页仍被打回', () => {
  const registry = new ObservationRegistry();
  const targetRead = sourceRead(registry, 'src/PriceFormatter.ts');
  const targetSearch = sourceSearch(registry, 'src/PriceFormatter.ts');
  const unrelatedRead = sourceRead(registry, 'src/UnrelatedHelper.ts');
  const check = validateFinalAnswer(
    `判定：信息查询\nPriceFormatter 的实现见搜索 ${targetSearch}，另见 ${unrelatedRead}。`,
    registry,
    { question: '请说明 PriceFormatter 的实现逻辑。' },
  );
  assert.equal(check.ok, false);
  if (!check.ok) {
    assert.match(check.feedback, /PriceFormatter|搜索|读取页/);
    assert.ok(!check.feedback.includes(targetRead) || check.feedback.includes('未引用') || check.feedback.includes('漏引'));
  }
});

test('单端源码信息查询：多个已读文件在正文中提及却只引用一个读取页被打回', () => {
  const registry = new ObservationRegistry();
  const readA = sourceRead(registry, 'src/LocalCache.ts');
  const readB = sourceRead(registry, 'src/AppCacheUtil.ts');
  const check = validateFinalAnswer(
    `判定：信息查询\nLocalCache.put 调用 AppCacheUtil.put，前者见 ${readA}。`,
    registry,
    { question: '请说明 LocalCache.put 如何调用 AppCacheUtil.put 的实现和调用链。' },
  );
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /AppCacheUtil/);
  assert.ok(readB.length > 0);
});

test('单端源码信息查询：读取页与搜索命中同时存在且引用读取页通过', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const searchId = sourceSearch(registry, 'src/PriceFormatter.ts');
  assert.equal(
    validateFinalAnswer(`判定：信息查询\nformatPrice 的实现在 PriceFormatter 中，见 ${readId}；检索定位见 ${searchId}。`, registry, {
      question: '请说明 formatPrice 的实现逻辑。',
    }).ok,
    true,
  );
});

test('单端源码信息查询：fenced code 中的读取页编号不算引用', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const text = `判定：信息查询\nformatPrice 的实现在 PriceFormatter 中。\n\`\`\`\n${readId}\n\`\`\``;
  const check = validateFinalAnswer(text, registry, { question: '请说明 formatPrice 的实现逻辑。' });
  assert.equal(check.ok, false);
});

test('单端源码信息查询：文件 stem 仅作为更长标识符子串出现时不触发误报', () => {
  const registry = new ObservationRegistry();
  const cacheUtilRead = sourceRead(registry, 'src/CacheUtil.ts');
  const otherRead = sourceRead(registry, 'src/Other.ts');
  assert.ok(cacheUtilRead.length > 0);
  assert.equal(
    validateFinalAnswer(`判定：信息查询\n实现见 ${otherRead}。`, registry, {
      question: '请说明 AppCacheUtil 的调用链和实现逻辑。',
    }).ok,
    true,
  );
});

test('普通信息查询不因缺源码引用被新规则误拦', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  for (const question of ['查一下这个学员的登录设备', '刚才是哪个平台？', '本次故障的设备型号和版本号是什么？']) {
    assert.equal(validateFinalAnswer('判定：信息查询\n查询结果如下。', registry, { question }).ok, true, question);
  }
});

test('多端问题与调用者发现流程不触发单端源码读取页新规则', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  assert.equal(
    validateFinalAnswer('判定：信息查询\n两端实现已对齐。', registry, {
      question: '请说明鸿蒙和安卓两端 PriceFormatter 的实现和调用链。',
    }).ok,
    true,
  );
  assert.equal(
    validateFinalAnswer('判定：信息查询\n实现见如下。', registry, {
      question: '请说明 PriceFormatter 的实现逻辑。',
      platformReferences: new Map([['harmony', new Set()], ['ios', new Set()]]),
    }).ok,
    true,
  );
  assert.equal(
    validateFinalAnswer('判定：信息查询\n调用链见检索结果。', registry, {
      question: '请说明 PriceFormatter 的调用链和调用点。',
      callerDiscovery: { conflict: () => undefined },
    }).ok,
    true,
  );
  assert.equal(
    validateFinalAnswer('判定：信息查询\n实现如下。', registry, {
      question: '请说明 PriceFormatter 的实现逻辑。',
      scope: { platform: 'harmony', compare_sources: { ios: { platform: 'ios' } } },
    }).ok,
    true,
  );
});

test('缺省 question 的旧调用路径不受单端源码读取页新规则影响', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  assert.equal(validateFinalAnswer('判定：信息查询\n实现如下。', registry).ok, true);
});

test('单端源码读取页拒绝返回结构化 failure code 供观测统计', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  const check = validateFinalAnswer('判定：信息查询\nformatPrice 的实现在 PriceFormatter 中。', registry, {
    question: '请说明 formatPrice 的实现逻辑。',
  });
  assert.equal(check.ok, false);
  if (!check.ok) assert.equal(check.code, 'source_read_citation');
});

function consultEvidence(registry: ObservationRegistry): string {
  const captured = registry.capture('consult_compass', { question: '核查服务端契约' }, {
    status: 'completed',
    conclusion: '服务端接口需要 userId 和 token，token 必须非空。',
    consultation_id: 'consult-contract-1',
    truncated: false,
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

test('服务端契约问题：无远端证据的确定性服务端主张被打回，缺口表述与远端引用通过', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/ClientRequest.ts');
  const q = '后端接口需要哪些参数？';
  for (const verdict of ['信息查询', '已定位', '可能定位']) {
    const check = validateFinalAnswer(
      `判定：${verdict}\n后端需要 userId 和 token 两个参数，规则见 ${readId}。`,
      registry,
      { question: q },
    );
    assert.equal(check.ok, false, verdict);
    if (!check.ok) {
      assert.equal(check.code, 'server_claim_without_remote_evidence');
      assert.match(check.feedback, /服务端协查|服务端契约尚未核实/);
    }
  }
  assert.equal(
    validateFinalAnswer(`判定：证据不足\n客户端已经组装参数（${readId}）；服务端契约尚未核实，需要服务端协查确认。`, registry, { question: q }).ok,
    true,
  );
  const withConsult = new ObservationRegistry();
  const consultId = consultEvidence(withConsult);
  assert.equal(
    validateFinalAnswer(`判定：信息查询\n后端需要 userId 和 token 两个参数，见 ${consultId}。`, withConsult, { question: q }).ok,
    true,
  );
});

test('服务端契约问题：截断或非完成态外部观测不计为远端证据', () => {
  const registry = ObservationRegistry.restore({
    entries: [
      { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external', source: 'compass:consult_compass', location: null },
      { id: 'ev-bbbbbbbbbbbbbbbb', kind: 'external', source: 'compass:consult_compass', location: null,
        observation_context: { truncated: true, consultation_id: 'c-trunc' } },
    ],
  });
  const check = validateFinalAnswer('判定：信息查询\n后端需要 userId 和 token，见 ev-bbbbbbbbbbbbbbbb。', registry, {
    question: '服务端如何校验这个请求的字段？',
  });
  assert.equal(check.ok, false);
  if (!check.ok) assert.equal(check.code, 'server_claim_without_remote_evidence');
});

test('服务端契约边界：客户端参数问题与普通查询不强制协查，混合问题服务端主张仍受约束', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/ClientRequest.ts');
  assert.equal(
    validateFinalAnswer(`判定：信息查询\n客户端传给后端的参数名为 user_id 和 token，见 ${readId}。`, registry, {
      question: '客户端实际传给后端的参数名和参数值是什么？',
    }).ok,
    true,
  );
  assert.equal(validateFinalAnswer('判定：信息查询\n学员信息如下。', registry, { question: '查一下这个学员最近登录的设备。' }).ok, true);
  assert.equal(
    validateFinalAnswer('判定：信息查询\n服务端默认值为 1，校验规则为必填。', registry, {
      question: '服务端实现中这个参数的默认值和校验规则是什么？',
    }).ok,
    false,
  );

  const mixed = '客户端传了哪些参数，后端是否接受这些参数？';
  assert.equal(
    validateFinalAnswer(`判定：信息查询\n客户端组装了 token 与 uid（${readId}）；后端是否接受尚未核实。`, registry, { question: mixed }).ok,
    true,
  );
  const serverClaim = validateFinalAnswer(
    `判定：信息查询\n客户端发送 token（${readId}）；后端接受 token 并校验必填。`,
    registry,
    { question: mixed },
  );
  assert.equal(serverClaim.ok, false);
  if (!serverClaim.ok) assert.equal(serverClaim.code, 'server_claim_without_remote_evidence');
});

test('服务端契约校验不误伤证据不足的缺口说明和转交协查计划', () => {
  const registry = new ObservationRegistry();
  const cases: Array<[string, string]> = [
    ['后端接口需要哪些参数？', '判定：证据不足\n字段校验规则、必填与格式约束都属于服务端的实现规则，必须由服务端侧确认后才能给出结论，不能仅凭客户端源码推断。'],
    ['服务端如何校验这个请求的字段？', '判定：证据不足\n服务端协查已发起，但没有拿到结论：协查服务超时，并且没有返回任何服务端契约信息。因此我无法回答，也不能给出确定说法。'],
    ['后端接口需要哪些参数？', '判定：证据不足\n当前没有具体接口，无法确认参数。若参数校验规则在服务端侧，我会转交服务端协查确认后再给结论；当前尚未发起任何协查。'],
    ['客户端传了哪些参数，后端是否接受这些参数？', '判定：证据不足\n你问的「客户端传了哪些参数、后端是否接受」必须对应到具体接口或页面，目前无法确认。'],
  ];
  for (const [question, answer] of cases) {
    assert.equal(validateFinalAnswer(answer, registry, { question, calledTools: ['consult_compass'] }).ok, true, answer);
  }
  assert.equal(
    validateFinalAnswer('判定：证据不足\n服务端要求 token 必须非空，缺失时拒绝请求。', registry, {
      question: '服务端如何校验这个请求的字段？',
    }).ok,
    false,
  );
});

test('服务端契约校验不误伤对服务端表述的纠正与元说明', () => {
  const registry = new ObservationRegistry();
  const answer = '判定：证据不足\n因此我对结论做如下修正，删除此前任何可能被读成"服务端契约"的表述：本次没有发起服务端协查，服务端是否接受这些参数尚未核实，本地源码看不到服务端入参契约。';
  assert.equal(validateFinalAnswer(answer, registry, {
    question: '客户端传了哪些参数，后端是否接受这些参数？',
  }).ok, true);
});

test('服务端契约校验不误伤协查超时/次数上限后的证据不足说明', () => {
  const registry = new ObservationRegistry();
  const serverTimeout = '判定：证据不足\n本轮我再次向服务端协查通道发起查询，但通道返回本轮外部协查次数已达上限，未取得任何服务端结论，因此我不能给出请求参数清单、必填性或校验规则。本轮没有服务端完成态结论作为支撑；任何关于「必填」「校验规则」的说法都只是猜测，所以我不做此表述。';
  assert.equal(validateFinalAnswer(serverTimeout, registry, {
    question: '后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？',
    calledTools: ['consult_compass'],
  }).ok, true);
  const mixedRegistry = new ObservationRegistry();
  const readId = sourceRead(mixedRegistry, 'src/CommonRequestParam.java');
  const mixedGap = `判定：可能定位（客户端部分已定位，服务端规则未取证）\n客户端逻辑已核实（${readId}）；服务端校验规则仍然没有服务端源码或规则观测支撑，不能当作结论。`;
  assert.equal(validateFinalAnswer(mixedGap, mixedRegistry, {
    question: 'Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？',
  }).ok, true);
});

test('协查已达上限后的缺口说明不误判为在途协查声称', () => {
  const registry = new ObservationRegistry();
  const answer = '判定：证据不足（客户端行为已核实，服务端校验规则本轮未取得证据）\n本轮我发起服务端协查，工具返回「外部协查已达 1 次上限，本轮无法调起」，因此没有任何服务端结论可用。';
  const ctx = {
    question: 'Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？',
    calledTools: ['consult_compass'],
    consultationPending: false,
    consultationCompleted: false,
  };
  assert.equal(validateFinalAnswer(answer, registry, ctx).ok, true);
  // 真实调用过协查但失败/超时，如实陈述「发起过协查但超时失败」不是假声称。
  const failedAttempt = '判定：证据不足\n我发起了服务端协查但超时返回失败，没有取得任何服务端结论。';
  assert.equal(validateFinalAnswer(failedAttempt, registry, ctx).ok, true);
  const failedById = '判定：证据不足\n我已通过服务端研发协查服务提交查询，但外部协查已达次数上限，未取得结论。';
  assert.equal(validateFinalAnswer(failedById, registry, ctx).ok, true);
  // 但协查实际未处于在途状态时，仍不得声称「进行中/稍后同步」。
  const ongoing = '判定：证据不足\n服务端协查进行中，结果稍后同步。';
  assert.equal(validateFinalAnswer(ongoing, registry, ctx).ok, false);
  // 同步协查/后台协查是工具形态，不能把「同步协查」误当成“稍后同步结果”。
  const syncFailed = '判定：信息查询\n服务端校验规则我发起了协查但没有拿到结果——同步协查在规定时间内未返回，随后后台协查因本轮额度用尽也未发出。';
  assert.equal(validateFinalAnswer(syncFailed, registry, ctx).ok, true);
  // 「同步向…发起协查」是副词不是“同步结果”，如实说明发起但超时仍应放行。
  const simultaneous = '判定：证据不足\n我同步向服务端研发 Agent 发起了协查，但返回超时，未取得任何结论。';
  assert.equal(validateFinalAnswer(simultaneous, registry, ctx).ok, true);
});

test('服务端契约校验不误伤真实缺口清单、补充信息请求与重新协查计划', () => {
  const registry = new ObservationRegistry();
  const cases: Array<[string, string]> = [
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n3. 换到包含 `ucenter` 模块完整代码的快照/工作区，我可以核实客户端传参与调用条件，再结合服务端文档判断。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n服务端接口定义、字段必填性、校验规则与失败响应码均未取得。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n服务端校验规则：未取到。\n服务端签名校验的实现位置与规则（可由服务端同学提供，或稍后重试协查）。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n服务端签名校验的实现位置或其识别出的校验入口（网关 / 拦截器 / 过滤器）。\n拿到上述任一项（尤其是服务端校验入口或一份「客户端 sign 与服务端计算结论不一致」的失败请求样本），我可以继续定位。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n服务端校验 `sign` 的实现位置或入口（网关 / 拦截器 / 具体接口），或对应服务端仓库的访问。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n一次校验失败的请求样本（请求路径、时间、实际发出的 `sign` 与参数，及服务端返回的错误码/文案），或服务端校验失败的错误码定义。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n服务端：校验规则（未取证）\n或服务端实现所在仓库/文件位置。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n当前仓库只包含 Android 客户端代码（`CommonRequestParam.java`、`RequestParamUtils.java` 等 5 个 java 文件），没有服务端验签实现。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n参数必填性、校验规则、失败返回码属于服务端实现规则。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n这些内容属于服务端契约，只能来自服务端代码或接口文档，或来自成功调用的请求日志。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n3. 或提供可检索到 `CenterApis` 与 `QRNewActivity` 的源码快照，我先读出客户端实传参数，再对照服务端规则。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n这并不表示接口不存在或不需要参数。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n也可以补上包含 `ucenter` 模块的完整客户端快照，以便对照（客户端校验不等同于服务端规则，但可作为对照）。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n本轮服务端协查同样没有取得结果，原因是本轮外部协查次数已达上限，本次发起的 `/sign/get_code` 契约协查未执行。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n因此我不给出任何服务端字段名、必填性或校验规则的确定结论。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n最小缺失信息：需要服务端 Controller/Service 实现或接口契约文档，或补含 `ucenter` 模块的完整客户端快照。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n后者只能提供客户端实际传参，不能代表服务端校验规则。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n仍需补充：服务端验签的实现或接口文档。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n1. 服务端签名校验的实现位置或规则说明（上述六项）。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：信息查询\n当前工作区只有客户端仓库 `XesApp_Business_Modules`（apphome 模块），服务端校验代码与拦截器不在其中。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：信息查询\n对 `null` 值、空串、值含特殊字符的服务端处理策略仍属未知。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n参数名、必填性、取值范围、跨字段依赖、错误码等属于服务端契约，必须由服务端代码或接口文档佐证。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n参数名与类型、必填性、取值范围/格式枚举、跨字段依赖、校验失败的错误码，全部属于服务端契约，必须有服务端源码、接口文档或服务端完成态协查结论支撑。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n考勤码属于服务端下发的业务能力，接口的参数、必填项、校验规则以及错误码都需要服务端口径。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：信息查询\n## 二、服务端校验规则：本轮无证据。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n如需结论，可再发起一次服务端协查，或提供该接口服务端的签名校验代码位置。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：证据不足\n在此之前，上述客户端行为只能作为「客户端侧事实」，不能用作服务端校验规则的依据。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n1. 接口文档或服务端契约说明：请求方法、路径前缀、字段名、必填性、校验规则、错误码。'],
    ['Android 客户端 `CommonRequestParam.getSign()` 如何收集字段并生成 `sign`？服务端收到 `sign` 后按什么规则校验？', '判定：信息查询\n## 二、服务端校验规则'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n1. 该接口的后端定义或接口文档，至少包含 Request 字段列表。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n需要 `/sign/get_code` 的服务端接口定义（字段、必填、校验、错误码）。'],
    ['后端考勤码接口 `/sign/get_code` 需要哪些请求参数？各字段是否必填、如何校验？', '判定：证据不足\n`/sign/get_code` 的请求参数与校验规则属于服务端规则，必须由服务端实现或接口定义来确认。'],
  ];
  for (const [question, answer] of cases) {
    assert.equal(validateFinalAnswer(answer, registry, { question }).ok, true, answer);
  }
});
