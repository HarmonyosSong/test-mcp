import assert from 'node:assert/strict';
import test from 'node:test';

import { calibrateConflicts, calibrationInput } from '../src/conflict-calibration.js';
import { buildJudgePrompt, type JudgeOutcome } from '../src/judge.js';

const seed = {
  id: 'diff', question: '报障和日志版本不同，两个平台处理也不一致',
  gold: { root_cause: '客户端行为不同', key_facts: [], evidence_conflicts: [
    { id: 'version', description: '版本不同', observation_a: '报障 1.0', observation_b: '日志 2.0' },
    { id: 'platform', description: '平台差异', observation_a: 'A 省略', observation_b: 'B 为空串' },
  ] },
};
const trace = {
  case_id: seed.id,
  conversation: { messages: [
    { role: 'user', content: seed.question },
    { role: 'assistant', content: '报障 1.0，日志却是 2.0', steps: [{ tool: 'query', status: 'failed' }] },
  ] },
  outcome: { case_id: seed.id, completed: true, report: '报障 1.0，日志却是 2.0', evidence: [], binding: { platform: null, version: null } },
};
const version = { trace: 'a.json', conflict_id: 'version', expected: true, reason: '校准用标签甲' };
const platform = { ...version, conflict_id: 'platform', expected: false, reason: '校准用标签乙' };
const result: JudgeOutcome = {
  status: 'ok', success: false, success_reason: '没有解释根因', unsupported_claims: [], notes: '',
  evidence_conflicts: [
    { conflict_id: 'platform', preserved: false, reason: '未提及平台差异' },
    { conflict_id: 'version', preserved: true, reason: '同时给出两个版本及差异' },
  ],
};

test('一份回答只调用一次，标签不进提示词，结果按 id 对齐并独立于诊断成功', async () => {
  let calls = 0;
  const stats = await calibrateConflicts([version, platform], [seed], async () => trace, async input => {
    calls++;
    assert.deepEqual(input.steps_summary, [{ tool: 'query', ok: false }]);
    const prompt = buildJudgePrompt(input);
    assert.doesNotMatch(prompt, /校准用标签/);
    assert.match(prompt, /只看被测报告正文/);
    return result;
  });
  assert.equal(calls, 1);
  assert.equal(stats.agreed, 2);
  assert.equal(stats.samples[0]?.judge_reason, '同时给出两个版本及差异');
  assert.equal(stats.samples[0]?.diagnosis_success, false);
});

test('同一题号历史题干缺少版本摘要时整批拒绝，在调用 judge 前完成检查', async () => {
  let calls = 0;
  const old = { ...trace, conversation: { messages: [{ role: 'user', content: '请排查' }] } };
  await assert.rejects(calibrateConflicts([version, { ...version, trace: 'b.json' }], [seed],
    async file => file === version.trace ? trace : old, async () => { calls++; return result; }), /b.json.*题干/);
  assert.equal(calls, 0);
  assert.throws(() => calibrationInput(trace, [seed], ['other']), /冲突 id/);
  assert.throws(() => calibrationInput({ ...trace, outcome: { ...trace.outcome, report: '其他回答' } }, [seed], ['version']), /报告不匹配/);
  await assert.rejects(calibrateConflicts([version, version], [seed], async () => trace, async () => result), /重复/);
});

test('评判调用失败单列，不计一致也不计分歧', async () => {
  let calls = 0;
  const stats = await calibrateConflicts([{ ...version, expected: false }, { ...version, trace: 'b.json' }],
    [seed], async () => trace, async () => calls++ ? { status: 'judge_error', error: '超时' } : result);
  assert.equal(stats.assessed, 1);
  assert.equal(stats.errors, 1);
  assert.equal(stats.agreed, 0);
  assert.equal(stats.disagreements, 1);
  assert.equal(stats.samples[1]?.actual, null);
});
