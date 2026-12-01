import { execFile } from 'node:child_process';
import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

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

function mirrorPathFor(mirrorDir: string, repositoryId: string): string {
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
