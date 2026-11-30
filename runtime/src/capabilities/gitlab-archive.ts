import { integrationWarn } from '../observability/integration-log.js';

const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;

/** archive 下载最多尝试次数：大仓首次打包慢，但产物按 sha 缓存，超时重试通常命中缓存。 */
const ARCHIVE_DOWNLOAD_ATTEMPTS = 3;
/** 重试前等待：服务端打包仍在进行，稍等让其完成或落缓存。 */
const ARCHIVE_RETRY_DELAY_MS = 5_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(), ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(signal.reason instanceof Error ? signal.reason : new Error('GitLab API 请求已取消'));
    }, { once: true });
  });
}

export type GitLabArchiveClientOptions = {
  baseUrl: string;
  token: string;
  timeoutMs?: number;
  /** archive 超时重试间隔，默认 5s；测试可注入更小值。 */
  retryDelayMs?: number;
  fetchImpl?: typeof fetch;
};

export type GitLabCommit = {
  id: string;
  short_id: string;
  committed_date: string | null;
};

export type GitLabTag = { name: string; commit: string };

export class GitLabArchiveError extends Error {
  public constructor(
    readonly code: 'invalid_config' | 'invalid_commit' | 'commit_not_found' | 'archive_unavailable' | 'invalid_response',
    message: string,
    options?: { cause?: unknown },
  ) {
    super(`${code}: ${message}`, options);
    this.name = 'GitLabArchiveError';
  }
}

export class GitLabArchiveClient {
  private readonly baseUrl: URL;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly retryDelayMs: number;
  private readonly fetchImpl: typeof fetch;

  public constructor(options: GitLabArchiveClientOptions) {
    let parsed: URL;
    try {
      parsed = new URL(options.baseUrl);
    } catch (error) {
      throw new GitLabArchiveError('invalid_config', 'GitLab base URL 无效', { cause: error });
    }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
      throw new GitLabArchiveError('invalid_config', 'GitLab base URL 必须是无凭据的 origin');
    }
    if (!options.token.trim()) throw new GitLabArchiveError('invalid_config', 'GitLab token 未配置');
    const timeoutMs = options.timeoutMs ?? 30_000;
    if (!Number.isInteger(timeoutMs) || timeoutMs < 100) {
      throw new GitLabArchiveError('invalid_config', 'GitLab API 超时必须是正整数');
    }
    this.baseUrl = parsed;
    this.token = options.token.trim();
    this.timeoutMs = timeoutMs;
    this.retryDelayMs = options.retryDelayMs ?? ARCHIVE_RETRY_DELAY_MS;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  /** 配置的 GitLab origin（如 https://git.100tal.com），供组件仓库 URL 归属校验。 */
  get origin(): string {
    return this.baseUrl.origin;
  }

  public async verifyCommit(
    repositoryId: string,
    expectedCommit: string,
    signal?: AbortSignal,
  ): Promise<GitLabCommit> {
    this.assertCommit(expectedCommit);
    const response = await this.request(
      `/api/v4/projects/${encodeURIComponent(repositoryId)}/repository/commits/${expectedCommit}`,
      signal,
    );
    if (response.status === 404) {
      throw new GitLabArchiveError('commit_not_found', `GitLab 未找到 ${repositoryId}@${expectedCommit}`);
    }
    if (!response.ok) {
      throw new GitLabArchiveError('archive_unavailable', `GitLab commit 校验失败（HTTP ${response.status}）`);
    }
    const value = await this.json(response, 'commit');
    if (!isObject(value) || typeof value.id !== 'string' || value.id !== expectedCommit || typeof value.short_id !== 'string') {
      throw new GitLabArchiveError('invalid_response', 'GitLab commit 响应缺少一致的 commit 身份');
    }
    return {
      id: value.id,
      short_id: value.short_id,
      committed_date: typeof value.committed_date === 'string' ? value.committed_date : null,
    };
  }

  /** Search is a substring on older GitLab servers; callers must match tags exactly. */
  public async searchTags(repositoryId: string, search: string, signal?: AbortSignal): Promise<GitLabTag[]> {
    const tags: GitLabTag[] = [];
    for (let page = 1; page <= 10; page += 1) {
      const query = new URLSearchParams({ search, per_page: '100', page: String(page) });
      const response = await this.request(
        `/api/v4/projects/${encodeURIComponent(repositoryId)}/repository/tags?${query}`,
        signal,
      );
      if (!response.ok) {
        throw new GitLabArchiveError('archive_unavailable', `GitLab tag 查询失败（HTTP ${response.status}，仓库 ${repositoryId}）`);
      }
      const values = await this.json(response, 'tags');
      if (!Array.isArray(values)) throw new GitLabArchiveError('invalid_response', 'GitLab tags 响应不是数组');
      for (const value of values) {
        if (!isObject(value) || typeof value.name !== 'string' || !isObject(value.commit)
          || typeof value.commit.id !== 'string' || !COMMIT_PATTERN.test(value.commit.id)) {
          throw new GitLabArchiveError('invalid_response', 'GitLab tag 缺少名称或固定 commit');
        }
        tags.push({ name: value.name, commit: value.commit.id });
      }
      if (response.headers.get('x-next-page') === ''
        || (!response.headers.get('x-next-page') && values.length < 100)) return tags;
    }
    throw new GitLabArchiveError('invalid_response', 'GitLab tag 查询超过分页上限，无法确定完整版本候选');
  }

  public async findTag(repositoryId: string, tag: string, signal?: AbortSignal): Promise<GitLabTag | null> {
    const response = await this.request(
      `/api/v4/projects/${encodeURIComponent(repositoryId)}/repository/tags/${encodeURIComponent(tag)}`,
      signal,
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new GitLabArchiveError('archive_unavailable', `GitLab tag 查询失败（HTTP ${response.status}）`);
    const value = await this.json(response, 'tag');
    if (!isObject(value) || value.name !== tag || !isObject(value.commit)
      || typeof value.commit.id !== 'string' || !COMMIT_PATTERN.test(value.commit.id)) {
      throw new GitLabArchiveError('invalid_response', 'GitLab tag 名称或 commit 不一致');
    }
    return { name: tag, commit: value.commit.id };
  }

  /** 解析分支 HEAD commit（H5 仓滚动发布无 tag，绑定口径即分支 HEAD）。 */
  public async resolveBranch(repositoryId: string, branch: string, signal?: AbortSignal): Promise<GitLabCommit> {
    const response = await this.request(
      `/api/v4/projects/${encodeURIComponent(repositoryId)}/repository/branches/${encodeURIComponent(branch)}`,
      signal,
    );
    if (response.status === 404) {
      throw new GitLabArchiveError('archive_unavailable', `GitLab 未找到分支 ${repositoryId}@${branch}`);
    }
    if (!response.ok) {
      throw new GitLabArchiveError('archive_unavailable', `GitLab 分支查询失败（HTTP ${response.status}）`);
    }
    const value = await this.json(response, 'branch');
    if (!isObject(value) || value.name !== branch || !isObject(value.commit)
      || typeof value.commit.id !== 'string' || !COMMIT_PATTERN.test(value.commit.id)) {
      throw new GitLabArchiveError('invalid_response', 'GitLab 分支响应缺少一致的 commit 身份');
    }
    return {
      id: value.commit.id,
      short_id: typeof value.commit.short_id === 'string' ? value.commit.short_id : value.commit.id.slice(0, 8),
      committed_date: typeof value.commit.committed_date === 'string' ? value.commit.committed_date : null,
    };
  }

  public async downloadArchive(
    repositoryId: string,
    expectedCommit: string,
    signal?: AbortSignal,
  ): Promise<{ commit: GitLabCommit; archive: Uint8Array }> {
    const commit = await this.verifyCommit(repositoryId, expectedCommit, signal);
    const path = `/api/v4/projects/${encodeURIComponent(repositoryId)}/repository/archive.tar.gz?sha=${encodeURIComponent(expectedCommit)}`;
    // 大仓首次打 archive 包较慢（cloudlearning 35MB 实测曾超 180s），但产物按 sha 缓存：
    // 客户端超时断开通常不取消服务端打包，重试会命中缓存或等到进行中的打包完成，故超时/网络错误重试；
    // HTTP 错误（4xx/5xx）是确定性失败，不重试。
    let lastError: unknown;
    for (let attempt = 1; attempt <= ARCHIVE_DOWNLOAD_ATTEMPTS; attempt += 1) {
      try {
        const response = await this.request(path, signal);
        if (!response.ok) {
          throw new GitLabArchiveError('archive_unavailable', `GitLab archive 下载失败（HTTP ${response.status}）`);
        }
        const archive = new Uint8Array(await response.arrayBuffer());
        if (archive.length === 0) throw new GitLabArchiveError('invalid_response', 'GitLab archive 为空');
        return { commit, archive };
      } catch (error) {
        // HTTP 错误是确定性失败，不重试；外层取消也不重试
        if (signal?.aborted) throw error;
        if (error instanceof GitLabArchiveError && /HTTP \d+/.test(error.message)) throw error;
        lastError = error;
        if (attempt < ARCHIVE_DOWNLOAD_ATTEMPTS) {
          integrationWarn('gitlab', 'archive download failed; retrying after delay', {
            repositoryId, attempt, error: error instanceof Error ? error.message : String(error),
          });
          await sleep(this.retryDelayMs, signal);
        }
      }
    }
    throw lastError;
  }

  private async request(path: string, signal?: AbortSignal): Promise<Response> {
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
      return await this.fetchImpl(new URL(path, this.baseUrl), {
        method: 'GET',
        headers: {
          Accept: 'application/json, application/gzip',
          'PRIVATE-TOKEN': this.token,
        },
        signal: requestSignal,
      });
    } catch (error) {
      if (requestSignal.aborted) throw new GitLabArchiveError('archive_unavailable', 'GitLab API 请求已取消或超时', { cause: error });
      throw new GitLabArchiveError('archive_unavailable', 'GitLab API 请求失败', { cause: error });
    }
  }

  private async json(response: Response, label: string): Promise<unknown> {
    try {
      return await response.json();
    } catch (error) {
      throw new GitLabArchiveError('invalid_response', `GitLab ${label} 响应不是有效 JSON`, { cause: error });
    }
  }

  private assertCommit(commit: string): void {
    if (!COMMIT_PATTERN.test(commit)) throw new GitLabArchiveError('invalid_commit', 'expected commit 格式无效');
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
