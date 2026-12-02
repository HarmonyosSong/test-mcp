import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';

import { ensureMirror, listModuleTagCommit, materializeMirrorSnapshot, materializeWorktree } from '../src/capabilities/mirror.js';
import { RepositoryCapability } from '../src/capabilities/repository.js';

const run = promisify(execFile);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await run('git', ['-C', cwd, ...args]);
  return stdout.trim();
}

async function commitFile(dir: string, name: string, content: string, message: string): Promise<string> {
  await writeFile(join(dir, name), content);
  await git(dir, ['add', name]);
  await git(dir, ['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
}

/** 临时源仓：两提交 + per-module tag，返回 { dir, commitA, commitB, tagCommit }。 */
async function setupSourceRepo() {
  const dir = await mkdtemp(join(tmpdir(), 'mirror-source-'));
  await git(dir, ['init', '-b', 'main']);
  const commitA = await commitFile(dir, 'a.txt', 'alpha', 'first');
  const tag = 'ahome-V7.106.0.0-290';
  await git(dir, ['tag', tag, commitA]);
  const commitB = await commitFile(dir, 'b.txt', 'beta', 'second');
  return { dir, commitA, commitB, tag };
}

test('ensureMirror：首次 bare clone，再次 ensure 走 fetch 拿到新提交', async () => {
  const source = await setupSourceRepo();
  const mirrorDir = await mkdtemp(join(tmpdir(), 'mirror-root-'));
  try {
    const first = await ensureMirror({ mirrorDir, repositoryId: 'group/repo', cloneUrl: source.dir });
    assert.equal((await stat(first.mirrorPath)).isDirectory(), true);
    assert.equal(await git(first.mirrorPath, ['rev-parse', 'HEAD']), await git(source.dir, ['rev-parse', 'HEAD']));
    // 源仓新增提交后再次 ensure：fetch 增量，mirror 可见新 commit。
    const commitC = await commitFile(source.dir, 'c.txt', 'gamma', 'third');
    const second = await ensureMirror({ mirrorDir, repositoryId: 'group/repo', cloneUrl: source.dir });
    assert.equal(second.mirrorPath, first.mirrorPath);
    assert.equal(await git(second.mirrorPath, ['rev-parse', 'HEAD']), commitC);
  } finally {
    await rm(source.dir, { recursive: true, force: true });
    await rm(mirrorDir, { recursive: true, force: true });
  }
});

test('materializeWorktree：两个 commit 各一份；同 commit 幂等复用；并发结果一致', async () => {
  const source = await setupSourceRepo();
  const mirrorDir = await mkdtemp(join(tmpdir(), 'mirror-root-'));
  const destRoot = await mkdtemp(join(tmpdir(), 'mirror-dest-'));
  try {
    const { mirrorPath } = await ensureMirror({ mirrorDir, repositoryId: 'group/repo', cloneUrl: source.dir });
    const destA = join(destRoot, 'snap-a');
    const destB = join(destRoot, 'snap-b');
    const wtA = await materializeWorktree({ mirrorPath, commit: source.commitA, destDir: destA });
    const wtB = await materializeWorktree({ mirrorPath, commit: source.commitB, destDir: destB });
    assert.equal(await git(wtA.workspacePath, ['rev-parse', 'HEAD']), source.commitA);
    assert.equal(await git(wtB.workspacePath, ['rev-parse', 'HEAD']), source.commitB);
    // 幂等：同 destDir 同 commit 直接复用（不重复物化）。
    const again = await materializeWorktree({ mirrorPath, commit: source.commitA, destDir: destA });
    assert.equal(again.workspacePath, wtA.workspacePath);
    // 并发同一 commit：两次物化结果一致。
    const destC = join(destRoot, 'snap-c');
    const [c1, c2] = await Promise.all([
      materializeWorktree({ mirrorPath, commit: source.commitB, destDir: destC }),
      materializeWorktree({ mirrorPath, commit: source.commitB, destDir: destC }),
    ]);
    assert.equal(c1.workspacePath, c2.workspacePath);
    assert.equal(await git(c1.workspacePath, ['rev-parse', 'HEAD']), source.commitB);
  } finally {
    await rm(source.dir, { recursive: true, force: true });
    await rm(mirrorDir, { recursive: true, force: true });
    await rm(destRoot, { recursive: true, force: true });
  }
});

test('ensureMirror 失败文案脱敏：不含 cloneUrl 里的凭证', async () => {
  const mirrorDir = await mkdtemp(join(tmpdir(), 'mirror-root-'));
  try {
    const cloneUrl = 'https://oauth2:SECRETTOKEN@127.0.0.1:1/x/y.git';
    await assert.rejects(
      ensureMirror({ mirrorDir, repositoryId: 'group/repo', cloneUrl }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        assert.equal(message.includes('SECRETTOKEN'), false, `凭证泄露: ${message}`);
        assert.equal(message.includes('group/repo'), true);
        return true;
      },
    );
  } finally {
    await rm(mirrorDir, { recursive: true, force: true });
  }
});

test('listModuleTagCommit：per-module tag 本地命中与 miss', async () => {
  const source = await setupSourceRepo();
  const mirrorDir = await mkdtemp(join(tmpdir(), 'mirror-root-'));
  try {
    const { mirrorPath } = await ensureMirror({ mirrorDir, repositoryId: 'group/repo', cloneUrl: source.dir });
    const hit = await listModuleTagCommit({ mirrorPath, tagPattern: 'ahome-V7.106.0.0-*' });
    assert.equal(hit?.tag, source.tag);
    assert.equal(hit?.commit, source.commitA);
    const miss = await listModuleTagCommit({ mirrorPath, tagPattern: 'no-such-V1-*' });
    assert.equal(miss, null);
  } finally {
    await rm(source.dir, { recursive: true, force: true });
    await rm(mirrorDir, { recursive: true, force: true });
  }
});

test('materializeMirrorSnapshot：物化 worktree 并写元数据；getPreparedSnapshot 二次命中', async () => {
  const source = await setupSourceRepo();
  const mirrorDir = await mkdtemp(join(tmpdir(), 'mirror-root-'));
  const snapshotDir = await mkdtemp(join(tmpdir(), 'mirror-snap-'));
  try {
    const capability = new RepositoryCapability({ snapshotDir });
    const record = await capability.ensureRegistryRepository('group/repo', { baseUrl: 'https://git.example.test', ref: 'release/test' });
    const options = {
      mirrorDir,
      snapshotDir,
      repositoryId: 'group/repo',
      recordId: record.id,
      cloneUrl: source.dir,
      commit: source.commitA,
      requestedRef: 'release/test',
    };
    const snapshot = await materializeMirrorSnapshot(options);
    assert.equal(snapshot.resolved_commit, source.commitA);
    assert.equal(snapshot.source, 'git');
    assert.equal(snapshot.requested_ref, 'release/test');
    const metadata = JSON.parse(await readFile(join(snapshot.workspace_path, '.harmony-agent-snapshot.json'), 'utf8'));
    assert.equal(metadata.resolved_commit, source.commitA);
    assert.equal(metadata.repository_id, record.id);
    // 幂等：同 commit 二次调用复用同一工作区。
    const again = await materializeMirrorSnapshot(options);
    assert.equal(again.workspace_path, snapshot.workspace_path);
    // 与 RepositoryCapability 的既有快照发现链打通：miss 不再触发 archive 兜底。
    const prepared = await capability.getPreparedSnapshot(record.id, 'release/test', source.commitA);
    assert.equal(prepared.resolved_commit, source.commitA);
    assert.equal(prepared.source, 'git');
  } finally {
    await rm(source.dir, { recursive: true, force: true });
    await rm(mirrorDir, { recursive: true, force: true });
    await rm(snapshotDir, { recursive: true, force: true });
  }
});
