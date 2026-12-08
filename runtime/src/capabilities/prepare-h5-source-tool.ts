import { z } from 'zod';

import { createTool } from '@mastra/core/tools';

import type { ConversationRecord } from '../domain/schemas.js';
import type { GitLabArchiveClient } from './gitlab-archive.js';
import { loadH5AppRules, mountH5ToConversation, prepareH5Snapshot, type H5AppRule } from './h5-source.js';
import type { LazySourceHolder } from './lazy-source.js';
import type { RepositoryCapability } from './repository.js';

/**
 * prepare_h5_source：App WebView 内嵌 H5 页面的源码按需挂载工具。
 *
 * 三个 H5 仓（绘本/磨耳朵/答题）均为 master 滚动发布、无 tag、无 App 版本对齐；
 * 挂载口径为分支 HEAD 快照（按 commit 寻址缓存，HEAD 没变零下载）。
 * 挂载成功后重组工作区（App 组合 + h5/<key> 挂载点）并经 LazySourceHolder 轮内热替换，
 * read_project_file/search_project_text 立即可用，可与 App 侧 JSBridge 实现对照。
 * 失败一律降级为说明文本返回，不抛错。
 */
export function createPrepareH5SourceTool(options: {
  conversation: ConversationRecord;
  holder: LazySourceHolder;
  saveConversation: (conversation: ConversationRecord) => Promise<void>;
  deps: {
    client: GitLabArchiveClient;
    repositories: RepositoryCapability;
    gitlabBaseUrl: string;
    contractsDir: string;
    snapshotDir: string;
  };
  abortSignal?: AbortSignal;
}): ReturnType<typeof createTool> {
  const { conversation, holder, saveConversation, deps, abortSignal } = options;
  return createTool({
    id: 'prepare_h5_source',
    description:
      '问题涉及 App 内 H5 页面时，把对应 H5 前端仓源码挂进当前诊断工作区（h5/<app>/ 目录），' +
      '与 App 侧 JSBridge 实现两端对照。' +
      '路由：english_book=英语绘本/绘本听书（云学习公共业务库 cloud_learning_h5）；' +
      'grinding_ear=磨耳朵 C 端；app_h5=通用答题 H5（新任务答题/个性化作业）；' +
      'oral_island=口语岛；learn_word=认字识字；dress_up_mall=换装商城（彼芯/素养虚拟商城）；ai_chat=小思AI（AI 聊天，亦称蛋君）。' +
      '口径：各仓均为滚动发布（无版本对齐），挂载取分支 HEAD 快照，返回提交时间——' +
      '按用户问题发生时间核对是否近似现场，结论按「近似现场」表述，不得当作精确现场版本。',
    inputSchema: z.object({
      app: z
        .enum(['english_book', 'grinding_ear', 'app_h5', 'oral_island', 'learn_word', 'dress_up_mall', 'ai_chat'])
        .describe(
          'H5 应用 key：english_book（英语绘本/绘本听书）/ grinding_ear（磨耳朵）/ app_h5（通用答题、任务答题、个性化作业）' +
            '/ oral_island（口语岛）/ learn_word（认字识字）/ dress_up_mall（换装商城、虚拟商城）/ ai_chat（小思AI、AI 聊天、蛋君）',
        ),
    }),
    execute: async (args) => {
      abortSignal?.throwIfAborted();
      // 登记文件读取必须走同一降级合同：缺失由 loadH5AppRules 归一为 []，
      // 语法错误/schema 校验失败在这里捕获成 unavailable——任何登记异常都不裸抛给模型。
      let rules: H5AppRule[];
      try {
        rules = await loadH5AppRules(deps.contractsDir);
      } catch (error) {
        abortSignal?.throwIfAborted();
        const message = error instanceof Error ? error.message : '未知错误';
        return {
          status: 'unavailable',
          limitation: `H5 仓登记文件（h5-apps.yaml）解析失败：${message}；本轮无法挂载 H5 源码，可继续 App 侧分析。`,
        };
      }
      const rule = rules.find((item) => item.key === args.app);
      if (!rule) {
        return {
          status: 'unavailable',
          limitation: `H5 仓登记缺失（h5-apps.yaml 未配置或无 ${args.app} 条目），本轮无法挂载 H5 源码；可继续 App 侧分析。`,
        };
      }
      try {
        const { commit, snapshot } = await prepareH5Snapshot({
          rule,
          client: deps.client,
          repositories: deps.repositories,
          gitlabBaseUrl: deps.gitlabBaseUrl,
          signal: abortSignal,
        });
        const { workspace_path } = await mountH5ToConversation({
          conversation,
          rule,
          commit,
          snapshot,
          repositories: deps.repositories,
          snapshotDir: deps.snapshotDir,
          gitlabBaseUrl: deps.gitlabBaseUrl,
          signal: abortSignal,
        });
        await holder.bind(workspace_path, 'incident', conversation.platform ?? undefined);
        await saveConversation(conversation);
        return {
          status: 'bound',
          app: rule.key,
          repository_id: rule.repository_id,
          resolved_commit: commit.id,
          committed_date: commit.committed_date,
          workspace_path,
          usage:
            `H5 源码已挂载到工作区 h5/${rule.key}/ 目录；滚动发布仓，口径为 ${rule.branch} 分支 HEAD 快照` +
            `（提交时间 ${commit.committed_date ?? '未知'}）——按问题发生时间核对是否近似现场。` +
            '可结合 App 侧代码对照 JSBridge 调用与接口约定。',
        };
      } catch (error) {
        abortSignal?.throwIfAborted();
        const message = error instanceof Error ? error.message : '未知错误';
        return {
          status: 'failed',
          limitation: `H5 仓「${rule.name}」挂载失败：${message}。可继续 App 侧分析或稍后重试。`,
        };
      }
    },
  });
}
