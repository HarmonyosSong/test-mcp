import { createHash } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

import {
  RepositorySnapshotSchema,
  type RepositorySnapshot,
} from '../domain/schemas.js';
import { materializeArchiveSnapshot, validateArchiveSnapshot } from './archive-snapshot.js';

const COMMIT_PATTERN = /^[0-9a-f]{40,64}$/;
const SCP_URL_PATTERN = /^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+$/;

type RegistryRepositoryRecord = {
  id: string;
  name: string;
  url: string;
  ref: string;
};

export interface RepositoryCapabilityOptions {
  snapshotDir: string;
}

export interface RegistryRepositoryOptions {
  baseUrl: string;
  ref: string;
}

export class RepositoryNotFoundError extends Error {
  constructor(repositoryId: string) {
    super(`repository not found: ${repositoryId}`);
    this.name = 'RepositoryNotFoundError';
  }
}

export class RepositoryGitError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'RepositoryGitError';
  }
}

export class SnapshotNotReadyError extends RepositoryGitError {
  readonly code = 'snapshot_not_ready';

  constructor(message: string, options?: { cause?: unknown }) {
    super(`snapshot_not_ready: ${message}`, options);
    this.name = 'SnapshotNotReadyError';
  }
}

function normalizeRemoteRepositoryId(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const scp = SCP_URL_PATTERN.exec(trimmed);
  if (scp) return trimmed.slice(trimmed.indexOf(':') + 1).replace(/\.git$/, '');
  try {
    const parsed = new URL(trimmed);
    if (!['http:', 'https:', 'ssh:'].includes(parsed.protocol)) return '';
    return decodeURIComponent(parsed.pathname).replace(/^\/+/, '').replace(/\.git$/, '');
  } catch {
    return trimmed.replace(/^\/+/, '').replace(/\.git$/, '');
  }
}

/** registry 内部记录 id（snapshot 目录布局与 ensureRegistryRepository 共用；脚本预热复用）。 */
export function registryRecordId(remoteRepositoryId: string): string {
  return `registry-${createHash('sha256').update(remoteRepositoryId).digest('hex').slice(0, 20)}`;
}

function registryRepositoryUrl(baseUrl: string, remoteRepositoryId: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (error) {
    throw new RepositoryGitError('registry GitLab base URL is invalid', { cause: error });
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new RepositoryGitError('registry GitLab base URL must use HTTP(S)');
  }
  if (parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') {
    throw new RepositoryGitError('registry GitLab base URL must be an origin without credentials');
  }
  return new URL(`${remoteRepositoryId.replace(/^\/+/, '').replace(/\/+$/, '')}.git`, parsed).toString();
}

/**
 * Source selection is owned by version-registry. This capability only materializes
 * and validates the immutable archive selected by that registry.
 */
export class RepositoryCapability {
  private readonly snapshotDir: string;
  private readonly records = new Map<string, RegistryRepositoryRecord>();
  private readonly repositoryLocks = new Map<string, Promise<void>>();

  constructor(options: RepositoryCapabilityOptions) {
    this.snapshotDir = resolve(options.snapshotDir);
  }

  async get(repositoryId: string): Promise<RegistryRepositoryRecord> {
    const record = this.records.get(repositoryId);
    if (!record) throw new RepositoryNotFoundError(repositoryId);
    return { ...record };
  }

  /**
   * Create the internal record for a registry path on demand. Existing records
   * are addressed by the deterministic registry id, never by a user-selected
   * URL, branch, or default repository.
   */
  async ensureRegistryRepository(
    remoteRepositoryId: string,
    options: RegistryRepositoryOptions,
  ): Promise<RegistryRepositoryRecord> {
    const identifier = normalizeRemoteRepositoryId(remoteRepositoryId);
    if (!identifier) throw new RepositoryGitError('registry repository identifier is invalid');
    if (!options.ref.trim()) throw new RepositoryGitError('registry repository ref is empty');
    const id = registryRecordId(identifier);
    const url = registryRepositoryUrl(options.baseUrl, identifier);
    const previous = this.records.get(id);
    const record: RegistryRepositoryRecord = {
      id,
      name: identifier,
      url,
      ref: options.ref.trim(),
    };
    const changed = !previous || previous.url !== record.url || previous.ref !== record.ref;
    if (!changed) return { ...previous };

    this.records.set(id, record);
    return { ...record };
  }

  async prepareArchiveSnapshot(
    repositoryId: string,
    requestedRef: string,
    expectedCommit: string,
    archive: Uint8Array,
  ): Promise<RepositorySnapshot> {
    const record = await this.get(repositoryId);
    return this.withRepositoryLock(repositoryId, () => materializeArchiveSnapshot({
      snapshotRoot: this.snapshotDir,
      repositoryId: record.id,
      repositoryName: record.name,
      requestedRef,
      expectedCommit,
      archive,
    }));
  }

  /** Only reuse an archive snapshot that exactly matches the registry mapping. */
  async getPreparedSnapshot(
    repositoryId: string,
    requestedRef: string,
    expectedCommit: string,
  ): Promise<RepositorySnapshot> {
    const record = await this.get(repositoryId);
    if (!requestedRef.trim()) throw new SnapshotNotReadyError('登记 ref 为空');
    if (!COMMIT_PATTERN.test(expectedCommit)) {
      throw new SnapshotNotReadyError('expected commit 格式无效');
    }
    const workspace = resolve(this.snapshotDir, record.id, expectedCommit);
    this.assertWithin(this.snapshotDir, workspace, 'snapshot path');
    const metadataPath = resolve(workspace, '.harmony-agent-snapshot.json');
    if (!(await this.pathExists(workspace)) || !(await this.pathExists(metadataPath))) {
      throw new SnapshotNotReadyError(`${record.id}@${expectedCommit} 尚未准备本地快照`);
    }
    try {
      const stored = await this.readSnapshotMetadata(metadataPath);
      if (stored.resolved_commit !== expectedCommit) {
        throw new SnapshotNotReadyError('本地快照的登记 commit 不一致');
      }
      const validated = await this.validateSnapshot(stored);
      // 同一 commit 可被多个 tag 暴露（发布列车 / 双产品线复用同一包）：快照工作区按
      // commit 寻址、内容一致即可复用；requested_ref 以本次调用方为准返回，
      // 磁盘 metadata 保留首次物化时的 ref。
      if (stored.requested_ref !== requestedRef) return { ...validated, requested_ref: requestedRef };
      return validated;
    } catch (error) {
      if (error instanceof SnapshotNotReadyError) throw error;
      throw new SnapshotNotReadyError(`${record.id}@${expectedCommit} 本地快照校验失败`, { cause: error });
    }
  }

  async validateSnapshot(snapshot: RepositorySnapshot): Promise<RepositorySnapshot> {
    const parsed = RepositorySnapshotSchema.parse(snapshot);
    if (!COMMIT_PATTERN.test(parsed.resolved_commit)) {
      throw new RepositoryGitError('snapshot has an invalid commit identifier');
    }
    if (parsed.source === 'gitlab-api-archive') {
      return validateArchiveSnapshot(parsed, this.snapshotDir);
    }
    if (parsed.source === 'git') {
      return this.validateGitSnapshot(parsed);
    }
    throw new SnapshotNotReadyError('仅支持版本登记表生成或本地 mirror 物化的快照');
  }

  /** mirror worktree 快照校验：路径身份一致 + metadata 与输入一致（复刻 archive 的安全口径）。 */
  private async validateGitSnapshot(parsed: RepositorySnapshot): Promise<RepositorySnapshot> {
    const workspace = resolve(this.snapshotDir, parsed.repository_id, parsed.resolved_commit);
    this.assertWithin(this.snapshotDir, workspace, 'git snapshot path');
    if (resolve(parsed.workspace_path) !== workspace || !(await this.pathExists(workspace))) {
      throw new SnapshotNotReadyError('mirror 快照路径不存在或身份不一致');
    }
    const stored = await this.readSnapshotMetadata(resolve(workspace, '.harmony-agent-snapshot.json'));
    if (JSON.stringify(stored) !== JSON.stringify(parsed)) {
      throw new SnapshotNotReadyError('mirror 快照 metadata 与输入不一致');
    }
    return parsed;
  }

  async verifySnapshot(snapshot: RepositorySnapshot): Promise<RepositorySnapshot> {
    return this.validateSnapshot(snapshot);
  }

  private async readSnapshotMetadata(path: string): Promise<RepositorySnapshot> {
    try {
      const raw = JSON.parse(await readFile(path, 'utf8')) as unknown;
      const parsed = RepositorySnapshotSchema.safeParse(raw);
      if (!parsed.success) throw new Error(parsed.error.message);
      return parsed.data;
    } catch (error) {
      throw new RepositoryGitError('invalid snapshot metadata', { cause: error });
    }
  }

  private assertWithin(root: string, candidate: string, label: string): void {
    const normalizedRoot = resolve(root);
    const normalizedCandidate = resolve(candidate);
    if (normalizedCandidate !== normalizedRoot && !normalizedCandidate.startsWith(`${normalizedRoot}/`)) {
      throw new RepositoryGitError(`${label} escapes its configured root`);
    }
  }

  private async pathExists(path: string): Promise<boolean> {
    try {
      await stat(path);
      return true;
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') return false;
      throw error;
    }
  }

  private async withRepositoryLock<T>(repositoryId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.repositoryLocks.get(repositoryId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolveRelease) => {
      release = resolveRelease;
    });
    this.repositoryLocks.set(repositoryId, current);
    await previous;
    try {
      return await task();
    } finally {
      release();
      if (this.repositoryLocks.get(repositoryId) === current) this.repositoryLocks.delete(repositoryId);
    }
  }
}

export { RepositoryCapability as RepositoryManager };
