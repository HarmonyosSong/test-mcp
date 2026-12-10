import { Hono } from 'hono';
import { serveStatic } from '@hono/node-server/serve-static';
import { cors } from 'hono/cors';
import { chmod, readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { RuntimeConfig } from './config.js';
import { compassA2AClientConfig } from './config.js';
import { createMastra } from './mastra.js';
import { migrateLegacyObservabilityDirs } from './observability/conversation-span-file-exporter.js';
import { createRuntimeDatabase } from './migration/legacy.js';
import { createConversationRoutes } from './http/conversations.js';
import { createAuthRoutes } from './http/auth.js';
import { ProductStore } from './product/store.js';
import { ModelConfiguration } from './model/configuration.js';
import { createModelRoutes } from './http/models.js';
import { createUsageModule, USAGE_API_MOUNT, type UsageModule } from './usage/index.js';
import {
  BUG_EVAL_API_MOUNT,
  createBugEvaluationModule,
  type BugEvaluationModule,
} from './bug-evaluation/index.js';
import { EVAL_LAB_API_MOUNT, createEvalLabModule, type EvalLabModule } from './eval-lab/index.js';
import { RepositoryCapability, SnapshotNotReadyError } from './capabilities/repository.js';
import { CapabilityMcp } from './capabilities/mcp.js';
import { loadCodeIndexScopeSummary } from './capabilities/code-index-scope.js';
import { SkillRegistry } from './diagnosis/skills.js';
import { DiagnosisAgent } from './diagnosis/agent.js';
import {
  CODE_INDEX_MCP_TOOL_NAMES,
  CODE_CATALOG_MCP_TOOL_NAMES,
  LOG_MCP_TOOL_NAMES,
  MODEL_CONTEXT_WINDOWS,
  MODEL_PRICES,
  REPOSITORY_MCP_TOOL_NAMES,
} from './model/metadata.js';
import { redactSensitiveText } from './security/redaction.js';
import {
  LocalIdentityProvider,
  SSOIdentityProvider,
  requireIdentity,
  type AuthVariables,
  type IdentityProvider,
} from './auth/index.js';
import { isYachImConfigured, YachChannel } from './channels/yach/index.js';
import { InMemoryRunAdmission, type RunAdmission } from './orchestration/admission.js';
import { InMemoryAgentSlotRegistry } from './orchestration/agent-slot-registry.js';
import {
  COMPASS_A2A_AGENT_CARD_PATH,
  CompassA2AClient,
  isCompassA2AConfigured,
} from './capabilities/compass-a2a.js';
import { CompassSlotAdapter } from './capabilities/compass-slot.js';
import { createCompassA2ADebugRoutes } from './capabilities/compass-a2a-debug.js';
import { VersionRegistry, type VersionRegistryRepository } from './capabilities/version-registry.js';
import { GitLabArchiveClient, GitLabArchiveError } from './capabilities/gitlab-archive.js';
import { ArchiveSnapshotError } from './capabilities/archive-snapshot.js';
import {
  materializeMultiRepositorySnapshot,
  MultiRepositorySnapshotError,
} from './capabilities/multi-repository-snapshot.js';
import { RepositoryGitError } from './capabilities/repository.js';
import { VersionRegistryError } from './capabilities/version-registry.js';
import { resolveVersionSource } from './capabilities/version-source.js';
import { gitlabCloneUrl, materializeMirrorSnapshot } from './capabilities/mirror.js';
import { loadAppPackageRules, type PackageGitResult } from './capabilities/package-git-info.js';
import { DistIndex } from './capabilities/dist-index.js';
import { materializeComponentSnapshots, packageExactRepoIdsOf, resolvePlatformComponents } from './capabilities/component-resolution.js';
import type { BoundSourceContext } from './capabilities/source-binding.js';

export interface RuntimeApp {
  app: Hono<{ Variables: AuthVariables }>;
  mastra: ReturnType<typeof createMastra>;
  store: ProductStore;
  modelConfiguration: ModelConfiguration;
  repositories: RepositoryCapability;
  versionRegistry: VersionRegistry;
  capabilities: CapabilityMcp;
  skills: SkillRegistry;
  diagnosisAgent: DiagnosisAgent;
  admission: RunAdmission;
  slotRegistry: InMemoryAgentSlotRegistry;
  identityProvider: IdentityProvider;
  yachChannel: YachChannel | null;
  usageModule: UsageModule;
  bugEvaluationModule: BugEvaluationModule;
  evalLabModule: EvalLabModule;
}

export async function createRuntimeApp(config: RuntimeConfig): Promise<RuntimeApp> {
  const mastra = createMastra(config);
  let storeForCleanup: ProductStore | undefined;
  try {
    const database = createRuntimeDatabase(config);
    const store = new ProductStore(database);
    storeForCleanup = store;
    await store.initialize();
    if (config.databaseUrl.startsWith('file:')) {
      await chmod(fileURLToPath(new URL(config.databaseUrl)), 0o600);
    }
    const modelConfiguration = new ModelConfiguration({ filePath: config.modelConfigFile });
    await modelConfiguration.initialize();
    // Repository metadata is reconstructed from the version registry per process;
    // legacy user-registered rows must not become a source-selection input.
    const repositories = new RepositoryCapability({ snapshotDir: config.snapshotDir });
    const versionRegistry = new VersionRegistry(config.versionRegistryRoot);
    await versionRegistry.load();
    // 分发平台 Release 索引（可选）：未登记版本的旁证来源，缺失时降级为无索引。
    const distIndex = await DistIndex.load(config.distIndexFile);
    const gitlabArchiveClient = config.gitlabToken
      ? new GitLabArchiveClient({
        baseUrl: config.gitlabBaseUrl,
        token: config.gitlabToken,
        timeoutMs: config.gitlabTimeoutMs,
      })
      : null;
    // packageGitInfo 接口探针：secret 存在才装配；登记表缺失归一为 [] 时探针空转（现状链）。
    const packageGit = config.packageGitSecret.trim()
      ? {
        rules: await loadAppPackageRules(resolve(config.projectRoot, 'runtime/contracts')),
        secret: config.packageGitSecret.trim(),
        baseUrl: config.packageGitBaseUrl,
        gitlabOrigin: config.gitlabBaseUrl,
        cache: new Map<string, PackageGitResult>(),
      }
      : undefined;
    const capabilities = new CapabilityMcp(config);
    const skills = new SkillRegistry(config.skillsDir);
    await skills.load();
    if (config.mastraObservabilityConsole) {
      // 历史观测目录（仅日期）启动时统一升级为 年月日_时分秒_会话ID。
      await migrateLegacyObservabilityDirs(config.mastraObservabilityDir).catch(() => 0);
    }
    const diagnosisAgent = new DiagnosisAgent(
      modelConfiguration,
      skills,
      mastra,
      undefined,
      config.historyBudgetChars,
      {
        enabled: config.contextEvictionEnabled,
        budgetTokens: config.contextEvictionBudgetTokens,
        offloadDir: resolve(config.dataDir, 'evidence-offload'),
      },
      loadCodeIndexScopeSummary(resolve(config.codeIndexScopeFile)),
    );
    const admission = new InMemoryRunAdmission(config.maxConcurrentRuns);
    const slotRegistry = new InMemoryAgentSlotRegistry();
    if (isCompassA2AConfigured(config.a2aToken)) {
      const compass = new CompassA2AClient(compassA2AClientConfig(config));
      slotRegistry.register({
        slot: {
          slotId: 'compass',
          agentCardUrl: new URL(COMPASS_A2A_AGENT_CARD_PATH, `${config.a2aBaseUrl}/`).toString(),
          role: 'external',
          capabilities: ['frontend-investigation', 'h5-investigation', 'server-investigation'],
          authRef: 'runtime:a2aToken',
          timeoutMs: config.a2aWaitSeconds * 1000,
          maxOutputChars: config.a2aMaxOutputChars,
          evidenceMode: 'external_findings',
        },
        adapter: new CompassSlotAdapter(compass),
      });
    }
    const identityProvider: IdentityProvider =
      config.authMode === 'local'
        ? new LocalIdentityProvider({ publicBaseUrl: config.publicBaseUrl })
        : new SSOIdentityProvider({
            publicBaseUrl: config.publicBaseUrl,
            appPrefix: config.appPrefix,
            ssoBaseUrl: config.ssoBaseUrl,
            ssoAppId: config.ssoAppId,
            ssoAppKey: config.ssoAppKey,
          });

    const createConversationSource = async ({
      platform,
      productLine,
      formFactor,
      version,
      build,
      boundSource,
      signal,
    }: {
      platform: 'harmony' | 'android' | 'ios';
      productLine: 'xueersi' | 'xuejiayun' | null;
      formFactor: 'phone' | 'pad' | 'universal' | null;
      version: string | null;
      build: string | null;
      boundSource?: BoundSourceContext;
      signal?: AbortSignal;
    }) => {
      try {
        // approximate 只来自绑定链自身判定：探针降级注记不触发 versionFallback，
        // 登记表已登记 build 在接口故障期不丢失；boundSource 路径保持原口径。
        const versionSourceResult = boundSource
          ? {
            selection: {
              entry: { product_line: productLine, version },
              build: { build },
              repositories: boundSource.repositories.map((repository) => ({
                repository_id: repository.repository_name,
                ref: repository.requested_ref,
                expected_commit: repository.resolved_commit,
                role: repository.role,
                mount_path: repository.mount_path,
              })),
            },
            // Recompute component gaps, retaining any shell version mismatch.
            limitations: boundSource.limitations.filter((value) => /现场.*版本.*对照/.test(value)),
            approximate: boundSource.limitations.filter((value) => /现场.*版本.*对照/.test(value)).length > 0,
          }
          : await resolveVersionSource(versionRegistry, gitlabArchiveClient, {
            platform,
            productLine: productLine ?? undefined,
            formFactor: formFactor ?? undefined,
            version,
            build,
          }, signal, distIndex, packageGit);
        const { selection, limitations, approximate } = versionSourceResult;
        const versionFallback = approximate;
        const prepareRepository = async (registryRepository: VersionRegistryRepository) => {
          const repository = await repositories.ensureRegistryRepository(
            registryRepository.repository_id,
            { baseUrl: config.gitlabBaseUrl, ref: registryRepository.ref },
          );
          let snapshot;
          try {
            snapshot = await repositories.getPreparedSnapshot(repository.id, registryRepository.ref, registryRepository.expected_commit);
          } catch (error) {
            if (!(error instanceof SnapshotNotReadyError)) throw error;
            // mirror 优先：配置 mirrorDir 时先从本地 mirror 物化 worktree 快照，失败再回退 archive。
            if (config.mirrorDir) {
              try {
                snapshot = await materializeMirrorSnapshot({
                  mirrorDir: config.mirrorDir,
                  snapshotDir: config.snapshotDir,
                  repositoryId: registryRepository.repository_id,
                  recordId: repository.id,
                  cloneUrl: gitlabCloneUrl(config.gitlabBaseUrl, registryRepository.repository_id, config.gitlabToken),
                  commit: registryRepository.expected_commit,
                  requestedRef: registryRepository.ref,
                  signal,
                });
              } catch {
                snapshot = undefined;
              }
            }
            if (!snapshot) {
              if (!gitlabArchiveClient) {
                throw new RepositoryGitError(
                  `当前部署没有 ${registryRepository.repository_id}@${registryRepository.ref} 的本地快照，且未配置 HARMONY_AGENT_GITLAB_TOKEN（或 ANALYSIS_GIT_TOKEN），无法从 GitLab 下载源码`,
                  { cause: error },
                );
              }
              const { archive } = await gitlabArchiveClient.downloadArchive(registryRepository.repository_id, registryRepository.expected_commit, signal);
              snapshot = await repositories.prepareArchiveSnapshot(
                  repository.id,
                  registryRepository.ref,
                  registryRepository.expected_commit,
                  archive,
                );
            }
          }
          await store.saveSnapshot(snapshot);
          return { registryRepository, repository, snapshot };
        };
        const shellRepository = selection.repositories.find((item) => item.role === 'shell');
        if (!shellRepository) throw new RepositoryGitError('当前版本没有 shell 仓库');
        const shell = await prepareRepository(shellRepository);
        const snapshots = [shell];
        const { componentRepositories, limitations: resolveLimitations } = await resolvePlatformComponents({
          platform,
          shellWorkspacePath: shell.snapshot.workspace_path,
          selectionRepositories: selection.repositories,
          client: gitlabArchiveClient,
          gitlabBaseUrl: config.gitlabBaseUrl,
          contractsDir: resolve(config.projectRoot, 'runtime/contracts'),
          signal,
          // 接口 hit 时把接口精确注入的组件集合传入三分合并（跳过推断、防同仓双 commit）。
          packageExactRepoIds: packageExactRepoIdsOf(selection),
          distVersions: platform === 'android' && typeof selection.entry.version === 'string'
            ? distIndex?.androidModuleVersions({
              platform, productLine: productLine ?? undefined, formFactor: formFactor ?? undefined,
              version: selection.entry.version, build: selection.build.build ?? null,
            })
            : undefined,
        });
        limitations.push(...resolveLimitations);
        const materialized = await materializeComponentSnapshots({ componentRepositories, prepareRepository, signal });
        limitations.push(...materialized.limitations);
        snapshots.push(...materialized.snapshots);
        const sourceRepositories = snapshots.map(({ registryRepository, repository, snapshot }) => ({
          repository_id: repository.id,
          repository_name: repository.name,
          requested_ref: snapshot.requested_ref,
          resolved_commit: snapshot.resolved_commit,
          role: registryRepository.role,
          mount_path: registryRepository.mount_path ?? '',
        }));
        let workspacePath = shell.snapshot.workspace_path;
        if (snapshots.length > 1) {
          const composite = await materializeMultiRepositorySnapshot({
            snapshotRoot: config.snapshotDir,
            repositories: snapshots.map(({ registryRepository, snapshot }) => ({
              snapshot,
              role: registryRepository.role,
              mountPath: registryRepository.mount_path ?? '',
            })),
          });
          workspacePath = composite.workspace_path;
          // 死链符号链接（CocoaPods 构建产物常见）已跳过不复制——透出让诊断知晓快照与仓的差异。
          if (composite.skipped_symlinks?.length) {
            const list = composite.skipped_symlinks;
            limitations.push(`源码快照含 ${list.length} 条无法解析的符号链接（目标已删除的构建产物死链常见），已跳过：${list.slice(0, 5).join('、')}${list.length > 5 ? ` 等 ${list.length} 条` : ''}。`);
          }
        }
        // 鸿蒙是 monorepo：壳仓库即全量源码，没有组件概念；iOS/安卓才有组件挂载。
        const componentsApplicable = platform !== 'harmony';
        const missingComponents = componentsApplicable && snapshots.length === 1;
        const sourceCompleteness = limitations.length === 0 && !missingComponents
          ? 'complete' as const
          : 'partial' as const;
        return {
          workspace_path: workspacePath,
          repository_id: shell.repository.id,
          repository_name: shell.repository.name,
          requested_ref: shell.snapshot.requested_ref,
          resolved_commit: shell.snapshot.resolved_commit,
          source_repositories: sourceRepositories,
          source_completeness: sourceCompleteness,
          source_limitations: [
            ...(missingComponents ? ['当前仅绑定主工程，组件源码未挂载；具体缺口见下方。'] : []),
            ...limitations,
          ],
          platform,
          product_line: selection.entry.product_line,
          form_factor: formFactor,
          // Keep the incident scope intact when a comparison snapshot is used.
          version: version ?? selection.entry.version,
          build: build ?? (!versionFallback ? selection.build.build ?? null : null),
        };
      } catch (error) {
        if (error instanceof VersionRegistryError || error instanceof GitLabArchiveError || error instanceof ArchiveSnapshotError || error instanceof MultiRepositorySnapshotError) {
          throw new RepositoryGitError(error.message, { cause: error });
        }
        throw error;
      }
    };

    const root = new Hono<{ Variables: AuthVariables }>();
    root.onError((error, context) => {
      console.error(modelConfiguration.redact(redactSensitiveText(error.message)));
      return context.json({ detail: 'Internal Server Error' }, 500);
    });
    root.notFound((context) => context.json({ detail: 'Not Found' }, 404));
    root.use('*', cors({
      origin: config.corsOrigins,
      allowMethods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      allowHeaders: ['*', 'X-CSRF-Token', 'Content-Type', 'Accept'],
      credentials: true,
    }));

    const app = new Hono<{ Variables: AuthVariables }>().basePath(config.appPrefix);
    app.route('/', createAuthRoutes(identityProvider, config.authMode));
    app.get('/api/health', (context) =>
      context.json({
        status: 'ok',
        mode: modelConfiguration.enabled ? 'model' : 'demo',
        model: modelConfiguration.status().model_name,
        provider: modelConfiguration.status().provider_name,
      }),
    );
    // 服务令牌通道：仅当 EVAL_SERVICE_TOKEN 非空时开启，且只对 eval-lab 前缀生效。
    app.use('/api/*', requireIdentity(
      identityProvider,
      config.evalServiceToken
        ? { pathPrefix: EVAL_LAB_API_MOUNT, token: config.evalServiceToken }
        : undefined,
    ));
    app.get('/api/meta', async (context) => context.json({
      mode: modelConfiguration.enabled ? 'model' : 'demo',
      model: modelConfiguration.status().model_name,
      skills: skills.summaries(),
      mcp_tools: [
        ...REPOSITORY_MCP_TOOL_NAMES,
        ...CODE_CATALOG_MCP_TOOL_NAMES,
        ...(config.codeIndexCommand ? CODE_INDEX_MCP_TOOL_NAMES : []),
        ...(config.logMcpUrl ? [...LOG_MCP_TOOL_NAMES] : []),
      ],
      constraints: ['read-only', 'no-shell', 'no-code-changes', 'no-deveco-cli'],
      context_windows: MODEL_CONTEXT_WINDOWS,
      model_prices: MODEL_PRICES,
    }));
    app.route('/api', createConversationRoutes(store, diagnosisAgent, capabilities, modelConfiguration, {
      config,
      knowledgeQueryLog: config.knowledgeQueryLog,
      caseArchiveDir: config.caseArchiveDir,
      observabilityDir: config.mastraObservabilityDir,
      admission,
      slotRegistry,
      compassAvailable: isCompassA2AConfigured(config.a2aToken),
      investigationBudget: {
        maxSeconds: config.investigationMaxSeconds,
        maxRemoteCalls: config.investigationMaxRemoteCalls,
      },
      createConversationSource,
      // H5 仓挂载与 App 绑定共用快照设施；无 GitLab token 时整体降级（工具不装配）。
      h5Source: gitlabArchiveClient ? {
        client: gitlabArchiveClient,
        repositories,
        gitlabBaseUrl: config.gitlabBaseUrl,
        contractsDir: resolve(config.projectRoot, 'runtime/contracts'),
        snapshotDir: config.snapshotDir,
      } : undefined,
      decompileBinary: {
        jadxPath: config.jadxPath,
        // 反编译产物按内容哈希缓存，与快照同根（快照目录已在 dataRoot 下）。
        cacheRoot: resolve(config.snapshotDir, 'derived'),
      },
      opikEvalToken: config.opikEvalToken,
    }));
    app.route('/api', createModelRoutes(modelConfiguration));
    const usageModule = createUsageModule({ store, config });
    app.route(USAGE_API_MOUNT, usageModule.routes);
    const diagnosisRoundOptions = {
      knowledgeQueryLog: config.knowledgeQueryLog,
      caseArchiveDir: config.caseArchiveDir,
      slotRegistry,
      compassAvailable: isCompassA2AConfigured(config.a2aToken),
      investigationBudget: {
        maxSeconds: config.investigationMaxSeconds,
        maxRemoteCalls: config.investigationMaxRemoteCalls,
      },
      createConversationSource,
      h5Source: gitlabArchiveClient ? {
        client: gitlabArchiveClient,
        repositories,
        gitlabBaseUrl: config.gitlabBaseUrl,
        contractsDir: resolve(config.projectRoot, 'runtime/contracts'),
        snapshotDir: config.snapshotDir,
      } : undefined,
      decompileBinary: {
        jadxPath: config.jadxPath,
        cacheRoot: resolve(config.snapshotDir, 'derived'),
      },
    };
    const bugEvaluationModule = createBugEvaluationModule({
      client: database,
      config,
      productStore: store,
      diagnosisAgent,
      capabilities,
      modelConfiguration,
      admission,
      diagnosisOptions: diagnosisRoundOptions,
    });
    await bugEvaluationModule.store.initialize();
    app.route(BUG_EVAL_API_MOUNT, bugEvaluationModule.routes);

    // 评测实验室：题库 CRUD（写回 eval/datasets/*.yaml）+ 评测 run 管理 + badcase 导入（会话数据来自 ProductStore）。
    const evalLabModule = createEvalLabModule({
      config,
      // 镜像内置题库播种层：生产持久卷随容器重建为空时自动恢复题库；缺省空 = 不播种（本地行为零变化）。
      seedDir: config.evalSeedDir || undefined,
      listConversationData: () => store.listConversationData(),
      // 线上同步源：本地「从线上同步」按钮拉取单副本；未配置时端点报 400（生产容器无远端，天然关闭）。
      remoteSync: { baseUrl: config.evalRemoteBaseUrl, token: config.evalServiceToken },
      // 日志 fixture 捕获数据源：trace 主源（观测目录）+ offload 补充（超大结果）+ 真 log-mcp schema 快照。
      observabilityDir: config.mastraObservabilityDir,
      offloadDir: resolve(config.dataDir, 'evidence-offload'),
      logMcpUrl: config.logMcpUrl,
    });
    app.route(EVAL_LAB_API_MOUNT, evalLabModule.routes);

    if (config.serveWeb) {
      const webRoot = resolve(config.projectRoot, config.webDist);
      const appPrefix = config.appPrefix;
      // Vite emits absolute URLs like /xesapp-agent/assets/*.js. serveStatic joins
      // root + req.path, so strip the app prefix or it looks under web/dist/xesapp-agent/.
      app.use(
        '/assets/*',
        serveStatic({
          root: webRoot,
          rewriteRequestPath: (path) =>
            path.startsWith(appPrefix) ? path.slice(appPrefix.length) || '/' : path,
        }),
      );
      app.get('*', async (context) => {
        const path = context.req.path;
        if (path.includes('/api/') || path.includes('/auth/')) return context.notFound();
        try {
          return new Response(await readFile(resolve(webRoot, 'index.html')), {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          });
        } catch {
          return context.text('Web build not found. Run npm --prefix web run build.', 503);
        }
      });
    }

    if (config.a2aDebugEnabled) {
      root.route('/', createCompassA2ADebugRoutes({
        token: config.a2aToken,
        modelConfiguration,
      }));
    }
    root.route('/', app);
    const yachChannel = isYachImConfigured(config)
      ? new YachChannel({
        config,
        store,
        diagnosisAgent,
        capabilities,
        modelConfiguration,
        admission,
        // 与网页共用编排：否则 IM 只走 legacy，模型写了 next_action=external 也不会真调 Compass。
        diagnosisOptions: {
          knowledgeQueryLog: config.knowledgeQueryLog,
          caseArchiveDir: config.caseArchiveDir,
          slotRegistry,
          compassAvailable: isCompassA2AConfigured(config.a2aToken),
          investigationBudget: {
            maxSeconds: config.investigationMaxSeconds,
            maxRemoteCalls: config.investigationMaxRemoteCalls,
          },
          createConversationSource,
          // H5 仓挂载与 App 绑定共用快照设施；无 GitLab token 时整体降级（工具不装配）。
          h5Source: gitlabArchiveClient ? {
            client: gitlabArchiveClient,
            repositories,
            gitlabBaseUrl: config.gitlabBaseUrl,
            contractsDir: resolve(config.projectRoot, 'runtime/contracts'),
            snapshotDir: config.snapshotDir,
          } : undefined,
          decompileBinary: {
            jadxPath: config.jadxPath,
            cacheRoot: resolve(config.snapshotDir, 'derived'),
          },
        },
      })
      : null;
    return {
      app: root,
      mastra,
      store,
      modelConfiguration,
      repositories,
      versionRegistry,
      capabilities,
      skills,
      diagnosisAgent,
      admission,
      slotRegistry,
      identityProvider,
      yachChannel,
      usageModule,
      bugEvaluationModule,
      evalLabModule,
    };
  } catch (error) {
    await Promise.allSettled([
      ...(storeForCleanup ? [Promise.resolve().then(() => storeForCleanup!.close())] : []),
      Promise.resolve().then(() => mastra.getStorage()?.close()),
    ]);
    throw error;
  }
}
