import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import {
  materializeMultiRepositorySnapshot,
  MultiRepositorySnapshotError,
} from '../src/capabilities/multi-repository-snapshot.js';

const commit = (letter: string) => letter.repeat(40);

function snapshot(repositoryId: string, repositoryName: string, workspacePath: string, resolvedCommit: string) {
  return {
    repository_id: repositoryId,
    repository_name: repositoryName,
    requested_ref: 'release-7.106.5',
    resolved_commit: resolvedCommit,
    workspace_path: workspacePath,
    source: 'gitlab-api-archive' as const,
    created_at: new Date(0).toISOString(),
  };
}

test('组合快照按挂载路径合并多个固定 commit，并可幂等复用', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-snapshot-'));
  try {
    const shell = join(root, 'shell');
    const component = join(root, 'component');
    await mkdir(join(shell, 'components'), { recursive: true });
    await mkdir(component, { recursive: true });
    await writeFile(join(shell, 'Entry.ets'), 'export const side = "shell";\n');
    await writeFile(join(component, 'Page.ets'), 'export const side = "component";\n');
    await writeFile(join(component, '.harmony-agent-snapshot.json'), 'source metadata must not be mounted');

    const input = [
      { snapshot: snapshot('repo-shell', 'shell', shell, commit('a')), role: 'shell' as const, mountPath: '' },
      { snapshot: snapshot('repo-component', 'component', component, commit('b')), role: 'component' as const, mountPath: 'components/feature' },
    ];
    const first = await materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: input });
    assert.equal(await readFile(join(first.workspace_path, 'Entry.ets'), 'utf8'), 'export const side = "shell";\n');
    assert.equal(await readFile(join(first.workspace_path, 'components/feature/Page.ets'), 'utf8'), 'export const side = "component";\n');
    assert.equal(first.repositories.find((item) => item.role === 'component')?.mount_path, 'components/feature');

    const second = await materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: input });
    assert.equal(second.workspace_path, first.workspace_path);
    assert.equal(second.created_at, first.created_at);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('组合快照拒绝不安全挂载、文件冲突和符号链接', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-snapshot-unsafe-'));
  try {
    const shell = join(root, 'shell');
    const component = join(root, 'component');
    await mkdir(join(shell, 'components', 'feature'), { recursive: true });
    await mkdir(component, { recursive: true });
    await writeFile(join(shell, 'components', 'feature', 'Page.ets'), 'shell wins? no\n');
    await writeFile(join(component, 'Page.ets'), 'component\n');
    const base = [
      { snapshot: snapshot('repo-shell', 'shell', shell, commit('a')), role: 'shell' as const, mountPath: '' },
      { snapshot: snapshot('repo-component', 'component', component, commit('b')), role: 'component' as const, mountPath: 'components/feature' },
    ];
    await assert.rejects(
      materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: base.map((item) => ({ ...item, mountPath: item.role === 'shell' ? '' : '../feature' })) }),
      MultiRepositorySnapshotError,
    );
    await assert.rejects(materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: base }), MultiRepositorySnapshotError);

    const linked = join(root, 'linked');
    await mkdir(linked);
    await symlink(join(root, 'outside'), join(linked, 'escape'));
    await assert.rejects(
      materializeMultiRepositorySnapshot({
        snapshotRoot: root,
        repositories: [
          { snapshot: snapshot('repo-shell-2', 'shell', linked, commit('c')), role: 'shell', mountPath: '' },
        ],
      }),
      MultiRepositorySnapshotError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('组合快照放行仓内相对符号链接（复制实体），越界与死链接仍拒绝', async () => {
  // 真实场景：iOS 学而思壳 xuesApp_iOS 含 _Pods.xcodeproj 仓内符号链接（CocoaPods 常规产物），
  // mirror worktree 物化原样落盘——一刀切拒绝会让 iOS 对照端绑定整体失败。
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-symlink-'));
  try {
    const shell = join(root, 'shell');
    await mkdir(join(shell, 'Pods'), { recursive: true });
    await writeFile(join(shell, 'Pods.xcodeproj'), 'plist-content\n');
    await writeFile(join(shell, 'Pods', 'Manifest.lock'), 'lock\n');
    // 相对符号链接：文件与目录各一（CocoaPods 两种常规形态）
    await symlink('Pods.xcodeproj', join(shell, '_Pods.xcodeproj'));
    await symlink('Pods', join(shell, '_Pods'));
    const manifest = await materializeMultiRepositorySnapshot({
      snapshotRoot: root,
      repositories: [
        { snapshot: snapshot('repo-shell', 'shell', shell, commit('a')), role: 'shell', mountPath: '' },
      ],
    });
    // 符号链接条目落盘为目标实体（文件内容一致、目录实体复制），不是符号链接
    assert.equal(await readFile(join(manifest.workspace_path, '_Pods.xcodeproj'), 'utf8'), 'plist-content\n');
    assert.equal((await lstat(join(manifest.workspace_path, '_Pods.xcodeproj'))).isSymbolicLink(), false);
    assert.equal(await readFile(join(manifest.workspace_path, '_Pods/Manifest.lock'), 'utf8'), 'lock\n');
    assert.equal((await lstat(join(manifest.workspace_path, '_Pods'))).isSymbolicLink(), false);

    // 越界符号链接（指向快照根外）仍拒绝
    const outside = join(root, 'outside-shell');
    await mkdir(outside, { recursive: true });
    await symlink(join(root, 'outside'), join(outside, 'escape'));
    await assert.rejects(
      materializeMultiRepositorySnapshot({
        snapshotRoot: root,
        repositories: [
          { snapshot: snapshot('repo-shell-2', 'shell', outside, commit('c')), role: 'shell', mountPath: '' },
        ],
      }),
      MultiRepositorySnapshotError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('组合快照支持无 shell 的纯挂载点组合（H5 先行挂载场景），双 shell 仍拒绝', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-no-shell-'));
  try {
    const book = join(root, 'book');
    const ear = join(root, 'ear');
    await mkdir(book, { recursive: true });
    await mkdir(ear, { recursive: true });
    await writeFile(join(book, 'index.ts'), 'export const book = 1;\n');
    await writeFile(join(ear, 'player.ts'), 'export const player = 1;\n');
    const manifest = await materializeMultiRepositorySnapshot({
      snapshotRoot: root,
      repositories: [
        { snapshot: snapshot('repo-book', 'book', book, commit('a')), role: 'component', mountPath: 'h5/english_book' },
        { snapshot: snapshot('repo-ear', 'ear', ear, commit('b')), role: 'component', mountPath: 'h5/grinding_ear' },
      ],
    });
    assert.equal(await readFile(join(manifest.workspace_path, 'h5/english_book/index.ts'), 'utf8'), 'export const book = 1;\n');
    assert.equal(await readFile(join(manifest.workspace_path, 'h5/grinding_ear/player.ts'), 'utf8'), 'export const player = 1;\n');
    await assert.rejects(
      materializeMultiRepositorySnapshot({
        snapshotRoot: root,
        repositories: [
          { snapshot: snapshot('repo-shell-1', 's1', book, commit('c')), role: 'shell', mountPath: '' },
          { snapshot: snapshot('repo-shell-2', 's2', ear, commit('d')), role: 'shell', mountPath: '' },
        ],
      }),
      MultiRepositorySnapshotError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
