import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import type { GitLabArchiveClient } from './gitlab-archive.js';
import type { VersionRegistryRepository } from './version-registry.js';

const REPO_DIR = /^[A-Za-z0-9_.-]{1,100}$/;
const REPOSITORY_ID = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+$/;
// 钉版本为三到五段数字，可带 -SNAPSHOT 后缀（如 7.106.1.1-SNAPSHOT、7.106.0.5.2-SNAPSHOT）。
const PINNED_VERSION = /^\d+(?:\.\d+){2,4}(?:-SNAPSHOT)?$/;

const RulesSchema = z.object({
  repo_map: z.record(z.string().regex(REPO_DIR), z.string().regex(REPOSITORY_ID)),
  max_components: z.number().int().min(1).max(200).optional(),
  active_exceptions: z.array(z.string().min(1)).default([]),
  dist_name_aliases: z.record(z.string().min(1), z.array(z.string().min(1))).default({}),
});
export type AndroidComponentRules = Omit<z.infer<typeof RulesSchema>, 'active_exceptions' | 'dist_name_aliases'> & {
  activeExceptions: string[];
  distNameAliases?: Record<string, string[]>;
};

export async function loadAndroidComponentRules(path: string): Promise<AndroidComponentRules> {
  const { active_exceptions, dist_name_aliases, ...rest } = RulesSchema.parse(parseYaml(await readFile(path, 'utf8')));
  return { ...rest, activeExceptions: active_exceptions, distNameAliases: dist_name_aliases };
}

/** 从 settings.gradle 提取本地组件声明（只读文本，绝不执行 Groovy）。
 *  支持两种写法：
 *  - 字面量：setProjectDir(new File('../<仓库目录>/<模块>'))
 *  - 变量：setProjectDir(new File(<var>, '<模块>'))，其中 <var> 经 def 链最终落到 "../<仓库目录>" 默认值
 */
export function parseSettingsGradleModules(text: string): Array<{ repoDir: string; module: string }> {
  // 变量定义按声明顺序解析：def a = ...getProperty("KEY", "../repo") 或 def b = new File(a)...
  const variableRepoDir = new Map<string, string>();
  const defPattern = /^\s*def\s+(\w+)\s*=\s*(.+)$/gm;
  for (const match of text.matchAll(defPattern)) {
    const [, name, rhs] = match;
    const literal = /\.\.\/([A-Za-z0-9_.-]+)/.exec(rhs!);
    if (literal) { variableRepoDir.set(name!, literal[1]!); continue; }
    // 右值里引用到的任一已解析变量（如 new File(cloudlearningRootProp)）都传递仓库目录
    const inherited = [...rhs!.matchAll(/\b(\w+)\b/g)].map((ref) => variableRepoDir.get(ref[1]!)).find(Boolean);
    if (inherited) variableRepoDir.set(name!, inherited);
  }
  const found = new Map<string, { repoDir: string; module: string }>();
  const literalPattern = /setProjectDir\(\s*new File\(\s*['"]\.\.\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)['"]/g;
  for (const match of text.matchAll(literalPattern)) {
    found.set(`${match[1]}/${match[2]}`, { repoDir: match[1]!, module: match[2]! });
  }
  const variablePattern = /setProjectDir\(\s*new File\(\s*(\w+)\s*,\s*['"]([A-Za-z0-9_.-]+)['"]/g;
  for (const match of text.matchAll(variablePattern)) {
    const repoDir = variableRepoDir.get(match[1]!);
    if (repoDir) found.set(`${repoDir}/${match[2]}`, { repoDir, module: match[2]! });
  }
  return [...found.values()];
}

/** 从 gradle.properties 读取 <模块>_PACKAGE_VERSION 钉版本（四段或三段数字版本）。 */
export function parsePinnedModuleVersions(text: string): Map<string, string> {
  const pinned = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const match = /^([a-z][a-z0-9_]*)_PACKAGE_VERSION\s*=\s*(\S+)$/.exec(line);
    if (!match || !PINNED_VERSION.test(match[2]!)) continue;
    pinned.set(match[1]!, match[2]!);
  }
  return pinned;
}

type ResolvedModule = {
  module: string;
  repositoryId: string;
  ref: string;
  commit: string;
  snapshot: boolean;
};

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** 在 per-module tag 中定位钉版本对应的不可变 commit；正式 tag 优先于 SNAPSHOT，同形态取最大构建号。 */
async function resolveModuleTag(
  client: GitLabArchiveClient,
  repositoryId: string,
  module: string,
  version: string,
  signal?: AbortSignal,
): Promise<ResolvedModule | null> {
  const tags = await client.searchTags(repositoryId, `${module}-V${version}`, signal);
  const pattern = new RegExp(`^${escapeRegExp(module)}-V${escapeRegExp(version)}(-SNAPSHOT)?-(\\d+)$`);
  // 钉版本本身带 -SNAPSHOT 后缀时，tag 中段不再有 SNAPSHOT 标记，但本质仍是快照构建
  const pinnedSnapshot = /-SNAPSHOT$/i.test(version);
  const candidates = tags.flatMap((tag) => {
    const match = pattern.exec(tag.name);
    return match ? [{ ref: tag.name, commit: tag.commit, snapshot: Boolean(match[1]) || pinnedSnapshot, build: Number(match[2]) }] : [];
  });
  if (!candidates.length) return null;
  const releases = candidates.filter((candidate) => !candidate.snapshot);
  const pool = releases.length ? releases : candidates;
  const best = pool.reduce((current, candidate) => (candidate.build > current.build ? candidate : current));
  return { module, repositoryId, ref: best.ref, commit: best.commit, snapshot: best.snapshot };
}

/**
 * 安卓组件解析：壳工程快照的 settings.gradle 声明本地组件（../仓库目录/模块），
 * gradle.properties 钉住各组件版本；per-module tag 定位 commit。
 * 每个选中模块独立挂载到 components/<module> 并记录 source_subdir（模块目录名）：
 * mono-repo 中不同模块常钉在不同 commit，若按 repo@commit 整仓复制会把同仓其它模块的
 * 非目标 commit 副本混进工作区（串版本）。底层仓库快照仍按 commit 缓存复用，不重复下载。
 * distVersions（分发平台出包记录）补 gradle.properties 未钉的组件，并交叉验证已钉版本。
 */
export async function resolveAndroidComponents(options: {
  workspacePath: string;
  client: GitLabArchiveClient | null;
  rules: AndroidComponentRules;
  signal?: AbortSignal;
  /** 出包记录的组件版本（归一化模块名 → 版本，见 DistIndex.androidModuleVersions）。 */
  distVersions?: ReadonlyMap<string, string>;
  /** 打包记录接口已精确注入的仓库集合：命中即跳过（防同仓双 commit）；集合出现时非例外模块默认不挂载。 */
  exactRepoIds?: ReadonlySet<string>;
  /** 打包记录接口已精确注入的模块 source_subdir（归一化）：提供时按模块粒度跳过接口已注入项，不误伤同仓其它模块/例外模块。 */
  exactSubdirs?: ReadonlySet<string>;
}): Promise<{ repositories: VersionRegistryRepository[]; limitations: string[] }> {
  let settings: string;
  let properties: string;
  try {
    settings = await readFile(join(options.workspacePath, 'settings.gradle'), 'utf8');
  } catch {
    return { repositories: [], limitations: ['主工程缺少 settings.gradle，无法解析安卓组件。'] };
  }
  try {
    properties = await readFile(join(options.workspacePath, 'gradle.properties'), 'utf8');
  } catch {
    return { repositories: [], limitations: ['主工程缺少 gradle.properties，无法读取组件钉版本。'] };
  }
  const localModules = parseSettingsGradleModules(settings);
  if (!localModules.length) {
    return { repositories: [], limitations: ['主工程未声明本地组件目录，组件来源无法定位。'] };
  }
  const pinned = parsePinnedModuleVersions(properties);
  const limitations: string[] = [];
  const unmappedRepos = new Set<string>();
  const unpinned: string[] = [];
  const distFilled: string[] = [];
  const interfaceBound: string[] = [];
  const notInPackageList: string[] = [];
  const exceptionModules: string[] = [];
  const resolvable: Array<{ module: string; repositoryId: string; version: string }> = [];
  const normalizeModule = (name: string) => name.toLowerCase().replace(/[-_]/g, '');
  for (const { repoDir, module } of localModules) {
    const repositoryId = options.rules.repo_map[repoDir];
    if (!repositoryId) { unmappedRepos.add(repoDir); continue; }
    // 三分合并（仅接口注入集合存在时生效）：接口已绑模块（提供 exactSubdirs 时按模块粒度，否则按仓兜底）跳过，
    // 活跃例外放行，其余按未录入/疑似废弃丢弃。
    // 例外放行只标记资格——无钉版本时 tag 反查无从谈起，落入 unpinned/distFilled 如实记，
    // 不得同时报「经 tag 反查近似绑定」（conv-1b6f0aaaed 实测两条矛盾文案并存且实际未挂载）。
    let exception = false;
    if (options.exactSubdirs || options.exactRepoIds) {
      const alreadyBound = options.exactSubdirs
        ? options.exactSubdirs.has(normalizeModule(module))
        : Boolean(options.exactRepoIds?.has(repositoryId));
      if (alreadyBound) { interfaceBound.push(module); continue; }
      if (options.rules.activeExceptions.includes(module)) {
        exception = true;
      } else {
        notInPackageList.push(module);
        continue;
      }
    }
    // 目录名与出包坐标 artifact 名可能不同（如目录 ahome 对应坐标 home、subjectivequestion 对应 subjective）：
    // 先查模块本名，再按 dist_name_aliases 顺序兜底，本名永远优先。
    const candidates = [module, ...(options.rules.distNameAliases?.[module] ?? [])];
    const pinnedHit = candidates.map((name) => pinned.get(name)).find((v): v is string => Boolean(v));
    const version = pinnedHit;
    const distVersion = candidates.map((name) => options.distVersions?.get(normalizeModule(name))).find((v): v is string => Boolean(v));
    if (!version) {
      if (distVersion) {
        resolvable.push({ module, repositoryId, version: distVersion });
        distFilled.push(module);
      } else {
        unpinned.push(module);
      }
      continue;
    }
    if (distVersion && distVersion !== version) {
      limitations.push(`组件 ${module} 钉版本 ${version} 与出包记录 ${distVersion} 不一致；以钉版本为准，出包记录供对照。`);
    }
    if (exception) exceptionModules.push(module);
    resolvable.push({ module, repositoryId, version });
  }
  if (unmappedRepos.size) limitations.push(`以下组件目录未配置仓库映射，未挂载：${[...unmappedRepos].join('、')}。`);
  if (unpinned.length) limitations.push(`以下组件没有钉版本（gradle.properties），未挂载：${unpinned.join('、')}。`);
  if (distFilled.length) limitations.push(`以下组件的钉版本取自分发平台出包记录（gradle.properties 未钉）：${distFilled.join('、')}。`);
  if (interfaceBound.length) limitations.push(`以下组件已由分发平台打包记录绑定 commit，跳过 tag 反查：${interfaceBound.join('、')}。`);
  if (notInPackageList.length) limitations.push(`该模块不在打包记录 git 清单内（平台未录入或已废弃），未挂载：${notInPackageList.join('、')}。`);
  if (exceptionModules.length) limitations.push(`以下活跃例外组件经 tag 反查近似绑定：${exceptionModules.join('、')}。`);
  const maxComponents = options.rules.max_components ?? 40;
  if (resolvable.length > maxComponents) {
    limitations.push(`组件数量超过上限 ${maxComponents}，未处理：${resolvable.slice(maxComponents).map((item) => item.module).join('、')}。`);
  }
  const resolved: ResolvedModule[] = [];
  // 分批请求，避免大清单打满 GitLab。
  for (let offset = 0; offset < Math.min(resolvable.length, maxComponents); offset += 4) {
    options.signal?.throwIfAborted();
    const batch = resolvable.slice(offset, offset + 4);
    const results = await Promise.allSettled(batch.map(async ({ module, repositoryId, version }) => {
      if (!options.client) throw new Error('未配置 GitLab API 凭据');
      const tag = await resolveModuleTag(options.client, repositoryId, module, version, options.signal);
      if (!tag) throw new Error(`仓库没有 ${module}-V${version} 的发布 tag`);
      return tag;
    }));
    options.signal?.throwIfAborted();
    results.forEach((result, index) => {
      if (result.status === 'fulfilled') resolved.push(result.value);
      else limitations.push(`${batch[index]!.module} 未挂载：${result.reason instanceof Error ? result.reason.message : '解析失败'}。`);
    });
  }
  // 逐模块输出（各自保留解析到的精确 ref/commit 与 source_subdir）；同 ref 的 SNAPSHOT 提示合并汇总。
  const repositories: VersionRegistryRepository[] = [];
  const usedMountPaths = new Set<string>();
  const snapshotGroups = new Map<string, string[]>();
  for (const item of resolved) {
    const baseMount = `components/${item.module}`;
    let mount = baseMount;
    if (usedMountPaths.has(mount)) mount = `${baseMount}__${item.commit.slice(0, 8)}`;
    let collisionIndex = 2;
    while (usedMountPaths.has(mount)) mount = `${baseMount}__${item.commit.slice(0, 8)}_${collisionIndex++}`;
    usedMountPaths.add(mount);
    repositories.push({
      repository_id: item.repositoryId,
      role: 'component',
      mount_path: mount,
      ref: item.ref,
      expected_commit: item.commit,
      source_subdir: item.module,
    });
    if (item.snapshot) {
      const list = snapshotGroups.get(item.ref) ?? [];
      list.push(item.module);
      snapshotGroups.set(item.ref, list);
    }
  }
  for (const [ref, modules] of snapshotGroups) {
    limitations.push(`组件 ${modules.join('、')} 该版本只有 SNAPSHOT 构建 tag（${ref}），供实现对照。`);
  }
  return { repositories, limitations };
}
