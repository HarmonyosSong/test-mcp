import assert from 'node:assert/strict';
import test from 'node:test';

import { parseEvalDataset } from '../src/dataset.js';

/** 评测数据集加载与校验（Task 1）：合法解析、坏数据拒绝、过期题跳过。 */

const VALID_CASE = `
- id: case-a
  question: 用户反馈学而思安卓 7.90.0 首页滑动崩溃。日志摘要：……
  expected_scope:
    platform: android
    version: 7.90.0
  gold:
    verdict: 已定位
    root_cause: RecyclerView 越界
    key_facts:
      - 崩溃发生在 X 类 Y 方法
  evidence_valid_until: '2099-01-01'
`;

test('合法 YAML 解析为 cases', () => {
  const result = parseEvalDataset(VALID_CASE, new Date('2026-12-04'));
  assert.equal(result.cases.length, 1);
  assert.equal(result.skipped.length, 0);
  assert.equal(result.cases[0]!.id, 'case-a');
  assert.equal(result.cases[0]!.gold.root_cause, 'RecyclerView 越界');
  assert.deepEqual(result.cases[0]!.expected_scope, { platform: 'android', version: '7.90.0' });
});

test('id 重复抛错', () => {
  const raw = VALID_CASE + VALID_CASE;
  assert.throws(() => parseEvalDataset(raw, new Date('2026-12-04')), /重复/);
});

test('question 超 20000 字符抛错且信息含上限值', () => {
  const long = '好'.repeat(20001);
  const raw = `
- id: too-long
  question: ${long}
  gold:
    root_cause: x
    key_facts: []
`;
  assert.throws(() => parseEvalDataset(raw, new Date('2026-12-04')), /20000/);
});

test('过期题进 skipped 不进 cases，reason 含「过期」', () => {
  const raw = VALID_CASE.replace("'2099-01-01'", "'2020-01-01'");
  const result = parseEvalDataset(raw, new Date('2026-12-04'));
  assert.equal(result.cases.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.match(result.skipped[0]!.reason, /过期/);
  assert.equal(result.skipped[0]!.id, 'case-a');
});

test('gold.verdict 不在五词表抛错', () => {
  const raw = VALID_CASE.replace('verdict: 已定位', 'verdict: 疑似缺陷');
  assert.throws(() => parseEvalDataset(raw, new Date('2026-12-04')));
});
