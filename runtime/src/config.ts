import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';

import { z } from 'zod';
import { UCENTER_DEFAULT_BASE_URL } from './capabilities/ucenter.js';

const booleanFromEnv = z
  .string()
  .optional()
  .transform((value) => value === 'true');

/** Unset/empty defaults to true; only explicit false/0 disables. */
const booleanFromEnvDefaultTrue = z
  .string()
  .optional()
  .transform((value) => {
    if (value === undefined || value.trim() === '') return true;
    const normalized = value.trim().toLowerCase();
    return normalized !== 'false' && normalized !== '0' && normalized !== 'off' && normalized !== 'no';
  });

function findRepositoryRoot(): string {
  let directory = resolve(fileURLToPath(new URL('.', import.meta.url)));
  while (true) {
    if (existsSync(resolve(directory, 'skills')) && existsSync(resolve(directory, 'mcp_server'))) return directory;
    const parent = resolve(directory, '..');
    if (parent === directory) return process.cwd();
    directory = parent;
  }
}

const repositoryRoot = findRepositoryRoot();

function loadProjectEnv(): void {
  const path = resolve(repositoryRoot, '.env');
  if (!existsSync(path)) return;
  for (const line of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!match || process.env[match[1]] !== undefined) continue;
    const value = match[2].replace(/^(['"])(.*)\1$/, '$2');
    process.env[match[1]] = value;
  }
}

loadProjectEnv();

/** Non-secret Compass A2A defaults. Mirrored in `.env.example`; Token stays empty there. */
export const A2A_CONFIG_DEFAULTS = {
  baseUrl: 'https://dev-agent-fz.speiyou.com',
  clientId: 'xesapp-agent',
  waitSeconds: 600,
} as const;

export const runtimeConfigSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.coerce.number().int().min(1).max(65535).default(8000),
  dataRoot: z.string().optional(),
  dataDir: z.string().optional(),
  databaseUrl: z.string().default(''),
  webDist: z.string().default('web/dist'),
  serveWeb: booleanFromEnv,
  legacyConversationsFile: z.string().optional(),
  legacyRepositoriesFile: z.string().optional(),
  legacySnapshotDir: z.string().optional(),
  modelConfigFile: z.string().optional(),
  knowledgeQueryLog: z.string().optional(),
  caseArchiveDir: z.string().optional(),
  mastraObservabilityDir: z.string().optional(),
  projectRoot: z.string().default(repositoryRoot),
  knowledgeRoot: z.string().default('knowledge'),
  knowledgeRetrievalMode: z.string().optional(),
  knowledgePreviewStrategy: z.string().optional(),
  corsOrigins: z.array(z.string()).default([
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5174',
    'https://localhost:5174',
    'https://127.0.0.1:5174',
  ]),
  mcpCommand: z.string().default('uv'),
  codeIndexCommand: z.string().trim().default(''),
  codeIndexCacheDir: z.string().default('.data/codebase-memory'),
  codeIndexFile: z.string().default('code-index/index.jsonl'),
  codeIndexScopeFile: z.string().default('code-index/version-scope.json'),
  codeIndexMode: z.enum(['fast','builtin']).default('fast'),
  stringFlowEnabled: booleanFromEnv,
  codeIndexTransport: z.enum(['stdio', 'cli']).default('stdio'),
  codeIndexTimeoutSeconds: z.coerce.number().int().min(5).max(600).default(90),
  skillsDir: z.string().default(resolve(repositoryRoot, 'skills')),
  snapshotDir: z.string().optional(),
  /** jadx 可执行文件路径（反编译快照内三方 SDK 二进制用）；缺省按 PATH 查找。 */
  jadxPath: z.string().trim().default('jadx'),
  versionRegistryRoot: z.string().default('version-registry'),
  /** 分发平台 Release 包索引（仓库内置 gzip 产物，随镜像分发）；文件缺失时按无索引降级。 */
  distIndexFile: z.string().default('dist-index/release-index.json.gz'),
  gitlabBaseUrl: z.string().default('https://git.100tal.com'),
  gitlabToken: z.string().default(''),
  gitlabTimeoutMs: z.coerce.number().int().min(100).max(600_000).default(180_000),
  packageGitSecret: z.string().default(''),
  packageGitBaseUrl: z.string().default('https://store.speiyou.com'),
  /** 本地 git mirror 根目录；缺省 = mirror 链路整体关闭，快照准备回落 archive-only。 */
  mirrorDir: z.string().default(''),
  /** 快照 GC（分层配额清理 workspaces 下的组合/单仓/derived；mirror 层不清）。 */
  snapshotGcEnabled: booleanFromEnvDefaultTrue,
  /** 会话保护窗口：窗口内有活动的会话引用的快照一律豁免清理。 */
  snapshotGcProtectHours: z.coerce.number().int().min(1).max(24 * 365).default(72),
  snapshotGcMultiQuotaMb: z.coerce.number().int().min(0).default(4096),
  snapshotGcRepoQuotaMb: z.coerce.number().int().min(0).default(6144),
  snapshotGcDerivedQuotaMb: z.coerce.number().int().min(0).default(2048),
  /** 定时清理间隔；0 = 仅服务启动时清理一次。 */
  snapshotGcIntervalHours: z.coerce.number().int().min(0).max(24 * 30).default(6),
  maxConcurrentFollowups: z.coerce.number().int().min(0).max(100).default(4),
  maxConcurrentRuns: z.coerce.number().int().min(1).max(100).default(4),
  investigationMaxSeconds: z.coerce.number().int().min(10).max(3_600).default(900),
  investigationMaxRemoteCalls: z.coerce.number().int().min(0).max(10).default(4),
  /** 历史回放字符预算：超出后从最早的消息开始丢弃（最新一条永远保留）。 */
  historyBudgetChars: z.coerce.number().int().min(2_000).max(200_000).default(24_000),
  /** 循环内上下文压缩：估算上下文超过该 token 数时触发清理/钳制/摘要。 */
  contextEvictionEnabled: booleanFromEnvDefaultTrue,
  contextEvictionBudgetTokens: z.coerce.number().int().min(16_000).max(400_000).default(70_000),
  runMode: z.enum(['local', 'server']).default('server'),
  publicBaseUrl: z.string().default(''),
  appPrefix: z.string().default('/xesapp-agent'),
  ssoBaseUrl: z.string().default(''),
  ssoAppId: z.string().default(''),
  ssoAppKey: z.string().default(''),
  /** eval-lab 服务令牌（本地 eval-mcp 带 Bearer 直连生产 API）；空 = 通道关闭。 */
  evalServiceToken: z.string().default(''),
  /** eval-lab 题库播种层目录（镜像内置，生产空卷首启自动恢复题库）；空 = 不播种，本地行为零变化。 */
  evalSeedDir: z.string().default(''),
  /** 线上评测服务地址（origin+appPrefix）：本地「从线上同步」拉取单副本用；空 = 同步端点报未配置。 */
  evalRemoteBaseUrl: z.string().default(''),
  a2aBaseUrl: z.string().default(A2A_CONFIG_DEFAULTS.baseUrl),
  a2aClientId: z.string().default(A2A_CONFIG_DEFAULTS.clientId),
  a2aToken: z.string().default(''),
  a2aWaitSeconds: z.coerce.number().int().min(1).max(3_600).default(A2A_CONFIG_DEFAULTS.waitSeconds),
  a2aMaxOutputChars: z.coerce.number().int().min(1_000).max(200_000).default(12_000),
  a2aDebugEnabled: booleanFromEnv,
  mastraObservabilityConsole: booleanFromEnvDefaultTrue,
  /** 0 = keep full observability text; positive = max chars per text field. */
  mastraObservabilityPreviewChars: z.coerce.number().int().min(0).max(2_000_000).default(0),
  /** Opik 远程观测：设 OPIK_URL_OVERRIDE 即启用；可再显式 HARMONY_AGENT_OPIK_ENABLED=false 关掉。 */
  opikUrlOverride: z.string().default(''),
  opikProjectName: z.string().default('troubleshoot-odyssey'),
  opikApiKey: z.string().default(''),
  opikWorkspace: z.string().default(''),
  opikEnabled: booleanFromEnvDefaultTrue,
  /**
   * Opik 测评 SSE 专用 Bearer Token。
   * 空 = 入口关闭（删掉/清空并重启即可让 Opik 调不通）。
   */
  opikEvalToken: z.string().default(''),
  yachEnabled: booleanFromEnv,
  yachAppKey: z.string().default(''),
  yachAppSecret: z.string().default(''),
  yachCliPath: z.string().default('yach-cli'),
  yachRobotId: z.string().default(''),
  /** 机器人在群里的显示名；群聊历史注入前据此过滤机器人自身消息（可逗号分隔多个）。 */
  yachBotName: z.string().default('培优问题排查助手'),
  /** 群/私聊 → 会话 ID 映射的落盘文件：重启后同群同学员的追问仍能找回原会话。 */
  yachSessionMappingFile: z.string().optional(),
  /** 知音楼轮次的 admission 等待上限（秒）：acquire 失败排队等待，超时回复「系统繁忙」。 */
  yachAdmissionWaitSeconds: z.coerce.number().int().min(1).max(3600).default(600),
  /** 重启对账失联阈值（分钟）：sent 协查 updated_at 超过该时长判定失联转 expired；
   *  缺省 max(a2aWaitSeconds×2, 30 分钟)。 */
  consultationReconcileTimeoutMinutes: z.coerce.number().int().min(1).max(1440).optional(),
  /** 学员编号通过内网 UCenter 查档案（lookup_learner）。 */
  ucenterBaseUrl: z.string().default(UCENTER_DEFAULT_BASE_URL),
  ucenterTimeoutMs: z.coerce.number().int().min(100).max(60_000).default(10_000),
  /** 独立 log-mcp HTTP 入口；空字符串表示本轮不尝试挂载。 */
  logMcpUrl: z.string().default('http://127.0.0.1:8766/mcp'),
  logMcpBearerToken: z.string().default(''),
  logMcpTimeoutMs: z.coerce.number().int().min(1_000).max(600_000).default(60_000),
  /** cloudlearn-devtools API MCP；URL+Token 均非空才挂载模拟登录窄工具。 */
  apiMcpUrl: z.string().default(''),
  apiMcpToken: z.string().default(''),
  /** 私有 COS：四要素齐全才启用 Token 二维码上传。 */
  cosSecretId: z.string().default(''),
  cosSecretKey: z.string().default(''),
  cosRegion: z.string().default(''),
  cosBucket: z.string().default(''),
  cosPrefix: z.string().default('troubleshoot-odyssey/test'),
  cosSignedUrlTtlSeconds: z.coerce.number().int().min(60).max(3_600).default(900),
  /** 使用统计日报目标群；空则不推送。 */
  usageDigestGroupId: z.string().default(''),
  usageDigestCron: z.string().default('0 10 * * *'),
  usageDigestTz: z.string().default('Asia/Shanghai'),
  usageDigestLinkPic: z.string().default(''),
  /** 宙斯线上问题列表（评测源数据）；产品固定学而思 APP=129。 */
  zeusOnlineBugBaseUrl: z
    .string()
    .default('https://flow.speiyou.cn/cloudstream/thirdApi/getZeusOnlineBugThird'),
  zeusOnlineBugAuth: z.string().default(''),
  zeusOnlineBugMode: z.string().default('testMode'),
  zeusOnlineBugProductId: z.coerce.number().int().positive().default(129),
  zeusOnlineBugTimeoutMs: z.coerce.number().int().min(1_000).max(120_000).default(15_000),
});

export type RuntimeConfig = Omit<
  z.infer<typeof runtimeConfigSchema>,
  | 'dataRoot'
  | 'dataDir'
  | 'legacyConversationsFile'
  | 'legacyRepositoriesFile'
  | 'legacySnapshotDir'
  | 'modelConfigFile'
  | 'knowledgeQueryLog'
  | 'caseArchiveDir'
  | 'mastraObservabilityDir'
  | 'snapshotDir'
  | 'yachSessionMappingFile'
  | 'consultationReconcileTimeoutMinutes'
> & {
  authMode: 'local' | 'sso';
  dataRoot: string;
  dataDir: string;
  legacyConversationsFile: string;
  legacyRepositoriesFile: string;
  legacySnapshotDir: string;
  modelConfigFile: string;
  knowledgeQueryLog: string;
  caseArchiveDir: string;
  mastraObservabilityDir: string;
  snapshotDir: string;
  yachSessionMappingFile: string;
  consultationReconcileTimeoutMinutes: number;
};

function optionalEnvPath(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

export function loadRuntimeConfig(env: NodeJS.ProcessEnv = process.env): RuntimeConfig {
  const config = runtimeConfigSchema.parse({
    host: env.HARMONY_MASTRA_HOST,
    port: env.HARMONY_MASTRA_PORT,
    dataRoot: optionalEnvPath(env.HARMONY_AGENT_DATA_ROOT),
    dataDir: optionalEnvPath(env.HARMONY_MASTRA_DATA_DIR),
    databaseUrl: env.HARMONY_MASTRA_DATABASE_URL,
    webDist: env.HARMONY_MASTRA_WEB_DIST,
    serveWeb: env.HARMONY_MASTRA_SERVE_WEB,
    legacyConversationsFile: optionalEnvPath(env.HARMONY_MASTRA_LEGACY_CONVERSATIONS_FILE),
    legacyRepositoriesFile: optionalEnvPath(env.HARMONY_MASTRA_LEGACY_REPOSITORIES_FILE),
    legacySnapshotDir: optionalEnvPath(env.HARMONY_MASTRA_LEGACY_SNAPSHOT_DIR),
    modelConfigFile: optionalEnvPath(env.HARMONY_AGENT_MODEL_CONFIG_FILE),
    knowledgeQueryLog: optionalEnvPath(env.HARMONY_AGENT_KNOWLEDGE_QUERY_LOG),
    caseArchiveDir: optionalEnvPath(env.HARMONY_AGENT_KNOWLEDGE_CASES_DIR),
    mastraObservabilityDir: optionalEnvPath(env.HARMONY_AGENT_MASTRA_OBSERVABILITY_DIR),
    projectRoot: env.HARMONY_MASTRA_PROJECT_ROOT,
    knowledgeRoot: env.HARMONY_AGENT_KNOWLEDGE_ROOT,
    knowledgeRetrievalMode: env.HARMONY_AGENT_KNOWLEDGE_RETRIEVAL_MODE,
    knowledgePreviewStrategy: env.HARMONY_AGENT_KNOWLEDGE_PREVIEW_STRATEGY,
    corsOrigins: env.HARMONY_AGENT_CORS_ORIGINS?.split(',').map((value) => value.trim()).filter(Boolean),
    mcpCommand: env.HARMONY_MASTRA_MCP_COMMAND,
    codeIndexCommand: env.HARMONY_AGENT_CODE_INDEX_COMMAND,
    codeIndexCacheDir: env.HARMONY_AGENT_CODE_INDEX_CACHE,
    codeIndexFile: env.HARMONY_AGENT_CODE_INDEX_FILE,
    codeIndexScopeFile: env.HARMONY_AGENT_CODE_INDEX_SCOPE_FILE,
    codeIndexMode: env.HARMONY_AGENT_CODE_INDEX_MODE,
    stringFlowEnabled: env.HARMONY_AGENT_STRING_FLOW_ENABLED,
    codeIndexTransport: env.HARMONY_AGENT_CODE_INDEX_TRANSPORT,
    codeIndexTimeoutSeconds: env.HARMONY_AGENT_CODE_INDEX_TIMEOUT_SECONDS,
    skillsDir: env.HARMONY_MASTRA_SKILLS_DIR,
    snapshotDir: optionalEnvPath(env.HARMONY_MASTRA_SNAPSHOT_DIR),
    jadxPath: env.HARMONY_AGENT_JADX_PATH,
    versionRegistryRoot: env.HARMONY_AGENT_VERSION_REGISTRY_ROOT,
    distIndexFile: env.HARMONY_AGENT_DIST_INDEX_FILE,
    gitlabBaseUrl: env.HARMONY_AGENT_GITLAB_BASE_URL,
    gitlabToken: env.HARMONY_AGENT_GITLAB_TOKEN ?? env.ANALYSIS_GIT_TOKEN,
    gitlabTimeoutMs: env.HARMONY_AGENT_GITLAB_TIMEOUT_MS,
    packageGitSecret: env.HARMONY_AGENT_PACKAGE_GIT_SECRET,
    packageGitBaseUrl: env.HARMONY_AGENT_PACKAGE_GIT_BASE_URL,
    mirrorDir: env.HARMONY_AGENT_MIRROR_DIR,
    snapshotGcEnabled: env.HARMONY_AGENT_SNAPSHOT_GC_ENABLED,
    snapshotGcProtectHours: env.HARMONY_AGENT_SNAPSHOT_GC_PROTECT_HOURS,
    snapshotGcMultiQuotaMb: env.HARMONY_AGENT_SNAPSHOT_GC_MULTI_QUOTA_MB,
    snapshotGcRepoQuotaMb: env.HARMONY_AGENT_SNAPSHOT_GC_REPO_QUOTA_MB,
    snapshotGcDerivedQuotaMb: env.HARMONY_AGENT_SNAPSHOT_GC_DERIVED_QUOTA_MB,
    snapshotGcIntervalHours: env.HARMONY_AGENT_SNAPSHOT_GC_INTERVAL_HOURS,
    maxConcurrentFollowups: env.HARMONY_AGENT_MAX_CONCURRENT_FOLLOWUPS,
    maxConcurrentRuns: env.HARMONY_AGENT_MAX_CONCURRENT_RUNS,
    investigationMaxSeconds: env.HARMONY_AGENT_INVESTIGATION_MAX_SECONDS,
    investigationMaxRemoteCalls: env.HARMONY_AGENT_INVESTIGATION_MAX_REMOTE_CALLS,
    historyBudgetChars: env.HARMONY_AGENT_HISTORY_BUDGET_CHARS,
    contextEvictionEnabled: env.HARMONY_AGENT_CONTEXT_EVICTION_ENABLED,
    contextEvictionBudgetTokens: env.HARMONY_AGENT_CONTEXT_EVICTION_BUDGET_TOKENS,
    runMode: env.HARMONY_AGENT_RUN_MODE || undefined,
    publicBaseUrl: env.HARMONY_AGENT_PUBLIC_BASE_URL,
    appPrefix: env.HARMONY_AGENT_APP_PREFIX,
    ssoBaseUrl: env.HARMONY_AGENT_SSO_BASE_URL,
    ssoAppId: env.HARMONY_AGENT_SSO_APP_ID,
    ssoAppKey: env.HARMONY_AGENT_SSO_APP_KEY,
    evalServiceToken: env.EVAL_SERVICE_TOKEN ?? '',
    evalSeedDir: env.HARMONY_AGENT_EVAL_SEED_DIR ?? '',
    evalRemoteBaseUrl: env.EVAL_REMOTE_BASE_URL ?? '',
    a2aBaseUrl: env.HARMONY_AGENT_A2A_BASE_URL,
    a2aClientId: env.HARMONY_AGENT_A2A_CLIENT_ID,
    a2aToken: env.HARMONY_AGENT_A2A_TOKEN,
    a2aWaitSeconds: env.HARMONY_AGENT_A2A_WAIT_SECONDS,
    a2aMaxOutputChars: env.HARMONY_AGENT_A2A_MAX_OUTPUT_CHARS,
    a2aDebugEnabled: env.HARMONY_AGENT_A2A_DEBUG_ENABLED,
    mastraObservabilityConsole: env.HARMONY_AGENT_MASTRA_OBSERVABILITY_CONSOLE,
    mastraObservabilityPreviewChars: env.HARMONY_AGENT_MASTRA_OBSERVABILITY_PREVIEW_CHARS,
    opikUrlOverride: env.OPIK_URL_OVERRIDE,
    opikProjectName: env.OPIK_PROJECT_NAME,
    opikApiKey: env.OPIK_API_KEY,
    opikWorkspace: env.OPIK_WORKSPACE ?? env.OPIK_WORKSPACE_NAME,
    opikEnabled: env.HARMONY_AGENT_OPIK_ENABLED,
    opikEvalToken: env.HARMONY_AGENT_OPIK_EVAL_TOKEN,
    yachEnabled: env.HARMONY_AGENT_YACH_ENABLED,
    yachAppKey: env.HARMONY_AGENT_YACH_APP_KEY ?? env.YACH_APP_KEY,
    yachAppSecret: env.HARMONY_AGENT_YACH_APP_SECRET ?? env.YACH_APP_SECRET,
    yachCliPath: env.HARMONY_AGENT_YACH_CLI_PATH,
    yachRobotId: env.HARMONY_AGENT_YACH_ROBOT_ID ?? env.YACH_ROBOT_ID,
    yachBotName: env.HARMONY_AGENT_YACH_BOT_NAME ?? env.YACH_BOT_NAME,
    yachSessionMappingFile: optionalEnvPath(env.HARMONY_AGENT_YACH_SESSION_MAPPING_FILE),
    yachAdmissionWaitSeconds: env.HARMONY_AGENT_YACH_ADMISSION_WAIT_SECONDS,
    consultationReconcileTimeoutMinutes: env.HARMONY_AGENT_CONSULTATION_RECONCILE_TIMEOUT_MINUTES,
    ucenterBaseUrl: env.HARMONY_AGENT_UCENTER_BASE_URL,
    ucenterTimeoutMs: env.HARMONY_AGENT_UCENTER_TIMEOUT_MS,
    logMcpUrl: env.LOG_MCP_URL || defaultLogMcpUrl(env),
    logMcpBearerToken: env.LOG_MCP_BEARER_TOKEN,
    logMcpTimeoutMs: env.LOG_MCP_CLIENT_TIMEOUT_MS,
    apiMcpUrl: env.API_MCP_URL,
    apiMcpToken: env.API_MCP_TOKEN,
    cosSecretId: env.COS_SECRET_ID,
    cosSecretKey: env.COS_SECRET_KEY,
    cosRegion: env.COS_REGION,
    cosBucket: env.COS_BUCKET,
    cosPrefix: env.COS_PREFIX,
    cosSignedUrlTtlSeconds: env.COS_SIGNED_URL_TTL_SECONDS,
    usageDigestGroupId: env.HARMONY_AGENT_USAGE_DIGEST_GROUP_ID,
    usageDigestCron: env.HARMONY_AGENT_USAGE_DIGEST_CRON,
    usageDigestTz: env.HARMONY_AGENT_USAGE_DIGEST_TZ,
    usageDigestLinkPic: env.HARMONY_AGENT_USAGE_DIGEST_LINK_PIC,
    zeusOnlineBugBaseUrl: env.HARMONY_AGENT_ZEUS_ONLINE_BUG_BASE_URL,
    zeusOnlineBugAuth: env.HARMONY_AGENT_ZEUS_ONLINE_BUG_AUTH,
    zeusOnlineBugMode: env.HARMONY_AGENT_ZEUS_ONLINE_BUG_MODE,
    zeusOnlineBugProductId: env.HARMONY_AGENT_ZEUS_ONLINE_BUG_PRODUCT_ID,
    zeusOnlineBugTimeoutMs: env.HARMONY_AGENT_ZEUS_ONLINE_BUG_TIMEOUT_MS,
  });
  const projectRoot = resolve(repositoryRoot, config.projectRoot);
  const fromRoot = (path: string) => resolve(projectRoot, path);
  const dataRoot = fromRoot(config.dataRoot || '.data');
  const underDataRoot = (override: string | undefined, segment: string) =>
    override ? fromRoot(override) : resolve(dataRoot, segment);
  const dataDir = underDataRoot(config.dataDir, 'mastra');
  const publicBaseUrl = config.publicBaseUrl.replace(/\/+$/, '');
  const ssoBaseUrl = config.ssoBaseUrl.replace(/\/+$/, '');
  let appPrefix = (config.appPrefix || '/xesapp-agent').trim() || '/xesapp-agent';
  if (!appPrefix.startsWith('/')) appPrefix = `/${appPrefix}`;
  appPrefix = appPrefix.replace(/\/+$/, '') || '/xesapp-agent';
  const corsOrigins = [...config.corsOrigins];
  if (publicBaseUrl && !corsOrigins.includes(publicBaseUrl)) {
    corsOrigins.push(publicBaseUrl);
  }
  const a2aBaseUrl = config.a2aBaseUrl.replace(/\/+$/, '');
  const authMode = config.runMode === 'local' ? 'local' : 'sso';
  if (config.a2aDebugEnabled && config.runMode !== 'local') {
    throw new Error('A2A debug provider requires HARMONY_AGENT_RUN_MODE=local');
  }
  if (config.a2aDebugEnabled && !config.a2aToken.trim()) {
    throw new Error('A2A debug provider requires a non-empty local HARMONY_AGENT_A2A_TOKEN');
  }
  const cosValues = [
    config.cosSecretId.trim(),
    config.cosSecretKey.trim(),
    config.cosRegion.trim(),
    config.cosBucket.trim(),
  ];
  if (cosValues.some(Boolean) && !cosValues.every(Boolean)) {
    throw new Error('COS requires COS_SECRET_ID, COS_SECRET_KEY, COS_REGION and COS_BUCKET together');
  }
  // COS 未启用时 region/bucket/prefix 的形态校验不生效：无效默认值不应击穿启动。
  const cosEnabled = cosValues.every(Boolean);
  if (cosEnabled && !/^[a-z]+(?:-[a-z0-9]+)+$/.test(config.cosRegion.trim())) {
    throw new Error('COS_REGION must be a COS region identifier');
  }
  if (cosEnabled && !/^[a-z0-9][a-z0-9-]*-[0-9]+$/.test(config.cosBucket.trim())) {
    throw new Error('COS_BUCKET must use BucketName-APPID format');
  }
  const cosPrefix = config.cosPrefix.trim().replace(/^\/+|\/+$/g, '') || 'troubleshoot-odyssey/test';
  if (cosEnabled && !cosPrefix.split('/').every((part) => /^[A-Za-z0-9_-]+$/.test(part))) {
    throw new Error('COS_PREFIX must contain safe nonempty path segments');
  }
  if (config.apiMcpToken.trim() && !config.apiMcpUrl.trim()) {
    throw new Error('API_MCP_URL is required when API_MCP_TOKEN is configured');
  }
  return {
    ...config,
    projectRoot,
    dataRoot,
    dataDir,
    webDist: fromRoot(config.webDist),
    legacyConversationsFile: underDataRoot(config.legacyConversationsFile, 'conversations.json'),
    legacyRepositoriesFile: underDataRoot(config.legacyRepositoriesFile, 'repositories.json'),
    legacySnapshotDir: underDataRoot(config.legacySnapshotDir, 'workspaces'),
    modelConfigFile: underDataRoot(config.modelConfigFile, 'model-config.json'),
    knowledgeQueryLog: underDataRoot(config.knowledgeQueryLog, 'knowledge-queries.jsonl'),
    caseArchiveDir: underDataRoot(config.caseArchiveDir, 'knowledge-cases'),
    yachSessionMappingFile: underDataRoot(config.yachSessionMappingFile, 'yach-session-mapping.json'),
    mastraObservabilityDir: config.mastraObservabilityDir
      ? fromRoot(config.mastraObservabilityDir)
      : resolve(dataDir, 'observability'),
    knowledgeRoot: fromRoot(config.knowledgeRoot),
    skillsDir: fromRoot(config.skillsDir),
    codeIndexCacheDir: config.codeIndexCacheDir === '.data/codebase-memory'
      ? resolve(dataRoot, 'codebase-memory')
      : fromRoot(config.codeIndexCacheDir),
    codeIndexFile: fromRoot(config.codeIndexFile),
    codeIndexScopeFile: fromRoot(config.codeIndexScopeFile),
    snapshotDir: underDataRoot(config.snapshotDir, 'workspaces'),
    versionRegistryRoot: fromRoot(config.versionRegistryRoot),
    distIndexFile: fromRoot(config.distIndexFile),
    gitlabBaseUrl: (config.gitlabBaseUrl.trim() || 'https://git.100tal.com').replace(/\/+$/, ''),
    gitlabToken: config.gitlabToken.trim(),
    mirrorDir: config.mirrorDir.trim(),
    snapshotGcEnabled: Boolean(config.snapshotGcEnabled),
    snapshotGcProtectHours: config.snapshotGcProtectHours,
    snapshotGcMultiQuotaMb: config.snapshotGcMultiQuotaMb,
    snapshotGcRepoQuotaMb: config.snapshotGcRepoQuotaMb,
    snapshotGcDerivedQuotaMb: config.snapshotGcDerivedQuotaMb,
    snapshotGcIntervalHours: config.snapshotGcIntervalHours,
    databaseUrl: config.databaseUrl || `file:${resolve(dataDir, 'runtime.db')}`,
    host: config.runMode === 'local' ? '127.0.0.1' : config.host,
    authMode,
    publicBaseUrl,
    appPrefix,
    ssoBaseUrl,
    corsOrigins,
    a2aBaseUrl,
    a2aClientId: config.a2aClientId.trim() || A2A_CONFIG_DEFAULTS.clientId,
    a2aToken: config.a2aToken.trim(),
    a2aDebugEnabled: Boolean(config.a2aDebugEnabled),
    mastraObservabilityConsole: Boolean(config.mastraObservabilityConsole),
    opikUrlOverride: config.opikUrlOverride.trim().replace(/\/+$/, ''),
    opikProjectName: config.opikProjectName.trim() || 'troubleshoot-odyssey',
    opikApiKey: config.opikApiKey.trim(),
    opikWorkspace: config.opikWorkspace.trim(),
    // 有 URL 且未显式关闭时启用；无 URL 时即使 enabled 也不挂 exporter。
    opikEnabled: Boolean(config.opikEnabled) && Boolean(config.opikUrlOverride.trim()),
    opikEvalToken: config.opikEvalToken.trim(),
    contextEvictionEnabled: Boolean(config.contextEvictionEnabled),
    yachEnabled: Boolean(config.yachEnabled),
    yachAppKey: config.yachAppKey.trim(),
    yachAppSecret: config.yachAppSecret.trim(),
    yachCliPath: config.yachCliPath.trim() || 'yach-cli',
    yachRobotId: config.yachRobotId.trim(),
    yachBotName: config.yachBotName.trim() || '培优问题排查助手',
    consultationReconcileTimeoutMinutes: config.consultationReconcileTimeoutMinutes
      ?? Math.max(Math.ceil((config.a2aWaitSeconds * 2) / 60), 30),
    ucenterBaseUrl: (config.ucenterBaseUrl.trim() || UCENTER_DEFAULT_BASE_URL).replace(/\/+$/, ''),
    ucenterTimeoutMs: config.ucenterTimeoutMs,
    logMcpUrl: normalizeLogMcpUrl(config.logMcpUrl),
    logMcpBearerToken: config.logMcpBearerToken.trim(),
    apiMcpUrl: normalizeLogMcpUrl(config.apiMcpUrl),
    apiMcpToken: config.apiMcpToken.trim(),
    cosSecretId: config.cosSecretId.trim(),
    cosSecretKey: config.cosSecretKey.trim(),
    cosRegion: config.cosRegion.trim(),
    cosBucket: config.cosBucket.trim(),
    cosPrefix,
    usageDigestGroupId: config.usageDigestGroupId.trim(),
    usageDigestCron: config.usageDigestCron.trim() || '0 10 * * *',
    usageDigestTz: config.usageDigestTz.trim() || 'Asia/Shanghai',
    usageDigestLinkPic: config.usageDigestLinkPic.trim(),
  };
}

export function cosUploadEnabled(config: Pick<
  RuntimeConfig,
  'cosSecretId' | 'cosSecretKey' | 'cosRegion' | 'cosBucket'
>): boolean {
  return Boolean(
    config.cosSecretId
    && config.cosSecretKey
    && config.cosRegion
    && config.cosBucket,
  );
}

function defaultLogMcpUrl(env: NodeJS.ProcessEnv): string {
  const host = (env.LOG_MCP_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const port = (env.LOG_MCP_PORT || '8766').trim() || '8766';
  return `http://${host}:${port}/mcp`;
}

function normalizeLogMcpUrl(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  return trimmed.replace(/\/+$/, '');
}

export function compassA2AClientConfig(config: Pick<RuntimeConfig, 'a2aBaseUrl' | 'a2aClientId' | 'a2aToken' | 'a2aWaitSeconds'>) {
  return {
    baseUrl: config.a2aBaseUrl,
    clientId: config.a2aClientId,
    token: config.a2aToken,
    waitSeconds: config.a2aWaitSeconds,
  };
}
