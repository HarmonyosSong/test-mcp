#!/usr/bin/env node
/**
 * Docker/本地通用的 mirror 初始化入口（编译产物 node 直跑，生产镜像无 tsx/src 依赖）。
 *
 * 用法：
 *   npm --prefix runtime run mirror-init                          # 编译后等价 node dist/src/mirror-init.js
 *   node dist/src/mirror-init.js --mirror-dir=<path> [--snapshot-dir=<path>] [--worktree-warm] [--concurrency=N]
 *
 * 并发：默认 floor(CPU核数 * 0.8)（至少 1），可用 --concurrency=N 或环境变量 MIRROR_INIT_CONCURRENCY 覆盖。
 * 幂等：mirror 已存在时 ensureMirror 只走 fetch --all --prune；第二遍运行无 clone。
 * 仓库集合来源（静态可枚举）：android-components repo_map、h5-apps、version-registry builds repos。
 * app-packages 是包名不是仓库、iOS namespace+pod 运行时才可知，两者不产生仓 id。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { cpus } from 'node:os';
import { resolve } from 'node:path';

import { loadAndroidComponentRules } from './capabilities/android-components.js';
import { loadH5AppRules } from './capabilities/h5-source.js';
import { ensureMirror, gitlabCloneUrl, materializeMirrorSnapshot, mirrorPathFor } from './capabilities/mirror.js';
import { PersistentPackageGitCache } from './capabilities/package-git-cache.js';
import { fetchPackageGitInfo, loadAppPackageRules, type PackageGitResult } from './capabilities/package-git-info.js';
import { registryRecordId } from './capabilities/repository.js';
import { VersionRegistry } from './capabilities/version-registry.js';
import { loadRuntimeConfig } from './config.js';

// 与 Makefile 同款 .env 兜底：已有环境变量优先，缺失键从 .env 补。
function loadDotenv(path: string): void {
  try {
    const text = readFileSync(path, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
      if (!match || match[1] in process.env) continue;
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      process.env[match[1]] = value;
    }
  } catch {
    // .env 不存在：依赖外部注入的环境变量。
  }
}

/** 默认占用约 80% CPU 核数，给机器留余量做别的事。 */
export function defaultConcurrency(cpuCount = cpus().length): number {
  return Math.max(1, Math.floor(cpuCount * 0.8));
}

function resolveConcurrency(raw: string | boolean | undefined): number {
  if (typeof raw === 'string' && raw.trim()) {
    const n = Number.parseInt(raw, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  const fromEnv = process.env.MIRROR_INIT_CONCURRENCY?.trim();
  if (fromEnv) {
    const n = Number.parseInt(fromEnv, 10);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return defaultConcurrency();
}

/** 固定并发池：同时跑最多 `limit` 个任务。 */
export async function mapPool<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  const concurrency = Math.max(1, Math.min(limit, items.length || 1));
  let next = 0;
  const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
}

// ===== 派生全量仓列表 =====

/**
 * 接口枚举段：iOS/安卓接口组件仓只能从打包记录数据动态枚举（gitRepoUrl 归一化），
 * 静态 contracts 枚举不到——hit 的组件 repo 并入初始化集合，empty/error 跳过不阻塞初始化。
 * 打包记录不可变：同 (package, version) 去重只调一次；cache 复用 code-index 持久缓存（卷上续用）。
 */
export async function collectPackageGitRepos(options: {
  builds: Array<{ packageName: string; version: string }>;
  secret: string;
  baseUrl: string;
  gitlabOrigin: string;
  fetchFn?: typeof fetch;
  cache: Map<string, PackageGitResult>;
}): Promise<Set<string>> {
  const repos = new Set<string>();
  const seen = new Set<string>();
  for (const build of options.builds) {
    const key = `${build.packageName}@${build.version}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const result = await fetchPackageGitInfo({
      packageName: build.packageName, version: build.version, isRelease: 1,
      secret: options.secret, baseUrl: options.baseUrl, gitlabOrigin: options.gitlabOrigin,
      fetchFn: options.fetchFn, cache: options.cache,
    });
    if (result.kind !== 'hit') continue;
    for (const component of result.data.exactComponents) repos.add(component.repositoryId);
  }
  return repos;
}

export async function main(argv: string[]): Promise<number> {
  const args = new Map<string, string | boolean>();
  for (const arg of argv) {
    if (arg === '--worktree-warm') { args.set('worktree-warm', true); continue; }
    const pair = /^--([\w-]+)=(.*)$/.exec(arg);
    if (pair) args.set(pair[1]!, pair[2]!);
  }
  if (args.has('help')) {
    process.stdout.write('用法见脚本头注释。\n');
    return 0;
  }

  const config = loadRuntimeConfig();
  loadDotenv(resolve(config.projectRoot, '.env'));
  // .env 兜底后再读一次：token/mirrorDir 可能来自 .env。
  const configWithEnv = loadRuntimeConfig();
  const mirrorDir = resolve(configWithEnv.projectRoot, String(args.get('mirror-dir') ?? (configWithEnv.mirrorDir || '.data/mirrors')));
  const snapshotDir = resolve(configWithEnv.projectRoot, String(args.get('snapshot-dir') ?? configWithEnv.snapshotDir));
  const contractsDir = resolve(configWithEnv.projectRoot, 'runtime/contracts');

  // ===== 派生全量仓列表 =====
  const repoIds = new Set<string>();
  const androidRules = await loadAndroidComponentRules(resolve(contractsDir, 'android-components.yaml'));
  for (const repositoryId of Object.values(androidRules.repo_map)) repoIds.add(repositoryId);
  for (const rule of await loadH5AppRules(contractsDir)) repoIds.add(rule.repository_id);
  const registry = new VersionRegistry(resolve(configWithEnv.projectRoot, configWithEnv.versionRegistryRoot));
  await registry.load();
  const registryRepos: Array<{ repo: { repository_id: string; expected_commit: string; ref: string } }> = [];
  for (const entry of registry.entries()) {
    for (const build of entry.builds) {
      for (const repo of build.repos) {
        repoIds.add(repo.repository_id);
        registryRepos.push({ repo });
      }
    }
  }
  // 接口枚举段：secret 存在时对 registry 已登记版本查打包记录，接口组件仓并入集合。
  // universal entry 同时映射 phone/pad 包名（鸿蒙 monorepo 同数据，去重后重复键只调一次）。
  if (configWithEnv.packageGitSecret.trim()) {
    const appRules = await loadAppPackageRules(contractsDir);
    const builds: Array<{ packageName: string; version: string }> = [];
    for (const entry of registry.entries()) {
      for (const rule of appRules) {
        if (rule.platform !== entry.platform || rule.productLine !== entry.product_line) continue;
        if (entry.form_factor !== 'universal' && rule.formFactor !== entry.form_factor) continue;
        builds.push({ packageName: rule.packageName, version: entry.version });
      }
    }
    const interfaceRepos = await collectPackageGitRepos({
      builds,
      secret: configWithEnv.packageGitSecret.trim(),
      baseUrl: configWithEnv.packageGitBaseUrl,
      gitlabOrigin: configWithEnv.gitlabBaseUrl,
      cache: new PersistentPackageGitCache(resolve(configWithEnv.projectRoot, '.data/package-git-info')),
    });
    for (const repositoryId of interfaceRepos) repoIds.add(repositoryId);
    process.stdout.write(`mirror-init: 接口枚举补充 ${interfaceRepos.size} 仓（${new Set(builds.map((b) => `${b.packageName}@${b.version}`)).size} 条打包记录查询）\n`);
  }
  const concurrency = resolveConcurrency(args.get('concurrency'));
  process.stdout.write(`mirror-init: ${repoIds.size} 仓待初始化（mirrorDir=${mirrorDir}，concurrency=${concurrency}）\n`);

  // ===== 并发 ensureMirror（幂等；不同仓互不影响） =====
  let cloned = 0;
  let fetched = 0;
  let failed = 0;
  const sortedRepos = [...repoIds].sort();
  await mapPool(sortedRepos, concurrency, async (repositoryId) => {
    let action = 'clone';
    try {
      action = statSync(mirrorPathFor(mirrorDir, repositoryId)).isDirectory() ? 'fetch' : 'clone';
    } catch {
      action = 'clone';
    }
    try {
      await ensureMirror({
        mirrorDir,
        repositoryId,
        cloneUrl: gitlabCloneUrl(configWithEnv.gitlabBaseUrl, repositoryId, configWithEnv.gitlabToken),
      });
      process.stdout.write(`[${action}] ${repositoryId}\n`);
      if (action === 'clone') cloned += 1;
      else fetched += 1;
    } catch (error) {
      failed += 1;
      process.stderr.write(`[fail] ${repositoryId}：${error instanceof Error ? error.message : '未知错误'}\n`);
    }
  });

  // ===== 可选 worktree 预热：registry 已登记版本的 repo@commit 物化 =====
  let warmed = 0;
  if (args.get('worktree-warm')) {
    await mapPool(registryRepos, concurrency, async ({ repo }) => {
      try {
        await materializeMirrorSnapshot({
          mirrorDir,
          snapshotDir,
          repositoryId: repo.repository_id,
          recordId: registryRecordId(repo.repository_id),
          cloneUrl: gitlabCloneUrl(configWithEnv.gitlabBaseUrl, repo.repository_id, configWithEnv.gitlabToken),
          commit: repo.expected_commit,
          requestedRef: repo.ref,
        });
        warmed += 1;
      } catch (error) {
        process.stderr.write(`[warm-fail] ${repo.repository_id}@${repo.expected_commit.slice(0, 8)}：${error instanceof Error ? error.message : '未知错误'}\n`);
      }
    });
  }

  let disk = '未知';
  try {
    disk = execFileSync('du', ['-sh', mirrorDir]).toString().split('\t')[0]!.trim();
  } catch {
    // du 不可用时跳过占用统计。
  }
  process.stdout.write(`mirror-init 汇总：成功 ${cloned + fetched}（clone ${cloned} / fetch ${fetched}），失败 ${failed}，预热快照 ${warmed}，磁盘占用 ${disk}\n`);
  return failed > 0 ? 1 : 0;
}

// CommonJS runner（npm script / CMD 直跑）
const isDirectRun = process.argv[1] && resolve(process.argv[1]).endsWith('mirror-init.js');
if (isDirectRun) {
  void main(process.argv.slice(2)).then((code) => { process.exit(code); });
}
