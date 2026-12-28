import { activeTopic } from '../diagnosis/active-topic.js';
import { extractCurrentQuestion } from '../channels/yach/history.js';
import type { ConversationRecord } from '../domain/schemas.js';
import type { RunDiagnosisRoundOptions } from '../diagnosis/run-round.js';
import {
  isH5SourceLimitation,
  rematerializeH5PreservingAppBinding,
  rematerializeWorkspaceWithH5,
} from './h5-source.js';
import { PromptVersionContextError, resolvePromptSourceContext } from './prompt-version-context.js';
import { clearIncompleteSourceBinding, hasCompleteSourceBinding, needsIosComponents } from './source-binding.js';

/**
 * 绑定会话源码快照：
 * - explicit=false（轮首/协查 settle 兜底）：只补齐“尚未完整绑定”（或 iOS 壳缺组件）的绑定；
 *   已有完整绑定时原样保留，绝不匹配中文 limitation 文案清绑、绝不按正则猜用户换版本换绑。
 * - explicit=true（模型显式调用 prepare_source 工具且未走显式 platform/同端 already_bound 分支）：
 *   按当前提取文本解析目标 scope 并执行绑定（模型已明确表达绑定意图）。
 */
export async function prepareConversationSource(
  conversation: ConversationRecord,
  content: string,
  bind: RunDiagnosisRoundOptions['createConversationSource'],
  signal?: AbortSignal,
  options?: { explicit?: boolean },
): Promise<void> {
  if (!bind) return;
  clearIncompleteSourceBinding(conversation);
  const bound = hasCompleteSourceBinding(conversation);
  if (!options?.explicit && bound && !needsIosComponents(conversation)) return;
  const hadWorkspace = Boolean(conversation.workspace_path);
  try {
    const scope = resolvePromptSourceContext(extractCurrentQuestion(content), {
      ...conversation,
      // 模型显式调用 prepare_source 重绑时，允许目标与当前绑定不同（不触发 resolver 的已绑定一致性抛错），
      // 同时不预先清掉会话 workspace_path：bind 成功后才覆盖，失败时旧快照保持可用。
      ...(options?.explicit ? { workspace_path: null } : {}),
      promptHistory: activeTopic(conversation.messages).userTexts.map(extractCurrentQuestion),
    });
    if (!scope) return;
    if (!scope.platform) return;
    const source = await bind({
      platform: scope.platform, productLine: scope.productLine, formFactor: scope.formFactor,
      version: scope.version, build: scope.build,
      ...(bound ? { boundSource: { repositories: conversation.source_repositories, limitations: conversation.source_limitations } } : {}),
      signal,
    });
    // bind 成功才一次性合并 scope 与绑定结果，失败时已有 workspace 的平台/版本字段不被半途改写。
    Object.assign(conversation, scope, source);
  } catch (error) {
    signal?.throwIfAborted();
    if (!hadWorkspace) {
      const resolved = (() => {
        try {
          return resolvePromptSourceContext(extractCurrentQuestion(content), { ...conversation, promptHistory: [] });
        } catch { return null; }
      })();
      if (resolved) {
        Object.assign(conversation, {
          ...(resolved.platform ? { platform: resolved.platform } : {}),
          ...(resolved.productLine ? { product_line: resolved.productLine } : {}),
          ...(resolved.formFactor ? { form_factor: resolved.formFactor } : {}),
          ...(resolved.version ? { version: resolved.version } : {}),
        });
      }
    }
    // 整体替换只换绑定类条目：H5 挂载口径（独立槽位）必须保留，否则失败窗口期口径静默丢失。
    const preserved = (conversation.source_limitations ?? []).filter(isH5SourceLimitation);
    if (error instanceof PromptVersionContextError) {
      conversation.source_limitations = [...preserved, '源码绑定所需上下文暂未唯一确定，本轮先查询关联日志或追问缺失信息。'];
    } else {
      conversation.source_limitations = [...preserved, `源码快照暂未绑定：${error instanceof Error ? error.message : String(error)}。本轮先查询关联日志，补齐范围后可用 prepare_source 显式重试。`];
    }
  }
}

/**
 * 轮首源码准备：仅在尚未完整绑定时做首次最佳努力预绑（歧义/缺口写进 limitations），
 * 已绑定的主端/对照端快照原样恢复由后续 holder.bind 完成，轮首不再按正则猜版本纠正换绑；
 * H5 挂载幂等恢复（防完整性清理或 App 重绑丢失已挂 H5）。
 */
export async function prepareRoundStartSource(options: {
  conversation: ConversationRecord;
  content: string;
  bind: RunDiagnosisRoundOptions['createConversationSource'];
  h5?: Pick<NonNullable<RunDiagnosisRoundOptions['h5Source']>, 'repositories' | 'snapshotDir' | 'gitlabBaseUrl'>;
  signal?: AbortSignal;
}): Promise<void> {
  const { conversation, content, bind, h5, signal } = options;
  await prepareConversationSource(conversation, content, bind, signal);
  if (!h5) return;
  await rematerializeH5PreservingAppBinding(conversation, () =>
    rematerializeWorkspaceWithH5({
      conversation,
      repositories: h5.repositories,
      snapshotDir: h5.snapshotDir,
      gitlabBaseUrl: h5.gitlabBaseUrl,
      signal,
    }));
}
