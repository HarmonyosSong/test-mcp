import { z } from 'zod';

import { createTool } from '@mastra/core/tools';

import type { CompareSourceBinding, ConversationRecord } from '../domain/schemas.js';
import type { RunDiagnosisRoundOptions } from '../diagnosis/run-round.js';
import { rematerializeH5PreservingAppBinding } from './h5-source.js';
import { prepareConversationSource } from './prepare-source.js';
import { clearIncompleteSourceBinding } from './source-binding.js';
import type { LazySourceHolder } from './lazy-source.js';

/**
 * prepare_source：模型触发的源码快照绑定工具。
 *
 * 把现行"轮首固定钩子 + 日志补齐后 Runtime 重跑 source 阶段"的编排，
 * 换成模型自主决定何时绑定：内部仍走 resolvePromptSourceContext（提示词 +
 * 历史用户消息 + 日志观测 observation_context）→ version-registry → 快照物化，
 * 绑定成功后轮内热替换懒源码会话。歧义/缺上下文时返回缺口说明文本（不抛错），
 * 由模型决定先查日志、追问用户还是继续无源码分析。
 *
 * 对照端模式（跨端实现对比）：显式传与事故端不同的 platform 时，不触碰事故
 * scope，按"同版本优先、未登记按对照平台规则回落"绑定对照端快照到该平台对照
 * 槽位；此后源码工具传 target=平台名（compare 为指向最近对照端的兼容别名）或
 * Ontology 工具传 platform=平台名查阅对照端。各端各绑一次、互不顶掉，换绑不淘汰
 * 已登记观测（观测自带 source_context 身份）。
 */
export function createPrepareSourceTool(options: {
  conversation: ConversationRecord;
  bind: RunDiagnosisRoundOptions['createConversationSource'];
  holder: LazySourceHolder;
  /** 本轮用户消息原文；日志/平台提取的当前输入。 */
  content: string;
  /**
   * App 事故端绑定/换绑成功后、holder.bind 之前的 H5 重组钩子：
   * 已挂 H5（conversation.h5_sources 非空）时重组工作区保留 H5 挂载，
   * 由装配侧（run-round）注入 rematerializeWorkspaceWithH5 闭包；未配置则不动。
   */
  rematerializeH5?: () => Promise<string | null>;
  abortSignal?: AbortSignal;
}): ReturnType<typeof createTool> {
  const { conversation, bind, holder, content, abortSignal } = options;

  /**
   * App 绑定成功后保留 H5：委托共享钩子重组工作区；重组失败（App 侧快照恢复异常）
   * 记 limitation 并继续——H5 是附属挂载，不得拖垮 App 主绑定；
   * H5 条目自身的失效由重组内部降级移除。
   */
  async function rematerializeH5IfNeeded(): Promise<void> {
    if (!options.rematerializeH5) return;
    await rematerializeH5PreservingAppBinding(conversation, options.rematerializeH5);
  }

  /** D5：快照当前主绑定（主平台切换时降级用）；绑定不完整返回 null。 */
  function snapshotMainBinding(): CompareSourceBinding | null {
    const c = conversation;
    if (!c.platform || !c.workspace_path || !c.repository_id || !c.resolved_commit || !c.requested_ref) return null;
    return {
      platform: c.platform,
      product_line: c.product_line ?? null,
      form_factor: c.form_factor ?? null,
      version: c.version ?? null,
      build: c.build ?? null,
      workspace_path: c.workspace_path,
      repository_id: c.repository_id,
      repository_name: c.repository_name ?? c.repository_id,
      requested_ref: c.requested_ref,
      resolved_commit: c.resolved_commit,
      source_repositories: c.source_repositories ?? [],
      source_completeness: c.source_completeness ?? null,
      source_limitations: c.source_limitations ?? [],
      bound_at: new Date().toISOString(),
    };
  }

  /**
   * D5 主绑定切换一致性：主平台 A→B 时旧主端 A 降级写入 compare_sources[A] 并挂平台槽
   * （保住「各绑一次、任意查阅」）；新主端 B 的残留对照条目删除（B 端身份归主槽独占）。
   * 同平台重绑不降级，但同样清理该平台的残留对照条目。
   */
  async function applyMainSwitch(previous: CompareSourceBinding | null, newPlatform: 'harmony' | 'android' | 'ios'): Promise<void> {
    const map = { ...(conversation.compare_sources ?? {}) };
    if (map[newPlatform]) {
      delete map[newPlatform];
      await holder.release(newPlatform);
    }
    if (previous && previous.platform !== newPlatform) {
      map[previous.platform] = previous;
      await holder.bind(previous.workspace_path, previous.platform);
    }
    conversation.compare_sources = Object.keys(map).length > 0 ? map : null;
  }

  return createTool({
    id: 'prepare_source',
    description:
      '按用户描述与已确认的日志观测解析平台/产品线/形态/版本，绑定版本登记表中的只读源码快照。' +
      '需要查阅项目源码时调用；绑定成功后 read_project_file/search_project_text 等源码工具立即可用。' +
      '返回缺口说明时表示上下文不足：先查询关联日志或向用户追问，再重试。' +
      '多端查阅：显式传 platform（与主绑定平台不同）即绑定该端对照快照，各端各绑一次、互不顶掉；' +
      '同版本优先、未登记则回落最近已登记版本并标注；此后源码工具传 target=平台名（Ontology 工具传 platform=平台名）查阅该端。' +
      '主绑定端快照已绑定时，重复调用本工具绑主端会直接返回 already_bound（不再重复挂载），只有显式换版本/形态才重绑主端。' +
      '主绑定平台未确定时（无端信息查询、多端逻辑对比）：显式传 platform 直接把该端绑为主绑定端，' +
      '版本缺省回落最近已登记版本；此后再传另一 platform 即绑该端对照快照。' +
      '未传 version 时默认绑该产品线当前最新 Release 包（优先打包接口实时最新包，不可用时取登记表最新已登记版本；未指明 form_factor 默认 phone 手机线，平板/HD 传 pad）；只传两段版本（如 7.106）自动取该系列最新已登记小版本；默认版本非现场精确确认会在 limitations 标注。',
    inputSchema: z.object({
      hint: z.string().optional().describe('可选的补充说明（如用户刚确认的版本号），并入解析输入'),
      platform: z.enum(['harmony', 'android', 'ios']).optional().describe(
        '显式指定平台；主绑定平台已确定且与之不同时绑定为该端对照快照（主绑定 scope 不变），各端互不顶掉；' +
          '主绑定平台未确定时直接把该端绑为主绑定端（无端信息查询、多端对比的首端），绕过文本解析；' +
          '与主绑定平台相同或缺省时：主槽已绑定且无新版本/形态变化直接返回 already_bound，否则走主绑定解析流程',
      ),
      version: z.string().optional().describe(
        '配合 platform 使用指定对照端/显式端版本；缺省时优先主绑定版本号，未登记则按目标平台规则回落',
      ),
      form_factor: z.enum(['phone', 'pad', 'universal']).optional().describe(
        '端形态（手机/平板）；文本解析出的形态有误时显式纠正（如事故实为手机端却绑到平板仓），缺省沿用会话值',
      ),
    }),
    execute: async (args) => {
      abortSignal?.throwIfAborted();
      if (!bind) {
        return {
          status: 'unavailable',
          limitation: '源码快照服务未配置，本轮无法查阅源码；可继续知识检索与日志分析。',
        };
      }

      // 对照端分支：事故平台已确定且显式指定了不同平台。
      const incidentPlatform = conversation.platform;
      if (args.platform && incidentPlatform && args.platform !== incidentPlatform) {
        return bindCompareSlot(args.platform, args.version);
      }

      // 主端防重复换绑：主槽已绑定时，只有显式指定不同版本/形态才允许重绑主端；
      // 普通重复绑定立即返回 already_bound，避免重复物化快照（也不影响对照端分支）。
      if (incidentPlatform && conversation.workspace_path && holder.bound("incident")) {
        const versionChanged = Boolean(args.version?.trim() && args.version.trim() !== conversation.version);
        const formChanged = Boolean(args.form_factor && args.form_factor !== (conversation.form_factor ?? undefined));
        if (!versionChanged && !formChanged) {
          return {
            status: 'already_bound',
            platform: incidentPlatform,
            version: conversation.version ?? null,
            form_factor: conversation.form_factor ?? null,
            workspace_path: conversation.workspace_path,
            main_binding_already_bound: true,
            limitation: `事故/主绑定端（${incidentPlatform}${conversation.version ? ` ${conversation.version}` : ''}）源码快照已绑定，无需重复换绑。需要对照其他端时请传不同的 platform（如 platform="android" 或 platform="ios"）绑定对照快照，之后用 target=平台名（读/搜工具）或 platform=平台名（Ontology 工具）查阅该端。`,
          };
        }
      }

      // 显式指定分支：事故平台未定时，platform 参数作为直接绑定目标（无端信息查询、
      // 多端规则对比的首绑端）——文本里有多个平台时文本解析必然歧义失败，这条路是
      // 模型唯一能主动推进的绑定方式。绑上后该端即事故端，再传另一 platform 自动走对照端。
      // 事故平台已定且模型显式传了同平台+版本/形态时同走此路：按显式参数重绑事故端——
      // 模型按「换版本重试」指引操作或纠正形态误判时，显式参数不得被文本解析路径静默忽略。
      if (args.platform && (!incidentPlatform || (args.platform === incidentPlatform && (!!args.version?.trim() || !!args.form_factor)))) {
        return bindExplicitSlot(args.platform, args.version, args.form_factor ?? null);
      }

      const extractInput = args.hint ? `${content}\n${args.hint}` : content;
      // D5：文本重解析可能换主平台，先快照旧主绑定供降级。
      const previousMain = snapshotMainBinding();
      await prepareConversationSource(conversation, extractInput, bind, abortSignal, { explicit: true });

      const workspacePath = conversation.workspace_path;
      if (!workspacePath) {
        return {
          status: 'unresolved',
          platform: conversation.platform ?? null,
          product_line: conversation.product_line ?? null,
          version: conversation.version ?? null,
          build: conversation.build ?? null,
          source_limitations: conversation.source_limitations,
          limitation: '源码绑定所需上下文暂未唯一确定。先查询关联日志确认平台/版本，或向用户追问后重试。',
        };
      }

      await rematerializeH5IfNeeded();
      if (conversation.platform) await applyMainSwitch(previousMain, conversation.platform);
      await holder.bind(conversation.workspace_path ?? workspacePath, 'incident', conversation.platform ?? undefined);
      return {
        status: 'bound',
        platform: conversation.platform ?? null,
        product_line: conversation.product_line ?? null,
        form_factor: conversation.form_factor ?? null,
        version: conversation.version ?? null,
        build: conversation.build ?? null,
        repositories: (conversation.source_repositories ?? []).map((repository) => ({
          repository_id: repository.repository_id,
          resolved_commit: repository.resolved_commit,
          mount_path: repository.mount_path,
        })),
        source_completeness: conversation.source_completeness ?? null,
        source_limitations: conversation.source_limitations,
      };
    },
  });

  /**
   * 显式平台绑定：事故平台未定时，把模型指定的平台直接绑为事故端。
   * 跳过文本解析（多平台文本必然歧义）；产品线/形态沿用会话已有值（可为空，
   * 由版本登记表按缺省规则解析），版本缺省取会话值再回落最近已登记版本。
   */
  async function bindExplicitSlot(
    platform: 'harmony' | 'android' | 'ios',
    requestedVersion?: string,
    /** 显式形态纠正：缺省（null）沿用会话值。 */
    explicitFormFactor: 'phone' | 'pad' | 'universal' | null = null,
  ): Promise<Record<string, unknown>> {
    const { conversation, bind, holder, abortSignal } = options;
    if (!bind) {
      return { status: 'unavailable', limitation: '源码快照服务未配置，无法绑定源码。' };
    }
    const version = requestedVersion?.trim() || conversation.version || null;
    const formFactor = explicitFormFactor ?? conversation.form_factor;
    try {
      const source = await bind({
        platform,
        // 与解析器同一规则：产品线未指明默认学而思（老会话可能尚无 product_line）。
        productLine: conversation.product_line ?? 'xueersi',
        formFactor,
        version,
        build: null,
        signal: abortSignal,
      });
      if (!source.workspace_path) {
        return {
          status: 'unresolved',
          platform,
          version,
          limitation: `${platform} ${version ?? '最近已登记版本'} 未解析出可用快照；可换版本重试，或继续无源码分析。`,
        };
      }
      // 与 prepareConversationSource 成功路径同构：先写 scope，再并入绑定结果。
      // D5：先快照旧主绑定——显式换主平台时旧端降级进平台槽。
      const previousMain = snapshotMainBinding();
      clearIncompleteSourceBinding(conversation);
      // 显式纠正的形态也要落会话：bind 返回不含 scope 字段时，残留的错误形态不得留存。
      Object.assign(conversation, { platform, version, form_factor: formFactor });
      Object.assign(conversation, source);
      await rematerializeH5IfNeeded();
      await applyMainSwitch(previousMain, platform);
      await holder.bind(conversation.workspace_path!, 'incident', platform);
      return {
        status: 'bound',
        explicit: true,
        platform: conversation.platform ?? null,
        product_line: conversation.product_line ?? null,
        form_factor: conversation.form_factor ?? null,
        version: conversation.version ?? null,
        build: conversation.build ?? null,
        repositories: (conversation.source_repositories ?? []).map((repository) => ({
          repository_id: repository.repository_id,
          resolved_commit: repository.resolved_commit,
          mount_path: repository.mount_path,
        })),
        source_completeness: conversation.source_completeness ?? null,
        source_limitations: conversation.source_limitations,
        usage: '已按显式指定的平台绑定主绑定端快照（未经文本解析）；需要查阅其他端时再调 prepare_source 传另一个 platform，各端各绑一次、互不顶掉。',
      };
    } catch (error) {
      abortSignal?.throwIfAborted();
      const message = error instanceof Error ? error.message : '未知错误';
      return {
        status: 'unresolved',
        platform,
        version,
        limitation: `${platform} 快照绑定失败：${message}。可换版本/平台重试，或继续无源码分析。`,
      };
    }
  }

  /** 绑定对照端快照：写入 conversation.compare_sources[platform]，主绑定 scope 一字不动；各端互不顶掉。 */
  async function bindCompareSlot(
    platform: 'harmony' | 'android' | 'ios',
    requestedVersion?: string,
  ): Promise<Record<string, unknown>> {
    const { conversation, bind, holder, abortSignal } = options;
    if (!bind) {
      return { status: 'unavailable', limitation: '源码快照服务未配置，无法绑定对照端。' };
    }
    if (!conversation.product_line) {
      return {
        status: 'unresolved',
        limitation: '产品线尚未确定，无法选择对照端仓库；先通过日志或追问确认产品线（学而思/学家云）。',
      };
    }
    const version = requestedVersion?.trim() || conversation.version || null;
    try {
      const source = await bind({
        platform,
        productLine: conversation.product_line,
        formFactor: conversation.form_factor,
        version,
        build: null,
        signal: abortSignal,
      });
      if (!source.workspace_path || !source.repository_id || !source.resolved_commit || !source.requested_ref) {
        return {
          status: 'unresolved',
          limitation: `对照端 ${platform} ${version ?? ''} 未解析出可用快照；可换版本重试或继续主绑定端分析。`,
        };
      }
      const binding: CompareSourceBinding = {
        platform,
        product_line: source.product_line ?? conversation.product_line,
        form_factor: source.form_factor ?? conversation.form_factor,
        version: source.version ?? version,
        build: source.build ?? null,
        workspace_path: source.workspace_path,
        repository_id: source.repository_id,
        repository_name: source.repository_name ?? source.repository_id,
        requested_ref: source.requested_ref,
        resolved_commit: source.resolved_commit,
        source_repositories: source.source_repositories ?? [],
        source_completeness: source.source_completeness ?? null,
        source_limitations: source.source_limitations ?? [],
        bound_at: new Date().toISOString(),
      };
      // 多平台槽位：按平台 key 写入，其他端条目原样保留（互不顶掉）。
      conversation.compare_sources = { ...(conversation.compare_sources ?? {}), [platform]: binding };
      await holder.bind(source.workspace_path, platform);
      return {
        status: 'bound_compare',
        compare: {
          platform,
          product_line: binding.product_line,
          form_factor: binding.form_factor,
          version: binding.version,
          build: binding.build,
          repositories: binding.source_repositories.map((repository) => ({
            repository_id: repository.repository_id,
            resolved_commit: repository.resolved_commit,
            mount_path: repository.mount_path,
          })),
          source_completeness: binding.source_completeness,
          source_limitations: binding.source_limitations,
        },
        main_binding: {
          platform: conversation.platform,
          version: conversation.version,
          build: conversation.build,
        },
        bound_platforms: Object.keys(conversation.compare_sources),
        usage: `对照端 ${platform} 快照已绑定：源码工具（read_project_file/search_project_text 等）传 target="${platform}" 查阅该端实现；` +
          '省略 target 默认主绑定端。其他已绑对照端不受影响，可继续传别的 platform 绑定更多端。' +
          '对比结论引用 ev-ID 时必须标注所属平台与版本；对照端版本与主绑定版本不一致时按「邻近版本参考」表述。',
      };
    } catch (error) {
      abortSignal?.throwIfAborted();
      const message = error instanceof Error ? error.message : '未知错误';
      return {
        status: 'unresolved',
        limitation: `对照端 ${platform} 快照绑定失败：${message}。可继续主绑定端分析，或换平台/版本重试。`,
      };
    }
  }
}
