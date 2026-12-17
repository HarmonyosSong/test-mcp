import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { loadEvalDatasetDir, parseEvalDataset, resolveEvalCases } from '../src/dataset.js';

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

test('gold.evidence_conflicts 接受明确的成对观察并拒绝重复 id', () => {
  const conflict = `- id: conflict-case\n  question: 版本冲突\n  gold:\n    root_cause: 版本信息需复核\n    key_facts: []\n    evidence_conflicts:\n      - id: release-log\n        description: 发布记录和运行日志版本不一致\n        observation_a: 发布记录为 7.90.1\n        observation_b: 日志记录为 7.90.0\n`;
  const parsed = parseEvalDataset(conflict);
  assert.equal(parsed.cases[0]!.gold.evidence_conflicts?.[0]?.id, 'release-log');
  assert.throws(() => parseEvalDataset(conflict.replace('      - id: release-log', '      - id: release-log\n        description: duplicate\n        observation_a: a\n        observation_b: b\n      - id: release-log')), /id 必须唯一/);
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

test('gold.trace 上限 200 步：70 步（真实 badcase 规模）接受，201 步拒绝', () => {
  const make = (n: number) => `
- id: trace-cap
  question: q
  gold:
    root_cause: x
    key_facts: []
    trace:
${Array.from({ length: n }, (_, i) => `      - step-${i + 1}`).join('\n')}
`;
  const ok = parseEvalDataset(make(70), new Date('2026-12-04'));
  assert.equal(ok.cases.length, 1);
  assert.equal(ok.cases[0]!.gold.trace!.length, 70);
  assert.throws(() => parseEvalDataset(make(201), new Date('2026-12-04')), /200/);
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

/** 目录合并加载（eval-lab Task 1）：真目录真文件，不 mock fs。 */

const DIR_CASE_A = `
- id: case-a
  question: 学而思安卓 7.106 崩溃问题 A
  gold:
    root_cause: 根因 A
    key_facts: []
`;

const DIR_CASE_B = `
- id: case-b
  question: 学家云 HD 5.106 白屏问题 B
  gold:
    root_cause: 根因 B
    key_facts: []
  evidence_valid_until: '2020-01-01'
`;

test('loadEvalDatasetDir：合并目录下全部 yaml（含 .yml），skipped 一并合并', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-dataset-'));
  try {
    await writeFile(join(dir, 'b.yml'), DIR_CASE_B);
    await writeFile(join(dir, 'a.yaml'), DIR_CASE_A);
    await writeFile(join(dir, 'README.md'), '不是题库');
    const result = await loadEvalDatasetDir(dir, new Date('2026-12-04'));
    assert.deepEqual(result.cases.map((item) => item.id), ['case-a']);
    assert.deepEqual(result.skipped.map((item) => item.id), ['case-b']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadEvalDatasetDir：跨文件重复 id 抛错指明两个文件', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-dataset-'));
  try {
    await writeFile(join(dir, 'a.yaml'), DIR_CASE_A);
    await writeFile(join(dir, 'b.yaml'), DIR_CASE_A);
    await assert.rejects(() => loadEvalDatasetDir(dir), /跨文件重复 id：case-a（a\.yaml, b\.yaml）/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('loadEvalDatasetDir：单文件校验失败错误带文件名', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-dataset-'));
  try {
    await writeFile(join(dir, 'bad.yaml'), '- id: "not valid id!"\n  question: x\n');
    await assert.rejects(() => loadEvalDatasetDir(dir), /bad\.yaml/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('resolveEvalCases：file 走单文件、dir 走目录；0 题（全过期）抛「0 题可跑」', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'eval-dataset-'));
  try {
    const file = join(dir, 'one.yaml');
    await writeFile(file, DIR_CASE_A);
    const fromFile = await resolveEvalCases(file, new Date('2026-12-04'));
    assert.deepEqual(fromFile.cases.map((item) => item.id), ['case-a']);
    await writeFile(join(dir, 'two.yaml'), DIR_CASE_B);
    const fromDir = await resolveEvalCases(dir, new Date('2026-12-04'));
    assert.deepEqual(fromDir.cases.map((item) => item.id), ['case-a']);
    assert.deepEqual(fromDir.skipped.map((item) => item.id), ['case-b']);
    // 全过期 → 0 题可跑护栏（case-a 无有效期永不过期，单开目录只放过期题）
    const expiredDir = await mkdtemp(join(tmpdir(), 'eval-dataset-expired-'));
    try {
      await writeFile(join(expiredDir, 'b.yaml'), DIR_CASE_B);
      await writeFile(join(expiredDir, 'a.yaml'), DIR_CASE_A.replace('case-a', 'case-c').replace('evidence_valid_until', '_unused') + "  evidence_valid_until: '2020-06-01'\n");
      await assert.rejects(
        () => resolveEvalCases(expiredDir, new Date('2026-12-04')),
        /0 题可跑（跳过 2 题）/,
      );
    } finally {
      await rm(expiredDir, { recursive: true, force: true });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('expected_scope.platforms：多端词表合法接受；词表外值与单端数组拒绝', () => {
  const ok = parseEvalDataset(`
- id: multi-a
  question: 对比三端登录态续期逻辑差异
  expected_scope:
    platforms: [harmony, android, ios]
  gold:
    root_cause: x
    key_facts: []
`, new Date('2026-12-04'));
  assert.deepEqual(ok.cases[0]!.expected_scope?.platforms, ['harmony', 'android', 'ios']);

  assert.throws(() => parseEvalDataset(`
- id: multi-bad
  question: q
  expected_scope:
    platforms: [android, windows]
  gold: { root_cause: x, key_facts: [] }
`, new Date('2026-12-04')));

  assert.throws(() => parseEvalDataset(`
- id: multi-single
  question: q
  expected_scope:
    platforms: [android]
  gold: { root_cause: x, key_facts: [] }
`, new Date('2026-12-04')), /至少两个平台/);
});

test('badcase 草稿（root_cause 以「（待人工补」开头）进 skipped 不参与评测', () => {
  const result = parseEvalDataset(`
- id: badcase-draft
  question: 安卓招行支付拉不起来
  gold:
    root_cause: （待人工补）
    key_facts: []
- id: normal-case
  question: 正常题
  gold:
    root_cause: 真根因
    key_facts: []
`, new Date('2026-12-04'));
  assert.deepEqual(result.cases.map((item) => item.id), ['normal-case']);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.id, 'badcase-draft');
  assert.match(result.skipped[0]!.reason, /待人工补/);
});
