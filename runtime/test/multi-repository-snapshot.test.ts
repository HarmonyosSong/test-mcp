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
    // 越界链接：目标真实存在但在快照根外——复制实体会泄露宿主机文件，拒绝。
    await mkdir(join(root, 'outside'));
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

test('组合快照放行仓内相对符号链接（复制实体），越界链接仍拒绝', async () => {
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

    // 越界符号链接（目标真实存在但在快照根外）仍拒绝
    const outside = join(root, 'outside-shell');
    await mkdir(outside, { recursive: true });
    await mkdir(join(root, 'outside'));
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

test('组合快照跳过无法解析的符号链接（死链）并记录 manifest，越界仍拒绝', async () => {
  // 真实场景（2026-12-02 实测）：TALAPMLog 仓 Example/Pods/Headers/Private/... 相对符号链接
  // 指向已删除的源文件（pod install 产物提交进 git 后源文件改名）——CocoaPods 产物死链对诊断
  // 无价值且复制不了任何内容，跳过即可；一刀切拒绝会让 iOS 对照端绑定整体失败。
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-deadlink-'));
  try {
    const shell = join(root, 'shell');
    const component = join(root, 'component');
    await mkdir(shell, { recursive: true });
    await mkdir(component, { recursive: true });
    await writeFile(join(shell, 'Real.h'), 'real\n');
    await writeFile(join(component, 'Impl.mm', ), 'impl\n');
    await symlink('../nonexistent/Dead.h', join(shell, 'DeadLink.h'));
    await symlink('gone', join(component, 'GoneLink.mm'));
    const input = [
      { snapshot: snapshot('repo-shell', 'shell', shell, commit('a')), role: 'shell' as const, mountPath: '' },
      { snapshot: snapshot('repo-component', 'component', component, commit('b')), role: 'component' as const, mountPath: 'components/comp' },
    ];
    const manifest = await materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: input });
    // 正常文件照复制，死链条目不落盘
    assert.equal(await readFile(join(manifest.workspace_path, 'Real.h'), 'utf8'), 'real\n');
    assert.equal(await readFile(join(manifest.workspace_path, 'components/comp/Impl.mm'), 'utf8'), 'impl\n');
    await assert.rejects(lstat(join(manifest.workspace_path, 'DeadLink.h')), { code: 'ENOENT' });
    await assert.rejects(lstat(join(manifest.workspace_path, 'components/comp/GoneLink.mm')), { code: 'ENOENT' });
    // 死链记录带挂载前缀（壳无前缀），复用时随 manifest 读回
    assert.deepEqual(manifest.skipped_symlinks, ['DeadLink.h', 'components/comp/GoneLink.mm']);
    const reused = await materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: input });
    assert.deepEqual(reused.skipped_symlinks, ['DeadLink.h', 'components/comp/GoneLink.mm']);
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

test('组合快照物化失败时 message 带底层原因（cause 不被吞）', async () => {
  // 2026-12-02 线上首部署教训：prepare-source-tool 的 catch 只取 message，
  // 包装时吞 cause 会让线上只剩「组合快照物化失败」无法定位。
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-fail-detail-'));
  try {
    const missing = join(root, 'not-exist');
    await assert.rejects(
      materializeMultiRepositorySnapshot({
        snapshotRoot: root,
        repositories: [
          { snapshot: snapshot('repo-x', 'x', missing, commit('a')), role: 'shell', mountPath: '' },
        ],
      }),
      (error: unknown) => {
        assert.ok(error instanceof MultiRepositorySnapshotError);
        assert.match(error.message, /组合快照物化失败：ENOENT/, 'message 必须带底层原因');
        return true;
      },
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('sourceSubdir 只复制选中子目录到 mountPath/<子目录>，缺失子目录记入 missing_subdirs 而不整仓兜底', async () => {
  const root = await mkdtemp(join(tmpdir(), 'multi-repository-subdir-'));
  try {
    const shell = join(root, 'shell');
    const bmA = join(root, 'bm-a');
    const bmB = join(root, 'bm-b');
    await mkdir(shell, { recursive: true });
    await writeFile(join(shell, 'Shell.kt'), 'class Shell\n');
    for (const [dir, tag] of [[bmA, 'A'], [bmB, 'B']] as const) {
      await mkdir(join(dir, 'ucenter', 'src'), { recursive: true });
      await writeFile(join(dir, 'ucenter', 'src', 'Uc.kt'), `ucenter from ${tag}\n`);
      await mkdir(join(dir, 'course', 'src'), { recursive: true });
      await writeFile(join(dir, 'course', 'src', 'Course.kt'), `course from ${tag}\n`);
    }

    const input = [
      { snapshot: snapshot('repo-shell', 'shell', shell, commit('a')), role: 'shell' as const, mountPath: '' },
      {
        snapshot: snapshot('repo-bm', 'BusinessModules', bmA, commit('b')),
        role: 'component' as const, mountPath: 'components/ucenter', sourceSubdir: 'ucenter',
      },
      {
        snapshot: snapshot('repo-bm', 'BusinessModules', bmB, commit('c')),
        role: 'component' as const, mountPath: 'components/course', sourceSubdir: 'course',
      },
    ];
    const result = await materializeMultiRepositorySnapshot({ snapshotRoot: root, repositories: input });
    assert.equal(await readFile(join(result.workspace_path, 'components/ucenter/ucenter/src/Uc.kt'), 'utf8'), 'ucenter from A\n');
    assert.equal(await readFile(join(result.workspace_path, 'components/course/course/src/Course.kt'), 'utf8'), 'course from B\n');
    assert.equal(await readFile(join(result.workspace_path, 'Shell.kt'), 'utf8'), 'class Shell\n');
    // 不存在未选中的串版本目录：ucenter 挂载下不应有 course，course 挂载下不应有 ucenter。
    await assert.rejects(readFile(join(result.workspace_path, 'components/ucenter/course/src/Course.kt'), 'utf8'));
    await assert.rejects(readFile(join(result.workspace_path, 'components/course/ucenter/src/Uc.kt'), 'utf8'));
    assert.equal(result.missing_subdirs, undefined);

    const missing = await materializeMultiRepositorySnapshot({
      snapshotRoot: root,
      repositories: [
        input[0]!,
        {
          snapshot: snapshot('repo-bm2', 'BusinessModules', bmA, commit('d')),
          role: 'component' as const, mountPath: 'components/ghost', sourceSubdir: 'ghost_module',
        },
      ],
    });
    assert.equal(missing.missing_subdirs?.length, 1);
    assert.match(missing.missing_subdirs![0]!, /components\/ghost/);
    await assert.rejects(readFile(join(missing.workspace_path, 'components/ghost/Shell.kt'), 'utf8'));

    await assert.rejects(
      materializeMultiRepositorySnapshot({
        snapshotRoot: root,
        repositories: [{ ...input[1]!, sourceSubdir: '../escape' }],
      }),
      MultiRepositorySnapshotError,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
