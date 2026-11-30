import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { loadH5AppRules } from '../src/capabilities/h5-source.js';

const REAL_CONTRACTS_DIR = fileURLToPath(new URL('../contracts', import.meta.url));

test('加载真实 h5-apps.yaml：三仓规则齐全且别名可用于路由', async () => {
  const rules = await loadH5AppRules(REAL_CONTRACTS_DIR);
  assert.deepEqual(rules.map((rule) => rule.key).sort(), ['app_h5', 'english_book', 'grinding_ear']);
  const englishBook = rules.find((rule) => rule.key === 'english_book')!;
  assert.equal(englishBook.repository_id, 'peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5');
  assert.equal(englishBook.branch, 'master');
  assert.ok(englishBook.aliases.includes('英语绘本'));
});

test('contracts 目录下没有 h5-apps.yaml 时返回空规则列表', async () => {
  const emptyDir = await mkdtemp(join(tmpdir(), 'h5-rules-empty-'));
  try {
    assert.deepEqual(await loadH5AppRules(emptyDir), []);
  } finally {
    await rm(emptyDir, { recursive: true, force: true });
  }
});

test('畸形条目（缺 repository_id 或空 branch）如实抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'h5-rules-bad-'));
  try {
    await writeFile(join(dir, 'h5-apps.yaml'), '- key: broken\n  name: 坏条目\n  branch: master\n');
    await assert.rejects(() => loadH5AppRules(dir));
    await writeFile(
      join(dir, 'h5-apps.yaml'),
      '- key: broken\n  name: 坏条目\n  repository_id: group/repo\n  branch: ""\n',
    );
    await assert.rejects(() => loadH5AppRules(dir));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
