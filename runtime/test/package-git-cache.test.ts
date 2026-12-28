import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  PersistentPackageGitCache,
  readPackageGitCache,
  writePackageGitCache,
} from '../src/capabilities/package-git-cache.js';
import type { PackageGitResult } from '../src/capabilities/package-git-info.js';

const HIT: PackageGitResult = {
  kind: 'hit',
  data: {
    appVersion: '7.106.0',
    shell: { gitUrl: 'https://git.example.test/group/app.git', commit: 'a'.repeat(40), branch: 'release/261105', buildNum: '100', packageEnv: 'Release' },
    exactComponents: [{ moduleName: 'com.xes.app:home', version: '5.106.0', repositoryId: 'group/BaseLib', commit: 'c'.repeat(40), branch: 'release/261105' }],
    noInfoComponents: ['com.xes.home:home'],
  },
};

test('持久缓存读写往返：hit 结果落盘后可读回，不设 TTL', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pkg-cache-'));
  try {
    writePackageGitCache(dir, 'com.xes.app', '5.106.0', HIT);
    const read = readPackageGitCache(dir, 'com.xes.app', '5.106.0');
    assert.deepEqual(read, HIT);
    assert.equal(readPackageGitCache(dir, 'com.xes.app', '5.106.1'), null, '未写入的键返回 miss');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('损坏 JSON 返回 miss 而非抛错', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pkg-cache-'));
  try {
    await writeFile(join(dir, 'com.xes.app@5.106.0.json'), '{broken');
    assert.equal(readPackageGitCache(dir, 'com.xes.app', '5.106.0'), null);
    await writeFile(join(dir, 'com.xes.app@5.107.0.json'), '{"kind":"mystery"}');
    assert.equal(readPackageGitCache(dir, 'com.xes.app', '5.107.0'), null, '未知 kind 同样按 miss');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('PersistentPackageGitCache：set 落盘，新实例 get 从磁盘命中（跨进程续用）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pkg-cache-'));
  try {
    const first = new PersistentPackageGitCache(dir);
    first.set('com.xes.app@5.106.0', HIT);
    const second = new PersistentPackageGitCache(dir);
    assert.deepEqual(second.get('com.xes.app@5.106.0'), HIT);
    assert.equal(second.get('com.xes.app@9.9.9'), undefined, '磁盘与内存都没有时返回 undefined');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
