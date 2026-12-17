import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { requestTargets } from '../src/diagnosis/request-evidence.js';

const question = '线上故障 requestId=r-3 的原因？';
const targetRequests = requestTargets([question]);

test('只有实现且明确缺少现场数据时，确定性归因不能用调整判定词绕过', () => {
  const registry = new ObservationRegistry();
  registry.capture('read_project_file',{}, {path:'Entry.ts',content:'if (!allowed) return "FAILED"; if (!online) return "FAILED";'});
  const [id] = registry.entries.keys();
  const incident = '线上提示失败，缺少现场日志。能确定根因吗？';
  const check = (text:string, q=incident) => validateFinalAnswer(text+' '+id,registry,{question:q}).ok;
  for (const verdict of ['已定位','可能定位','信息查询','证据不足']) {
    assert.equal(check('判定：'+verdict+'\n本次确认命中权限分支。'),false);
  }
  assert.equal(check('判定：已定位\n用户权限不足。'),false);
  assert.equal(check('判定：证据不足\n无法确认本次命中权限分支，请补充请求日志。'),true);
  assert.equal(check('判定：证据不足\n如果权限不足，会命中第一个分支。'),true);
  assert.equal(check('判定：已定位\n直接原因是权限不足。','本地最小复现，权限关闭。为什么会失败？'),true);
  assert.equal(check('判定：已定位\n权限不足时会失败。','只问实现。线上没有日志，代码中是什么原因？'),true);
  registry.capture('query',{}, {logs:[{msg:'permission denied'}]});
  const [,log] = registry.entries.keys();
  assert.equal(check('判定：已定位\n现场命中权限分支。'+log),true);
});

test('同一请求也要核对引用记录上的字段名和值，支持多种日志入口，快照只保留摘要', () => {
  const row = {requestId:'r-3',branch:'NET_DOWN',httpCode:200,biz_code:'DENIED'};
  const line = 'ERROR requestId=r-3 branch=NET_DOWN http_code=200 bizCode=DENIED';
  for (const [tool,args,result] of [
    ['query',{}, {logs:[row]}],
    ['cloud_search',{}, {logs:[{msg:line}]}],
    ['dsl_search',{}, {hits:[{_source:row}]}],
    ['search_both_logs',{}, {logcenter:{logs:[{requestId:'r-2',branch:'OTHER'},row]}}],
    ['parse_hilog',{log_text:line}, {error_lines:[{line:1,excerpt:line}]}],
  ] as const) {
    const registry = new ObservationRegistry({targetRequests,inputTexts:[line]});
    const output = registry.capture(tool,args,result);
    assert.doesNotMatch(JSON.stringify(output), /log_field_hashes/);
    assert.doesNotMatch(JSON.stringify(registry.snapshot()), /NET_DOWN|DENIED|r-3/);
    const restored = ObservationRegistry.restore(registry.snapshot());
    const [log] = restored.entries.keys();
    const check = (text:string) => validateFinalAnswer('判定：已定位\n'+text+' '+log,restored,{question}).ok;
    for (const mismatch of ['branch=DENIED','branch=net_down','httpCode=500','bizCode=200','"biz_code":"OTHER"']) {
      assert.equal(check('现场日志显示 '+mismatch),false,tool+' '+mismatch);
    }
    assert.ok(check('现场 branch=NET_DOWN http-code=200 bizCode=DENIED'));
    for (const text of ['若 branch=OTHER 则需重试','不是 branch=OTHER','未命中 branch=OTHER','示例 branch=OTHER']) {
      assert.ok(check(text));
    }
  }
});

test('多值、跨行、旧快照与嵌套事件不做唯一值断言，不从请求参数中提取现场字段', () => {
  for (const logs of [
    [{requestId:'r-3',branch:'A'},{requestId:'r-3',branch:'B'}],
    [{requestId:'r-3',branch:'A'},{requestId:'r-3'}],
    [{requestId:'r-3',events:[{branch:'A'}]}],
    [{msg:'requestId=r-3 branch=A\nbranch=B'}],
    [{msg:'requestId=r-3 branch=A branch=B'}],
    [{requestId:'r-3'}],
  ]) {
    const registry = new ObservationRegistry({targetRequests});
    registry.capture('query',{query:'branch=OTHER'}, {logs});
    const [entry] = registry.entries.values();
    assert.ok(entry);
    assert.equal(entry.observation_context?.log_field_hashes,undefined);
    assert.ok(validateFinalAnswer('判定：已定位\n记录 branch=B '+entry.id,registry,{question}).ok);
  }
});

test('同一故障催结案时继承缺口，转问实现、更正或补充记录后重新核对', async () => {
  const {asksAboutMissingIncident} = await import('../src/diagnosis/incident-evidence.js');
  const first = '线上报障，现场只有弹窗截图。\n能确定根因吗？';
  assert.ok(asksAboutMissingIncident([first,'继续。','现在能关单了吗？']));
  for (const next of ['补充现场日志。','换个问题','继续，只问源码实现','那如果权限关闭呢？','本地最小复现为什么失败？']) {
    assert.equal(asksAboutMissingIncident([first,next]),false);
  }
});

test('本地确定性推演仍可定位，但不能声称已经运行和观测到日志', () => {
  const registry = new ObservationRegistry();
  registry.capture('read_project_file',{}, {path:'Entry.ts',content:'if (!allowed) console.error("DENIED")'});
  const [id] = registry.entries.keys();
  const check = (text:string) => validateFinalAnswer('判定：已定位\n'+text+' '+id,registry,{
    question:'本地最小复现 allowed=false，实际打印的是什么？',
  }).ok;
  assert.equal(check('实际打印的提示是 DENIED。'),false);
  assert.equal(check('运行日志显示 DENIED。'),false);
  assert.equal(check('按源码推演，会打印 DENIED。没有实际打印的记录。'),true);
});

test('直接原因已由请求证据确定时按故障判定，单独查询字段不误拦', () => {
  const registry = new ObservationRegistry();
  registry.capture('query',{}, {logs:[{requestId:'r-3',branch:'NET_DOWN'}]});
  const [id] = registry.entries.keys();
  const answer = '判定：信息查询\n实际直接原因是网络检查未通过 '+id;
  assert.equal(validateFinalAnswer(answer,registry,{question:'线上故障 requestId=r-3 直接原因是什么？'}).ok,false);
  assert.ok(validateFinalAnswer(answer.replace('信息查询','已定位'),registry,{question}).ok);
  assert.ok(validateFinalAnswer('判定：信息查询\nbranch=NET_DOWN '+id,registry,{question:'只看日志字段是什么？'}).ok);
});
