import { serve } from '@hono/node-server';
import { loadRuntimeConfig } from './config.js';
import { createRuntimeApp } from './app.js';
import { isCompassA2AConfigured } from './capabilities/compass-a2a.js';
import { runSnapshotGc } from './capabilities/snapshot-gc.js';
import { integrationInfo } from './observability/integration-log.js';
import { drainHttpServer } from './shutdown.js';

const config = loadRuntimeConfig();
const { app, mastra, store, capabilities, yachChannel, usageModule } = await createRuntimeApp(config);

// 快照 GC：启动时清一次 + 定时清理（仅生产入口挂接；createRuntimeApp 不挂，测试不触发真实清理）。
// 活跃保护由保护窗口天然覆盖（会话在跑 ⇒ updated_at 必然很新），无需 admission 介入。
if (config.snapshotGcEnabled) {
  const runGc = () => runSnapshotGc({
    snapshotDir: config.snapshotDir,
    mirrorDir: config.mirrorDir,
    loadConversations: async () => {
      const rows = await store.listConversationData();
      return rows;
    },
    quotasMb: {
      multi: config.snapshotGcMultiQuotaMb,
      repo: config.snapshotGcRepoQuotaMb,
      derived: config.snapshotGcDerivedQuotaMb,
    },
    protectMs: config.snapshotGcProtectHours * 3600 * 1000,
    log: (line) => console.log(`[snapshot-gc] ${line}`),
  }).catch((error) => console.warn('[snapshot-gc] 清理失败（下轮重试）', error));
  void runGc();
  if (config.snapshotGcIntervalHours > 0) {
    setInterval(() => void runGc(), config.snapshotGcIntervalHours * 3600 * 1000).unref();
  }
}

integrationInfo('auth', 'startup auth mode', {
  runMode: config.runMode,
  authMode: config.authMode,
  publicBaseUrl: config.publicBaseUrl || '(empty)',
  ssoConfigured: Boolean(config.ssoBaseUrl && config.ssoAppId && config.ssoAppKey),
});
integrationInfo('a2a', 'startup config', {
  configured: isCompassA2AConfigured(config.a2aToken),
  baseUrl: config.a2aBaseUrl,
  clientId: config.a2aClientId,
  waitSeconds: config.a2aWaitSeconds,
  debugProvider: config.a2aDebugEnabled,
});

const server = serve({ fetch: app.fetch, hostname: config.host, port: config.port }, (info) => {
  console.log(`Mastra runtime listening on http://${info.address}:${info.port}`);
  if (yachChannel) {
    yachChannel.start();
    console.log('Yach digital-partner IM channel started');
  }
  usageModule.start();
});

let shutdownPromise: Promise<void> | undefined;
const shutdown = () => {
  shutdownPromise ??= drainHttpServer(server, async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => usageModule.close()),
      Promise.resolve().then(() => yachChannel?.close()),
      Promise.resolve().then(() => store.close()),
      Promise.resolve().then(() => capabilities.close()),
      Promise.resolve().then(() => mastra.getStorage()?.close()),
    ]);
    const errors = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
    if (errors.length) throw new AggregateError(errors, 'runtime resource shutdown failed');
  });
  return shutdownPromise;
};

const onSignal = () => {
  void shutdown().catch(() => {
    console.error('Runtime shutdown failed');
    process.exitCode = 1;
  });
};

process.once('SIGINT', onSignal);
process.once('SIGTERM', onSignal);
