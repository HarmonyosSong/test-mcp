import type { ConversationRecord, SourceRepositoryBinding } from '../domain/schemas.js';

type SourceBindingState = Pick<
  ConversationRecord,
  | 'workspace_path'
  | 'repository_id'
  | 'repository_name'
  | 'requested_ref'
  | 'resolved_commit'
  | 'source_repositories'
  | 'source_completeness'
  | 'source_limitations'
>;

export type BoundSourceContext = {
  repositories: SourceRepositoryBinding[];
  limitations: string[];
};

/** Upgrade older shell-only iOS conversations without switching their shell commit. */
export function needsIosComponents(value: SourceBindingState & { platform: ConversationRecord['platform'] }): boolean {
  return value.platform === 'ios' && hasCompleteSourceBinding(value)
    && !value.source_repositories.some((repository) => repository.role === 'component');
}

/** A source workspace is usable only after Runtime has recorded its identity. */
export function hasCompleteSourceBinding(value: SourceBindingState): boolean {
  if (!value.workspace_path || !value.repository_id || !value.resolved_commit) return false;
  const repositories = value.source_repositories ?? [];
  // Active Runtime bindings always carry the shell entry (and any mounted
  // components) so legacy workspace-only records cannot re-enter the product path.
  if (repositories.length === 0) return false;

  const shell = repositories.find((repository) => repository.role === 'shell');
  return Boolean(
    shell &&
    shell.repository_id === value.repository_id &&
    shell.resolved_commit === value.resolved_commit &&
    repositories.every(validRepositoryBinding),
  );
}

export function clearIncompleteSourceBinding(value: SourceBindingState): void {
  if (hasCompleteSourceBinding(value)) return;
  value.workspace_path = null;
  value.repository_id = null;
  value.repository_name = null;
  value.requested_ref = null;
  value.resolved_commit = null;
  value.source_repositories = [];
  value.source_completeness = null;
  value.source_limitations = [];
}

function validRepositoryBinding(value: SourceRepositoryBinding): boolean {
  return Boolean(
    value.repository_id &&
    value.repository_name &&
    value.requested_ref &&
    value.resolved_commit &&
    value.role &&
    typeof value.mount_path === 'string',
  );
}

/** 绑定字段清单：prepare/settle 兜底可写，其余写者不碰；冲突合并按字段判定。 */
export const BINDING_FIELDS = [
  'workspace_path', 'repository_id', 'repository_name', 'requested_ref', 'resolved_commit',
  'platform', 'product_line', 'form_factor', 'version', 'build',
  'source_repositories', 'h5_sources', 'compare_sources', 'source_completeness', 'source_limitations',
] as const;

type BindingField = (typeof BINDING_FIELDS)[number];
export type BindingSnapshot = Pick<ConversationRecord, BindingField>;

export function pickBindingSnapshot(conversation: ConversationRecord): BindingSnapshot {
  const snapshot = {} as Record<BindingField, unknown>;
  for (const field of BINDING_FIELDS) snapshot[field] = conversation[field];
  return structuredClone(snapshot) as BindingSnapshot;
}

/** Start the new incident unbound unless the user explicitly requests continuity. */
export function resetTopicBinding(conversation: ConversationRecord, question: string): void {
  if (/(?:沿用|继续用|复用)(?:刚才|之前|上次|同一|上一个)?的?(?:版本|源码|快照)|版本不变/.test(question)
      && !/(?:不|别|勿|不要)(?:再)?(?:沿用|继续用|复用)/.test(question)) return;
  conversation.workspace_path = null;
  clearIncompleteSourceBinding(conversation);
  conversation.h5_sources = [];
  conversation.compare_sources = null;
  conversation.platform = null;
  conversation.version = null;
  conversation.build = null;
  conversation.product_line = null;
  conversation.form_factor = null;
}
