import assert from 'node:assert/strict';
import test from 'node:test';

import { hasActionablePriorConsultation, hasBilateralDeviceLogCoverage, isCardLikeQuery, hasDefinitiveServerClaim, parseVerdictMarker, validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';
import { appVersions, versionMismatch } from '../src/capabilities/version-evidence.js';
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

test('主终稿硬规则不按“一定/分支”措辞猜测确定性（只查 ID 与锚点）', () => {
  const { registry, id } = registryWithObservation();
  const question = '最小复现 submit(null) 为什么报错？';
  for (const claim of ['提交时一定走到空值分支', '会命中 **第一个分支**', '只会走第一个分支', '不一定会命中第一个分支', '可能会进入某个分支']) {
    assert.equal(validateFinalAnswer('判定：信息查询\n' + claim + ' ' + id, registry, { question }).ok, true);
  }
  assert.equal(validateFinalAnswer('判定：信息查询\n一定走到分支 ev-0000000000000000', registry, { question }).ok, false);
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

test('双侧设备日志覆盖与 card/uid 纯函数规则保留（不再由正文未登录正则触发）', () => {
  assert.equal(hasBilateralDeviceLogCoverage(['lookup_learner']), false);
  assert.equal(hasBilateralDeviceLogCoverage(['query']), false);
  assert.equal(hasBilateralDeviceLogCoverage(['cloud_search']), false);
  assert.equal(hasBilateralDeviceLogCoverage(['cloud_search', 'query']), true);
  assert.equal(hasBilateralDeviceLogCoverage(['search_both_logs'], false), false);
  assert.equal(hasBilateralDeviceLogCoverage(['search_both_logs'], true), true);
  assert.equal(isCardLikeQuery('184010299547'), true);
  assert.equal(isCardLikeQuery('5570040'), false);
  const registry = new ObservationRegistry();
  assert.equal(validateFinalAnswer('判定：信息查询\n最近 3 天未登录', registry, { calledTools: ['lookup_learner'] }).ok, true);
});

test('契约块 consultation_requested 与真实协查工具调用交叉核验，不再用正则猜中文话术', () => {
  const registry = new ObservationRegistry();
  const clean = '判定：信息查询\n流程与参数说明已列出。';
  // 声明 consultation_requested=true 但本轮没调协查工具：任何中文措辞都按契约字段拦下
  for (const body of ['服务端协查已在后台发起：核实字段差异。', '协查进行中，请稍候。', '已把问题发往服务端协查。']) {
    const check = validateFinalAnswer(`判定：信息查询\n${body}`, registry, { calledTools: ['cloud_search'], consultationRequested: true });
    assert.equal(check.ok, false);
    if (!check.ok) assert.match(check.feedback, /consultation_requested=true/);
  }
  // 真调过协查工具（同步或后台）后声明 true：放行
  assert.equal(validateFinalAnswer(clean, registry, { calledTools: ['request_compass_followup'], consultationRequested: true }).ok, true);
  assert.equal(validateFinalAnswer(clean, registry, { calledTools: ['consult_compass'], consultationRequested: true }).ok, true);
  // 未声明 true 时，中文话术本身不再触发时态/倒装正则误杀
  assert.equal(validateFinalAnswer('判定：信息查询\n服务端协查还在后台进行中，结果稍后同步。', registry, { calledTools: ['cloud_search'], consultationRequested: false }).ok, true);
  assert.equal(validateFinalAnswer('判定：信息查询\n这个问题提交服务端协查了。', registry, { calledTools: ['cloud_search'] }).ok, true);
});

test('契约块 structuredEvidenceIds 与正文内联引用合并走同一套观测与读页校验', () => {
  const registry = new ObservationRegistry();
  const readId = sourceReadPage(registry, 'src/Page.ts', 1, 50);
  const okCheck = validateFinalAnswer('判定：信息查询\nPage.ts 的 getData 调用已核实。', registry, {
    requireReadPageCitation: true, structuredEvidenceIds: [readId],
  });
  assert.equal(okCheck.ok, true);
  const badId = validateFinalAnswer('判定：信息查询\n已核实。', registry, {
    structuredEvidenceIds: ['ev-0000000000000000'],
  });
  assert.equal(badId.ok, false);
  if (!badId.ok) assert.match(badId.feedback, /不存在的观测 ID/);
  const mixedBad = validateFinalAnswer('判定：信息查询\n补充见 ev-1111111111111111。', registry, {
    structuredEvidenceIds: [readId],
  });
  assert.equal(mixedBad.ok, false);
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

test('谎称端级读不到的中文正则已下线，不再按措辞正则打回', () => {
  const { registry, id } = registryWithObservation();
  const text = `判定：证据不足\niOS 端源码快照不全，无法读取实现，另见 ${id}。`;
  const bound: BindingHistory = { attempted: new Set(['ios']), bound: new Set(['ios']), roundBound: new Set(['ios']) };
  assert.equal(validateFinalAnswer(text, registry, { question: 'iOS 入参怎么给', bindingHistory: bound }).ok, true);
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
  // 字符计数/行号文本冲突正则已下线，保留平台读页 ID 集合漏引硬规则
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

test('缺现场硬规则按 missingIncident 布尔与观测 kind 元数据判断，不靠正文承认措辞正则', () => {
  const { registry } = registryWithObservation();
  const base = { missingIncident: true };
  assert.equal(validateFinalAnswer('判定：已定位\n本次确定是权限分支问题', registry, base).ok, false);
  assert.equal(validateFinalAnswer('判定：证据不足\n缺少现场日志', registry, base).ok, true);
  assert.equal(validateFinalAnswer('判定：信息查询\n仅按源码解释', registry, base).ok, true);
});

test('缺现场时单凭源码引用的 located 被硬规则拦截，probable 不再按正文措辞正则改判', () => {
  const { registry, id } = registryWithObservation();
  const body = '判定：已定位\n仅凭源码推断分支 ' + id;
  assert.equal(validateFinalAnswer(body, registry, { missingIncident: true }).ok, false);
  assert.equal(validateFinalAnswer(body.replace('已定位', '证据不足'), registry, { missingIncident: true }).ok, true);
  assert.equal(validateFinalAnswer(body.replace('已定位', '可能定位'), registry, { missingIncident: true, question: '本地复现' }).ok, true);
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

test('版本对调领域函数 versionMismatch 直接单测；主终稿不再跑版本措辞正则', () => {
  const { registry, id } = registryWithObservation();
  const question = '鸿蒙，报障填写 3.5.1，设备日志显示 3.6.0。线上出现异常，缺少对应入参，能确认原因吗？';
  const pair = appVersions(question).conflict!;
  assert.ok(pair);
  assert.equal(versionMismatch('判定：证据不足\n报障填写 3.5.1，设备日志显示 3.6.0。 ' + id, pair), false);
  assert.equal(versionMismatch('判定：证据不足\n报障填写 3.6.0，设备日志显示 3.5.1。 ' + id, pair), true);
  assert.equal(versionMismatch('判定：证据不足\n报障填写 3.5.10，日志实际 3.6.0。 ' + id, pair), true);
  assert.equal(versionMismatch('判定：证据不足\n日志实际 3.6.0。 ' + id, pair), true);
  assert.equal(validateFinalAnswer('判定：证据不足\n报障填写 3.6.0，设备日志显示 3.5.1。 ' + id, registry, { question }).ok, true);
});

test('缺现场多端差异下 located 硬规则拦截，probable 不再由中文措辞正则强改', () => {
  const { registry } = registryWithObservation();
  registry.capture('read_project_file', { relative_path: 'Other.ts' }, { path: 'Other.ts', content: 'return {}' });
  const ids = [...registry.entries.keys()];
  const body = '判定：可能定位\n代码差异存在 ' + ids.join(' ');
  assert.equal(validateFinalAnswer(body, registry, { missingIncident: true }).ok, true);
  assert.equal(validateFinalAnswer(body.replace('可能定位', '已定位'), registry, { missingIncident: true }).ok, false);
  assert.equal(validateFinalAnswer(body.replace('可能定位', '证据不足'), registry, { missingIncident: true }).ok, true);
});

test('缺现场布尔字段触发时，源码推测不能判 located；正文承认措辞不参与正则猜测', () => {
  const { registry, id } = registryWithObservation();
  const reply = '判定：可能定位\n仅凭源码推测 ' + id;
  assert.equal(validateFinalAnswer(reply, registry, { missingIncident: true }).ok, true);
  assert.equal(validateFinalAnswer(reply.replace('可能定位', '已定位'), registry, { missingIncident: true }).ok, false);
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

test('快照缺失/条件假设等中文句子不再触发文本正则误报', () => {
  const { registry, id } = registryWithObservation();
  const platforms = new Set(['android'] as const);
  const check = (line: string) => validateFinalAnswer('判定：证据不足\n' + line + ' 见 ' + id, registry, {
    bindingHistory: { bound: platforms, attempted: platforms, roundBound: new Set() },
  });
  for (const line of ['当前工作区没有 Android 端的源码快照——还需补充。', '如果没有 Android 端的源码快照，无法核实。', '当前工作区没有 Android 旧版本的快照。']) {
    assert.equal(check(line).ok, true, line);
  }
});

test('检索覆盖与快照措辞正则已下线，证据不足引用真实读页均可放行', () => {
  const { registry, id } = registryWithObservation();
  const platforms = new Set(['harmony'] as const);
  const check = (line: string) => validateFinalAnswer('判定：证据不足\n' + line + ' 见 ' + id, registry, {
    bindingHistory: { bound: platforms, attempted: platforms, roundBound: new Set() },
  });
  for (const line of ['Harmony 端源码检索结果不完整', '鸿蒙源码不完整', '鸿蒙代码无法读取']) assert.equal(check(line).ok, true, line);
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

test('统一读页底线：info_lookup 读过源码但零读页引用打回，引用真实读页通过', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const missing = validateFinalAnswer('判定：信息查询\nformatPrice 已核实。', registry, {
    question: '请说明 formatPrice 的实现逻辑。', requireReadPageCitation: true,
  });
  assert.equal(missing.ok, false);
  if (!missing.ok) {
    assert.equal(missing.code, 'source_read_citation');
    assert.match(missing.feedback, /读取页|read_project_file/);
  }
  assert.equal(validateFinalAnswer(`判定：信息查询\nformatPrice 已核实，见 ${readId}。`, registry, {
    question: '请说明 formatPrice 的实现逻辑。', requireReadPageCitation: true,
  }).ok, true);
  assert.equal(validateFinalAnswer('判定：信息查询\n规则说明。', new ObservationRegistry(), { requireReadPageCitation: true }).ok, true);
});

test('统一读页底线：只引用搜索命中不能代替读页回读', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  const searchId = sourceSearch(registry, 'src/PriceFormatter.ts');
  const check = validateFinalAnswer(`判定：信息查询\n已核实，见搜索 ${searchId}。`, registry, {
    question: '请说明 formatPrice 的实现逻辑。', requireReadPageCitation: true,
  });
  assert.equal(check.ok, false);
  if (!check.ok) assert.match(check.feedback, /搜索|读取页|read_project_file/);
});

test('统一读页底线不按文件名 stem 猜文本引用，真实读页 ID 即可满足文章级底线', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  const unrelatedRead = sourceRead(registry, 'src/UnrelatedHelper.ts');
  assert.equal(validateFinalAnswer(`判定：信息查询\n实现见 ${unrelatedRead}。`, registry, {
    question: '请说明 PriceFormatter 的实现逻辑。', requireReadPageCitation: true,
  }).ok, true);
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

test('统一读页底线：同时引用真实读页与搜索命中即满足文章级读页底线', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const searchId = sourceSearch(registry, 'src/PriceFormatter.ts');
  assert.equal(validateFinalAnswer(`判定：信息查询\n核实见 ${readId}，定位见 ${searchId}。`, registry, {
    question: '请说明 PriceFormatter 的实现逻辑。', requireReadPageCitation: true,
  }).ok, true);
});

test('统一读页底线：正文提及多个文件时不按 stem 正则强制逐个挂编号，契约块 ID 集合为准', () => {
  const registry = new ObservationRegistry();
  const readA = sourceRead(registry, 'src/LocalCache.ts');
  sourceRead(registry, 'src/AppCacheUtil.ts');
  assert.equal(validateFinalAnswer(`判定：信息查询\n两文件调用关系已说明，证据见 ${readA}。`, registry, {
    question: '请说明 LocalCache.put 如何调用 AppCacheUtil.put。', requireReadPageCitation: true,
    structuredEvidenceIds: [readA],
  }).ok, true);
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

test('统一读页底线：fenced code 块内的读取页编号不算有效引用', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/PriceFormatter.ts');
  const text = `判定：信息查询\nformatPrice 已核实。\n` + '```\n' + `${readId}\n` + '```';
  assert.equal(validateFinalAnswer(text, registry, { requireReadPageCitation: true }).ok, false);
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

test('统一读页底线返回 source_read_citation code 供观测统计', () => {
  const registry = new ObservationRegistry();
  sourceRead(registry, 'src/PriceFormatter.ts');
  const check = validateFinalAnswer('判定：信息查询\n已核实。', registry, {
    question: '请说明 formatPrice 的实现逻辑。', requireReadPageCitation: true,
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

test('服务端契约主张走契约块 server_claim 布尔与真实回执元数据交叉核验', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/ClientRequest.ts');
  for (const verdict of ['信息查询', '已定位', '可能定位']) {
    const check = validateFinalAnswer(`判定：${verdict}\n服务端要求 userId 非空。`, registry, {
      question: '后端接口需要哪些参数？', serverClaim: true, structuredEvidenceIds: [readId],
    });
    assert.equal(check.ok, false, verdict);
    if (!check.ok) {
      assert.equal(check.code, 'server_claim_without_remote_evidence');
      assert.match(check.feedback, /服务端协查|服务端契约尚未核实/);
    }
  }
  assert.equal(validateFinalAnswer(`判定：证据不足\n客户端参数（${readId}）已核实。`, registry, {
    question: '后端接口需要哪些参数？', serverClaim: false, structuredEvidenceIds: [readId],
  }).ok, true);
  const withConsult = new ObservationRegistry();
  const consultId = consultEvidence(withConsult);
  assert.equal(validateFinalAnswer(`判定：信息查询\n服务端结论见回执。`, withConsult, {
    question: '后端接口需要哪些参数？', serverClaim: true, structuredEvidenceIds: [consultId],
  }).ok, true);
});

test('服务端契约交叉核验：截断/投影外部观测不计为有效回执证据（纯元数据）', () => {
  const registry = ObservationRegistry.restore({
    entries: [
      { id: 'ev-aaaaaaaaaaaaaaaa', kind: 'external', source: 'compass:consult_compass', location: null,
        observation_context: { truncated: false, consultation_id: 'c-ok' } },
      { id: 'ev-bbbbbbbbbbbbbbbb', kind: 'external', source: 'compass:consult_compass', location: null,
        observation_context: { truncated: true, consultation_id: 'c-trunc' } },
      { id: 'ev-cccccccccccccccc', kind: 'external', source: 'compass:consult_compass', location: null,
        observation_context: { truncated: false, projection: true, consultation_id: 'c-proj' } },
    ],
  });
  for (const badId of ['ev-bbbbbbbbbbbbbbbb', 'ev-cccccccccccccccc']) {
    const check = validateFinalAnswer('判定：信息查询\n服务端结论', registry, {
      question: '服务端如何校验字段？', serverClaim: true, structuredEvidenceIds: [badId],
    });
    assert.equal(check.ok, false);
    if (!check.ok) assert.equal(check.code, 'server_claim_without_remote_evidence');
  }
  assert.equal(validateFinalAnswer('判定：信息查询\n服务端结论', registry, {
    serverClaim: true, structuredEvidenceIds: ['ev-aaaaaaaaaaaaaaaa'],
  }).ok, true);
});

test('server_claim 布尔边界：客户端参数说明与缺口说明填 false 放行，主张服务端结论填 true 须回执', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/ClientRequest.ts');
  assert.equal(validateFinalAnswer(`判定：信息查询\n客户端参数见 ${readId}。`, registry, { question: '客户端实际传给后端的参数名？', serverClaim: false }).ok, true);
  assert.equal(validateFinalAnswer('判定：信息查询\n服务端默认值为 1。', registry, { question: '服务端默认值？', serverClaim: true }).ok, false);
  assert.equal(validateFinalAnswer(`判定：信息查询\n客户端组装参数（${readId}），后端是否接受尚未核实。`, registry, {
    question: '客户端传了哪些参数，后端是否接受？', serverClaim: false,
  }).ok, true);
  const badMixed = validateFinalAnswer(`判定：信息查询\n客户端发送 ${readId}，后端接受并校验。`, registry, { serverClaim: true });
  assert.equal(badMixed.ok, false);
  if (!badMixed.ok) assert.equal(badMixed.code, 'server_claim_without_remote_evidence');
});

test('server_claim=false 的证据不足与协查计划不误伤，领域函数 hasDefinitiveServerClaim 直接单测', () => {
  const registry = new ObservationRegistry();
  const answers = [
    '判定：证据不足\n字段校验规则必须由服务端侧确认，不能仅凭客户端源码推断。',
    '判定：证据不足\n服务端协查超时未返回任何结论，无法给出确定说法。',
    '判定：证据不足\n我会转交服务端协查确认后再给结论；当前尚未发起任何协查。',
  ];
  for (const answer of answers) {
    assert.equal(validateFinalAnswer(answer, registry, { question: '后端接口需要哪些参数？', serverClaim: false }).ok, true);
  }
  assert.equal(hasDefinitiveServerClaim('后端接口需要 userId 和 token 参数。', 'server_contract'), true);
  assert.equal(hasDefinitiveServerClaim('服务端规则尚未核实，需要协查确认。', 'server_contract'), false);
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
  // 契约块声明本轮发起了协查但工具未真正发起时仍拦截；已调过工具则按机器记录放行。
  assert.equal(validateFinalAnswer('判定：信息查询\n协查结果稍后同步。', registry, { ...ctx, calledTools: [], consultationRequested: true }).ok, false);
  assert.equal(validateFinalAnswer('判定：信息查询\n协查结果稍后同步。', registry, { ...ctx, consultationRequested: true }).ok, true);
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

test('显式源码路由模式：必须引用 read_project_file 读取页，搜索命中不能替代', () => {
  const registry = new ObservationRegistry();
  const readId = sourceRead(registry, 'src/Page.ts');
  const searchId = sourceSearch(registry, 'src/Page.ts');
  const noCitation = validateFinalAnswer('判定：可能定位\n页面加载链路在 Page 中。', registry, {
    requireReadPageCitation: true,
  });
  assert.equal(noCitation.ok, false);
  if (!noCitation.ok) assert.match(noCitation.feedback, /读取页|read_project_file/);
  const searchOnly = validateFinalAnswer(`判定：可能定位\n页面加载链路在 Page 中，见 ${searchId}。`, registry, {
    requireReadPageCitation: true,
  });
  assert.equal(searchOnly.ok, false);
  if (!searchOnly.ok) assert.match(searchOnly.feedback, /搜索命中|读取页/);
  const withRead = validateFinalAnswer(`判定：可能定位\n页面加载链路在 Page 中，见 ${readId}。`, registry, {
    requireReadPageCitation: true,
  });
  assert.equal(withRead.ok, true);
});

function sourceReadPage(registry: ObservationRegistry, path: string, start: number, end: number): string {
  const lines: string[] = [];
  for (let i = start; i <= end; i += 1) lines.push(`${i}: const line${i} = ${i};`);
  const captured = registry.capture('read_project_file', { relative_path: path, start_line: start, end_line: end }, {
    path,
    start_line: start,
    end_line: end,
    total_lines: Math.max(end, 400),
    content: lines.join('\n'),
    truncated: false,
    has_more_in_file: false,
  }) as { evidence_refs: Array<{ id: string }> };
  return captured.evidence_refs[0]!.id;
}

test('显式源码路由：只引用搜索命中 ID 时打回并附可用真实读页 ev-ID 目录', () => {
  const registry = new ObservationRegistry();
  const searchId = sourceSearch(registry, 'src/Page.ts', 58);
  const targetRead = sourceReadPage(registry, 'src/Page.ts', 1, 50);
  const check = validateFinalAnswer(
    `判定：信息查询\nPage.ts:58 的 getData 调用了 loadList（${searchId}）。`,
    registry,
    { requireReadPageCitation: true },
  );
  assert.equal(check.ok, false);
  if (!check.ok) {
    assert.equal(check.code, 'source_read_citation');
    assert.match(check.feedback, new RegExp(targetRead));
    assert.match(check.feedback, /src\/Page\.ts/);
    assert.match(check.feedback, /真实的源码读页 ev-ID/);
  }
});

test('显式源码路由：已引用真实读页 ev-ID 时不再按逐句行号区间正则误报', () => {
  const registry = new ObservationRegistry();
  const targetRead = sourceReadPage(registry, 'src/Page.ts', 1, 50);
  // 新契约：整篇底线核对真实读页 ID 存在与类型；不逐句猜测字面行号区间（消除 67-67 覆盖 67-174 仍误报的死循环）。
  const check = validateFinalAnswer(
    `判定：信息查询\nPage.ts:58 的 getData 调用了 loadList（${targetRead}）。`,
    registry,
    { requireReadPageCitation: true },
  );
  assert.equal(check.ok, true);
});

test('显式源码路由：注册表无读页且只引搜索命中时提示搜索文件路径供补读', () => {
  const registry = new ObservationRegistry();
  const searchId = sourceSearch(registry, 'src/Page.ts', 58);
  const check = validateFinalAnswer(
    `判定：信息查询\nPage.ts:58 的 getData 调用了 loadList（${searchId}）。`,
    registry,
    { requireReadPageCitation: true },
  );
  assert.equal(check.ok, false);
  if (!check.ok) {
    assert.match(check.feedback, /src\/Page\.ts:58/);
    assert.match(check.feedback, /ontology_read/);
  }
});

test('显式源码路由：整篇同时引用读页与搜索定位信息时不再因个别句无读页而打回', () => {
  const registry = new ObservationRegistry();
  const otherRead = sourceReadPage(registry, 'src/Other.ts', 1, 40);
  const searchId = sourceSearch(registry, 'src/Page.ts', 58);
  const check = validateFinalAnswer(
    `判定：信息查询\nOther.ts:10 的入口完成初始化（${otherRead}）。\n补充线索见 Page.ts:58（${searchId}）。`,
    registry,
    { requireReadPageCitation: true },
  );
  assert.equal(check.ok, true);
});
