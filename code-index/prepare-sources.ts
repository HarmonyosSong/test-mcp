import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { GitLabArchiveClient } from '../runtime/src/capabilities/gitlab-archive.js';
import { DistIndex } from '../runtime/src/capabilities/dist-index.js';
import { RepositoryCapability } from '../runtime/src/capabilities/repository.js';
import { VersionRegistry, normalizeClientVersion } from '../runtime/src/capabilities/version-registry.js';
import { resolveVersionSource, type PackageGitProbeOptions } from '../runtime/src/capabilities/version-source.js';
import { materializeComponentSnapshots, packageExactRepoIdsOf, resolvePlatformComponents } from '../runtime/src/capabilities/component-resolution.js';
import { materializeMultiRepositorySnapshot } from '../runtime/src/capabilities/multi-repository-snapshot.js';
import { loadH5AppRules, prepareH5Snapshot } from '../runtime/src/capabilities/h5-source.js';
import { loadRuntimeConfig } from '../runtime/src/config.js';
import { loadAppPackageRules, resolvePackageName } from '../runtime/src/capabilities/package-git-info.js';
import { PersistentPackageGitCache, readPackageGitCache } from '../runtime/src/capabilities/package-git-cache.js';
import { gitlabCloneUrl, materializeMirrorSnapshot } from '../runtime/src/capabilities/mirror.js';

type Profile = {
  platform: 'harmony' | 'android' | 'ios';
  product_line: 'xueersi' | 'xuejiayun';
  form_factor: 'phone' | 'pad' | 'universal';
  versions: string[];
};

const root = resolve(import.meta.dirname, '..');
const config = loadRuntimeConfig();
if (!config.gitlabToken) throw new Error('未配置 GitLab 凭据，读取 .env 中的 token 后再运行');
const configPath = resolve(root, 'code-index/sources.json');
const { profiles } = JSON.parse(await readFile(configPath, 'utf8')) as { profiles: Profile[] };
const outputDir = resolve(root, '.data/code-index');
const snapshotDir = resolve(outputDir, 'workspaces');
await mkdir(snapshotDir, { recursive: true });
const registry = new VersionRegistry(resolve(root, config.versionRegistryRoot));
await registry.load();
const distIndex = await DistIndex.load(resolve(root, config.distIndexFile));
const client = new GitLabArchiveClient({
  baseUrl: config.gitlabBaseUrl,
  token: config.gitlabToken,
  timeoutMs: config.gitlabTimeoutMs,
});
// packageGitInfo 接口探针：持久缓存跨进程复用打包记录；secret 缺失则整条探针关闭（现状链）。
const packageGitCacheDir = resolve(root, '.data/package-git-info');
const packageGit: PackageGitProbeOptions | undefined = config.packageGitSecret.trim()
  ? {
    rules: await loadAppPackageRules(resolve(root, 'runtime/contracts')),
    secret: config.packageGitSecret.trim(),
    baseUrl: config.packageGitBaseUrl,
    gitlabOrigin: config.gitlabBaseUrl,
    cache: new PersistentPackageGitCache(packageGitCacheDir),
  }
  : undefined;
const sources: Record<string, unknown>[] = [];
const failures: Record<string, unknown>[] = [];

for (const profile of profiles) {
  // 覆盖率统计：接口 hit 的版本计入分母（真实组件=带 git 信息+无信息，合成条目已在客户端剔除）。
  const coverage = { exact: 0, noInfo: 0 };
  for (const version of profile.versions) {
    const key = `${profile.platform}/${profile.product_line}/${profile.form_factor}/${version}`;
    try {
      const { selection, limitations } = await resolveVersionSource(registry, client, {
        platform: profile.platform,
        productLine: profile.product_line,
        formFactor: profile.form_factor,
        version,
      }, undefined, undefined, packageGit);
      if (selection.entry.version !== version) {
        failures.push({ key, status: 'exact_version_unavailable', limitations });
        continue;
      }
      if (selection.build.source === 'package-git-info' && packageGit) {
        const resolved = resolvePackageName(packageGit.rules, {
          platform: profile.platform,
          productLine: profile.product_line,
          formFactor: profile.form_factor,
        });
        const cached = resolved
          ? readPackageGitCache(packageGitCacheDir, resolved.packageName, normalizeClientVersion(version))
          : null;
        if (cached?.kind === 'hit') {
          coverage.exact += cached.data.exactComponents.length;
          coverage.noInfo += cached.data.noInfoComponents.length;
        }
      }
      const shell = selection.repositories.find((repository) => repository.role === 'shell');
      if (!shell) throw new Error('版本登记中没有 shell 仓库');
      // A repository can expose two tags at the same commit. Keep the requested
      // release ref in its own snapshot root so metadata cannot conflict.
      const versionSnapshotDir = resolve(snapshotDir, profile.platform, profile.product_line, profile.form_factor, version);
      const repositories = new RepositoryCapability({ snapshotDir: versionSnapshotDir });
      const prepareRepository = async (registryRepository: typeof shell) => {
        const record = await repositories.ensureRegistryRepository(registryRepository.repository_id, {
          baseUrl: config.gitlabBaseUrl,
          ref: registryRepository.ref,
        });
        let repositorySnapshot;
        try {
          repositorySnapshot = await repositories.getPreparedSnapshot(record.id, registryRepository.ref, registryRepository.expected_commit);
        } catch {
          // mirror 优先（口径同运行时 app.ts）：配置 mirrorDir 时先物化 worktree 快照，失败回退 archive。
          if (config.mirrorDir) {
            try {
              repositorySnapshot = await materializeMirrorSnapshot({
                mirrorDir: config.mirrorDir,
                snapshotDir: versionSnapshotDir,
                repositoryId: registryRepository.repository_id,
                recordId: record.id,
                cloneUrl: gitlabCloneUrl(config.gitlabBaseUrl, registryRepository.repository_id, config.gitlabToken),
                commit: registryRepository.expected_commit,
                requestedRef: registryRepository.ref,
              });
            } catch {
              repositorySnapshot = undefined;
            }
          }
          if (!repositorySnapshot) {
            const downloaded = await client.downloadArchive(registryRepository.repository_id, registryRepository.expected_commit);
            repositorySnapshot = await repositories.prepareArchiveSnapshot(record.id, registryRepository.ref, downloaded.commit.id, downloaded.archive);
          }
        }
        return { registryRepository, record, snapshot: repositorySnapshot };
      };
      const shellPrepared = await prepareRepository(shell);
      const snapshots = [shellPrepared];
      // 组件与运行时同一条解析链：iOS 走 Podfile(.lock)，安卓走 settings.gradle 钉版本，
      // 让索引覆盖组件仓库源码，不再只有壳工程。
      const { componentRepositories, limitations: resolveLimitations } = await resolvePlatformComponents({
        platform: profile.platform,
        shellWorkspacePath: shellPrepared.snapshot.workspace_path,
        selectionRepositories: selection.repositories,
        client,
        gitlabBaseUrl: config.gitlabBaseUrl,
        contractsDir: resolve(root, 'runtime/contracts'),
        // 与运行时同一三分合并口径：接口 hit 时精确注入集合跳过推断、防同仓双 commit。
        packageExactRepoIds: packageExactRepoIdsOf(selection),
        distVersions: profile.platform === 'android'
          ? distIndex?.androidModuleVersions({
            platform: profile.platform,
            productLine: profile.product_line,
            formFactor: profile.form_factor,
            version: selection.entry.version,
            build: selection.build.build,
          })
          : undefined,
      });
      limitations.push(...resolveLimitations);
      const materialized = await materializeComponentSnapshots({ componentRepositories, prepareRepository });
      limitations.push(...materialized.limitations);
      snapshots.push(...materialized.snapshots);
      let workspace = shellPrepared.snapshot.workspace_path;
      if (snapshots.length > 1) {
        workspace = (await materializeMultiRepositorySnapshot({
          snapshotRoot: resolve(outputDir, 'combined', profile.platform, profile.product_line, profile.form_factor, version),
          repositories: snapshots.map(({ registryRepository, snapshot: repositorySnapshot }) => ({
            snapshot: repositorySnapshot,
            role: registryRepository.role,
            mountPath: registryRepository.mount_path ?? '',
            sourceSubdir: registryRepository.source_subdir,
          })),
        })).workspace_path;
      }
      sources.push({
        platform: profile.platform,
        product_line: profile.product_line,
        form_factor: profile.form_factor,
        version,
        build: selection.build.build ?? null,
        repository_id: shell.repository_id,
        ref: shell.ref,
        resolved_commit: shell.expected_commit,
        workspace,
        components: componentRepositories.map((repository) => ({
          repository_id: repository.repository_id,
          ref: repository.ref,
          resolved_commit: repository.expected_commit,
          mount_path: repository.mount_path ?? '',
        })),
        limitations,
      });
      process.stdout.write(`prepared ${key} ${shell.expected_commit.slice(0, 12)} (+${snapshots.length - 1} components)\n`);
    } catch (error) {
      failures.push({ key, status: 'prepare_failed', message: error instanceof Error ? error.message : 'unknown error' });
      process.stderr.write(`failed ${key}\n`);
    }
  }
  const coverageTotal = coverage.exact + coverage.noInfo;
  if (coverageTotal > 0) {
    const percent = Math.round((coverage.exact / coverageTotal) * 100);
    process.stdout.write(`[coverage] ${profile.platform}/${profile.product_line}/${profile.form_factor}: 真实组件 ${coverageTotal}，带 git 信息 ${coverage.exact}（占比 ${percent}%）\n`);
  }
}

// ===== H5 前端仓（滚动发布、无 tag、无 App 版本对齐；合成版本常量 "master"） =====
// 版本维度：IndexEntry.version 必填，H5 条目固定 "master" 并在 version-scope.json 的
// default/hd 两组手工登记；「HEAD 即版本」的诚实口径由 entry 的 resolved_commit 承担。
// 单仓失败进 failures 不阻塞整体。
{
  const h5Rules = await loadH5AppRules(resolve(root, 'runtime/contracts'));
  for (const rule of h5Rules) {
    const key = `h5/${rule.key}`;
    try {
      const h5Repositories = new RepositoryCapability({ snapshotDir: resolve(snapshotDir, 'h5', rule.key) });
      const { commit, snapshot } = await prepareH5Snapshot({
        rule,
        client,
        repositories: h5Repositories,
        gitlabBaseUrl: config.gitlabBaseUrl,
      });
      sources.push({
        platform: 'h5',
        product_line: null,
        form_factor: null,
        version: 'master',
        build: null,
        repository_id: rule.repository_id,
        ref: rule.branch,
        resolved_commit: commit.id,
        workspace: snapshot.workspace_path,
        components: [],
        limitations: [`滚动发布仓：${rule.branch} 分支 HEAD 快照，无 App 版本对齐，属近似现场`],
      });
      process.stdout.write(`prepared ${key} ${commit.id.slice(0, 12)}\n`);
    } catch (error) {
      failures.push({ key, status: 'prepare_failed', message: error instanceof Error ? error.message : 'unknown error' });
      process.stderr.write(`failed ${key}\n`);
    }
  }
}

await writeFile(resolve(outputDir, 'sources.json'), `${JSON.stringify({ sources, failures }, null, 2)}\n`, 'utf8');
process.stdout.write(`source manifest: ${sources.length} prepared, ${failures.length} unavailable\n`);
