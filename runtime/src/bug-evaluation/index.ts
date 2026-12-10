import { resolve } from 'node:path';

import type { Client } from '@libsql/client';

import type { CapabilityMcp } from '../capabilities/mcp.js';
import { createYachContactResolver } from '../channels/yach/contacts.js';
import type { RuntimeConfig } from '../config.js';
import type { DiagnosisAgent } from '../diagnosis/agent.js';
import type { RunDiagnosisRoundOptions } from '../diagnosis/run-round.js';
import type { ModelConfiguration } from '../model/configuration.js';
import type { RunAdmission } from '../orchestration/admission.js';
import type { ProductStore } from '../product/store.js';
import { createBugEvaluationRoutes } from './routes.js';
import { EvalStore } from './store.js';

/** Backend mount → /xesapp-agent/api/eval/* */
export const BUG_EVAL_API_MOUNT = '/api/eval';

export { EvalStore, EvalConflictError, EvalNotFoundError, EvalUnprocessableError } from './store.js';
export { ensureEvalSchema } from './schema.js';
export { zeusDetailUrl, fetchZeusOnlineBugs, ZeusOnlineBugError } from './zeus.js';
export { scoreAgainstReason, extractVerdictText } from './score.js';
export { buildEvalUserMessage, htmlToPlainText } from './input.js';

export type BugEvaluationModule = {
  store: EvalStore;
  routes: ReturnType<typeof createBugEvaluationRoutes>;
};

export function createBugEvaluationModule(options: {
  client: Client;
  config: RuntimeConfig;
  productStore?: ProductStore;
  diagnosisAgent?: DiagnosisAgent;
  capabilities?: CapabilityMcp;
  modelConfiguration?: ModelConfiguration;
  admission?: RunAdmission;
  diagnosisOptions?: RunDiagnosisRoundOptions;
}): BugEvaluationModule {
  const store = new EvalStore(options.client);
  const canRun =
    options.productStore &&
    options.diagnosisAgent &&
    options.capabilities &&
    options.modelConfiguration &&
    options.admission;

  // 与用量统计同款：本地登录 displayName=工号时，用知音楼通讯录反查真实姓名。
  const contactResolver = options.config.yachEnabled
    ? createYachContactResolver({
        cliPath: options.config.yachCliPath,
        cachePath: resolve(options.config.dataDir, 'yach-contacts.json'),
      })
    : undefined;

  const routes = createBugEvaluationRoutes({
    store,
    zeus: {
      baseUrl: options.config.zeusOnlineBugBaseUrl,
      auth: options.config.zeusOnlineBugAuth,
      mode: options.config.zeusOnlineBugMode,
      productId: options.config.zeusOnlineBugProductId,
      timeoutMs: options.config.zeusOnlineBugTimeoutMs,
    },
    contactResolver,
    runner: canRun
      ? {
          evalStore: store,
          productStore: options.productStore!,
          diagnosisAgent: options.diagnosisAgent!,
          capabilities: options.capabilities!,
          modelConfiguration: options.modelConfiguration!,
          admission: options.admission!,
          diagnosisOptions: options.diagnosisOptions ?? {},
        }
      : undefined,
  });
  return { store, routes };
}
