import { readFile, stat } from 'node:fs/promises';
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

/** H5 相关 limitation 的统一前缀，按「name(key)」识别同一条目以便替换/清理。 */
const H5_LIMITATION_PREFIX = 'H5 仓「';

function h5LimitationPrefix(name: string, key: string): string {
  return `${H5_LIMITATION_PREFIX}${name}」(${key})`;
}

/** 仅供读取层过滤历史落库里残留的 H5 前缀文案；运行期写路径不再写入或反查这些字符串。 */
function isLegacyH5Limitation(value: string): boolean {
  return value.startsWith(H5_LIMITATION_PREFIX);
}

/** H5 绑定口径 limitation 文案：由绑定字段派生，挂载写入与重组补齐共用同一模板。 */
function h5BindingLimitation(binding: H5SourceBinding): string {
  return `${h5LimitationPrefix(binding.name, binding.key)}为 ${binding.branch} HEAD 快照`
    + `（commit ${binding.resolved_commit.slice(0, 8)}，提交于 ${binding.committed_date ?? '未知时间'}），分支滚动发布非固定版本`;
}

/**
 * 对外有效的 source_limitations：App 侧事实 + 当前存活 H5 挂载口径。
 * H5 口径唯一真状态是结构化 h5_sources，这里单向派生展示文本，不再从字符串反推状态；
 * 同时过滤掉历史会话落库里遗留的旧 H5 文案，避免重复展示。
 */
export function effectiveSourceLimitations(
  conversation: { source_limitations?: readonly string[]; h5_sources?: readonly H5SourceBinding[] },
): string[] {
  const appOnly = (conversation.source_limitations ?? []).filter((value) => !isLegacyH5Limitation(value));
  return [...appOnly, ...(conversation.h5_sources ?? []).map(h5BindingLimitation)];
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
 * - H5 条目快照被清理则从 h5_sources 移除并记一次性失效事实，不阻塞。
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
    items.push({ snapshot, role: binding.role, mountPath: binding.mount_path, sourceSubdir: binding.source_subdir });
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
    // 一次性失效事实写入 App limitation（全串去重）；存活 H5 口径不写入此处，由读取层从 h5_sources 派生。
    const next = [...(conversation.source_limitations ?? [])];
    for (const binding of dropped) {
      const entry = `${h5LimitationPrefix(binding.name, binding.key)}本地快照已失效未挂载`;
      if (!next.includes(entry)) next.push(entry);
    }
    conversation.source_limitations = next;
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

/** H5 重组失败 limitation 的统一前缀，供重复失败时去重替换。 */
const H5_REMATERIALIZE_FAILURE_PREFIX = '已挂 H5 仓重组失败';

/**
 * App 绑定/轮首准备后的 H5 保留钩子统一封装：h5_sources 为空直接跳过；
 * 重组失败（App 侧快照恢复异常等）记 limitation 不阻断——H5 是附属挂载，不得拖垮主流程。
 */
export async function rematerializeH5PreservingAppBinding(
  conversation: ConversationRecord,
  rematerialize: () => Promise<string | null>,
): Promise<void> {
  if (!conversation.h5_sources?.length) return;
  try {
    await rematerialize();
  } catch (error) {
    const message = error instanceof Error ? error.message : '未知错误';
    const entry = `${H5_REMATERIALIZE_FAILURE_PREFIX}：${message}`;
    conversation.source_limitations = [
      ...(conversation.source_limitations ?? []).filter((value) => value !== entry),
      entry,
    ];
  }
}

/**
 * 校验工作区实际含该 H5 挂载。状态字段可能与工作区内容脱节
 * （轮首 App 重绑重写 workspace_path、上次挂载中途失败），幂等短路必须看实际内容：
 * - 单 H5 直用布局：工作区即该快照本体（快照按 commit 寻址，路径相等即内容在场）；
 * - 组合布局：挂载点目录存在即物化完成（组合路径由内容哈希寻址，同路径即同内容）。
 */
async function h5MountPresentInWorkspace(
  workspacePath: string,
  binding: H5SourceBinding,
  snapshot: RepositorySnapshot,
): Promise<boolean> {
  if (workspacePath === snapshot.workspace_path) return true;
  try {
    await stat(join(workspacePath, binding.mount_path));
    return true;
  } catch {
    return false;
  }
}

/**
 * 把一个 H5 仓挂进会话：追加/幂等更新 h5_sources 与口径 limitation，随后重组工作区。
 * 同 key 同 commit 且工作区实际含挂载时幂等返回现状，不重复物化。
 * 事务化：重组（含 App 侧条目恢复）失败时整体回滚，会话不留脏绑定。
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
  if (existing && existing.resolved_commit === commit.id && conversation.workspace_path
    && await h5MountPresentInWorkspace(conversation.workspace_path, existing, snapshot)) {
    return { workspace_path: conversation.workspace_path, rematerialized: false };
  }
  // 先暂存旧状态：重组失败时整体回滚 h5_sources 与 workspace_path（不动 App 侧 source_limitations）。
  const previousH5Sources = conversation.h5_sources ?? [];
  const previousWorkspace = conversation.workspace_path;
  conversation.h5_sources = [
    ...previousH5Sources.filter((binding) => binding.key !== rule.key),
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
  try {
    const workspacePath = await rematerializeWorkspaceWithH5({
      conversation, repositories, snapshotDir, gitlabBaseUrl, signal,
    });
    return { workspace_path: workspacePath ?? snapshot.workspace_path, rematerialized: true };
  } catch (error) {
    conversation.h5_sources = previousH5Sources;
    conversation.workspace_path = previousWorkspace;
    throw error;
  }
}
