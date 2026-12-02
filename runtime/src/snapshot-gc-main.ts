/**
 * 手动快照清理入口：`npm run snapshot-gc`（生产用构建产物 node dist/src/snapshot-gc-main.js）。
 * 与 server.ts 启动/定时清理同一条 runSnapshotGc 链路，参数全部走 env 配置。
 */
import { loadRuntimeConfig } from './config.js';
import { createRuntimeDatabase } from './migration/legacy.js';
import { runSnapshotGc } from './capabilities/snapshot-gc.js';

const config = loadRuntimeConfig();
const client = createRuntimeDatabase(config);
try {
  const result = await runSnapshotGc({
    snapshotDir: config.snapshotDir,
    mirrorDir: config.mirrorDir,
    loadConversations: async () => {
      const rows = await client.execute("SELECT data FROM product_conversations");
      return rows.rows.map((row) => JSON.parse(row.data as string) as unknown);
    },
    quotasMb: {
      multi: config.snapshotGcMultiQuotaMb,
      repo: config.snapshotGcRepoQuotaMb,
      derived: config.snapshotGcDerivedQuotaMb,
    },
    protectMs: config.snapshotGcProtectHours * 3600 * 1000,
    log: (line) => console.log(`[snapshot-gc] ${line}`),
  });
  console.log(`[snapshot-gc] 完成：${JSON.stringify(result)}`);
} finally {
  await client.close();
}
