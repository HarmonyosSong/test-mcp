import { readFile } from 'node:fs/promises';
import { gunzipSync } from 'node:zlib';
import { z } from 'zod';

import type { ClientFormFactor, ClientPlatform, ClientProductLine } from '../domain/schemas.js';
import { normalizeClientVersion } from './version-registry.js';

/**
 * 分发平台（store.speiyou.com）Release 包索引——离线扫描产物，静态文件接入。
 * 定位：现场版本未登记时的旁证，区分「版本尚未发版」与「已出 Release 包但
 * 注册表/发布 tag 缺失」，并给出分支与出包时间线索。索引不含 commit，
 * 绑定源码快照仍以注册表 + GitLab tag 为准。
 */

const DistModuleInfoSchema = z.object({
  module_name: z.string().nullish(),
  module_version: z.union([z.string(), z.number()]).nullish(),
  git_repo_url: z.string().nullish(),
  commit: z.string().nullish(),
  branch: z.string().nullish(),
});

const DistBuildSchema = z.object({
  package_id: z.number().int(),
  build: z.union([z.string(), z.number()]).nullable().optional(),
  branch: z.string().nullable().optional(),
  env: z.string().nullable().optional(),
  upload_time: z.string().nullable().optional(),
  module_info: z.array(DistModuleInfoSchema).nullish(),
});

const DistIndexEntrySchema = z.object({
  app_name: z.string(),
  platform: z.string(),
  version: z.string(),
  latest: DistBuildSchema.nullish(),
  builds: z.array(DistBuildSchema).default([]),
});

const DistIndexFileSchema = z.array(DistIndexEntrySchema);

export type DistIndexEntry = z.infer<typeof DistIndexEntrySchema>;

/** 分发平台 app_name+platform → runtime 产品线/端形态。平台侧 HW 即 harmony。 */
const APP_SCOPES: ReadonlyArray<{
  appName: string;
  distPlatform: string;
  productLine: ClientProductLine;
  formFactor: ClientFormFactor;
}> = [
  { appName: '学而思App', distPlatform: 'android', productLine: 'xueersi', formFactor: 'phone' },
  { appName: '学而思App-iOS', distPlatform: 'ios', productLine: 'xueersi', formFactor: 'phone' },
  { appName: '学而思 - Harmony', distPlatform: 'HW', productLine: 'xueersi', formFactor: 'phone' },
  { appName: '学而思HD', distPlatform: 'android', productLine: 'xueersi', formFactor: 'pad' },
  { appName: '学而思HD-iOS', distPlatform: 'ios', productLine: 'xueersi', formFactor: 'pad' },
  { appName: '学而思HD - Harmony', distPlatform: 'HW', productLine: 'xueersi', formFactor: 'pad' },
  { appName: '学家云App-高中', distPlatform: 'android', productLine: 'xuejiayun', formFactor: 'phone' },
  { appName: '学家云-iOS', distPlatform: 'ios', productLine: 'xuejiayun', formFactor: 'phone' },
  { appName: '学家云 - Harmony', distPlatform: 'HW', productLine: 'xuejiayun', formFactor: 'phone' },
  { appName: '学家云HD-高中', distPlatform: 'android', productLine: 'xuejiayun', formFactor: 'pad' },
  { appName: '学家云HD-iOS', distPlatform: 'ios', productLine: 'xuejiayun', formFactor: 'pad' },
  { appName: '学家云HD - HarmonyHD', distPlatform: 'HW', productLine: 'xuejiayun', formFactor: 'pad' },
];

export type DistLookupInput = {
  platform: ClientPlatform;
  productLine?: ClientProductLine;
  formFactor?: ClientFormFactor;
  version: string;
  build?: string | null;
};

export type DistComponent = {
  name: string;
  version: string | null;
  /** iOS 出包记录带组件仓库与 commit；安卓坐标条目没有（为 null）。 */
  repoUrl: string | null;
  commit: string | null;
  branch: string | null;
};

export type DistBuildInfo = {
  packageId: number;
  build: string | null;
  branch: string | null;
  uploadTime: string | null;
  /** 出包流水线记录的组件清单（缺名称的无效项已过滤）。 */
  components: DistComponent[];
};

export type DistReleaseMatch = {
  appName: string;
  version: string;
  /** build 精确匹配到的构建；未提供 build 或未匹配到时为 null。 */
  matchedBuild: DistBuildInfo | null;
  /** 该版本最新一次 Release 构建（组内 builds 已按上传时间倒序）。 */
  latest: DistBuildInfo | null;
  /** 该版本全部 Release 构建（上传时间倒序），供按 build 逐一对齐。 */
  builds: DistBuildInfo[];
  buildCount: number;
};

function toBuildInfo(build: z.infer<typeof DistBuildSchema>): DistBuildInfo {
  const components: DistComponent[] = [];
  for (const module of build.module_info ?? []) {
    const name = module.module_name?.trim();
    if (!name) continue;
    components.push({
      name,
      version: module.module_version === null || module.module_version === undefined ? null : String(module.module_version),
      repoUrl: module.git_repo_url?.trim() || null,
      commit: module.commit?.trim() || null,
      branch: module.branch?.trim() || null,
    });
  }
  return {
    packageId: build.package_id,
    build: build.build === null || build.build === undefined ? null : String(build.build),
    branch: build.branch ?? null,
    uploadTime: build.upload_time ?? null,
    components,
  };
}

export class DistIndex {
  private constructor(private readonly entries: DistIndexEntry[]) {}

  /** 加载索引文件；支持 gzip 压缩（按魔数嗅探）。缺失或损坏时返回 null（降级为无旁证，不阻塞启动）。 */
  static async load(path: string): Promise<DistIndex | null> {
    let raw: Buffer;
    try {
      raw = await readFile(path);
    } catch {
      return null;
    }
    try {
      // gzip 魔数 1f 8b：仓库内置产物为 .gz，本地扫描产物为 .json，两者皆可
      const text = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw).toString('utf8') : raw.toString('utf8');
      return new DistIndex(DistIndexFileSchema.parse(JSON.parse(text)));
    } catch (error) {
      console.warn(`[dist-index] 索引文件解析失败，按无索引降级：${path}（${(error as Error).message}）`);
      return null;
    }
  }

  /** 查现场版本在分发平台的 Release 记录；productLine/formFactor 缺省时跨端收集。 */
  lookup(input: DistLookupInput): DistReleaseMatch[] {
    const version = normalizeClientVersion(input.version);
    const build = input.build?.trim() || null;
    const matches: DistReleaseMatch[] = [];
    for (const scope of APP_SCOPES) {
      if (scope.distPlatform !== (input.platform === 'harmony' ? 'HW' : input.platform)) continue;
      if (input.productLine && scope.productLine !== input.productLine) continue;
      if (input.formFactor && input.formFactor !== 'universal' && scope.formFactor !== input.formFactor) continue;
      for (const entry of this.entries) {
        if (entry.app_name !== scope.appName || entry.platform !== scope.distPlatform) continue;
        if (normalizeClientVersion(entry.version) !== version) continue;
        const builds = entry.builds.map(toBuildInfo);
        matches.push({
          appName: entry.app_name,
          version: entry.version,
          matchedBuild: build ? (builds.find((item) => item.build === build) ?? null) : null,
          latest: entry.latest ? toBuildInfo(entry.latest) : (builds[0] ?? null),
          builds,
          buildCount: builds.length,
        });
      }
    }
    return matches;
  }

  /** 生成一句中文证据描述，供未登记报错/limitations 引用；无记录时返回 null。 */
  describe(input: DistLookupInput): string | null {
    const matches = this.lookup(input);
    if (!matches.length) return null;
    return matches.map((match) => {
      const head = `分发平台有 ${match.appName} ${match.version} 的 Release 包记录（共 ${match.buildCount} 次构建`;
      const tail = match.matchedBuild
        ? `；现场 build ${match.matchedBuild.build} 匹配 ${match.matchedBuild.uploadTime ?? '未知时间'} 出包，分支 ${match.matchedBuild.branch ?? '未知'}`
        : match.latest
          ? `；最新为 build ${match.latest.build ?? '未知'}（${match.latest.uploadTime ?? '未知时间'}，分支 ${match.latest.branch ?? '未知'}）`
          : '';
      return `${head}${tail}）`;
    }).join('；');
  }

  /**
   * 安卓组件钉版本旁证：出包记录 module_info 里的 Maven 坐标版本，并补组件 `*_VERSION` 属性键
   * （如部分 build 的 `CLASSLEARN_VERSION` / `HOME_VERSION`，排除 `APP_VERSION` 等壳级属性与 `0` 等非版本值）。
   * 返回归一化模块名（小写、-/_ 不敏感）→ 版本；坐标条目优先于属性键。
   * build 精确匹配优先，否则用该版本最新一次 Release 构建。
   */
  androidModuleVersions(input: DistLookupInput): Map<string, string> {
    const pinPattern = /^\d+(?:\.\d+){2,4}(?:-SNAPSHOT)?$/;
    const excludedProps = new Set([
      'APP_VERSION', 'APP_ONLINE_VERSION', 'PY_IM_VERSION', 'TINKER_VERSION',
      'ANDROIDAOP_PLUGIN_VERSION', 'ANDROIDAOP_VERSION',
    ]);
    const versions = new Map<string, string>();
    for (const match of this.lookup(input)) {
      // builds 已按上传时间倒序，[0] 即最新构建；与 latest 字段同源但不依赖其冗余副本
      const record = match.matchedBuild ?? match.builds[0];
      if (!record) continue;
      for (const component of record.components) {
        const sep = component.name.indexOf(':');
        if (sep < 0) continue;
        const artifact = component.name.slice(sep + 1).trim();
        const version = component.version?.trim() ?? '';
        if (!artifact || !pinPattern.test(version)) continue;
        const key = artifact.toLowerCase().replace(/[-_]/g, '');
        if (key && !versions.has(key)) versions.set(key, version);
      }
      for (const component of record.components) {
        const name = component.name.trim();
        if (name.includes(':') || !name.endsWith('_VERSION') || excludedProps.has(name)) continue;
        const version = component.version?.trim() ?? '';
        if (!pinPattern.test(version)) continue;
        const key = name.slice(0, -'_VERSION'.length).toLowerCase().replace(/[-_]/g, '');
        if (key && !versions.has(key)) versions.set(key, version);
      }
    }
    return versions;
  }
}
