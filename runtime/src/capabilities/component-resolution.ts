import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import type { GitLabArchiveClient } from './gitlab-archive.js';
import { loadAndroidComponentRules, parseSettingsGradleModules, resolveAndroidComponents } from './android-components.js';
import { loadIosComponentRules, normalizePodName, resolveIosComponents } from './ios-components.js';
import type { VersionRegistryRepository } from './version-registry.js';

/**
 * 接口 hit 的 selection 提取精确注入组件集合（三分合并跳过键）；非接口来源返回 undefined（现状链）。
 * 运行时（app.ts）与离线索引（prepare-sources.ts）共用同一提取逻辑，口径不得分叉。
 * 入参取结构子集：app.ts 的 boundSource 合成 selection（无 build.source）也兼容。
 */
export function packageExactRepoIdsOf(selection: {
  /** 结构兼容占位：boundSource 合成 selection 的 entry 形状不同，不参与判定。 */
  entry?: unknown;
  build: { source?: 'tag-scan' | 'manual' | 'package-git-info'; build?: string | null };
  repositories: Array<{ role: 'shell' | 'component' | 'config'; repository_id: string }>;
}): ReadonlySet<string> | undefined {
  if (selection.build.source !== 'package-git-info') return undefined;
  return new Set(selection.repositories
    .filter((repo) => repo.role !== 'shell')
    .map((repo) => repo.repository_id));
}

/**
 * 平台组件解析与物化：运行时绑定（app.ts）与离线索引生成（code-index/prepare-sources.ts）
 * 共用同一条链路，保证诊断现场与 code-index 看到的源码范围一致。
 */

/**
 * 在壳工程快照之上解析平台组件清单：登记表已声明的组件保留，
 * iOS 再按 Podfile(.lock)、安卓再按 settings.gradle + gradle.properties 补充推断组件。
 */
export async function resolvePlatformComponents(options: {
  platform: 'harmony' | 'android' | 'ios';
  shellWorkspacePath: string;
  selectionRepositories: VersionRegistryRepository[];
  client: GitLabArchiveClient | null;
  gitlabBaseUrl: string;
  contractsDir: string;
  signal?: AbortSignal;
  /** 出包记录的组件版本表（安卓补未钉组件用），见 DistIndex.androidModuleVersions。 */
  distVersions?: ReadonlyMap<string, string>;
  /** 打包记录接口已精确注入的仓库集合（接口 hit 时由调用方从 selection 提取）；未提供时保持现状链。 */
  packageExactRepoIds?: ReadonlySet<string>;
  /** 活跃例外组件名（iOS 侧按 Pod 名匹配；安卓例外随 android-components.yaml 内部加载）。 */
  activeExceptions?: string[];
}): Promise<{ componentRepositories: VersionRegistryRepository[]; limitations: string[] }> {
  const limitations: string[] = [];
  const componentRepositories = options.selectionRepositories.filter((item) => item.role !== 'shell');
  // 来源分列汇总（仅接口注入时）：接口精确 / 例外 tag 反查近似 / 未录入或疑似废弃丢弃。
  const exceptionKept: string[] = [];
  const dropped: string[] = [];
  if (options.platform === 'ios') {
    try {
      // 接口 repo id 与 Podfile 推断 id 命名差异（源码仓 Code 后缀/大小写/Framework 仓）——
      // 归一化 Pod 名集合供推断链 skipPods 与三分跳过共用同一匹配口径。
      const exactPodNames = options.packageExactRepoIds
        ? new Set([...options.packageExactRepoIds].map((id) => normalizePodName(id.split('/').pop()!)))
        : undefined;
      const components = await resolveIosComponents({
        workspacePath: options.shellWorkspacePath,
        client: options.client,
        gitlabBaseUrl: options.gitlabBaseUrl,
        rules: await loadIosComponentRules(resolve(options.contractsDir, 'ios-components.yaml')),
        signal: options.signal,
        skipPods: exactPodNames,
        exactRepoIds: options.packageExactRepoIds,
      });
      limitations.push(...components.limitations);
      // Explicit registry mappings take precedence over inferred dependencies.
      for (const component of components.repositories) {
        if (options.packageExactRepoIds) {
          const pod = (component.mount_path ?? '').split('/').pop()!;
          // 接口已注入同仓/同 Pod 组件：跳过推断结果，防双挂与误导「未挂载」文案。
          if (options.packageExactRepoIds.has(component.repository_id) || exactPodNames?.has(normalizePodName(pod))) continue;
          if ((options.activeExceptions ?? []).includes(pod)) {
            exceptionKept.push(pod);
          } else {
            dropped.push(pod);
            continue;
          }
        }
        if (!options.selectionRepositories.some((item) => item.repository_id === component.repository_id)) componentRepositories.push(component);
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      limitations.push(`iOS 组件解析失败，保留主工程：${error instanceof Error ? error.message : '未知错误'}。`);
    }
  }
  if (options.platform === 'android') {
    try {
      const rules = await loadAndroidComponentRules(resolve(options.contractsDir, 'android-components.yaml'));
      const interfaceSubdirs = options.packageExactRepoIds
        ? options.selectionRepositories
          .filter((item) => item.role !== 'shell' && item.source_subdir)
          .map((item) => item.source_subdir!.toLowerCase().replace(/[-_]/g, ''))
        : [];
      const components = await resolveAndroidComponents({
        workspacePath: options.shellWorkspacePath,
        client: options.client,
        rules,
        signal: options.signal,
        distVersions: options.distVersions,
        exactRepoIds: options.packageExactRepoIds,
        exactSubdirs: interfaceSubdirs.length ? new Set(interfaceSubdirs) : undefined,
      });
      limitations.push(...components.limitations);
      for (const component of components.repositories) {
        if (!componentRepositories.some((item) => item.repository_id === component.repository_id
          && item.expected_commit === component.expected_commit
          && item.mount_path === component.mount_path)) {
          componentRepositories.push(component);
        }
      }
      // 接口 module_name 的 artifact 段与 settings.gradle 目录名偶有差异（如 classclean -> classlearn）：
      // 以壳内 settings.gradle 真实目录名为准修正 source_subdir，确保复制的是真实子目录。
      try {
        const settingsText = await readFile(resolve(options.shellWorkspacePath, 'settings.gradle'), 'utf8');
        const dirByRepoAndNorm = new Map<string, Map<string, string>>();
        const norm = (name: string) => name.toLowerCase().replace(/[-_]/g, '');
        const localModules = parseSettingsGradleModules(settingsText);
        const normMapFor = (repoDir: string) => {
          const repoId = rules.repo_map[repoDir];
          if (!repoId) return undefined;
          const normMap = dirByRepoAndNorm.get(repoId) ?? new Map<string, string>();
          dirByRepoAndNorm.set(repoId, normMap);
          return normMap;
        };
        for (const { repoDir, module } of localModules) {
          normMapFor(repoDir)?.set(norm(module), module);
        }
        // project(':别名') 与目录名可能不同（如 ':classclean' 指向 classlearn）：同行解析别名 → 目录名。
        for (const line of settingsText.split(/\r?\n/)) {
          const aliasMatch = /project\(\s*['"]:([^'"]+)['"]\s*\)\.setProjectDir/.exec(line);
          if (!aliasMatch) continue;
          const hit = localModules.find(({ module }) =>
            line.includes(`/${module}'`) || line.includes(`/${module}"`) ||
            line.includes(`'${module}')`) || line.includes(`"${module}")`));
          if (!hit) continue;
          const normMap = normMapFor(hit.repoDir);
          const key = norm(aliasMatch[1]!);
          if (normMap && !normMap.has(key)) normMap.set(key, hit.module);
        }
        for (const item of componentRepositories) {
          if (item.role !== 'component' || !item.source_subdir) continue;
          const actual = dirByRepoAndNorm.get(item.repository_id)?.get(norm(item.source_subdir));
          if (!actual || actual === item.source_subdir) continue;
          item.source_subdir = actual;
          const candidateMount = `components/${actual}`;
          if (!componentRepositories.some((other) => other !== item && other.mount_path === candidateMount)) {
            item.mount_path = candidateMount;
          }
        }
      } catch {
        // settings.gradle 不可读时保留原 source_subdir；物化阶段缺目录会如实记入 missing_subdirs。
      }
    } catch (error) {
      options.signal?.throwIfAborted();
      limitations.push(`安卓组件解析失败，保留主工程：${error instanceof Error ? error.message : '未知错误'}。`);
    }
  }
  // 文案门控与分类执行条件一致（undefined 判定）：空集合 truthy 时分类照常执行，
  // 丢弃行必须输出——否则接口 hit 但零精确组件时推断组件被静默全丢弃（零挂载无日志）。
  if (options.packageExactRepoIds) {
    if (options.packageExactRepoIds.size) limitations.push(`以下组件的 commit 来自分发平台打包记录（接口精确注入）：${[...options.packageExactRepoIds].join('、')}。`);
    if (exceptionKept.length) limitations.push(`以下活跃例外组件经 tag 反查近似绑定：${exceptionKept.join('、')}。`);
    if (dropped.length) limitations.push(`该模块不在打包记录 git 清单内（平台未录入或已废弃），未挂载：${dropped.join('、')}。`);
  }
  return { componentRepositories, limitations };
}

/** 分批物化组件快照；单个组件失败不拖垮整批，缺口如实记录。 */
export async function materializeComponentSnapshots<T>(options: {
  componentRepositories: VersionRegistryRepository[];
  prepareRepository: (registryRepository: VersionRegistryRepository) => Promise<T>;
  signal?: AbortSignal;
}): Promise<{ snapshots: T[]; limitations: string[] }> {
  const snapshots: T[] = [];
  const limitations: string[] = [];
  for (let offset = 0; offset < options.componentRepositories.length; offset += 4) {
    options.signal?.throwIfAborted();
    const batch = options.componentRepositories.slice(offset, offset + 4);
    const results = await Promise.allSettled(batch.map(options.prepareRepository));
    options.signal?.throwIfAborted();
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') snapshots.push(result.value);
      else limitations.push(`组件 ${batch[index]!.repository_id}@${batch[index]!.ref} 下载失败，保留其它源码：${result.reason instanceof Error ? result.reason.message : '未知错误'}。`);
    });
  }
  return { snapshots, limitations };
}
