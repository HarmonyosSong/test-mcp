#!/usr/bin/env node
/**
 * Docker/本地通用的 mirror 初始化入口（编译产物 node 直跑，生产镜像无 tsx/src 依赖）。
 *
 * 用法：
 *   npm --prefix runtime run mirror-init                          # 编译后等价 node dist/src/mirror-init.js
 *   node dist/src/mirror-init.js --mirror-dir=<path> [--snapshot-dir=<path>] [--worktree-warm]
 *
 * 幂等：mirror 已存在时 ensureMirror 只走 fetch --all --prune；第二遍运行无 clone。
 * 仓库集合来源（静态可枚举）：android-components repo_map、h5-apps、version-registry builds repos。
 * app-packages 是包名不是仓库、iOS namespace+pod 运行时才可知，两者不产生仓 id。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { loadAndroidComponentRules } from './capabilities/android-components.js';
import { loadH5AppRules } from './capabilities/h5-source.js';
import { ensureMirror, gitlabCloneUrl, materializeMirrorSnapshot, mirrorPathFor } from './capabilities/mirror.js';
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
  process.stdout.write(`mirror-init: ${repoIds.size} 仓待初始化（mirrorDir=${mirrorDir}）\n`);

  // ===== 逐个 ensureMirror（幂等） =====
  let cloned = 0;
  let fetched = 0;
  let failed = 0;
  for (const repositoryId of [...repoIds].sort()) {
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
  }

  // ===== 可选 worktree 预热：registry 已登记版本的 repo@commit 物化 =====
  let warmed = 0;
  if (args.get('worktree-warm')) {
    for (const { repo } of registryRepos) {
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
    }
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
