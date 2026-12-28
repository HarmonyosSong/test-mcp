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

/** 判断一条 source_limitations 条目是否属于 H5 挂载（口径/状态），供 App 重绑等整体替换路径保留。 */
export function isH5SourceLimitation(value: string): boolean {
  return value.startsWith(H5_LIMITATION_PREFIX);
}

/** H5 绑定口径 limitation 文案：由绑定字段派生，挂载写入与重组补齐共用同一模板。 */
function h5BindingLimitation(binding: H5SourceBinding): string {
  return `${h5LimitationPrefix(binding.name, binding.key)}挂载为 ${binding.branch} 分支 HEAD 快照`
    + `（commit ${binding.resolved_commit.slice(0, 8)}，提交于 ${binding.committed_date ?? '未知时间'}），`
    + '滚动发布无版本对齐，属近似现场，请按问题时间核对分支提交历史后再下结论。';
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

  // App 重绑会整体替换 source_limitations（H5 口径随之丢失）：为每条存活绑定按绑定字段
  // 幂等补齐口径文案，保证「h5_sources 有条目 ⟺ 有挂载 ⟺ 有口径」——口径丢失比挂载丢失
  // 更隐蔽（模型会把近似现场当精确现场下结论）。
  if (survivors.length > 0) {
    conversation.source_limitations = [
      ...(conversation.source_limitations ?? []).filter(
        (value) => !survivors.some((binding) => value.startsWith(h5LimitationPrefix(binding.name, binding.key))),
      ),
      ...survivors.map(h5BindingLimitation),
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
    conversation.source_limitations = [
      ...(conversation.source_limitations ?? []).filter((value) => !value.startsWith(H5_REMATERIALIZE_FAILURE_PREFIX)),
      `${H5_REMATERIALIZE_FAILURE_PREFIX}：${message}；工作区可能缺少 H5 挂载，如需对照请重新调用 prepare_h5_source。`,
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
  // 先暂存旧状态：绑定变更只在重组成功后生效，失败整体恢复（rematerialize 对
  // h5_sources/source_limitations/workspace_path 只做整体重赋值，引用恢复即快照恢复）。
  const previousH5Sources = conversation.h5_sources ?? [];
  const previousLimitations = conversation.source_limitations ?? [];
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
  conversation.source_limitations = [
    ...previousLimitations.filter((value) => !value.startsWith(h5LimitationPrefix(rule.name, rule.key))),
    h5BindingLimitation(conversation.h5_sources[conversation.h5_sources.length - 1]!),
  ];
  try {
    const workspacePath = await rematerializeWorkspaceWithH5({
      conversation, repositories, snapshotDir, gitlabBaseUrl, signal,
    });
    return { workspace_path: workspacePath ?? snapshot.workspace_path, rematerialized: true };
  } catch (error) {
    conversation.h5_sources = previousH5Sources;
    conversation.source_limitations = previousLimitations;
    conversation.workspace_path = previousWorkspace;
    throw error;
  }
}
