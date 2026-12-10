import { chmodSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

import { LibSQLStore } from '@mastra/libsql';
import { Mastra } from '@mastra/core/mastra';
import { BaseExporter, Observability, SensitiveDataFilter } from '@mastra/observability';
import type { RuntimeConfig } from './config.js';
import { ConversationSpanFileExporter, registerConversationEventSink } from './observability/conversation-span-file-exporter.js';
import { OpikOtelExporter } from './observability/opik-otel-exporter.js';

let activeOpikExporter: OpikOtelExporter | null = null;

export async function flushOpikExporter(): Promise<void> {
  await activeOpikExporter?.flush();
}

function createObservability(config: RuntimeConfig): Observability {
  const exporters: BaseExporter[] = [];

  if (config.mastraObservabilityConsole) {
    mkdirSync(config.mastraObservabilityDir, { recursive: true, mode: 0o700 });
    chmodSync(config.mastraObservabilityDir, 0o700);
    // 会话时间线事件（协查发起/回执等编排事实）与 trace 落同一棵目录树。
    registerConversationEventSink(config.mastraObservabilityDir);
    exporters.push(
      new ConversationSpanFileExporter(
        config.mastraObservabilityDir,
        config.mastraObservabilityPreviewChars,
      ),
    );
  }

  if (config.opikEnabled) {
    // Opik 与本地文件 exporter 并存；关闭 Opik 不影响本地观测。
    const opik = new OpikOtelExporter({
      baseUrl: config.opikUrlOverride,
      projectName: config.opikProjectName,
      apiKey: config.opikApiKey,
      workspace: config.opikWorkspace,
      serviceName: 'troubleshoot-odyssey',
    });
    activeOpikExporter = opik;
    exporters.push(opik);
  } else {
    activeOpikExporter = null;
  }

  return new Observability({
    configs: {
      default: {
        serviceName: 'troubleshoot-odyssey',
        exporters,
        spanOutputProcessors: [new SensitiveDataFilter()],
      },
    },
  });
}

export function createMastra(config: RuntimeConfig): Mastra {
  mkdirSync(resolve(config.dataDir), { recursive: true });
  chmodSync(resolve(config.dataDir), 0o700);
  const observabilityEnabled = config.mastraObservabilityConsole || config.opikEnabled;
  return new Mastra({
    agents: {},
    // Quiet terminal: span dumps go to per-conversation JSON files, not stdout.
    logger: false,
    storage: new LibSQLStore({
      id: 'troubleshoot-odyssey-runtime',
      url: config.databaseUrl,
    }),
    ...(observabilityEnabled ? { observability: createObservability(config) } : {}),
    server: {
      host: config.host,
      port: config.port,
      drainTimeout: 240_000,
    },
  });
}
