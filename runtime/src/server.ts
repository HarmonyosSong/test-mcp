import { serve } from '@hono/node-server';
import { loadRuntimeConfig } from './config.js';
import { createRuntimeApp } from './app.js';
import { isCompassA2AConfigured } from './capabilities/compass-a2a.js';
import { runSnapshotGc, shouldDeferGcForEval } from './capabilities/snapshot-gc.js';
import { reconcileInterruptedConsultations } from './product/consultation-reconcile.js';
import { integrationInfo } from './observability/integration-log.js';
import { flushOpikExporter } from './mastra.js';
import { drainHttpServer } from './shutdown.js';

const config = loadRuntimeConfig();
const { app, mastra, store, capabilities, yachChannel, usageModule, evalLabModule } = await createRuntimeApp(config);

// 重启后在途协查对账：sent 超阈值失联转 expired + 会话内补说明。
// 必须早于 yachChannel.start() 完成（其启动补通知扫 expired 发群），故 await 而非 GC 式
// fire-and-forget；失败不阻断启动（下一轮启动重试）。
let stopReconciliation: (() => void) | undefined;
try {
  const reconcile = await reconcileInterruptedConsultations({
    store,
    timeoutMs: config.consultationReconcileTimeoutMinutes * 60_000,
    onDeferredExpiry: (id) => yachChannel?.notifyExpiredConsultations(id),
  });
  stopReconciliation = reconcile.close;
  if (reconcile.expired > 0) {
    console.log(`[consultation-reconcile] 失联协查转 expired：${reconcile.expired} 条`);
  }
} catch (error) {
  console.warn('[consultation-reconcile] 对账失败（不阻断启动）', error);
}

// 快照 GC：启动时清一次 + 定时清理（仅生产入口挂接；createRuntimeApp 不挂，测试不触发真实清理）。
// 活跃保护由保护窗口天然覆盖（会话在跑 ⇒ updated_at 必然很新），无需 admission 介入。
if (config.snapshotGcEnabled) {
  const runGc = () => {
    // 评测 run 在途时整体推迟本轮 GC：评测会话在独立 scratch 库，GC 的会话使用索引看不到，
    // 长 run 期间在用快照可能被误清（推迟到下一轮定时触发再检查）。
    if (shouldDeferGcForEval(evalLabModule.runManager.list())) {
      console.log('[snapshot-gc] 评测 run 在途，推迟本轮快照 GC');
      return Promise.resolve();
    }
    return runSnapshotGc({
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
  };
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
  // 评测实验室：启动对账在途 run（孤儿补杀 + interrupted），参照 repairInterruptedConversations 模式。
  evalLabModule.runManager.reconcileOnBoot().catch((error) => {
    console.error('eval-lab 启动对账失败', error);
  });
});

let shutdownPromise: Promise<void> | undefined;
const shutdown = () => {
  stopReconciliation?.();
  shutdownPromise ??= drainHttpServer(server, async () => {
    const results = await Promise.allSettled([
      Promise.resolve().then(() => usageModule.close()),
      Promise.resolve().then(() => evalLabModule.runManager.shutdown()),
      Promise.resolve().then(() => yachChannel?.close()),
      Promise.resolve().then(() => store.close()),
      Promise.resolve().then(() => capabilities.close()),
      Promise.resolve().then(() => mastra.getStorage()?.close()),
      Promise.resolve().then(() => flushOpikExporter()),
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
