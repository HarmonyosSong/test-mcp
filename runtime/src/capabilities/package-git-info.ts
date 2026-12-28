import { createHash } from 'node:crypto';

import { gitlabRepository } from './ios-components.js';

/** 三分返回：命中携带归一化数据；未录入与故障必须区分（绑定链回退口径不同）。 */
export type PackageGitResult =
  | { kind: 'hit'; data: PackageGitData }
  | { kind: 'empty' }
  | { kind: 'error'; message: string };

export type PackageGitData = {
  /** 接口返回的 app_version：按具体版本查时等于请求版本，按最新查（version=""）时返回当前最新包真实版本号。 */
  appVersion: string;
  shell: { gitUrl: string; commit: string; branch: string; buildNum: string; packageEnv: string };
  exactComponents: Array<{ moduleName: string; version: string; repositoryId: string; commit: string; branch: string }>;
  noInfoComponents: string[];
};

export type PackageGitOptions = {
  packageName: string;
  version: string;
  isRelease: 1;
  secret: string;
  baseUrl: string;
  /** 只信任配置内 GitLab host（ios-components 的 gitlabRepository 同款校验）。 */
  gitlabOrigin: string;
  fetchFn?: typeof fetch;
  /** 进程内缓存：只缓存 hit（打包记录不可变）；empty/error 不缓存（故障可重试）。 */
  cache: Map<string, PackageGitResult>;
  signal?: AbortSignal;
};

const TIMEOUT_MS = 15_000;
const COMMIT_SHA = /^[0-9a-f]{40}$/;

/** 接口返回的 URL 常带打包人账号前缀（https://jiminghui@...），先 strip 再做 host 校验。 */
function stripUserinfo(raw: string): string {
  try {
    const url = new URL(raw);
    url.username = '';
    url.password = '';
    return url.toString().replace(/\/$/, '');
  } catch {
    return raw;
  }
}

function parseData(payload: unknown, gitlabOrigin: string): PackageGitData | null {
  if (!payload || typeof payload !== 'object') return null;
  const data = (payload as Record<string, unknown>).data;
  if (data === null || data === undefined) return null;
  if (!data || typeof data !== 'object') return null;
  const record = data as Record<string, unknown>;
  const shell = {
    gitUrl: stripUserinfo(String(record.app_git_url ?? '')),
    commit: String(record.commit ?? ''),
    branch: String(record.app_package_branch ?? ''),
    buildNum: String(record.app_build_num ?? ''),
    packageEnv: String(record.app_package_env ?? ''),
  };
  // 壳是绑定的根：字段漂移导致 commit 非法时归 error 走 legacy 回退，不能带病合成 selection。
  if (!COMMIT_SHA.test(shell.commit)) {
    throw new Error(`打包记录接口返回非法壳 commit（${shell.commit.slice(0, 12) || '(空)'}），字段可能漂移`);
  }
  const modules = Array.isArray(record.modules) ? record.modules : [];
  const exactComponents: PackageGitData['exactComponents'] = [];
  const noInfoComponents: string[] = [];
  for (const item of modules) {
    if (!item || typeof item !== 'object') continue;
    const module = item as Record<string, unknown>;
    const moduleName = String(module.module_name ?? '');
    if (!moduleName) continue;
    const commit = String(module.commit ?? '');
    const gitRepoUrl = String(module.gitRepoUrl ?? '');
    let repositoryId = '';
    try {
      repositoryId = gitRepoUrl ? gitlabRepository(stripUserinfo(gitRepoUrl), gitlabOrigin) : '';
    } catch {
      // 非配置 host 的组件视为「信息不可信」：不作精确组件，落入无信息集合。
      repositoryId = '';
    }
    if (COMMIT_SHA.test(commit) && repositoryId) {
      // 带有效 git 信息一律是真实组件：安卓 module_name 是 group:artifact 带冒号，
      // iOS 是 Pod 名无冒号（实测 cloudlearn 42 modules 全无冒号、31 个带 git），不能按冒号剔除。
      exactComponents.push({
        moduleName,
        version: String(module.module_version ?? ''),
        repositoryId,
        commit,
        branch: String(module.branch ?? ''),
      });
    } else if (moduleName.includes(':')) {
      // 带冒号但无有效 git 信息：安卓形态真实组件但平台未录入，计入 noInfo 分母。
      noInfoComponents.push(moduleName);
    }
    // 无冒号且无有效 git 信息：合成标记（PY_IM_VERSION 型）或 iOS 三方/本地路径 Pod，剔除不进任何集合与分母。
  }
  return { shell, appVersion: String(record.app_version ?? '').trim(), exactComponents, noInfoComponents };
}

/**
 * 分发平台 packageGitInfo 客户端：MD5(ts+secret) 签名，命中判定只认 data 非 null。
 * 15s 超时 + 一次重试；命中按 `${packageName}@${version}` 进程内缓存。
 */
export async function fetchPackageGitInfo(options: PackageGitOptions): Promise<PackageGitResult> {
  const cacheKey = `${options.packageName}@${options.version}`;
  const cached = options.cache.get(cacheKey);
  if (cached?.kind === 'hit') return cached;
  const fetchFn = options.fetchFn ?? fetch;
  const attempt = async (): Promise<PackageGitResult> => {
    const ts = Math.floor(Date.now() / 1000).toString();
    const sign = createHash('md5').update(`${ts}${options.secret}`).digest('hex');
    const response = await fetchFn(`${options.baseUrl}/v1/app/packageGitInfo`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Timestamp': ts, 'X-Sign': sign },
      body: JSON.stringify({ package_name: options.packageName, version: options.version, isRelease: options.isRelease }),
      // caller signal 与 15s 超时组合：生产路径（会话 signal 长存活）下超时依然生效。
      signal: options.signal
        ? AbortSignal.any([options.signal, AbortSignal.timeout(TIMEOUT_MS)])
        : AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) return { kind: 'error', message: `HTTP ${response.status}` };
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { kind: 'error', message: '响应不是合法 JSON' };
    }
    const data = parseData(payload, options.gitlabOrigin);
    if (!data) return { kind: 'empty' };
    return { kind: 'hit', data };
  };
  try {
    const result = await attempt();
    if (result.kind === 'hit') options.cache.set(cacheKey, result);
    return result;
  } catch (error) {
    options.signal?.throwIfAborted();
    try {
      const retry = await attempt();
      if (retry.kind === 'hit') options.cache.set(cacheKey, retry);
      return retry;
    } catch (retryError) {
      options.signal?.throwIfAborted();
      return { kind: 'error', message: retryError instanceof Error ? retryError.message : '未知错误' };
    }
  }
}

const LATEST_TTL_MS = 5 * 60_000;
const latestCacheByFetcher = new WeakMap<typeof fetch, Map<string, { result: PackageGitResult; expiresAt: number }>>();

/**
 * 查询该包当前最新 Release 包 Git 记录：接口对空 version 直接返回最新一条打包记录（含真实 app_version）。
 * 注意持久缓存（PersistentPackageGitCache）按 key 永久缓存不设 TTL，若用 `packageName@` 落盘会把“最新”永久冻结；
 * 因此这里绕过传入持久 cache（用一次性内存 Map），只保留 5 分钟进程内短缓存（按 fetchFn 隔离）。
 */
export async function fetchLatestPackageGitInfo(options: PackageGitOptions): Promise<PackageGitResult> {
  const fetchFn = options.fetchFn ?? fetch;
  let cache = latestCacheByFetcher.get(fetchFn);
  if (!cache) {
    cache = new Map();
    latestCacheByFetcher.set(fetchFn, cache);
  }
  const key = `${options.packageName}#release${options.isRelease}#${options.gitlabOrigin}#${options.baseUrl}`;
  const now = Date.now();
  const cached = cache.get(key);
  if (cached && cached.expiresAt > now) return cached.result;

  const result = await fetchPackageGitInfo({ ...options, version: '', cache: new Map() });
  if (result.kind === 'hit') cache.set(key, { result, expiresAt: now + LATEST_TTL_MS });
  return result;
}

// ===== 包名登记表（Task 2） =====

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

export type AppPackageRule = {
  platform: 'harmony' | 'android' | 'ios';
  productLine: 'xueersi' | 'xuejiayun';
  formFactor: 'phone' | 'pad';
  packageName: string;
};

const AppPackageRulesSchema = z.array(z.object({
  platform: z.enum(['harmony', 'android', 'ios']),
  product_line: z.enum(['xueersi', 'xuejiayun']),
  form_factor: z.enum(['phone', 'pad']),
  package_name: z.string().min(1),
}));

/** 登记表加载合同与 h5-apps.yaml 同款：文件缺失归一为 []，畸形条目如实抛错。 */
export async function loadAppPackageRules(contractsDir: string): Promise<AppPackageRule[]> {
  let text: string;
  try {
    text = await readFile(join(contractsDir, 'app-packages.yaml'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return AppPackageRulesSchema.parse(parseYaml(text)).map((item) => ({
    platform: item.platform,
    productLine: item.product_line,
    formFactor: item.form_factor,
    packageName: item.package_name,
  }));
}

/**
 * universal 匹配：formFactor=phone/pad 直查；缺失或 universal 时取 phone 条目并附 note。
 * productLine 缺失导致跨产品线歧义时返回 null（不静默猜产品线）。
 */
export function resolvePackageName(
  rules: AppPackageRule[],
  input: { platform: 'harmony' | 'android' | 'ios'; productLine?: string; formFactor?: string },
): { packageName: string; note?: string } | null {
  const candidates = rules.filter((rule) => rule.platform === input.platform
    && (!input.productLine || rule.productLine === input.productLine));
  const formFactor = input.formFactor === 'phone' || input.formFactor === 'pad' ? input.formFactor : undefined;
  const pick = (formFactor ?? 'phone');
  const matches = candidates.filter((rule) => rule.formFactor === pick);
  const productLines = new Set(matches.map((rule) => rule.productLine));
  if (matches.length === 0 || productLines.size > 1) return null;
  return {
    packageName: matches[0]!.packageName,
    ...(formFactor ? {} : { note: '未分形态按手机包名查打包记录' }),
  };
}
