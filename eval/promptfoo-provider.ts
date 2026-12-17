import { config as loadEnv } from 'dotenv';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadRuntimeConfig } from '../runtime/src/config.js';
import { createSemaphore, runSingleDiagnosis, type HarnessEnv } from './src/harness.js';
import type { EvalCase } from './src/dataset.js';
import { defaultPreflightChecks, runPreflight } from './src/preflight.js';
import { isRetriableNetworkError, withRetry } from './src/retry.js';

/**
 * Promptfoo custom provider：每题 ×repeat 次调 callApi，每次走一遍真实全链路诊断。
 * 集成事实（2026-12-04 smoke 钉死）：metadata 经 context.providerResponse.metadata 进断言；
 * 断言须返回 boolean/number；repeat 每遍独立调用本函数；--no-cache 防重复采样被缓存合并。
 * 2026-12-07 网关抖动拍板：诊断轮遇网络类错误（连接超时/断连）整遍重试 2 次（退避 5s/15s）再判死。
 */

/**
 * Promptfoo custom provider：每题 ×repeat 次调 callApi，每次走一遍真实全链路诊断。
 * 集成事实（2026-12-04 smoke 钉死）：metadata 经 context.providerResponse.metadata 进断言；
 * 断言须返回 boolean/number；repeat 每遍独立调用本函数；--no-cache 防重复采样被缓存合并。
 */

/** 评测并发上限：每遍 admission 互不知晓，真正的全局限流在这里。 */
const concurrency = Number(process.env.EVAL_CONCURRENCY ?? 4);

/** 以本文件定位仓库根——promptfoo 的 cwd 是 eval/，.env 在仓库根，不能依赖 process.cwd()。 */
const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

let sharedEnv: HarnessEnv | null = null;
let preflightOnce: Promise<void> | null = null;

function env(): HarnessEnv {
  if (!sharedEnv) {
    // runtime 的 .env 在仓库根（loadRuntimeConfig 不自动加载 dotenv）。
    loadEnv({ path: resolve(projectRoot, '.env') });
    const config = loadRuntimeConfig();
    sharedEnv = {
      config,
      judge: {
        baseUrl: process.env.OPENAI_BASE_URL ?? '',
        apiKey: process.env.OPENAI_API_KEY ?? '',
      },
      semaphore: createSemaphore(concurrency),
      tracesDir: resolve(config.projectRoot, 'eval/reports/traces'),
    };
  }
  return sharedEnv;
}

export function caseFromVars(prompt: string, vars: Record<string, unknown>): EvalCase {
  const expectedPlatform = typeof vars.expected_platform === 'string' ? vars.expected_platform : null;
  const expectedVersion = typeof vars.expected_version === 'string' ? vars.expected_version : null;
  const expectedPlatforms = Array.isArray(vars.expected_platforms) ? (vars.expected_platforms as string[]) : null;
  const goldTrace = Array.isArray(vars.gold_trace) ? (vars.gold_trace as string[]) : null;
  const evidenceConflicts = Array.isArray(vars.gold_evidence_conflicts)
    ? vars.gold_evidence_conflicts as NonNullable<EvalCase['gold']['evidence_conflicts']>
    : null;
  return {
    id: String(vars.case_id ?? 'unknown'),
    question: prompt,
    expected_scope: expectedPlatform || expectedVersion || expectedPlatforms
      ? {
          ...(expectedPlatform ? { platform: expectedPlatform } : {}),
          ...(expectedVersion ? { version: expectedVersion } : {}),
          ...(expectedPlatforms ? { platforms: expectedPlatforms as Array<'harmony' | 'android' | 'ios'> } : {}),
        }
      : undefined,
    gold: {
      root_cause: String(vars.gold_root_cause ?? ''),
      key_facts: Array.isArray(vars.gold_key_facts) ? (vars.gold_key_facts as string[]) : [],
      ...(typeof vars.gold_verdict === 'string' ? { verdict: vars.gold_verdict as EvalCase['gold']['verdict'] } : {}),
      ...(goldTrace ? { trace: goldTrace } : {}),
      ...(evidenceConflicts ? { evidence_conflicts: evidenceConflicts } : {}),
    },
  };
}

export default class HarmonyAgentProvider {
  id(): string {
    return 'harmony-agent';
  }

  async callApi(prompt: string, context: { vars?: Record<string, unknown> }) {
    const harnessEnv = env();
    // 首次调用前跑前置自检；失败直接抛给 promptfoo（该遍记 error）。
    if (!preflightOnce) {
      preflightOnce = runPreflight(defaultPreflightChecks(process.env, harnessEnv.config.projectRoot));
    }
    await preflightOnce;

    const evalCase = caseFromVars(prompt, context.vars ?? {});
    // 诊断轮遇网络类错误（连接超时/断连）整遍重试 2 次再判死；非网络错误（模型内容异常等）一次就停。
    const result = await withRetry(() => runSingleDiagnosis(evalCase, harnessEnv), {
      retries: 2,
      backoffMs: [5000, 15000],
      shouldRetry: (outcome) => isRetriableNetworkError(outcome.error),
    });
    return {
      output: result.report || `（诊断失败：${result.error ?? '未知错误'}）`,
      tokenUsage: {
        prompt: result.tokens.input ?? 0,
        completion: result.tokens.output ?? 0,
        total: (result.tokens.input ?? 0) + (result.tokens.output ?? 0),
      },
      metadata: result.metadata,
    };
  }
}
