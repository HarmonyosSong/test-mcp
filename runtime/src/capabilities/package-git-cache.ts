import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PackageGitResult } from './package-git-info.js';

/** 打包记录不可变：持久缓存不设 TTL。键片段只允许安全字符，防路径穿越。 */
const SAFE_PART = /^[A-Za-z0-9._-]+$/;

function cacheFile(cacheDir: string, packageName: string, version: string): string {
  for (const part of [packageName, version]) {
    if (!SAFE_PART.test(part) || part.includes('..')) throw new Error(`缓存键不安全：${part}`);
  }
  return join(cacheDir, `${packageName}@${version}.json`);
}

/** 读持久缓存：文件缺失、JSON 损坏或形态未知一律按 miss 返回 null。 */
export function readPackageGitCache(cacheDir: string, packageName: string, version: string): PackageGitResult | null {
  let raw: string;
  try {
    raw = readFileSync(cacheFile(cacheDir, packageName, version), 'utf8');
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as PackageGitResult;
    if (!parsed || typeof parsed !== 'object') return null;
    if (parsed.kind === 'hit' && parsed.data && typeof parsed.data === 'object') return parsed;
    if (parsed.kind === 'empty') return parsed;
    if (parsed.kind === 'error' && typeof parsed.message === 'string') return parsed;
    return null;
  } catch {
    return null;
  }
}

/** 写持久缓存（覆盖写；打包记录不可变，旧值不可能过期）。 */
export function writePackageGitCache(cacheDir: string, packageName: string, version: string, result: PackageGitResult): void {
  mkdirSync(cacheDir, { recursive: true });
  writeFileSync(cacheFile(cacheDir, packageName, version), JSON.stringify(result, null, 2));
}

/**
 * fetchPackageGitInfo 的 Map 缓存适配：命中时 `${packageName}@${version}` 键同步落盘，
 * get 时内存 miss 再回读磁盘（跨进程续用打包记录）。
 */
export class PersistentPackageGitCache extends Map<string, PackageGitResult> {
  constructor(private readonly cacheDir: string) {
    super();
  }

  override get(key: string): PackageGitResult | undefined {
    const memo = super.get(key);
    if (memo) return memo;
    const at = key.indexOf('@');
    if (at <= 0) return undefined;
    const disk = readPackageGitCache(this.cacheDir, key.slice(0, at), key.slice(at + 1));
    if (disk) super.set(key, disk);
    return disk ?? undefined;
  }

  override set(key: string, value: PackageGitResult): this {
    super.set(key, value);
    const at = key.indexOf('@');
    if (at > 0) writePackageGitCache(this.cacheDir, key.slice(0, at), key.slice(at + 1), value);
    return this;
  }
}
