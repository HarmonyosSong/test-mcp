import { execFile } from 'node:child_process';
import type { Dirent } from 'node:fs';
import { lstat, mkdir, readdir, readFile, rename, rmdir, rm, stat } from 'node:fs/promises';
import { isAbsolute, join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

import { registryRecordId } from './repository.js';

/**
 * 快照 GC：workspaces 下三层物化产物（组合 multi、单仓 registry-xxx、反编译 derived）的分层配额清理。
 *
 * 设计依据（2026-12-02 探索结论）：
 * - 会话数据（workspace_path / compare_source.workspace_path / source_repositories / h5_sources +
 *   updated_at）可反推每份快照的「最近使用时间」，热路径零打点；会话活着其快照就该在（窗口豁免）。
 * - 删掉被历史会话引用的快照后，该会话重开走显式 prepare_source 重绑（已拍板接受）。
 * - 单仓 worktree 删除后必须对 mirror 跑 git worktree prune，否则残留注册项会让同 commit 重新
 *   物化被 git 拒绝。recordId→mirror 目录是哈希单向映射反推不了，故对全部 mirror 跑 prune
 *   （幂等安全，几十个 mirror 成本可忽略）。
 * - mirror 层本身不清：预热资产，重建最贵。
 */

const MB = 1024 * 1024;
/** 与 decompile-binary.ts 的 DONE_MARKER 对齐（其模块私有，此处同名约定）。 */
const DERIVED_DONE_MARKER = '.decompile-done';

/**
 * 纯函数：有评测 run 在途（status === 'running'）时整体推迟本轮快照 GC。
 * 评测会话在独立 scratch 库、对 GC 的会话使用索引不可见，长 run 期间在用快照可能被误清；
 * 裁决方案（2026-12-09）：命中即推迟整轮，最简且无时序问题。终态 run 不影响清理。
 */
export function shouldDeferGcForEval(runs: ReadonlyArray<{ status: string }>): boolean {
  return runs.some((run) => run.status === 'running');
}

export type GcLayer = 'multi' | 'repo' | 'derived';

export type GcEntry = {
  layer: GcLayer;
  /** 相对 snapshotDir 的路径，如 'multi/<hash>'、'registry-xxx/<commit>'、'derived/decompiled/<sha>' */
  relativePath: string;
  sizeBytes: number;
  /** manifest created_at（无会话引用时作 lastUsed 兜底）；derived 取 DONE_MARKER mtime。 */
  createdAtMs: number;
};

export type GcQuotas = { multi: number; repo: number; derived: number };

/**
 * 纯函数：产出删除清单。窗口内（now - lastUsed < protectMs）一律豁免（保护优先于配额）；
 * 窗口外按 lastUsed 升序删到层内总量 <= 配额；配额 <= 0 表示该层不清理。
 */
export function planGc(options: {
  entries: readonly GcEntry[];
  usage: ReadonlyMap<string, number>;
  quotas: GcQuotas;
  now: number;
  protectMs: number;
}): GcEntry[] {
  const plan: GcEntry[] = [];
  for (const layer of ['multi', 'repo', 'derived'] as const) {
    const quota = options.quotas[layer];
    if (quota <= 0) continue;
    const items = options.entries.filter((item) => item.layer === layer);
    const total = items.reduce((sum, item) => sum + item.sizeBytes, 0);
    if (total <= quota) continue;
    const candidates: Array<{ item: GcEntry; lastUsed: number }> = [];
    for (const item of items) {
      const lastUsed = options.usage.get(item.relativePath) ?? item.createdAtMs;
      if (options.now - lastUsed < options.protectMs) continue; // 窗口内豁免
      candidates.push({ item, lastUsed });
    }
    candidates.sort((left, right) => left.lastUsed - right.lastUsed);
    let excess = total - quota;
    for (const { item } of candidates) {
      if (excess <= 0) break;
      plan.push(item);
      excess -= item.sizeBytes;
    }
  }
  return plan;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

/**
 * 扫会话反推「快照相对路径 → 最近使用时间（会话 updated_at 的 max）」。
 * 来源：workspace_path / compare_source.workspace_path（路径直取），
 * source_repositories / compare_source.source_repositories / h5_sources（repository_id + resolved_commit 推导）。
 */
export function collectUsageIndex(conversations: readonly unknown[], snapshotDir: string): Map<string, number> {
  const usage = new Map<string, number>();
  const add = (relativePath: string, at: number) => {
    usage.set(relativePath, Math.max(usage.get(relativePath) ?? 0, at));
  };
  const addWorkspacePath = (value: unknown, at: number) => {
    if (typeof value !== 'string' || !value) return;
    const rel = relative(snapshotDir, value);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) return; // snapshotDir 外
    add(rel.split(sep).join('/'), at);
  };
  const addRepositories = (repos: unknown, at: number) => {
    if (!Array.isArray(repos)) return;
    for (const repo of repos) {
      if (!isRecord(repo)) continue;
      const repositoryId = repo.repository_id;
      const commit = repo.resolved_commit;
      if (typeof repositoryId !== 'string' || typeof commit !== 'string' || !commit) continue;
      const dir = repositoryId.startsWith('registry-') ? repositoryId : registryRecordId(repositoryId);
      add(`${dir}/${commit}`, at);
    }
  };
  for (const raw of conversations) {
    if (!isRecord(raw)) continue;
    const at = Date.parse(typeof raw.updated_at === 'string' ? raw.updated_at : '');
    if (!Number.isFinite(at)) continue;
    addWorkspacePath(raw.workspace_path, at);
    addRepositories(raw.source_repositories, at);
    addRepositories(raw.h5_sources, at);
    // 对照快照引用：新 map 形态（compare_sources 各平台条目）与旧单对象（compare_source）都提取。
    // GC 读未经 zod 的原始数据，无 schema 兜底——漏提取 = 活跃快照被误删，两种形态必须都认。
    if (isRecord(raw.compare_sources)) {
      for (const entry of Object.values(raw.compare_sources)) {
        if (!isRecord(entry)) continue;
        addWorkspacePath(entry.workspace_path, at);
        addRepositories(entry.source_repositories, at);
      }
    }
    const legacyCompare = isRecord(raw.compare_source) ? raw.compare_source : null;
    if (legacyCompare) {
      addWorkspacePath(legacyCompare.workspace_path, at);
      addRepositories(legacyCompare.source_repositories, at);
    }
  }
  return usage;
}

async function dirSizeBytes(abs: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(abs, { withFileTypes: true })) {
    const child = join(abs, entry.name);
    if (entry.isDirectory()) {
      total += await dirSizeBytes(child);
    } else {
      const info = await lstat(child).catch(() => null);
      if (info) total += info.size;
    }
  }
  return total;
}

async function manifestCreatedAtMs(abs: string, manifestName: string): Promise<number | null> {
  try {
    const manifest = JSON.parse(await readFile(join(abs, manifestName), 'utf8')) as { created_at?: unknown };
    const at = Date.parse(typeof manifest.created_at === 'string' ? manifest.created_at : '');
    return Number.isFinite(at) ? at : null;
  } catch {
    return null;
  }
}

async function mtimeMs(abs: string): Promise<number> {
  const info = await stat(abs).catch(() => null);
  return info ? info.mtimeMs : 0;
}

/** 扫三层目录。跳过 .tmp-*（物化在途暂存）与 .gc-*（trash 自身）。 */
export async function scanSnapshotEntries(snapshotDir: string): Promise<GcEntry[]> {
  const entries: GcEntry[] = [];
  const top: Dirent[] = await readdir(snapshotDir, { withFileTypes: true }).catch(() => []);
  for (const dir of top) {
    if (!dir.isDirectory() || dir.name.startsWith('.tmp-') || dir.name.startsWith('.gc-')) continue;
    if (dir.name.startsWith('registry-')) {
      const repoRoot = join(snapshotDir, dir.name);
      for (const commitDir of await readdir(repoRoot, { withFileTypes: true }).catch(() => [])) {
        if (!commitDir.isDirectory() || commitDir.name.startsWith('.tmp-')) continue;
        const abs = join(repoRoot, commitDir.name);
        entries.push({
          layer: 'repo',
          relativePath: `${dir.name}/${commitDir.name}`,
          sizeBytes: await dirSizeBytes(abs),
          createdAtMs: (await manifestCreatedAtMs(abs, '.harmony-agent-snapshot.json')) ?? (await mtimeMs(abs)),
        });
      }
      continue;
    }
    if (dir.name === 'multi') {
      for (const hashDir of await readdir(join(snapshotDir, 'multi'), { withFileTypes: true }).catch(() => [])) {
        if (!hashDir.isDirectory() || hashDir.name.startsWith('.tmp-')) continue;
        const abs = join(snapshotDir, 'multi', hashDir.name);
        entries.push({
          layer: 'multi',
          relativePath: `multi/${hashDir.name}`,
          sizeBytes: await dirSizeBytes(abs),
          createdAtMs: (await manifestCreatedAtMs(abs, '.harmony-agent-multi-snapshot.json')) ?? (await mtimeMs(abs)),
        });
      }
      continue;
    }
    if (dir.name === 'derived') {
      const decompiledRoot = join(snapshotDir, 'derived', 'decompiled');
      for (const shaDir of await readdir(decompiledRoot, { withFileTypes: true }).catch(() => [])) {
        if (!shaDir.isDirectory() || shaDir.name.startsWith('.tmp-')) continue;
        const abs = join(decompiledRoot, shaDir.name);
        entries.push({
          layer: 'derived',
          relativePath: `derived/decompiled/${shaDir.name}`,
          sizeBytes: await dirSizeBytes(abs),
          createdAtMs: await mtimeMs(join(abs, DERIVED_DONE_MARKER)) || await mtimeMs(abs),
        });
      }
    }
  }
  return entries;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * 执行删除：目标先 rename 进 .gc-trash/<批次>/（同卷原子，读取方立即不可见），全部挪完后统一 rm trash。
 * repo 层有删除时对全部 mirror 跑 git worktree prune（理由见文件头注释）。
 */
export async function executeGc(
  plan: readonly GcEntry[],
  options: {
    snapshotDir: string;
    mirrorDir: string;
    runGit?: (args: string[]) => Promise<void>;
    log?: (line: string) => void;
  },
): Promise<{ deleted: number; freedBytes: number; prunedMirrors: number }> {
  const log = options.log ?? (() => {});
  if (!plan.length) return { deleted: 0, freedBytes: 0, prunedMirrors: 0 };
  const trashRoot = join(options.snapshotDir, '.gc-trash', new Date().toISOString().replace(/[:.]/g, '-'));
  await mkdir(trashRoot, { recursive: true });
  let deleted = 0;
  let freedBytes = 0;
  let hasRepoLayer = false;
  for (const entry of plan) {
    const abs = join(options.snapshotDir, entry.relativePath);
    const trashTarget = join(trashRoot, entry.relativePath.replaceAll('/', '__'));
    try {
      await rename(abs, trashTarget);
      deleted += 1;
      freedBytes += entry.sizeBytes;
      if (entry.layer === 'repo') hasRepoLayer = true;
    } catch (error) {
      log(`跳过删除 ${entry.relativePath}：${errorMessage(error)}`);
    }
  }
  await rm(trashRoot, { recursive: true, force: true });
  // 批次目录已清，顺手回收空的 .gc-trash 父目录（并发批次在途时非空，rmdir 失败忽略）。
  await rmdir(join(options.snapshotDir, '.gc-trash')).catch(() => {});
  let prunedMirrors = 0;
  if (hasRepoLayer && options.mirrorDir.trim() && options.runGit) {
    const mirrors = await readdir(options.mirrorDir).catch(() => [] as string[]);
    for (const name of mirrors) {
      if (!name.endsWith('.git')) continue;
      try {
        await options.runGit(['-C', join(options.mirrorDir, name), 'worktree', 'prune']);
        prunedMirrors += 1;
      } catch (error) {
        log(`git worktree prune 失败（${name}）：${errorMessage(error)}`);
      }
    }
  }
  return { deleted, freedBytes, prunedMirrors };
}

const defaultRunGit = async (args: string[]): Promise<void> => {
  await promisify(execFile)('git', args);
};

let gcRunning = false;

/** 编排：扫磁盘 + 反推使用索引 → 计划 → 执行。模块级互斥防重入（启动与定时共用）。 */
export async function runSnapshotGc(options: {
  snapshotDir: string;
  mirrorDir: string;
  loadConversations: () => Promise<unknown[]>;
  quotasMb: { multi: number; repo: number; derived: number };
  protectMs: number;
  log?: (line: string) => void;
  runGit?: (args: string[]) => Promise<void>;
}): Promise<{ scanned: number; deleted: number; freedBytes: number }> {
  const log = options.log ?? (() => {});
  if (gcRunning) {
    log('上一轮清理仍在进行，跳过本轮');
    return { scanned: 0, deleted: 0, freedBytes: 0 };
  }
  gcRunning = true;
  try {
    const [entries, conversations] = await Promise.all([
      scanSnapshotEntries(options.snapshotDir),
      options.loadConversations(),
    ]);
    const usage = collectUsageIndex(conversations, options.snapshotDir);
    const plan = planGc({
      entries,
      usage,
      quotas: {
        multi: options.quotasMb.multi * MB,
        repo: options.quotasMb.repo * MB,
        derived: options.quotasMb.derived * MB,
      },
      now: Date.now(),
      protectMs: options.protectMs,
    });
    const result = await executeGc(plan, {
      snapshotDir: options.snapshotDir,
      mirrorDir: options.mirrorDir,
      runGit: options.runGit ?? defaultRunGit,
      log,
    });
    log(`扫描 ${entries.length} 份快照，删除 ${result.deleted} 份，释放 ${(result.freedBytes / MB).toFixed(1)}MB，worktree prune ${result.prunedMirrors} 个 mirror`);
    return { scanned: entries.length, deleted: result.deleted, freedBytes: result.freedBytes };
  } finally {
    gcRunning = false;
  }
}
