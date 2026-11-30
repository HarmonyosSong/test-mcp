import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

import type { ConversationRecord, H5SourceBinding, RepositorySnapshot } from '../domain/schemas.js';
import type { GitLabArchiveClient, GitLabCommit } from './gitlab-archive.js';
import {
  materializeMultiRepositorySnapshot,
  type CompositeRepositoryInput,
} from './multi-repository-snapshot.js';
import { RepositoryCapability, SnapshotNotReadyError } from './repository.js';

/**
 * H5 前端仓登记与挂载能力。
 *
 * 三个 H5 仓（英语绘本 / 磨耳朵 C 端 / 通用答题 H5）均为 master 滚动发布、
 * 无 tag、无「App 版本 → H5 代码」映射；绑定口径一律为分支 HEAD，
 * 现场对齐靠「问题时间 vs 分支提交历史」由模型推理。
 */

const REPOSITORY_ID = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+$/;

const H5AppRuleSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
  name: z.string().min(1),
  repository_id: z.string().regex(REPOSITORY_ID),
  branch: z.string().min(1),
  aliases: z.array(z.string().min(1)).default([]),
});
const H5AppRulesSchema = z.array(H5AppRuleSchema);

export type H5AppRule = z.infer<typeof H5AppRuleSchema>;

/** 加载 <contractsDir>/h5-apps.yaml 登记；文件不存在返回空列表（工具随后如实降级），条目畸形抛错。 */
export async function loadH5AppRules(contractsDir: string): Promise<H5AppRule[]> {
  let text: string;
  try {
    text = await readFile(join(contractsDir, 'h5-apps.yaml'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return H5AppRulesSchema.parse(parseYaml(text));
}

/** H5 口径 limitation 的统一前缀，按「name(key)」识别同一条目以便替换/清理。 */
function h5LimitationPrefix(name: string, key: string): string {
  return `H5 仓「${name}」(${key})`;
}

/**
 * 准备 H5 仓快照：分支 HEAD 解析 → 按 commit 寻址的缓存优先（HEAD 没变零下载），
 * 未命中再下载 archive 物化。
 */
export async function prepareH5Snapshot(options: {
  rule: H5AppRule;
  client: GitLabArchiveClient;
  repositories: RepositoryCapability;
  gitlabBaseUrl: string;
  signal?: AbortSignal;
}): Promise<{ commit: GitLabCommit; snapshot: RepositorySnapshot }> {
  const { rule, client, repositories, gitlabBaseUrl, signal } = options;
  const commit = await client.resolveBranch(rule.repository_id, rule.branch, signal);
  const record = await repositories.ensureRegistryRepository(
    rule.repository_id,
    { baseUrl: gitlabBaseUrl, ref: rule.branch },
  );
  try {
    const snapshot = await repositories.getPreparedSnapshot(record.id, rule.branch, commit.id);
    return { commit, snapshot };
  } catch (error) {
    if (!(error instanceof SnapshotNotReadyError)) throw error;
  }
  const { archive } = await client.downloadArchive(rule.repository_id, commit.id, signal);
  const snapshot = await repositories.prepareArchiveSnapshot(record.id, rule.branch, commit.id, archive);
  return { commit, snapshot };
}

/**
 * 按「当前 App 组合（若有）+ 全部存活 H5」重算工作区并更新 conversation.workspace_path。
 * - 未挂 H5：返回 null，不动物化（调用方保持 App 原工作区）。
 * - App 侧条目恢复失败直接抛——主绑定异常由调用方（prepare_source）捕获降级；
 * - H5 条目快照被清理则移除该条并记 limitation，不阻塞。
 * - 单条目直用快照路径（与 App 单仓行为一致），多条目走组合物化。
 */
export async function rematerializeWorkspaceWithH5(options: {
  conversation: ConversationRecord;
  repositories: RepositoryCapability;
  snapshotDir: string;
  gitlabBaseUrl: string;
  signal?: AbortSignal;
}): Promise<string | null> {
  const { conversation, repositories, snapshotDir, gitlabBaseUrl, signal } = options;
  if (!conversation.h5_sources?.length) return null;

  const items: CompositeRepositoryInput[] = [];
  for (const binding of conversation.source_repositories ?? []) {
    const record = await repositories.ensureRegistryRepository(
      binding.repository_name,
      { baseUrl: gitlabBaseUrl, ref: binding.requested_ref },
    );
    const snapshot = await repositories.getPreparedSnapshot(record.id, binding.requested_ref, binding.resolved_commit);
    items.push({ snapshot, role: binding.role, mountPath: binding.mount_path });
  }

  const survivors: H5SourceBinding[] = [];
  const dropped: H5SourceBinding[] = [];
  for (const binding of conversation.h5_sources) {
    try {
      const record = await repositories.ensureRegistryRepository(
        binding.repository_id,
        { baseUrl: gitlabBaseUrl, ref: binding.branch },
      );
      const snapshot = await repositories.getPreparedSnapshot(record.id, binding.branch, binding.resolved_commit);
      items.push({ snapshot, role: 'component', mountPath: binding.mount_path });
      survivors.push(binding);
    } catch {
      dropped.push(binding);
    }
  }
  if (dropped.length > 0) {
    conversation.h5_sources = survivors;
    const droppedPrefixes = dropped.map((binding) => h5LimitationPrefix(binding.name, binding.key));
    conversation.source_limitations = [
      ...(conversation.source_limitations ?? []).filter(
        (value) => !droppedPrefixes.some((prefix) => value.startsWith(prefix)),
      ),
      ...dropped.map((binding) =>
        `${h5LimitationPrefix(binding.name, binding.key)}的本地快照已失效被清理，本次重组移除该挂载；如需对照请重新调用 prepare_h5_source。`
      ),
    ];
  }

  if (items.length === 0) {
    conversation.workspace_path = null;
    return null;
  }
  const workspacePath = items.length === 1
    ? items[0]!.snapshot.workspace_path
    : (await materializeMultiRepositorySnapshot({ snapshotRoot: snapshotDir, repositories: items })).workspace_path;
  conversation.workspace_path = workspacePath;
  return workspacePath;
}

/**
 * 把一个 H5 仓挂进会话：追加/幂等更新 h5_sources 与口径 limitation，随后重组工作区。
 * 同 key 同 commit 重挂幂等返回现状，不重复物化。
 */
export async function mountH5ToConversation(options: {
  conversation: ConversationRecord;
  rule: H5AppRule;
  commit: GitLabCommit;
  snapshot: RepositorySnapshot;
  repositories: RepositoryCapability;
  snapshotDir: string;
  gitlabBaseUrl: string;
  signal?: AbortSignal;
}): Promise<{ workspace_path: string; rematerialized: boolean }> {
  const { conversation, rule, commit, snapshot, repositories, snapshotDir, gitlabBaseUrl, signal } = options;
  const existing = (conversation.h5_sources ?? []).find((binding) => binding.key === rule.key);
  if (existing && existing.resolved_commit === commit.id && conversation.workspace_path) {
    return { workspace_path: conversation.workspace_path, rematerialized: false };
  }
  const prefix = h5LimitationPrefix(rule.name, rule.key);
  const limitation =
    `${prefix}挂载为 ${rule.branch} 分支 HEAD 快照（commit ${commit.id.slice(0, 8)}，`
    + `提交于 ${commit.committed_date ?? '未知时间'}），滚动发布无版本对齐，属近似现场，`
    + '请按问题时间核对分支提交历史后再下结论。';
  conversation.h5_sources = [
    ...(conversation.h5_sources ?? []).filter((binding) => binding.key !== rule.key),
    {
      key: rule.key,
      name: rule.name,
      repository_id: rule.repository_id,
      branch: rule.branch,
      resolved_commit: commit.id,
      committed_date: commit.committed_date,
      mount_path: `h5/${rule.key}`,
      bound_at: new Date().toISOString(),
    },
  ];
  conversation.source_limitations = [
    ...(conversation.source_limitations ?? []).filter((value) => !value.startsWith(prefix)),
    limitation,
  ];
  const workspacePath = await rematerializeWorkspaceWithH5({
    conversation, repositories, snapshotDir, gitlabBaseUrl, signal,
  });
  return { workspace_path: workspacePath ?? snapshot.workspace_path, rematerialized: true };
}
