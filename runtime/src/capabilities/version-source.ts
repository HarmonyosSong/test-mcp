import type { GitLabArchiveClient } from './gitlab-archive.js';
import type { DistIndex } from './dist-index.js';
import { gitlabRepository } from './ios-components.js';
import {
  fetchLatestPackageGitInfo,
  fetchPackageGitInfo,
  resolvePackageName,
  type AppPackageRule,
  type PackageGitData,
  type PackageGitResult,
} from './package-git-info.js';
import {
  normalizeClientVersion,
  resolveConcreteVersionString,
  selectVersionRegistryEntry,
  VersionRegistryError,
  type FormFactor,
  type ProductLine,
  type VersionRegistry,
  type VersionRegistryBuild,
  type VersionRegistryEntry,
  type VersionRegistryRepository,
  type VersionSelection,
  type VersionSelectionInput,
} from './version-registry.js';

/** packageGitInfo 接口探针的装配参数（无 rules 或 secret 时整条探针关闭）。 */
export type PackageGitProbeOptions = {
  rules: AppPackageRule[];
  secret: string;
  baseUrl: string;
  gitlabOrigin: string;
  cache: Map<string, PackageGitResult>;
  fetchFn?: typeof fetch;
};

/**
 * 接口优先的绑定入口：命中打包记录接口时以接口为准合成 selection（含 registry 已登记版本）；
 * empty/error 回退现状 registry/tag 链并标注来源。接口 hit 永远为准（Review Focus #4）。
 * approximate 只反映「绑定身份是否近似」（legacy 自身 limitation），探针降级注记不参与——
 * 接口故障/未录入期登记表已登记的 build 是精确数据，不能因探针注记丢失。
 */
export async function resolveVersionSource(
  registry: VersionRegistry,
  client: GitLabArchiveClient | null,
  input: VersionSelectionInput,
  signal?: AbortSignal,
  distIndex?: DistIndex | null,
  packageGit?: PackageGitProbeOptions,
): Promise<{ selection: VersionSelection; limitations: string[]; approximate: boolean }> {
  const withAssumptionNotes = (legacy: { selection: VersionSelection; limitations: string[] }, extra?: string) => {
    const notes: string[] = [];
    if (!input.version) {
      const formDesc = input.formFactor === 'pad' ? '平板(HD)' : (!input.formFactor ? '默认手机端(phone)' : '指定形态');
      notes.push(`未指定版本号，已按${formDesc}最新已登记版本 ${legacy.selection.entry.version}（build ${legacy.selection.build.build ?? 'unknown'}）绑定；该小版本非现场精确确认，若现场版本不同请补充完整版本号重绑。`);
    } else if (/^v?\d+\.\d+$/i.test(input.version.trim())) {
      notes.push(`用户仅给出两段版本 ${input.version.trim()}，已按该系列最新已登记版本 ${legacy.selection.entry.version} 绑定（小版本非现场精确确认，如需指定小版本请补充完整版本号）。`);
    }
    const limitations = [...notes, ...legacy.limitations, ...(extra ? [extra] : [])];
    return { selection: legacy.selection, limitations, approximate: legacy.limitations.length > 0 || notes.length > 0 };
  };

  if (!packageGit || !packageGit.rules.length || !packageGit.secret.trim()) {
    const legacy = await resolveLegacyVersionSource(registry, client, input, signal, distIndex);
    return withAssumptionNotes(legacy);
  }
  // 未提供版本号：优先取打包记录接口返回的当前最新 Release 包（接口空 version 查询），接口失败再回退登记表最新版本。
  if (!input.version) {
    const latestPkg = resolvePackageName(packageGit.rules, input);
    if (latestPkg) {
      const latestProbe = await fetchLatestPackageGitInfo({
        packageName: latestPkg.packageName,
        version: '',
        isRelease: 1,
        secret: packageGit.secret,
        baseUrl: packageGit.baseUrl,
        gitlabOrigin: packageGit.gitlabOrigin,
        fetchFn: packageGit.fetchFn,
        cache: packageGit.cache,
        signal,
      });
      if (latestProbe.kind === 'hit' && latestProbe.data.appVersion) {
        const version = normalizeClientVersion(latestProbe.data.appVersion);
        const productLine = (input.productLine ?? packageGit.rules.find(
          (rule) => rule.platform === input.platform && rule.packageName === latestPkg.packageName,
        )?.productLine) as ProductLine;
        const synthesized = synthesizePackageGitSelection(latestProbe.data, input, version, productLine, packageGit.gitlabOrigin);
        const limitations = [
          ...(latestPkg.note ? [`${latestPkg.note}。`] : []),
          `用户未指定版本号，已按打包记录接口返回的当前最新 Release 包 ${latestProbe.data.appVersion}（build ${latestProbe.data.shell.buildNum || 'unknown'}）绑定；该“最新”为分发平台最新打包而非现场精确版本确认，若现场版本不同请补充完整版本号重绑。`,
          ...synthesized.limitations,
        ];
        return { selection: synthesized.selection, limitations, approximate: false };
      }
      const legacy = await resolveLegacyVersionSource(registry, client, input, signal, distIndex);
      const why = latestProbe.kind === 'empty' ? '接口返回空数据' : latestProbe.kind === 'error' ? latestProbe.message : '接口返回缺少版本号';
      return withAssumptionNotes(legacy, `打包记录接口查询当前最新包失败（${why}），回退按登记表最新已登记版本 ${legacy.selection.entry.version} 绑定。`);
    }
  }
  const resolved = resolvePackageName(packageGit.rules, input);
  if (!resolved) {
    const legacy = await resolveLegacyVersionSource(registry, client, input, signal, distIndex);
    return withAssumptionNotes(legacy);
  }
  // 未给版本或只给两段版本时，先从登记表解析出具体小版本再去探测打包接口，保证接口按真实包版本查 commit。
  let probeVersion: string | null = input.version
    ? resolveConcreteVersionString(registry.entries(), input)
    : null;
  if (!probeVersion) {
    try {
      probeVersion = registry.select(input).entry.version;
    } catch {
      probeVersion = null;
    }
  }
  if (!probeVersion) {
    const legacy = await resolveLegacyVersionSource(registry, client, input, signal, distIndex);
    return withAssumptionNotes(legacy);
  }
  const version = normalizeClientVersion(probeVersion);
  const probe = await fetchPackageGitInfo({
    packageName: resolved.packageName,
    version,
    isRelease: 1,
    secret: packageGit.secret,
    baseUrl: packageGit.baseUrl,
    gitlabOrigin: packageGit.gitlabOrigin,
    fetchFn: packageGit.fetchFn,
    cache: packageGit.cache,
    signal,
  });
  const versionNote = !input.version
    ? `用户未指定版本号，已按该产品线默认最新已登记版本 ${version} 查询打包记录并绑定（版本号非现场精确确认，若现场版本不同请补充重绑）。`
    : /^v?\d+\.\d+$/i.test(input.version.trim())
      ? `用户仅给出两段版本 ${input.version.trim()}，已按该系列最新已登记版本 ${version} 查询打包记录并绑定（小版本非现场精确确认）。`
      : undefined;
  if (probe.kind === 'hit') {
    const limitations: string[] = [];
    if (resolved.note) limitations.push(`${resolved.note}。`);
    if (versionNote) limitations.push(versionNote);
    if (input.build?.trim() && probe.data.shell.buildNum && input.build.trim() !== probe.data.shell.buildNum) {
      limitations.push(`打包记录 build=${probe.data.shell.buildNum}，现场 build=${input.build.trim()}，按打包记录绑定源码；build 差异可能来自同版本多次打包。`);
    }
    const productLine = (input.productLine ?? packageGit.rules.find(
      (rule) => rule.platform === input.platform && rule.packageName === resolved.packageName,
    )?.productLine) as ProductLine;
    const synthesized = synthesizePackageGitSelection(probe.data, input, version, productLine, packageGit.gitlabOrigin);
    return { selection: synthesized.selection, limitations: [...limitations, ...synthesized.limitations], approximate: false };
  }
  const reason = probe.kind === 'empty'
    ? `打包记录接口未录入 ${resolved.packageName}@${version} 的 Git 信息`
    : `打包记录接口不可用（${probe.message}）`;
  const legacy = await resolveLegacyVersionSource(registry, client, input, signal, distIndex);
  // 文案区分：登记表精确命中不是近似，近似只出现在 legacy 自身已降级时。
  const tail = legacy.limitations.length === 0
    ? `${reason}，按登记表绑定。`
    : `${reason}，按 registry/tag 近似绑定。`;
  return withAssumptionNotes(legacy, tail);
}

/**
 * 接口数据合成 selection：壳以接口 commit 为准；组件保留接口携带的全部精确 commit。
 * 安卓组件按模块逐个挂载（mount_path=components/<artifact>、source_subdir=<artifact>），
 * 防止 mono-repo 不同模块 commit 不同时整仓复制互串版本；iOS 等非 mono-repo 组件仍按 repo+commit 分组挂载。
 * 直接构造绕过 select 的 build 选择语义（合成条目只有单构建，现场 build 与打包记录不一致时以 limitation 标注而非拒绝）。
 */
function synthesizePackageGitSelection(
  data: PackageGitData,
  input: VersionSelectionInput,
  version: string,
  productLine: ProductLine,
  gitlabOrigin: string,
): { selection: VersionSelection; limitations: string[] } {
  const limitations: string[] = [];
  const shellRepositoryId = gitlabRepository(data.shell.gitUrl, gitlabOrigin);
  const shell: VersionRegistryRepository = {
    repository_id: shellRepositoryId,
    role: 'shell',
    mount_path: '',
    ref: data.shell.branch || data.shell.commit,
    expected_commit: data.shell.commit,
  };
  const repositories: VersionRegistryRepository[] = [shell];
  const usedMountPaths = new Set<string>(['']);
  if (input.platform === 'android') {
    for (const component of data.exactComponents) {
      const sep = component.moduleName.lastIndexOf(':');
      const candidate = (sep >= 0 ? component.moduleName.slice(sep + 1) : component.moduleName).trim();
      const validSubdir = /^(?!\.\.?$)[A-Za-z0-9_.-]+$/.test(candidate);
      const subdir = validSubdir ? candidate : component.repositoryId.split('/').pop()!;
      const baseMount = `components/${subdir}`;
      let mountPath = baseMount;
      if (usedMountPaths.has(mountPath)) mountPath = `${baseMount}__${component.commit.slice(0, 8)}`;
      let index = 2;
      while (usedMountPaths.has(mountPath)) mountPath = `${baseMount}__${component.commit.slice(0, 8)}_${index++}`;
      usedMountPaths.add(mountPath);
      repositories.push({
        repository_id: component.repositoryId,
        role: 'component',
        mount_path: mountPath,
        ...(validSubdir ? { source_subdir: subdir } : {}),
        ref: component.branch || component.commit,
        expected_commit: component.commit,
      });
    }
  } else {
    // 非安卓（iOS 等）保持按 repo@commit 分组挂载：同组共享一份快照。
    const groups = new Map<string, { repositoryId: string; commit: string; ref: string }>();
    for (const component of data.exactComponents) {
      const key = `${component.repositoryId}@${component.commit}`;
      if (!groups.has(key)) {
        groups.set(key, {
          repositoryId: component.repositoryId,
          commit: component.commit,
          ref: component.branch || component.commit,
        });
      }
    }
    const commitsPerRepo = new Map<string, number>();
    for (const group of groups.values()) {
      commitsPerRepo.set(group.repositoryId, (commitsPerRepo.get(group.repositoryId) ?? 0) + 1);
    }
    for (const group of groups.values()) {
      const repoName = group.repositoryId.split('/').pop()!;
      let mountPath = commitsPerRepo.get(group.repositoryId) === 1
        ? `components/${repoName}`
        : `components/${repoName}__${group.commit.slice(0, 8)}`;
      if (usedMountPaths.has(mountPath)) mountPath = `${mountPath}__${group.commit.slice(0, 8)}`;
      usedMountPaths.add(mountPath);
      repositories.push({
        repository_id: group.repositoryId,
        role: 'component',
        mount_path: mountPath,
        ref: group.ref,
        expected_commit: group.commit,
      });
    }
  }
  const build: VersionRegistryBuild = {
    build: data.shell.buildNum || undefined,
    tag: data.shell.branch || '(package-git-info)',
    source: 'package-git-info',
    verified: true,
    repos: repositories,
  };
  const entry: VersionRegistryEntry = {
    platform: input.platform,
    product_line: productLine,
    form_factor: (input.formFactor as FormFactor | undefined) ?? 'universal',
    version,
    builds: [build],
  };
  return { selection: { entry, build, repositories }, limitations };
}

/** 现状链：registry 精确命中优先，未登记时按平台走 tag 发现/近似绑定。 */
async function resolveLegacyVersionSource(
  registry: VersionRegistry,
  client: GitLabArchiveClient | null,
  input: VersionSelectionInput,
  signal?: AbortSignal,
  distIndex?: DistIndex | null,
): Promise<{ selection: VersionSelection; limitations: string[] }> {
  try {
    return { selection: registry.select(input), limitations: [] };
  } catch (error) {
    if (!(error instanceof VersionRegistryError) || !input.version
      || !['version_not_registered', 'build_not_registered'].includes(error.code)) throw error;
  }

  if (input.platform === 'android') return resolveAndroidSource(registry, client, input, signal, distIndex);

  // Resolve the product/form before making any remote request. Never let the
  // model choose a repository or carry component commits across releases.
  const template = registry.select({
    platform: input.platform,
    productLine: input.productLine,
    formFactor: input.formFactor,
  });
  const version = normalizeClientVersion(input.version!);
  // 分发索引旁证：区分「版本未发版」与「已出 Release 包但登记/发布 tag 缺失」。
  const distNote = distIndex
    ? `${distIndex.describe({
      platform: input.platform,
      productLine: input.productLine,
      formFactor: input.formFactor,
      version,
      build: input.build,
    }) ?? '分发平台亦无该版本 Release 包记录，版本可能尚未发版'}。`
    : '';
  const shell = template.repositories.find((repository) => repository.role === 'shell')!;
  if (input.platform === 'harmony') {
    if (!client) {
      throw new VersionRegistryError('version_not_registered',
        `鸿蒙 ${version} 未登记，且未配置 HARMONY_AGENT_GITLAB_TOKEN（或 ANALYSIS_GIT_TOKEN），无法查询对应发布 tag 并下载源码快照；${distNote}未改用其它版本`);
    }
    // Harmony release tags are the marketing version, without an independent
    // build identity. A supplied build must not silently match a version tag.
    if (input.build?.trim()) {
      throw new VersionRegistryError('build_not_registered',
        `鸿蒙 ${version} build ${input.build} 未登记；版本 tag 无法核实指定构建，未改用其它版本`);
    }
    const tag = await client.findTag(shell.repository_id, version, signal);
    if (!tag) {
      throw new VersionRegistryError('version_not_registered',
        `GitLab 仓库 ${shell.repository_id} 没有鸿蒙 ${version} 的精确发布 tag；${distNote}未改用其它版本`);
    }
    const entry = { ...template.entry, version, builds: [{
      tag: tag.name, source: 'tag-scan' as const, verified: true,
      // Components from the template release are not evidence for this tag.
      repos: [{ ...shell, ref: tag.name, expected_commit: tag.commit }],
    }] };
    return { selection: selectVersionRegistryEntry([entry], input), limitations: [] };
  }
  const tagFormat = /^(.*_v)\d+\.\d+\.\d+_\d+_\d{8}$/.exec(template.build.tag);
  let discovery = '当前仓库没有配置可识别的发布 tag 格式';
  if (input.platform === 'ios' && tagFormat && client) {
    const prefix = `${tagFormat[1]}${version}_`;
    const tags = await client.searchTags(shell.repository_id, version, signal);
    const builds: VersionRegistryBuild[] = tags.flatMap((tag) => {
      if (!tag.name.startsWith(prefix)) return [];
      const suffix = /^(\d+)_(\d{8})$/.exec(tag.name.slice(prefix.length));
      if (!suffix) return [];
      return [{
        build: suffix[1],
        tag: tag.name,
        source: 'tag-scan' as const,
        verified: true,
        repos: [{ ...shell, ref: tag.name, expected_commit: tag.commit }],
      }];
    });
    const matchingBuilds = input.build ? builds.filter((build) => build.build === input.build) : builds;
    if (matchingBuilds.length > 0) {
      const enriched = enrichIosBuildsFromDistIndex(matchingBuilds, distIndex, input, version, client, shell.repository_id);
      const entry = { ...template.entry, version, builds: enriched.builds };
      return { selection: selectVersionRegistryEntry([entry], input), limitations: enriched.limitations };
    }
    discovery = `已查询 GitLab 仓库 ${shell.repository_id}，没有匹配的发布 tag`;
  } else if (!client) {
    discovery = '未配置 GitLab API 凭据，无法动态查询发布 tag';
  }
  return {
    selection: template,
    limitations: [
      `现场版本 ${input.version}${input.build ? ` build ${input.build}` : ''} 未登记；${discovery}。${distNote}当前绑定 ${template.entry.version} build ${template.build.build ?? 'unknown'}（${template.build.tag}）作为源码对照，不能据此确认现场版本行为。`,
    ],
  };
}

async function resolveAndroidSource(
  registry: VersionRegistry,
  client: GitLabArchiveClient | null,
  input: VersionSelectionInput,
  signal?: AbortSignal,
  distIndex?: DistIndex | null,
): Promise<{ selection: VersionSelection; limitations: string[] }> {
  const version = normalizeClientVersion(input.version!);
  const distNote = distIndex
    ? `${distIndex.describe({
      platform: 'android',
      productLine: input.productLine,
      formFactor: input.formFactor,
      version,
      build: input.build,
    }) ?? '分发平台亦无该版本 Release 包记录，版本可能尚未发版'}。`
    : '';
  if (!client) {
    throw new VersionRegistryError('version_not_registered',
      `安卓 ${version} 未登记，且未配置 HARMONY_AGENT_GITLAB_TOKEN（或 ANALYSIS_GIT_TOKEN），无法查询发布 tag 并下载源码；${distNote}未改用其它版本`);
  }
  // The exact version may exist only in a phone or pad repository. Discover
  // within registered scopes before declaring a missing form ambiguous; never
  // infer a repository from a version's major number or from a model URL.
  const scopes = new Map<string, VersionRegistryEntry>();
  for (const entry of registry.entries()) {
    if (entry.platform !== 'android'
      || (input.productLine && entry.product_line !== input.productLine)
      || (input.formFactor && entry.form_factor !== input.formFactor && entry.form_factor !== 'universal')) continue;
    scopes.set(`${entry.product_line}/${entry.form_factor ?? 'universal'}`, entry);
  }
  const results = await Promise.allSettled([...scopes.values()].map(async (scope) => {
    const template = registry.select({ platform: 'android', productLine: scope.product_line, formFactor: scope.form_factor });
    const shell = template.repositories.find((repository) => repository.role === 'shell')!;
    const tags = await client.searchTags(shell.repository_id, version, signal);
    const builds: VersionRegistryBuild[] = tags.flatMap((tag) => {
      const match = /^V(\d+\.\d+\.\d+)-(\d+)-(TEST|CUSTOM|GOD)$/i.exec(tag.name);
      if (!match || match[1] !== version || (input.build?.trim() && match[2] !== input.build.trim())) return [];
      return [{
        build: match[2], tag: tag.name, source: 'tag-scan' as const, verified: true,
        repos: [{ ...shell, ref: tag.name, expected_commit: tag.commit }],
      }];
    });
    return { ...template.entry, version, builds };
  }));
  // A failed candidate repository is not evidence that its version is absent.
  const candidates: VersionRegistryEntry[] = [];
  for (const result of results) {
    if (result.status === 'rejected') throw result.reason;
    if (result.value.builds.length) candidates.push(result.value);
  }
  if (!candidates.length) {
    throw new VersionRegistryError(input.build ? 'build_not_registered' : 'version_not_registered',
      `已查询登记范围内的安卓仓库，没有 ${version}${input.build ? ` build ${input.build}` : ''} 的匹配发布 tag；${distNote}未改用其它版本`);
  }
  const selection = selectVersionRegistryEntry(candidates, input);
  const sameBuild = selection.entry.builds.filter((build) => build.build === selection.build.build);
  if (new Set(sameBuild.map((build) => build.repos.find((repo) => repo.role === 'shell')!.expected_commit)).size > 1) {
    throw new VersionRegistryError('version_ambiguous',
      `安卓 ${version} build ${selection.build.build} 的多个类型 tag 指向不同 commit，无法唯一绑定：${sameBuild.map((build) => build.tag).join('、')}`);
  }
  return {
    selection,
    limitations: input.build?.trim() ? [] : [
      `未提供现场构建号；已选择安卓 ${version} 同版本最新构建 ${selection.build.build}（${selection.build.tag}），尚未确认与现场安装包的构建一致。`,
    ],
  };
}

/**
 * 用分发索引 module_info 为 iOS tag-scan 命中的构建补全组件级精确 commit。
 * 组件证据来自出包流水线记录，与壳 tag 同为该构建的事实证据；补不上的构建原样保留，
 * 组件缺口仍由壳快照内的 Podfile.lock 解析兜底（component-resolution 不去重覆盖）。
 */
function enrichIosBuildsFromDistIndex(
  builds: VersionRegistryBuild[],
  distIndex: DistIndex | null | undefined,
  input: VersionSelectionInput,
  version: string,
  client: GitLabArchiveClient,
  shellRepositoryId: string,
): { builds: VersionRegistryBuild[]; limitations: string[] } {
  if (!distIndex) return { builds, limitations: [] };
  const matches = distIndex.lookup({
    platform: 'ios',
    productLine: input.productLine,
    formFactor: input.formFactor,
    version,
  }).filter((match) => match.builds.some((build) => build.components.length > 0));
  if (!matches.length) return { builds, limitations: [] };
  const appNames = new Set(matches.map((match) => match.appName));
  if (appNames.size > 1) {
    return {
      builds,
      limitations: [`分发索引中多个应用命中 iOS ${version}（${[...appNames].join('、')}），组件清单不可混合，未做索引补强；组件以 Podfile.lock 解析为准。`],
    };
  }
  const match = matches[0]!;
  const limitations: string[] = [];
  const enriched = builds.map((build) => {
    const record = match.builds.find((item) => item.build === build.build);
    if (!record || !record.components.length) return build;
    const shell = build.repos.find((repo) => repo.role === 'shell')!;
    const componentRepos: VersionRegistryRepository[] = [];
    const seen = new Set<string>([shellRepositoryId]);
    for (const component of record.components) {
      if (!component.repoUrl || !component.commit) continue;
      let repositoryId: string;
      try {
        repositoryId = gitlabRepository(component.repoUrl, client.origin);
      } catch {
        limitations.push(`组件 ${component.name} 的索引仓库地址不属于配置的 GitLab，未挂载。`);
        continue;
      }
      if (!/^[0-9a-f]{40,64}$/.test(component.commit)) {
        limitations.push(`组件 ${component.name} 的索引 commit（${component.commit}）不是完整 SHA，未挂载。`);
        continue;
      }
      if (seen.has(repositoryId)) continue;
      seen.add(repositoryId);
      componentRepos.push({
        repository_id: repositoryId,
        role: 'component',
        mount_path: `components/${component.name}`,
        ref: component.branch ?? component.version ?? component.commit,
        expected_commit: component.commit,
      });
    }
    return { ...build, repos: [shell, ...componentRepos] };
  });
  return { builds: enriched, limitations };
}
