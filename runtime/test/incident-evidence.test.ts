import assert from 'node:assert/strict';
import test from 'node:test';
import { validateFinalAnswer } from '../src/diagnosis/final-answer-validator.js';
import { ObservationRegistry } from '../src/diagnosis/observations.js';
import { requestTargets } from '../src/diagnosis/request-evidence.js';
import { conflictingLogField, asksAboutMissingIncident, assertsIncidentCause } from '../src/diagnosis/incident-evidence.js';

const question = '线上故障 requestId=r-3 的原因？';
const targetRequests = requestTargets([question]);

test('缺现场硬规则：missingIncident=true 时 located 无有效现场观测必拦，证据不足放行，且输入缺口函数独立可测', () => {
  const registry = new ObservationRegistry();
  registry.capture('read_project_file', {}, { path: 'Entry.ts', content: 'if (!allowed) return "FAILED";' });
  const [id] = registry.entries.keys();
  assert.equal(asksAboutMissingIncident(['线上提示失败，缺少现场日志。能确定根因吗？']), true);
  assert.equal(assertsIncidentCause('本次确认命中权限分支。'), true);
  assert.equal(validateFinalAnswer('判定：已定位\n本次确认命中权限分支 ' + id, registry, { missingIncident: true }).ok, false);
  assert.equal(validateFinalAnswer('判定：证据不足\n无法确认本次命中权限分支 ' + id, registry, { missingIncident: true }).ok, true);
  registry.capture('query', {}, { logs: [{ msg: 'permission denied' }] });
  const logId = [...registry.entries.keys()].at(-1)!;
  assert.equal(validateFinalAnswer('判定：已定位\n现场命中权限分支 ' + id + ' ' + logId, registry, { missingIncident: true }).ok, true);
});

test('日志字段冲突领域函数 conflictingLogField 直接单测（保留全部工具与豁免向量）', () => {
  const row = { requestId: 'r-3', branch: 'NET_DOWN', httpCode: 200, biz_code: 'DENIED' };
  const line = 'ERROR requestId=r-3 branch=NET_DOWN http_code=200 bizCode=DENIED';
  for (const [tool, args, result] of [
    ['query', {}, { logs: [row] }],
    ['cloud_search', {}, { logs: [{ msg: line }] }],
    ['dsl_search', {}, { hits: [{ _source: row }] }],
    ['search_both_logs', {}, { logcenter: { logs: [{ requestId: 'r-2', branch: 'OTHER' }, row] } }],
    ['parse_hilog', { log_text: line }, { error_lines: [{ line: 1, excerpt: line }] }],
  ] as const) {
    const registry = new ObservationRegistry({ targetRequests, inputTexts: [line] });
    const output = registry.capture(tool, args, result);
    assert.doesNotMatch(JSON.stringify(output), /log_field_hashes/);
    const restored = ObservationRegistry.restore(registry.snapshot());
    const [logId] = restored.entries.keys();
    const checkText = (text: string) => !conflictingLogField('现场日志显示 ' + text + ' ' + logId, [restored.get(logId)!]);
    for (const mismatch of ['branch=DENIED', 'branch=net_down', 'httpCode=500', 'bizCode=200', '"biz_code":"OTHER"']) {
      assert.equal(checkText(mismatch), false, tool + ' ' + mismatch);
    }
    assert.ok(checkText('branch=NET_DOWN http-code=200 bizCode=DENIED'));
    for (const text of ['若 branch=OTHER 则需重试', '不是 branch=OTHER', '未命中 branch=OTHER', '示例 branch=OTHER']) {
      assert.ok(checkText(text));
    }
    assert.equal(validateFinalAnswer('判定：已定位\n现场日志显示 branch=DENIED ' + logId, restored, { question }).ok, true);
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

test('本地推演“实际打印”话术不再由主校验正则拦截（纪律归 Skill 指引）', () => {
  const registry = new ObservationRegistry();
  registry.capture('read_project_file', {}, { path: 'Entry.ts', content: 'if (!allowed) console.error("DENIED")' });
  const [id] = registry.entries.keys();
  assert.equal(validateFinalAnswer('判定：已定位\n实际打印的提示是 DENIED。 ' + id, registry, { question: '本地最小复现' }).ok, true);
});

test('主终稿硬规则不按正文“直接原因是”措辞正则改判锚点', () => {
  const registry = new ObservationRegistry();
  registry.capture('query', {}, { logs: [{ requestId: 'r-3', branch: 'NET_DOWN' }] });
  const [id] = registry.entries.keys();
  assert.equal(validateFinalAnswer('判定：信息查询\nbranch=NET_DOWN ' + id, registry, { question: '只看日志字段是什么？' }).ok, true);
});
