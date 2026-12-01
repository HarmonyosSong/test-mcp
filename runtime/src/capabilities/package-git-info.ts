import { createHash } from 'node:crypto';

import { gitlabRepository } from './ios-components.js';

/** 三分返回：命中携带归一化数据；未录入与故障必须区分（绑定链回退口径不同）。 */
export type PackageGitResult =
  | { kind: 'hit'; data: PackageGitData }
  | { kind: 'empty' }
  | { kind: 'error'; message: string };

export type PackageGitData = {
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
  const modules = Array.isArray(record.modules) ? record.modules : [];
  const exactComponents: PackageGitData['exactComponents'] = [];
  const noInfoComponents: string[] = [];
  for (const item of modules) {
    if (!item || typeof item !== 'object') continue;
    const module = item as Record<string, unknown>;
    const moduleName = String(module.module_name ?? '');
    if (!moduleName) continue;
    // 合成标记条目（PY_IM_VERSION 等，无冒号）不参与任何集合与覆盖率分母。
    if (!moduleName.includes(':')) continue;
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
      exactComponents.push({
        moduleName,
        version: String(module.module_version ?? ''),
        repositoryId,
        commit,
        branch: String(module.branch ?? ''),
      });
    } else {
      noInfoComponents.push(moduleName);
    }
  }
  return { shell, exactComponents, noInfoComponents };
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
      signal: options.signal ?? AbortSignal.timeout(TIMEOUT_MS),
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
