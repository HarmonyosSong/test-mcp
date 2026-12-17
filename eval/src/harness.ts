import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createRuntimeApp, type RuntimeApp } from '../../runtime/src/app.js';
import type { RuntimeConfig } from '../../runtime/src/config.js';
import type { ConversationRecord, ToolEvent } from '../../runtime/src/domain/schemas.js';
import { parseVerdictMarker } from '../../runtime/src/diagnosis/final-answer-validator.js';
import { citationIds } from '../../runtime/src/diagnosis/investigation.js';
import { bindingHistoryOf } from '../../runtime/src/diagnosis/source-binding.js';
import type { LogFixtureReplayDiagnostics } from '../../runtime/src/eval-lab/log-fixture-audit.js';
import { readFixtureFile } from '../../runtime/src/eval-lab/log-fixture-io.js';
import type { LogFixtureFile } from '../../runtime/src/eval-lab/log-fixtures.js';

import type { EvalCase } from './dataset.js';
import { evaluateRuleGate } from './rules.js';
import { judgeReport, type JudgeDeps, type JudgeOutcome, type StepSummary } from './judge.js';
import { startLogMock } from './log-mock.js';

/**
 * provider harness（spec §6.2）：每遍独立会话态（mkdtemp + 独立 LibSQL），
 * 走完整生产 HTTP 路径（含范围推断）；快照/mirror 缓存共享复用控制墙钟。
 * 任何步骤异常都收敛为该遍 failed，不抛出——一套评测不能被单遍拖垮。
 */

/** 单遍诊断硬超时：生产 SSE 回执窗口最长 660s，留足余量。 */
const RUN_TIMEOUT_MS = 15 * 60 * 1000;

export type RunOutcome = {
  case_id: string;
  completed: boolean;
  error: string | null;
  report: string;
  verdict: string | null;
  evidence: Array<{ id: string; summary: string }>;
  binding: { platform: string | null; version: string | null };
  tokens: { input: number | null; output: number | null; cache_read: number | null };
  elapsed_ms: number;
};

export type EvalMetadata = {
  run_completed: boolean;
  verdict: string | null;
  rule_passed: boolean;
  rule_failures: string[];
  scope_mismatch: boolean;
  judge_status: 'ok' | 'judge_error' | 'skipped';
  success: boolean;
  /** judge 的成功/失败理由（judge_status=ok 时有值），web 逐遍明细展示用。 */
  judge_reason: string | null;
  /** judge 调用失败的错误详情（judge_status=judge_error 时有值），web 逐遍明细展示用。 */
  judge_error: string | null;
  unsupported_claims: Array<{ claim: string; why: string }>;
  /** Judge 对人工标注冲突逐项评估的结果。 */
  evidence_conflicts: Array<{ conflict_id: string; preserved: boolean; reason: string }>;
  /** 即使规则门或 judge 调用失败，也保留本遍标注冲突数作为评测覆盖分母。 */
  evidence_conflict_ids: string[];
  consultation_initiated: boolean;
  steps_summary: StepSummary[];
  /** 本遍成功绑定过的平台集合（多端绑定校验的实测输入）。 */
  bound_platforms: string[];
  /** 报告引用了但证据快照中不存在的 ev- 编号（确定性幻觉信号；空数组=引用全部可解析）。 */
  missing_evidence_citations: string[];
  trace_file: string | null;
  /** 日志 fixture 回放观测：hits/misses 来自 mock 计数，entries 为 fixture 条目数；无 fixture 题为 null。 */
  log_fixtures: { hits: number; misses: number; entries: number; diagnostics?: LogFixtureReplayDiagnostics } | null;
  binding: { platform: string | null; version: string | null };
  tokens: { input: number | null; output: number | null; cache_read: number | null };
  elapsed_ms: number;
  error: string | null;
};

/** runtime sse() 的线格式：`event: TYPE\ndata: {单行JSON}\n\n`（data 可多行，按 SSE 规范拼接）。 */
export function parseSseEvents(raw: string): Array<{ event: string; data: Record<string, unknown> }> {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  for (const block of raw.split(/\r?\n\r?\n/)) {
    let event = '';
    const dataLines: string[] = [];
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith('event:')) event = line.slice('event:'.length).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice('data:'.length).trimStart());
    }
    if (!event || dataLines.length === 0) continue;
    events.push({ event, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> });
  }
  return events;
}

export type SseEvent = { event: string; data: Record<string, unknown> };

const TERMINAL_EVENTS = new Set(['RUN_FINISHED', 'RUN_ERROR']);

/**
 * 增量读 SSE：见到终态事件（RUN_FINISHED/RUN_ERROR）即 cancel 流返回，不等流自然关闭——
 * runtime 在 RUN_FINISHED 后若协查在途会保持流开启等 settle（最长 660s），
 * text() 全量读会把每个协查遍的墙钟拖到 settle（spec §6.6 拍板：不等 settle）。
 * 流中途断开（无终态事件）也照常返回已收事件，由调用方判「缺少终态」。
 */
export async function readSseUntilTerminal(response: Response): Promise<SseEvent[]> {
  if (!response.body) return parseSseEvents(await response.text());
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const events: SseEvent[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const parsed = parseSseEvents(`${block}\n\n`);
        events.push(...parsed);
        if (parsed.some((item) => TERMINAL_EVENTS.has(item.event))) {
          await reader.cancel().catch(() => undefined);
          return events;
        }
        boundary = buffer.indexOf('\n\n');
      }
    }
    return events;
  } finally {
    reader.releaseLock();
  }
}

/** 覆盖且仅覆盖会话态目录；快照/mirrorDir/modelConfigFile 共享（spec §6.2 隔离边界拍板）。
 * logMcpUrlOverride：题目有日志 fixture 时指向 mock log-mcp（Task 4 精确回放）；缺省不动原值。 */
export function buildRunConfig(base: RuntimeConfig, scratch: string, logMcpUrlOverride?: string): RuntimeConfig {
  const dataDir = join(scratch, 'data');
  return {
    ...base,
    dataDir,
    databaseUrl: `file:${join(dataDir, 'runtime.db')}`,
    knowledgeQueryLog: join(scratch, 'knowledge-queries.jsonl'),
    caseArchiveDir: join(scratch, 'cases'),
    mastraObservabilityDir: join(scratch, 'observability'),
    // runtime 对 mirrorDir 原样保留相对值（消费端按 cwd 解析），而 promptfoo 的 cwd 是 eval/：
    // 必须锚到 projectRoot，否则每遍会去 eval/.data/mirrors 找镜像、全量回退网络 archive。
    mirrorDir: base.mirrorDir ? resolve(base.projectRoot, base.mirrorDir) : base.mirrorDir,
    ...(logMcpUrlOverride !== undefined ? { logMcpUrl: logMcpUrlOverride } : {}),
  };
}

export type Semaphore = { acquire(): Promise<() => void> };

/** FIFO 信号量：provider 全局限流（每遍独立 admission 互不知晓，不能依赖它）。 */
export function createSemaphore(max: number): Semaphore {
  if (!Number.isInteger(max) || max <= 0) throw new Error('semaphore max 必须是正整数');
  let available = max;
  const waiters: Array<() => void> = [];
  const release = () => {
    const next = waiters.shift();
    if (next) {
      next();
      return;
    }
    available += 1;
  };
  return {
    acquire: () =>
      new Promise<() => void>((resolveAcquire) => {
        if (available > 0 && waiters.length === 0) {
          available -= 1;
          resolveAcquire(release);
        } else {
          waiters.push(() => resolveAcquire(release));
        }
      }),
  };
}

function finalAssistantOf(conversation: ConversationRecord) {
  // 协查结果消息（【服务端协查结果】）会在终稿之后追加进会话，终稿判定不能被它顶掉——
  // 与 followup-analysis.ts 找终稿的口径一致：排除协查结果消息。
  return [...conversation.messages]
    .reverse()
    .find((message) =>
      message.role === 'assistant'
      && message.status !== 'streaming'
      && !message.tool_usage.compass_followup
      && !message.content.startsWith('【服务端协查结果】'));
}

/** parseVerdictMarker 返回英文枚举，数据集 gold 用中文五词表——统一为中文口径再进规则层。 */
const VERDICT_ZH: Record<string, string> = {
  located: '已定位',
  probable: '可能定位',
  insufficient_evidence: '证据不足',
  tool_error: '工具异常',
  info_lookup: '信息查询',
};

/**
 * 证据清单取自会话 evidence_state.entries（工具观测注册表快照）。
 * 去编排化（2026-11-17）后终稿 report 恒为 null——旧实现从 report.evidence 取证永远为空，
 * judge「证据清单为空 + 确定结论 → 从严」口径把全部细节断言误判幻觉（2026-12-08 查明修复）。
 * 条目无 supports 字段：summary 用「来源 @ 位置」拼出，供 judge 按 location 比对断言。
 */
export function evidenceListOf(conversation: ConversationRecord): Array<{ id: string; summary: string }> {
  const entries = (conversation.evidence_state as { entries?: unknown } | null)?.entries;
  if (!Array.isArray(entries)) return [];
  const investigation = finalAssistantOf(conversation)?.investigation;
  const roundEvidence = investigation ? new Set(investigation.evidence.map(entry => entry.id)) : null;
  const owners = new Map<string, string[]>();
  for (const platform of investigation?.platforms ?? []) {
    for (const id of platform.evidence_ids) {
      const label = [platform.platform, platform.version, platform.build].filter(Boolean).join('/');
      owners.set(id, [...(owners.get(id) ?? []), label]);
    }
  }
  const result: Array<{ id: string; summary: string }> = [];
  for (const entry of entries) {
    if (typeof entry !== 'object' || entry === null) continue;
    const record = entry as { id?: unknown; kind?: unknown; source?: unknown; location?: unknown };
    if (typeof record.id !== 'string') continue;
    if (roundEvidence && !roundEvidence.has(record.id)) continue;
    const source = typeof record.source === 'string' ? record.source : '未知来源';
    const location = typeof record.location === 'string' && record.location ? record.location : null;
    const kind = typeof record.kind === 'string' ? record.kind : 'unknown';
    const platforms = kind === 'source' ? owners.get(record.id) : undefined;
    const summary = location ? `${source} @ ${location}` : `${source}（${kind}，无位置）`;
    result.push({
      id: record.id,
      summary: platforms?.length ? `[${platforms.join('、')}] ${summary}` : summary,
    });
  }
  return result;
}

/**
 * 确定性引用校验：报告引用的 ev-<16hex> 编号必须存在于证据快照（引用不存在的编号才是真幻觉信号）。
 * ev-user-<12hex> 是用户文本引用，不进 evidence_state 快照（只在运行时注册表 userRefs），
 * 离线不可核验——跳过，不得误判缺失。
 */
export function missingEvidenceCitations(report: string, knownIds: Iterable<string>): string[] {
  const known = new Set(knownIds);
  return [...citationIds(report)].filter(id => !id.startsWith('ev-user-') && !known.has(id)).sort();
}

/** 从终态会话记录提取评测要素（RUN_FINISHED 的 publicView 剥了 evidence_state，故直读 store）。 */
export function extractRunOutcome(
  caseId: string,
  conversation: ConversationRecord,
  elapsedMs: number,
): RunOutcome {
  const finalAssistant = finalAssistantOf(conversation);
  const report = finalAssistant?.content ?? '';
  const toolUsage = (finalAssistant?.tool_usage ?? {}) as Record<string, unknown>;
  const investigation = finalAssistant?.investigation;
  const marker = investigation
    ? (investigation.validation === 'accepted' ? investigation.verdict : null)
    : parseVerdictMarker(report);
  return {
    case_id: caseId,
    completed: finalAssistant?.status === 'completed',
    error: finalAssistant?.error ?? null,
    report,
    verdict: marker ? (VERDICT_ZH[marker] ?? marker) : null,
    evidence: evidenceListOf(conversation),
    binding: {
      platform: investigation ? investigation.scope.platform : conversation.platform ?? null,
      version: investigation ? investigation.scope.version : conversation.version ?? null,
    },
    tokens: {
      input: finalAssistant?.input_tokens ?? null,
      output: finalAssistant?.output_tokens ?? null,
      cache_read: typeof toolUsage.cache_read_tokens === 'number' ? toolUsage.cache_read_tokens : null,
    },
    elapsed_ms: elapsedMs,
  };
}

/** 工具事件摘要（喂 judge）：completed→ok，failed/running→不 ok。 */
export function summarizeSteps(steps: ToolEvent[]): StepSummary[] {
  return steps.map((step) => ({ tool: step.tool, ok: step.status === 'completed' }));
}

/**
 * 本遍成功绑定过的平台集合（多端绑定校验的实测输入）。
 * 口径与终稿校验器共享（runtime/src/diagnosis/source-binding.ts）：绑定成败看
 * result_summary 首字段 status（unresolved 也是 completed），会话主绑定兜底文本解析路径。
 */
export function boundPlatformsOf(conversation: ConversationRecord): string[] {
  const finalAssistant = finalAssistantOf(conversation);
  return [...bindingHistoryOf(finalAssistant?.steps ?? [], conversation).bound].sort();
}

/** mock log-mcp 句柄（与 startLogMock 返回结构一致）：url 供 config 覆盖，stats 供 metadata 计数。 */
export type LogMockHandle = {
  url: string;
  close(): Promise<void>;
  stats(): { hits: number; misses: number };
  diagnostics?(): LogFixtureReplayDiagnostics;
};

/** mock 工厂注入点（单测不起真 HTTP）；缺省 startLogMock。 */
export type LogMockFactory = (fixture: LogFixtureFile) => Promise<LogMockHandle>;

export type HarnessEnv = {
  config: RuntimeConfig;
  judge: JudgeDeps;
  semaphore: Semaphore;
  tracesDir: string;
  /** 终稿后清理 scratch 前的宽限（协查 settle 等后台写收尾）；默认 3000ms，测试传 0。 */
  graceMs?: number;
  /** mkdtemp 注入点（测试模拟 ENOSPC 等失败）；默认 node:fs/promises 的 mkdtemp。 */
  mkdtempFn?: (prefix: string) => Promise<string>;
  /** mock log-mcp 工厂注入点（测试不起真 HTTP）；默认 startLogMock。 */
  logMockFactory?: LogMockFactory;
};

export type AppFactory = (config: RuntimeConfig) => Promise<Pick<RuntimeApp, 'app' | 'store'>>;

/** trace 全量留档（spec §6.4）：终态会话完整记录，供失败复盘与 v2 过程性 judge。 */
async function writeTrace(
  tracesDir: string,
  caseId: string,
  conversation: ConversationRecord | null,
  outcome: RunOutcome,
): Promise<string | null> {
  try {
    await mkdir(tracesDir, { recursive: true });
    const name = `${caseId}-${new Date().toISOString().replaceAll(':', '-')}.json`;
    await writeFile(join(tracesDir, name), JSON.stringify({ case_id: caseId, conversation, outcome }, null, 2));
    return `traces/${name}`;
  } catch {
    return null;
  }
}

export async function runSingleDiagnosis(
  evalCase: EvalCase,
  env: HarnessEnv,
  appFactory: AppFactory = createRuntimeApp,
): Promise<RunOutcome & { metadata: EvalMetadata }> {
  const started = Date.now();
  const release = await env.semaphore.acquire();
  // mkdtemp 也在 try 内：失败走 catch→finally（release 必达），否则 permit 泄漏、
  // 累计 maxConcurrency 次后整套评测死锁；且不抛出是硬契约（单遍失败不拖垮整套）。
  let scratch: string | null = null;
  let conversation: ConversationRecord | null = null;
  let failure: string | null = null;
  // 日志 fixture 回放（Task 4）：fixture 存在才起 mock；启动失败走 catch 收敛为该遍 failed。
  let fixture: LogFixtureFile | null = null;
  let logMock: LogMockHandle | null = null;
  try {
    scratch = await (env.mkdtempFn ?? mkdtemp)(join(tmpdir(), 'agent-eval-'));
    // fixture 目录与 createEvalLabModule 缺省同源：<projectRoot>/eval/datasets/fixtures。
    // projectRoot 缺失（单测简化 config）时跳过查找——无 fixture 题行为零变化。
    const datasetsDir = env.config.projectRoot ? resolve(env.config.projectRoot, 'eval', 'datasets') : null;
    fixture = datasetsDir ? await readFixtureFile(datasetsDir, evalCase.id) : null;
    if (fixture) {
      logMock = await (env.logMockFactory ?? startLogMock)(fixture);
    }
    const config = buildRunConfig(env.config, scratch, logMock?.url);
    const runtime = await appFactory(config);
    try {
      // local auth：Host 为 loopback（localhost 字面量即满足），POST 需带 Origin。
      const headers = { 'content-type': 'application/json', origin: env.config.publicBaseUrl };
      // 路由挂在 basePath(appPrefix) + route('/api') 下（app.ts:362/387），裸 /conversations 是 404。
      const apiBase = `http://localhost${env.config.appPrefix || ''}/api`;
      const createResponse = await runtime.app.request(`${apiBase}/conversations`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ title: `eval:${evalCase.id}` }),
      });
      if (!createResponse.ok) throw new Error(`创建会话失败：HTTP ${createResponse.status}`);
      const created = (await createResponse.json()) as { id?: string };
      if (!created.id) throw new Error('创建会话响应缺少 id');
      const messageResponse = await runtime.app.request(`${apiBase}/conversations/${created.id}/messages`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ content: evalCase.question }),
        signal: AbortSignal.timeout(RUN_TIMEOUT_MS),
      });
      // 增量读：见终态事件即停（RUN_FINISHED 后 runtime 可能保持流等协查 settle，最长 660s）。
      const events = await readSseUntilTerminal(messageResponse);
      const errorEvent = events.find((item) => item.event === 'RUN_ERROR');
      if (errorEvent) throw new Error(`诊断轮失败：${String(errorEvent.data.error ?? '未知错误')}`);
      if (!events.some((item) => item.event === 'RUN_FINISHED')) {
        throw new Error('SSE 流缺少终态事件（RUN_FINISHED/RUN_ERROR）');
      }
      conversation = await runtime.store.getConversation(created.id);
    } finally {
      await runtime.store.close().catch(() => undefined);
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  } finally {
    const graceMs = env.graceMs ?? 3000;
    if (graceMs > 0) await new Promise((resolveGrace) => setTimeout(resolveGrace, graceMs));
    // mock 在 grace 后随 scratch 一起清理：协查 settle 等后台收尾可能仍在调日志工具，不能提前掐断。
    if (logMock) await logMock.close().catch(() => undefined);
    if (scratch) await rm(scratch, { recursive: true, force: true }).catch(() => undefined);
    release();
  }

  const elapsed = Date.now() - started;
  const outcome: RunOutcome = conversation
    ? extractRunOutcome(evalCase.id, conversation, elapsed)
    : {
        case_id: evalCase.id,
        completed: false,
        error: failure,
        report: '',
        verdict: null,
        evidence: [],
        binding: { platform: null, version: null },
        tokens: { input: null, output: null, cache_read: null },
        elapsed_ms: elapsed,
      };

  const boundPlatforms = conversation ? boundPlatformsOf(conversation) : [];
  // 引用校验（确定性、免费）：报告引用的证据编号必须在本遍证据快照里。
  const missingCitations = missingEvidenceCitations(outcome.report, outcome.evidence.map((item) => item.id));
  const investigation = conversation ? finalAssistantOf(conversation)?.investigation : null;
  const cited = citationIds(outcome.report);
  const known = new Set(outcome.evidence.map(entry => entry.id));
  const missingPlatformCitations = investigation?.platforms?.filter(platform =>
    evalCase.expected_scope?.platforms?.some(expected => platform.platform === expected)
    && platform.evidence_ids.some(id => known.has(id))
    && !platform.evidence_ids.some(id => known.has(id) && cited.has(id))).map(platform => platform.platform);
  const gate = evaluateRuleGate({
    run: { completed: outcome.completed, verdict: outcome.verdict, error: outcome.error },
    goldVerdict: evalCase.gold.verdict,
    expectedScope: evalCase.expected_scope,
    actualBinding: outcome.binding,
    actualBoundPlatforms: boundPlatforms,
    missingEvidenceCitations: missingCitations,
    missingPlatformCitations,
  });

  // 规则门槛不过就不花 judge 调用（spec §7：硬门槛先行）。
  let judgeOutcome: JudgeOutcome | null = null;
  if (gate.passed) {
    judgeOutcome = await judgeReport({
      question: evalCase.question,
      gold: {
        root_cause: evalCase.gold.root_cause,
        key_facts: evalCase.gold.key_facts,
        trace: evalCase.gold.trace,
        evidence_conflicts: evalCase.gold.evidence_conflicts,
      },
      report: outcome.report,
      evidence: outcome.evidence,
      binding: outcome.binding,
      steps_summary: summarizeSteps(finalAssistantOf(conversation!)?.steps ?? []),
    }, env.judge);
  }

  const traceFile = await writeTrace(env.tracesDir, evalCase.id, conversation, outcome);
  const judgeStatus = judgeOutcome === null ? 'skipped' : judgeOutcome.status;
  const metadata: EvalMetadata = {
    run_completed: outcome.completed,
    verdict: outcome.verdict,
    rule_passed: gate.passed,
    rule_failures: gate.failures,
    scope_mismatch: gate.scope_mismatch,
    judge_status: judgeStatus,
    success: judgeOutcome?.status === 'ok' ? judgeOutcome.success : false,
    judge_reason: judgeOutcome?.status === 'ok' ? judgeOutcome.success_reason : null,
    judge_error: judgeOutcome?.status === 'judge_error' ? judgeOutcome.error : null,
    unsupported_claims: judgeOutcome?.status === 'ok' ? judgeOutcome.unsupported_claims : [],
    evidence_conflicts: judgeOutcome?.status === 'ok' ? judgeOutcome.evidence_conflicts : [],
    evidence_conflict_ids: evalCase.gold.evidence_conflicts?.map((item) => item.id) ?? [],
    consultation_initiated: conversation ? conversation.consultations.length > 0 : false,
    steps_summary: conversation ? summarizeSteps(finalAssistantOf(conversation)?.steps ?? []) : [],
    bound_platforms: boundPlatforms,
    missing_evidence_citations: missingCitations,
    trace_file: traceFile,
    // mock 计数在 close 后仍可读（闭包计数器不随关闭清零）；mock 未起成（启动失败）则为 null。
    log_fixtures: fixture && logMock ? {
      ...logMock.stats(),
      entries: fixture.entries.length,
      ...(logMock.diagnostics ? { diagnostics: logMock.diagnostics() } : {}),
    } : null,
    binding: outcome.binding,
    tokens: outcome.tokens,
    elapsed_ms: outcome.elapsed_ms,
    error: outcome.error ?? failure,
  };
  return { ...outcome, metadata };
}
