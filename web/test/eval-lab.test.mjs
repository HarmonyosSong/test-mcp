import assert from 'node:assert/strict';
import test from 'node:test';
import { caseFormToEvalCase, formatElapsed, formatPercent } from '../src/eval-lab/utils.ts';

/** eval-lab 页面纯函数（Task 4）：表单 → EvalCase 序列化、指标展示格式化。 */

test('caseFormToEvalCase：空可选字段省略、key_facts 按行拆分去空行', () => {
  const full = caseFormToEvalCase({
    id: 'case-a',
    question: '  学而思安卓 7.106 闪退  ',
    platform: 'android',
    version: '7.106.0',
    platforms_text: '',
    verdict: '已定位',
    root_cause: 'X 空指针',
    key_facts_text: '事实一\n\n事实二\n',
    trace_text: '',
    evidence_valid_until: '2099-01-01',
  });
  assert.deepEqual(full, {
    id: 'case-a',
    question: '学而思安卓 7.106 闪退',
    expected_scope: { platform: 'android', version: '7.106.0' },
    gold: { verdict: '已定位', root_cause: 'X 空指针', key_facts: ['事实一', '事实二'] },
    evidence_valid_until: '2099-01-01',
  });

  const minimal = caseFormToEvalCase({
    id: 'case-b',
    question: '问题',
    platform: '',
    version: '',
    platforms_text: '',
    verdict: '',
    root_cause: '根因',
    key_facts_text: '',
    trace_text: '',
    evidence_valid_until: '',
  });
  assert.deepEqual(minimal, {
    id: 'case-b',
    question: '问题',
    gold: { root_cause: '根因', key_facts: [] },
  });
});

test('caseFormToEvalCase：只填 platform 不填 version 也只带 platform', () => {
  const result = caseFormToEvalCase({
    id: 'case-c',
    question: '问题',
    platform: 'android',
    version: ' ',
    platforms_text: '',
    verdict: '',
    root_cause: '根因',
    key_facts_text: '',
    trace_text: '',
    evidence_valid_until: '',
  });
  assert.deepEqual(result.expected_scope, { platform: 'android' });
});

test('formatPercent / formatElapsed 展示格式化', () => {
  assert.equal(formatPercent(0.6), '60%');
  assert.equal(formatPercent(0.255), '25.5%');
  assert.equal(formatPercent(1), '100%');
  assert.equal(formatElapsed(137235), '2分17秒');
  assert.equal(formatElapsed(9500), '9.5秒');
  assert.equal(formatElapsed(800), '0.8秒');
});

test('caseFormToEvalCase：platforms 逗号/空白分隔进 expected_scope；trace 按行拆分去空行、空则省略', () => {
  const result = caseFormToEvalCase({
    id: 'm1',
    question: '对比三端登录续期',
    platform: '',
    version: '',
    platforms_text: 'harmony, android  ios',
    verdict: '',
    root_cause: '根因',
    key_facts_text: '',
    trace_text: 'prepare_source 绑 android\n\nprepare_source 对照绑 ios\n',
    evidence_valid_until: '',
  });
  assert.deepEqual(result.expected_scope, { platforms: ['harmony', 'android', 'ios'] });
  assert.deepEqual(result.gold.trace, ['prepare_source 绑 android', 'prepare_source 对照绑 ios']);

  const noTrace = caseFormToEvalCase({
    id: 'm2', question: 'q', platform: '', version: '', platforms_text: '', verdict: '',
    root_cause: 'r', key_facts_text: '', trace_text: '', evidence_valid_until: '',
  });
  assert.equal(noTrace.gold.trace, undefined);
  assert.equal(noTrace.expected_scope, undefined);
});
