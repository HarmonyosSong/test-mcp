#!/usr/bin/env tsx
/**
 * Docker 部署初始化：contracts 派生全量仓列表 → 逐个 ensureMirror（幂等增量）。
 *
 * 用法：
 *   npx tsx scripts/mirror-init.mjs [--mirror-dir <path>] [--snapshot-dir <path>] [--worktree-warm]
 *   --mirror-dir     mirror 根目录（缺省读 HARMONY_AGENT_MIRROR_DIR，再缺省 .data/mirrors）
 *   --snapshot-dir   worktree 快照预热落盘根（仅 --worktree-warm 用，缺省运行时 snapshotDir）
 *   --worktree-warm  额外物化 version-registry 已登记版本的 repo@commit 快照（预热）
 *
 * 幂等：mirror 已存在时 ensureMirror 只走 fetch --all --prune；第二遍运行无 clone。
 * 仓库集合来源（静态可枚举）：
 *   - runtime/contracts/android-components.yaml 的 repo_map
 *   - runtime/contracts/h5-apps.yaml 的 repository_id
 *   - version-registry/*.yaml 所有 builds 的 repos（壳与已登记组件）
 * app-packages.yaml 是包名不是仓库、iOS namespace+pod 组合运行时才可知，两者不产生仓 id。
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';

import { loadAndroidComponentRules } from '../runtime/src/capabilities/android-components.js';
import { loadH5AppRules } from '../runtime/src/capabilities/h5-source.js';
import { ensureMirror, gitlabCloneUrl, materializeMirrorSnapshot, mirrorPathFor } from '../runtime/src/capabilities/mirror.js';
import { registryRecordId } from '../runtime/src/capabilities/repository.js';
import { VersionRegistry } from '../runtime/src/capabilities/version-registry.js';
import { loadRuntimeConfig } from '../runtime/src/config.js';

const root = resolve(import.meta.dirname, '..');

// 与 Makefile 同款 .env 兜底：已有环境变量优先，缺失键从 .env 补。
function loadDotenv(path) {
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
loadDotenv(resolve(root, '.env'));

const args = new Map();
for (const arg of process.argv.slice(2)) {
  if (arg === '--worktree-warm') { args.set('worktree-warm', true); continue; }
  const pair = /^--([\w-]+)=(.*)$/.exec(arg);
  if (pair) args.set(pair[1], pair[2]);
}
if (args.has('help')) {
  process.stdout.write('用法见脚本头注释。\n');
  process.exit(0);
}

const config = loadRuntimeConfig();
const mirrorDir = resolve(root, args.get('mirror-dir') ?? (config.mirrorDir || '.data/mirrors'));
const snapshotDir = resolve(root, args.get('snapshot-dir') ?? config.snapshotDir);
const contractsDir = resolve(root, 'runtime/contracts');

// ===== 派生全量仓列表 =====
const repoIds = new Set();
const androidRules = await loadAndroidComponentRules(resolve(contractsDir, 'android-components.yaml'));
for (const repositoryId of Object.values(androidRules.repo_map)) repoIds.add(repositoryId);
for (const rule of await loadH5AppRules(contractsDir)) repoIds.add(rule.repository_id);
const registry = new VersionRegistry(resolve(root, config.versionRegistryRoot));
await registry.load();
const registryRepos = [];
for (const entry of registry.entries()) {
  for (const build of entry.builds) {
    for (const repo of build.repos) {
      repoIds.add(repo.repository_id);
      registryRepos.push({ entry, repo });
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
      cloneUrl: gitlabCloneUrl(config.gitlabBaseUrl, repositoryId, config.gitlabToken),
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
        cloneUrl: gitlabCloneUrl(config.gitlabBaseUrl, repo.repository_id, config.gitlabToken),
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
  disk = execFileSync('du', ['-sh', mirrorDir]).toString().split('\t')[0].trim();
} catch {
  // du 不可用时跳过占用统计。
}
process.stdout.write(`mirror-init 汇总：成功 ${cloned + fetched}（clone ${cloned} / fetch ${fetched}），失败 ${failed}，预热快照 ${warmed}，磁盘占用 ${disk}\n`);
process.exit(failed > 0 ? 1 : 0);
