import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { stringify as stringifyYaml } from 'yaml';

import { assertDatasetFileName, EvalLabBadRequestError } from './dataset-store.js';
import { REVIEWED_FILE } from './reviewed-drafts.js';

/**
 * 线上同步（单副本拉取）：远端是唯一事实源，本端拉取覆盖同名题库文件。
 * - 语义副本：远端返回解析后的 cases，本端 yaml 重序列化落盘（与 eval-mcp sync_pull 同口径）；
 * - 本地独有文件保留不删（本地实验题不受影响）；
 * - 原子写（tmp 不带 .yaml 后缀 + rename），残留不会被题库加载误认；
 * - 远端文件名过白名单（防被篡改的远端清单路径穿越）。
 */

export type RemoteSyncOptions = {
  baseUrl: string;
  token: string;
  fetcher?: typeof fetch;
};

export type SyncPullResult = { files: Array<{ file: string; case_count: number }> };

export async function syncPullFromRemote(options: {
  remoteBaseUrl: string;
  token: string;
  datasetsDir: string;
  fetcher?: typeof fetch;
}): Promise<SyncPullResult> {
  const { remoteBaseUrl, token, datasetsDir } = options;
  if (!remoteBaseUrl || !token) {
    throw new EvalLabBadRequestError('未配置 EVAL_REMOTE_BASE_URL/EVAL_SERVICE_TOKEN，无法从线上同步');
  }
  const fetcher = options.fetcher ?? fetch;
  const base = remoteBaseUrl.replace(/\/+$/, '');
  const headers = { Authorization: `Bearer ${token}` };

  const getJson = async (path: string): Promise<unknown> => {
    const response = await fetcher(`${base}${path}`, { headers, signal: AbortSignal.timeout(30_000) });
    const body = (await response.json().catch(() => null)) as { error?: string } | null;
    if (!response.ok) {
      throw new EvalLabBadRequestError(`线上同步失败：${body?.error ?? `HTTP ${response.status}`}`);
    }
    return body;
  };

  const listed = (await getJson('/api/eval-lab/datasets')) as { datasets?: Array<{ file?: string }> };
  await mkdir(datasetsDir, { recursive: true });
  const files: SyncPullResult['files'] = [];
  for (const entry of listed.datasets ?? []) {
    if (typeof entry.file !== 'string' || entry.file === REVIEWED_FILE) continue;
    assertDatasetFileName(entry.file);
    const payload = (await getJson(
      `/api/eval-lab/datasets/${encodeURIComponent(entry.file)}/cases`,
    )) as { cases?: unknown[] };
    const cases = Array.isArray(payload.cases) ? payload.cases : [];
    const tmp = join(datasetsDir, `.tmp-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`);
    await writeFile(tmp, stringifyYaml(cases));
    await rename(tmp, join(datasetsDir, entry.file));
    files.push({ file: entry.file, case_count: cases.length });
  }
  return { files };
}
