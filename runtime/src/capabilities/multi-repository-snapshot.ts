import { createHash } from 'node:crypto';
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

import type { RepositorySnapshot } from '../domain/schemas.js';

export type CompositeRepositoryRole = 'shell' | 'component' | 'config';

export type CompositeRepositoryInput = {
  snapshot: RepositorySnapshot;
  role: CompositeRepositoryRole;
  mountPath: string;
  /** mono-repo 子目录挂载：只复制仓内该单层子目录到 mountPath/<sourceSubdir>，避免同仓其它模块错版本副本混入。 */
  sourceSubdir?: string;
};

export type CompositeRepositoryManifestEntry = {
  repository_id: string;
  repository_name: string;
  requested_ref: string;
  resolved_commit: string;
  role: CompositeRepositoryRole;
  mount_path: string;
};

export type CompositeRepositoryManifest = {
  source: 'multi-repository';
  workspace_path: string;
  repositories: CompositeRepositoryManifestEntry[];
  created_at: string;
  /** 物化时跳过的死链/循环符号链接（组件仓带挂载路径前缀）；无则缺省。 */
  skipped_symlinks?: string[];
  /** 声明了 sourceSubdir 但快照内不存在对应目录的挂载点；无则缺省（不静默改复制整仓）。 */
  missing_subdirs?: string[];
};

export class MultiRepositorySnapshotError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MultiRepositorySnapshotError';
  }
}

const MANIFEST_NAME = '.harmony-agent-multi-snapshot.json';

function isWithin(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(`${root}/`);
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`)
    .join(',')}}`;
}

function validateMountPath(mountPath: string): string {
  const value = mountPath.trim();
  if (!value || value.startsWith('/') || value.includes('\\') || /^[A-Za-z]:/.test(value)) {
    throw new MultiRepositorySnapshotError(`invalid repository mount path: ${mountPath}`);
  }
  const parts = value.split('/');
  if (parts.some((part) => !part || part === '.' || part === '..')) {
    throw new MultiRepositorySnapshotError(`invalid repository mount path: ${mountPath}`);
  }
  return value;
}

function validateSourceSubdir(sourceSubdir: string): string {
  const value = sourceSubdir.trim();
  if (!/^(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(value)) {
    throw new MultiRepositorySnapshotError(`invalid repository source_subdir: ${sourceSubdir}`);
  }
  return value;
}

function validateInputs(inputs: readonly CompositeRepositoryInput[]): CompositeRepositoryManifestEntry[] {
  const shells = inputs.filter((item) => item.role === 'shell');
  // shell 至多一个；允许 0 个（H5 仓先行挂载、App 尚未绑定的纯挂载点组合场景）。
  if (shells.length > 1) throw new MultiRepositorySnapshotError('组合快照至多一个 shell 仓库');
  const mounts = new Set<string>();
  const entries = inputs.map((item) => {
    const mountPath = item.role === 'shell' ? '' : validateMountPath(item.mountPath);
    if (item.sourceSubdir !== undefined) validateSourceSubdir(item.sourceSubdir);
    if (item.role === 'shell' && item.sourceSubdir !== undefined) {
      throw new MultiRepositorySnapshotError('shell 仓库不支持 sourceSubdir');
    }
    if (item.role === 'shell' && item.mountPath !== '') {
      throw new MultiRepositorySnapshotError('shell 仓库的 mount_path 必须为空');
    }
    if (mounts.has(mountPath)) throw new MultiRepositorySnapshotError(`重复的 repository mount path: ${mountPath}`);
    mounts.add(mountPath);
    return {
      repository_id: item.snapshot.repository_id,
      repository_name: item.snapshot.repository_name,
      requested_ref: item.snapshot.requested_ref,
      resolved_commit: item.snapshot.resolved_commit,
      role: item.role,
      mount_path: mountPath,
    } satisfies CompositeRepositoryManifestEntry;
  });
  return entries.sort((left, right) => left.mount_path.localeCompare(right.mount_path));
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return false;
    throw error;
  }
}

/**
 * 复制源码树到组合快照，返回跳过项。符号链接三类结局一次定义：
 *
 * 1. realpath 解析失败（死链/循环）→ 跳过并记入 skippedSymlinks，不复制、不拒绝。
 *    链接指向的内容根本不存在，复制不了任何字节，无安全风险；而 CocoaPods 产物仓
 *    （Example/Pods/Headers/... 提交进 git 后源文件改名）死链真实存在，拒绝会炸掉整个绑定。
 * 2. realpath 成功但越出快照根（sourceRootAbs）→ 拒绝。
 *    复制实体会把宿主机任意文件（如 /etc/passwd）带进快照，这是唯一真实的攻击面。
 * 3. realpath 成功且在根内 → 复制目标实体（文件复制内容、目录递归），
 *    仓内相对链接是 CocoaPods 常规产物（_Pods.xcodeproj → Pods.xcodeproj）。
 */
async function copyTree(sourceRoot: string, destinationRoot: string, relativePath = ''): Promise<{ skippedSymlinks: string[] }> {
  const source = resolve(sourceRoot, relativePath);
  const sourceStat = await lstat(source);
  if (sourceStat.isSymbolicLink()) throw new MultiRepositorySnapshotError(`源码快照根不允许是符号链接: ${relativePath || '.'}`);
  if (!sourceStat.isDirectory()) throw new MultiRepositorySnapshotError(`源码快照根目录不是目录: ${source}`);
  // realpath 归一（macOS /tmp→/private/tmp 等）：符号链接目标 realpath 与根同基准才能做前缀越界判定。
  const [sourceRootAbs, destinationRootAbs] = await Promise.all([realpath(sourceRoot), realpath(destinationRoot)]);
  const skippedSymlinks: string[] = [];
  await copyTreeEntries({
    sourceAbs: relativePath ? join(sourceRootAbs, relativePath) : sourceRootAbs,
    destinationAbs: relativePath ? join(destinationRootAbs, relativePath) : destinationRootAbs,
    sourceRootAbs,
    destinationRootAbs,
    relativePath,
    skippedSymlinks,
  });
  return { skippedSymlinks };
}

async function copyTreeEntries(context: {
  /** 当前遍历的源目录（realpath 基准下） */
  sourceAbs: string;
  destinationAbs: string;
  /** 源树根（realpath 归一）：越界判定基准 */
  sourceRootAbs: string;
  destinationRootAbs: string;
  /** 当前目录相对快照根的路径（错误与跳过记录用） */
  relativePath: string;
  /** 死链/循环链接的相对路径收集器（跨递归共享） */
  skippedSymlinks: string[];
}): Promise<void> {
  const { sourceAbs, destinationAbs, sourceRootAbs, destinationRootAbs, relativePath, skippedSymlinks } = context;
  for (const entry of await readdir(sourceAbs, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === '.harmony-agent-snapshot.json') continue;
    const childRelative = relativePath ? join(relativePath, entry.name) : entry.name;
    const sourceChild = resolve(sourceAbs, entry.name);
    const destinationChild = resolve(destinationAbs, entry.name);
    if (!isWithin(sourceRootAbs, sourceChild) || !isWithin(destinationRootAbs, destinationChild)) {
      throw new MultiRepositorySnapshotError(`源码快照路径越界: ${childRelative}`);
    }
    if (entry.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = await realpath(sourceChild);
      } catch {
        // 结局 1：死链/循环——跳过并记录。
        skippedSymlinks.push(childRelative);
        continue;
      }
      // 结局 2：越界——拒绝。
      if (!isWithin(sourceRootAbs, realTarget)) {
        throw new MultiRepositorySnapshotError(`源码快照包含越界符号链接: ${childRelative}`);
      }
      // 结局 3：仓内链接——复制目标实体。
      const targetStat = await stat(realTarget);
      if (targetStat.isDirectory()) {
        await mkdir(destinationChild, { recursive: true, mode: 0o700 });
        await copyTreeEntries({ ...context, sourceAbs: realTarget, destinationAbs: destinationChild, relativePath: childRelative });
        continue;
      }
      if (targetStat.isFile()) {
        await mkdir(dirname(destinationChild), { recursive: true, mode: 0o700 });
        await copyFile(realTarget, destinationChild);
        continue;
      }
      throw new MultiRepositorySnapshotError(`源码快照符号链接目标类型不支持: ${childRelative}`);
    }
    if (entry.isDirectory()) {
      await mkdir(destinationChild, { recursive: true, mode: 0o700 });
      await copyTreeEntries({ ...context, sourceAbs: sourceChild, destinationAbs: destinationChild, relativePath: childRelative });
      continue;
    }
    if (!entry.isFile()) throw new MultiRepositorySnapshotError(`源码快照包含不支持的文件类型: ${childRelative}`);
    if (await pathExists(destinationChild)) {
      throw new MultiRepositorySnapshotError(`组合快照存在文件冲突: ${childRelative}`);
    }
    await mkdir(dirname(destinationChild), { recursive: true, mode: 0o700 });
    await copyFile(sourceChild, destinationChild);
  }
}

async function readManifest(path: string): Promise<CompositeRepositoryManifest> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as CompositeRepositoryManifest;
    if (value.source !== 'multi-repository' || typeof value.workspace_path !== 'string' || !Array.isArray(value.repositories)) {
      throw new Error('invalid composite manifest');
    }
    return value;
  } catch (error) {
    throw new MultiRepositorySnapshotError(`组合快照 manifest 无效: ${path}`, { cause: error });
  }
}

async function reuseExisting(
  workspace: string,
  expectedEntries: readonly CompositeRepositoryManifestEntry[],
): Promise<CompositeRepositoryManifest | null> {
  if (!(await pathExists(workspace))) return null;
  const manifestPath = join(workspace, MANIFEST_NAME);
  const manifest = await readManifest(manifestPath);
  if (resolve(manifest.workspace_path) !== workspace || stableJson(manifest.repositories) !== stableJson(expectedEntries)) {
    throw new MultiRepositorySnapshotError(`组合快照已存在但身份不匹配: ${workspace}`);
  }
  return manifest;
}

/** Materialize a read-only composite workspace from already verified snapshots. */
export async function materializeMultiRepositorySnapshot(options: {
  snapshotRoot: string;
  repositories: readonly CompositeRepositoryInput[];
}): Promise<CompositeRepositoryManifest> {
  const entries = validateInputs(options.repositories);
  const key = createHash('sha256').update(stableJson(entries)).digest('hex').slice(0, 32);
  const root = resolve(options.snapshotRoot, 'multi');
  const workspace = resolve(root, key);
  if (!isWithin(root, workspace)) throw new MultiRepositorySnapshotError('组合快照路径越界');
  const existing = await reuseExisting(workspace, entries);
  if (existing) return existing;

  await mkdir(root, { recursive: true, mode: 0o700 });
  const stage = await mkdtemp(join(root, `.tmp-${key}-`));
  const manifest: CompositeRepositoryManifest = {
    source: 'multi-repository',
    workspace_path: workspace,
    repositories: entries,
    created_at: new Date().toISOString(),
  };
  try {
    const skippedSymlinks: string[] = [];
    const missingSubdirs: string[] = [];
    const shell = options.repositories.find((item) => item.role === 'shell');
    if (shell) skippedSymlinks.push(...(await copyTree(shell.snapshot.workspace_path, stage)).skippedSymlinks);
    for (const item of options.repositories) {
      if (item.role === 'shell') continue;
      const mountPath = validateMountPath(item.mountPath);
      const mountRoot = resolve(stage, mountPath);
      if (!isWithin(stage, mountRoot)) throw new MultiRepositorySnapshotError(`组合挂载路径越界: ${mountPath}`);
      await mkdir(mountRoot, { recursive: true, mode: 0o700 });
      if (item.sourceSubdir !== undefined) {
        const subdir = validateSourceSubdir(item.sourceSubdir);
        const sourceDir = join(item.snapshot.workspace_path, subdir);
        let existsDir = false;
        try {
          existsDir = (await stat(sourceDir)).isDirectory();
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) throw error;
        }
        if (!existsDir) {
          missingSubdirs.push(`${mountPath}（期望子目录 ${subdir}）`);
          continue;
        }
        const { skippedSymlinks: skipped } = await copyTree(item.snapshot.workspace_path, mountRoot, subdir);
        skippedSymlinks.push(...skipped.map((path) => `${mountPath}/${path}`));
        continue;
      }
      const { skippedSymlinks: skipped } = await copyTree(item.snapshot.workspace_path, mountRoot);
      skippedSymlinks.push(...skipped.map((path) => `${mountPath}/${path}`));
    }
    if (skippedSymlinks.length) manifest.skipped_symlinks = skippedSymlinks;
    if (missingSubdirs.length) manifest.missing_subdirs = missingSubdirs;
    await writeFile(join(stage, MANIFEST_NAME), `${JSON.stringify(manifest, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      await rename(stage, workspace);
    } catch (error) {
      if (!isErrno(error, 'EEXIST')) throw error;
      await rm(stage, { recursive: true, force: true });
      const raced = await reuseExisting(workspace, entries);
      if (!raced) throw new MultiRepositorySnapshotError(`组合快照并发创建失败: ${workspace}`);
      return raced;
    }
    return manifest;
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    if (error instanceof MultiRepositorySnapshotError) throw error;
    // cause 拼进 message：prepare-source-tool 的 catch 只取 message，吞掉 cause 线上只剩
    // 「组合快照物化失败」8 个字无法定位（2026-12-02 线上首部署并发撞车排查教训）。
    const detail = error instanceof Error ? error.message : String(error);
    throw new MultiRepositorySnapshotError(`组合快照物化失败：${detail}`, { cause: error });
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === code;
}
