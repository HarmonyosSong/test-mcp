import { execFile } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { RepositorySnapshotSchema, type RepositorySnapshot } from '../domain/schemas.js';

/** 模块级 keyed 锁：同一 key（mirrorPath/destDir）串行，防并发物化互相踩踏。 */
const locks = new Map<string, Promise<void>>();

async function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  locks.set(key, previous.then(() => current));
  await previous;
  try {
    return await fn();
  } finally {
    release();
  }
}

const run = promisify(execFile);

async function git(args: string[], options: { cwd?: string; signal?: AbortSignal } = {}): Promise<string> {
  const { stdout } = await run('git', args, {
    cwd: options.cwd,
    signal: options.signal,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  return stdout.trim();
}

/** mirror 落盘路径：repositoryId 的 / 换成 __ 加 .git 后缀（与 ensureMirror 内部一致，脚本预检复用）。 */
export function mirrorPathFor(mirrorDir: string, repositoryId: string): string {
  return join(mirrorDir, `${repositoryId.replace(/\//g, '__')}.git`);
}

/** cloneUrl 常含凭证（oauth2:token@host），任何对外文案必须把 URL 换成 repositoryId。 */
function sanitize(message: string, cloneUrl: string, repositoryId: string): string {
  return message.split(cloneUrl).join(repositoryId);
}

export type EnsureMirrorOptions = {
  mirrorDir: string;
  repositoryId: string;
  cloneUrl: string;
  signal?: AbortSignal;
};

/** 已存在走 fetch 增量，不存在 clone --bare；错误文案一律脱敏凭证。 */
export async function ensureMirror(options: EnsureMirrorOptions): Promise<{ mirrorPath: string }> {
  const mirrorPath = mirrorPathFor(options.mirrorDir, options.repositoryId);
  return withLock(`mirror:${mirrorPath}`, async () => {
    options.signal?.throwIfAborted();
    let exists = false;
    try {
      exists = (await stat(mirrorPath)).isDirectory();
    } catch {
      exists = false;
    }
    try {
      if (exists) {
        await git(['-C', mirrorPath, 'fetch', '--all', '--prune'], { signal: options.signal });
      } else {
        await mkdir(options.mirrorDir, { recursive: true });
        // --mirror = bare + refs/*:refs/* 镜像 refspec：后续 fetch 全量同步 heads，HEAD symref 随之跟进。
        await git(['clone', '--mirror', options.cloneUrl, mirrorPath], { signal: options.signal });
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(
        `${exists ? 'fetch' : 'clone'} ${options.repositoryId} 失败：` + sanitize(message, options.cloneUrl, options.repositoryId),
      );
    }
    return { mirrorPath };
  });
}

export type MaterializeWorktreeOptions = {
  mirrorPath: string;
  commit: string;
  destDir: string;
  signal?: AbortSignal;
};

/** worktree 物化：destDir 已是该 commit 的 worktree 时幂等复用；并发同 key 串行。 */
export async function materializeWorktree(options: MaterializeWorktreeOptions): Promise<{ workspacePath: string }> {
  return withLock(`worktree:${options.destDir}`, async () => {
    options.signal?.throwIfAborted();
    let currentHead: string | null = null;
    try {
      currentHead = await git(['-C', options.destDir, 'rev-parse', 'HEAD'], { signal: options.signal });
    } catch {
      currentHead = null;
    }
    if (currentHead === options.commit) return { workspacePath: options.destDir };
    if (currentHead !== null) {
      throw new Error(`快照目录 ${options.destDir} 已绑定其它 commit（${currentHead.slice(0, 8)}），拒绝覆盖`);
    }
    try {
      await git(
        ['-C', options.mirrorPath, 'worktree', 'add', '--detach', options.destDir, options.commit],
        { signal: options.signal },
      );
    } catch (error) {
      throw new Error(`物化 ${options.commit.slice(0, 8)} 到 ${options.destDir} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
    return { workspacePath: options.destDir };
  });
}

export type ListModuleTagOptions = {
  mirrorPath: string;
  tagPattern: string;
  signal?: AbortSignal;
};

/** per-module tag 反查本地化：按版本倒序取最新匹配；miss 返回 null。 */
export async function listModuleTagCommit(options: ListModuleTagOptions): Promise<{ tag: string; commit: string } | null> {
  options.signal?.throwIfAborted();
  const output = await git(
    ['-C', options.mirrorPath, 'tag', '-l', options.tagPattern, '--sort=-version:refname'],
    { signal: options.signal },
  );
  const tag = output.split('\n').map((line) => line.trim()).filter(Boolean)[0];
  if (!tag) return null;
  const commit = await git(['-C', options.mirrorPath, 'rev-parse', `${tag}^{commit}`], { signal: options.signal });
  return { tag, commit };
}

/** clone URL 拼装：token 以 oauth2 userinfo 注入，任何对外文案禁止携带该 URL（见 sanitize）。 */
export function gitlabCloneUrl(baseUrl: string, repositoryId: string, token: string): string {
  const url = new URL(`${baseUrl.replace(/\/+$/, '')}/`);
  if (token.trim()) {
    url.username = 'oauth2';
    url.password = token.trim();
  }
  url.pathname = `/${repositoryId}.git`;
  return url.toString();
}

export type MaterializeMirrorSnapshotOptions = {
  mirrorDir: string;
  snapshotDir: string;
  /** 远端 group/repo：mirror 目录命名与错误脱敏用。 */
  repositoryId: string;
  /** registry-<hash> 内部 id：快照目录布局与 metadata.repository_id 用（与 repository.ts 布局一致）。 */
  recordId: string;
  cloneUrl: string;
  commit: string;
  requestedRef: string;
  signal?: AbortSignal;
};

/**
 * mirror → worktree → 快照元数据一条龙：产物布局与 archive 快照一致
 * （snapshotDir/recordId/commit + .harmony-agent-snapshot.json），getPreparedSnapshot 二次命中。
 * 元数据已存在且 commit 一致时直接复用（保留首次物化时的 ref）。
 */
export async function materializeMirrorSnapshot(options: MaterializeMirrorSnapshotOptions): Promise<RepositorySnapshot> {
  options.signal?.throwIfAborted();
  const destDir = resolve(options.snapshotDir, options.recordId, options.commit);
  const { mirrorPath } = await ensureMirror({
    mirrorDir: options.mirrorDir,
    repositoryId: options.repositoryId,
    cloneUrl: options.cloneUrl,
    signal: options.signal,
  });
  await materializeWorktree({ mirrorPath, commit: options.commit, destDir, signal: options.signal });
  const metadataPath = join(destDir, '.harmony-agent-snapshot.json');
  try {
    const stored = RepositorySnapshotSchema.parse(JSON.parse(await readFile(metadataPath, 'utf8')));
    if (stored.resolved_commit === options.commit) return stored;
  } catch {
    // 元数据缺失/畸形：重写。
  }
  const snapshot = RepositorySnapshotSchema.parse({
    repository_id: options.recordId,
    repository_name: options.repositoryId,
    requested_ref: options.requestedRef,
    resolved_commit: options.commit,
    workspace_path: destDir,
    source: 'git',
  });
  await writeFile(metadataPath, JSON.stringify(snapshot, null, 2));
  return snapshot;
}
