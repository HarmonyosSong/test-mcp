import { ObservationRegistry, type ObservationEntry } from './observations.js';
import { sourceRouteOf } from './source-binding.js';
import { RoundGuard } from './round-guard.js';
import { groundSourceAnalysis } from './followup-evidence.js';
import { Agent } from '@mastra/core/agent';
import type { Mastra } from '@mastra/core/mastra';

import type { CapabilityMcp } from '../capabilities/mcp.js';
import { LazySourceHolder, createLazySourceToolset } from '../capabilities/lazy-source.js';
import type { CompassFollowupOutcome } from '../capabilities/consult-tool.js';
import type { ConversationRecord } from '../domain/schemas.js';
import { classifyResponseIntent, type ResponseIntent } from './response-context.js';
import { YACH_ADAPTIVE_REPLY_INSTRUCTIONS, YACH_FOLLOWUP_SYNTHESIS_APPEND } from './yach-prompt.js';
import { leadYachServerConclusion, stripYachSourceMetadata } from './yach-server-conclusion.js';
import { answerStrengthIssue, fabricatedComparisonPageIssue, hasDefinitiveServerClaim, parseVerdictMarker } from './final-answer-validator.js';
import type { ModelConfiguration } from '../model/configuration.js';
import { recordRoundThinking } from '../observability/conversation-span-file-exporter.js';
import { getOpikRequestId } from '../observability/opik-request-context.js';

/**
 * 协查回执后的客户端侧交叉分析（方案 A 的下半场）。
 *
 * 动机：服务端协查常带回"客户端请求里某参数为空/异常"这类新事实，静态拼接转发
 * 并不能回答"客户端为什么会这么传"。本函数在 settle 时跑一次轻量模型轮，
 * 只挂源码工具，把协查结论映射回客户端请求构造代码。
 *
 * 成本控制：
 * - 先让模型判断协查结论是否与客户端代码有关——纯服务端原因直接回哨兵词
 *   （SKIP_SENTINEL），一个工具都不调，本函数返回 null，消息保持原样；
 * - maxSteps/超时硬上限；任何失败（超时/模型异常/空输出）都返回 null，
 *   绝不影响协查结果本身的落库与推送。
 */

export interface FollowupAnalysis {
  sources?: ObservationEntry[];
  skipped?: string;
  text: string;
  inputTokens: number | null;
  outputTokens: number | null;
}

/** 模型判定协查结论为纯服务端原因时的回复前缀（不追加分析段）。 */
const SKIP_SENTINEL = '无需客户端分析';

const MAX_ANALYSIS_CHARS = 1_500;
// 步数上限要同时容纳「源码阅读 + 输出正文」：实测 8 步会被全面阅读耗尽，正文还没写就被截断。
const MAX_STEPS = 14;
const TIMEOUT_MS = 180_000;

const INSTRUCTIONS = `你是客户端源码分析助手。输入是用户的问题原文和一份服务端协查结论（远端 Agent 对服务端日志/代码的核查结果）。

第零步先看协查结论有没有带回新事实。若结论属于「无法定位请求 / 无法核实 / 缺少服务端记录 / 未查到」这类无结论回复，直接回复「${SKIP_SENTINEL}」并加一句理由（协查未带回可映射的新事实），不要调用任何工具——没有分析对象时读源码只会编出臆测。

第一步再判断：协查结论是否与客户端代码有关。以下情形一律视为「与客户端有关」，不得回哨兵词：
- 结论提到客户端请求参数缺失、为空或异常（如"客户端请求体 X 为空""App 端未携带 Y""下单时没有携带 Z"）；
- 结论提到端侧调用方式、操作路径、版本/平台行为差异；
- 结论建议或暗示需要再核查端侧实现。
仅当结论完全是服务端逻辑、配置或数据问题、且与客户端请求构造无关时，才直接回复「${SKIP_SENTINEL}」加一句理由，不要调用任何工具。

判定与客户端有关后，用源码工具定位并阅读客户端的请求构造代码，回答：协查指出的失败参数/行为在客户端哪里构造、什么条件下会出错、为什么用户现场会命中该条件。
阅读控制在 8 次工具调用以内：先 search_project_text 定位构造点，再 read_project_file 读关键段，拿到答案立刻写正文，不要穷尽式阅读；最后一步必须只输出正文、不再调工具。

输出纪律：
- 只输出分析正文（中文，≤400 字），不要标题、不要「判定：」前缀、不要重复协查结论原文；
- 逐项标注 read_project_file 已实际交付的完整相对路径和行号，格式如 app/Pay.ts:7-8。搜索命中需再读取文件。不要自行输出 ev-ID，系统会自动附上。不要把源码分支当成现场已触发的证明。
- 分析必须锚定协查结论指出的具体事实，且不得与已有观测矛盾（例如日志已证明请求到达服务端并拿到应答时，不得提出"请求可能没发到服务端"类理论）；
- 源码里找不到解释时如实说明「现有源码无法解释该现象」，不要编造。`;

function lastUserText(conversation: ConversationRecord): string {
  return conversation.messages.filter((message) => message.role === 'user').at(-1)?.content ?? '';
}

/** 去掉模型可能违规带上的判定锚点行，避免污染知音楼判定标签解析。 */
function stripVerdictLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !/^\s*判定\s*[:：]/.test(line))
    .join('\n')
    .trim();
}

export async function analyzeFollowupWithSource(input: {
  modelConfiguration: ModelConfiguration;
  capabilities: Pick<CapabilityMcp, 'createRepositorySession'>;
  conversation: ConversationRecord;
  outcome: CompassFollowupOutcome;
  /** 发起协查时的原问题（handle.question）：协查在途期间会话可能已推进到新问题，
   *  缺省回退「最后一条 user 消息」仅为兼容旧调用方，新调用方必须传锚点。 */
  question?: string;
  /** 挂上后分析轮 trace 才会落盘进调试面板（与主诊断同一个 exporter）。 */
  mastra?: Mastra;
  /** 测试可注入的模型轮实现；缺省走真实 Mastra Agent。 */
  runRound?: (prompt: string) => Promise<FollowupAnalysis | null>;
  /** 跳过/失败原因回调：观测面板据此把"无声的 null"变成可见的跳过事件。 */
  onSkip?: (reason: string) => void;
  /** 面向复核者的缺口不保留异常原文、请求参数或模型输出。 */
  onGap?: (gap: string) => void;
  onUsage?: (usage: Pick<FollowupAnalysis, 'inputTokens' | 'outputTokens'>) => void;
}): Promise<FollowupAnalysis | null> {
  const { conversation, outcome } = input;
  if (outcome.state !== 'completed' || !outcome.text.trim() || outcome.truncated) {
    input.onSkip?.('协查未完成或无结论文本');
    return null;
  }
  // 源码快照是分析轮的米：主轮没绑、settle 兜底也没绑上时如实记录，不再混进"无产出"。
  if (!conversation.workspace_path) {
    console.warn('[followup-analysis] 会话未绑定源码快照，跳过客户端侧分析', {
      conversationId: conversation.id,
    });
    input.onSkip?.('会话未绑定源码快照');
    input.onGap?.('未绑定源码快照，客户端实现尚未核实。');
    return null;
  }

  const userQuestion = input.question?.trim() || lastUserText(conversation);
  const prompt = [
    `用户问题原文：${userQuestion}`,
    '',
    '服务端协查结论：',
    stripYachSourceMetadata(outcome.text),
  ].join('\n');

  const runRound = input.runRound ?? (async (text: string) => runSourceAnalysisRound({
    modelConfiguration: input.modelConfiguration,
    capabilities: input.capabilities,
    conversation,
    prompt: text,
    mastra: input.mastra,
  }));

  try {
    const result = await runRound(prompt);
    if (result) input.onUsage?.({ inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    if (result?.skipped) {
      // 内部格式核对/轮次跳过原因只进 trace 的 followup_analysis_skipped 事件（onSkip），
      // 不塞进面向老师展示的 followup_evidence.gaps「待核实」里。
      input.onSkip?.(result.skipped);
      return null;
    }
    const cleaned = stripVerdictLines(result?.text ?? '');
    if (!result || !cleaned) {
      input.onSkip?.('分析轮无产出（超时或空输出）');
      input.onGap?.('客户端补充分析未返回正文，请核实客户端实现。');
      return null;
    }
    if (cleaned.startsWith(SKIP_SENTINEL)) {
      input.onSkip?.('模型判定无需客户端补充分析');
      return null;
    }
    console.warn('[followup-analysis] 客户端侧分析完成', {
      conversationId: conversation.id,
      chars: cleaned.length,
    });
    return {
      ...(result.sources ? { sources: result.sources } : {}),
      text: cleaned.length > MAX_ANALYSIS_CHARS ? `${cleaned.slice(0, MAX_ANALYSIS_CHARS)}…` : cleaned,
      inputTokens: result.inputTokens,
      outputTokens: result.outputTokens,
    };
  } catch (error) {
    // 分析轮是增强项：失败一律回退为纯转发协查结果，但要留痕可查。
    console.warn('[followup-analysis] 分析轮失败，按纯转发处理', {
      conversationId: conversation.id,
      error: error instanceof Error ? error.message : String(error),
    });
    input.onSkip?.(`分析轮异常：${error instanceof Error ? error.message : String(error)}`);
    input.onGap?.('客户端补充分析执行失败，请核实客户端实现。');
    return null;
  }
}

/** 流内思考捕获：reasoning-delta 按 step-start 分桶累积（与主诊断轮同一模式）。 */
function accumulateThinking(steps: string[], chunk: { type: string; payload?: unknown }): void {
  if (chunk.type === 'step-start') {
    steps.push('');
  } else if (chunk.type === 'reasoning-delta') {
    if (steps.length === 0) steps.push('');
    steps[steps.length - 1] += ((chunk.payload as { text?: string } | undefined)?.text ?? '');
  }
}

/** 真实模型轮：临时绑定会话已挂载的源码快照，小步数、硬超时。 */
async function runSourceAnalysisRound(input: {
  modelConfiguration: ModelConfiguration;
  capabilities: Pick<CapabilityMcp, 'createRepositorySession'>;
  conversation: ConversationRecord;
  prompt: string;
  mastra?: Mastra;
}): Promise<FollowupAnalysis | null> {
  const workspacePath = input.conversation.workspace_path;
  if (!workspacePath) return null;

  const holder = new LazySourceHolder(input.capabilities, input.conversation.id);
  try {
    await holder.bind(workspacePath, 'incident', input.conversation.platform ?? undefined);
    const model = await input.modelConfiguration.languageModel(input.conversation.model_override);
    const agent = new Agent({
      id: 'followup-source-analysis',
      name: 'Followup Source Analysis',
      instructions: INSTRUCTIONS,
      model,
      // 与主诊断同一个 Mastra：trace 经 ConversationSpanFileExporter 落盘，调试面板可见。
      ...(input.mastra ? { mastra: input.mastra } : {}),
    });
    const observations = new ObservationRegistry({
      resolveSource: target => sourceRouteOf(input.conversation, target, holder),
    });
    const guard = new RoundGuard({ observations, callLimit: 8 });
    const tools = createLazySourceToolset(holder).repository!;
    const repository = Object.fromEntries(Object.entries(tools).map(([name, tool]) =>
      [name, guard.wrap(tool as typeof tool & { execute?: (...args: any[]) => any }, 'repository', name)]));
    const output = await agent.stream(input.prompt, {
      toolsets: { repository },
      abortSignal: AbortSignal.timeout(TIMEOUT_MS),
      maxSteps: MAX_STEPS,
      tracingOptions: {
        metadata: {
          conversation_id: input.conversation.id,
          conversation_created_at: input.conversation.created_at ?? null,
          message_id: null,
          purpose: 'compass_followup_analysis',
          x_opik_request_id: getOpikRequestId() ?? null,
        },
      },
    });
    const usagePromise = output.usage.catch(() => null);
    let text = '';
    let streamFailed = false;
    const thinkingSteps: string[] = [];
    try {
      for await (const chunk of output.fullStream) {
        accumulateThinking(thinkingSteps, chunk);
        if (chunk.type === 'step-start') text = '';
        if (chunk.type === 'text-delta') text += chunk.payload.text;
      }
    } catch {
      streamFailed = true;
    } finally {
      // 思考侧通道与 trace 封盘按会话 FIFO 对齐：本轮 span 已起步就记录一次
      // （哪怕全空），否则后续轮的思考会被本轮 trace 错位抢走。仅在挂了
      // mastra（会产生 trace）时记录。
      if (input.mastra) recordRoundThinking(input.conversation.id, thinkingSteps);
    }
    const usage = await usagePromise;
    const tokens = { inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null };
    if (streamFailed) return { ...tokens, text: '', skipped: '源码分析模型轮未能完成，已保留原回执。' };
    const body = stripVerdictLines(text);
    if (!body || body.startsWith(SKIP_SENTINEL)) return { ...tokens, text: body };
    const verified = groundSourceAnalysis(body, observations.entries.values());
    if (!verified || verified.text.length > MAX_ANALYSIS_CHARS) {
      return { ...tokens, text: '', skipped: '客户端补充分析缺少可核对的源码位置或超出长度限制，已保留原回执。' };
    }
    return { ...verified, ...tokens };
  } finally {
    await holder.close().catch(() => undefined);
  }
}

// ———— 知音楼自适应综合答复轮 ————

const SYNTHESIS_MAX_CHARS = 4_000;
const SYNTHESIS_TIMEOUT_MS = 90_000;

export type SynthesisEvidence = {
  id: string;
  kind: 'external' | 'source';
  source?: string;
  location?: string | null;
  /** 是否属于本次协查回执（区别于原轮客户端源码证据）。 */
  receipt?: boolean;
};

const INTENT_LABEL: Record<ResponseIntent, string> = {
  explanation: '规则/实现解释',
  lookup: '信息查询',
  incident: '实际异常排查',
  unknown: '意图待确认（保持中性表达）',
};

/** 综合轮复用自然答复规范与证据边界，不再按初稿标题选择故障/实现模板。 */
export function synthesisInstructionsFor(_intent?: ResponseIntent | null): string {
  return `${YACH_ADAPTIVE_REPLY_INSTRUCTIONS}\n\n${YACH_FOLLOWUP_SYNTHESIS_APPEND}`;
}

/** 初步判定：优先取发起协查那一轮的 assistant 正文（message_id 锚定）。
 *  仅未指定锚点的旧调用方可回退到最后一条非协查回执的 assistant。 */
function preliminaryAnswer(conversation: ConversationRecord, anchorMessageId?: string): string {
  if (anchorMessageId) {
    const anchored = conversation.messages.find(
      (message) => message.id === anchorMessageId
        && message.role === 'assistant'
        && !message.content.startsWith('【服务端协查结果】'),
    );
    return anchored?.content ?? '';
  }
  const assistant = [...conversation.messages].reverse().find(
    (message) => message.role === 'assistant' && !message.content.startsWith('【服务端协查结果】'),
  );
  return assistant?.content ?? '';
}

/** 综合轮失败时的回退正文：保留事实与缺口，按原问题意图表达，不回到故障归属模板。 */
export function composeYachFollowupFallback(input: {
  outcome: CompassFollowupOutcome;
  intent: ResponseIntent;
  analysis?: string | null;
  parentContent?: string;
  remoteEvidenceId?: string | null;
}): string {
  const { outcome, intent } = input;
  const parentVerdict = /判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常)/.exec(input.parentContent ?? '')?.[1];
  let verdict: string;
  if (intent === 'explanation' || intent === 'lookup') verdict = '信息查询';
  else if (intent === 'incident') {
    if (outcome.state !== 'completed' || !outcome.text.trim() || outcome.truncated) verdict = '证据不足';
    else verdict = parentVerdict && parentVerdict !== '工具异常' ? parentVerdict : '可能定位';
  } else verdict = parentVerdict ?? '证据不足';

  const lines = [`判定：${verdict}`];
  if (outcome.state === 'completed' && outcome.text.trim() && !outcome.truncated) {
    const serverText = leadYachServerConclusion(stripYachSourceMetadata(outcome.text));
    if (serverText) lines.push('', serverText);
    if (input.remoteEvidenceId) lines.push(`依据 ${input.remoteEvidenceId}`);
  } else {
    lines.push('', '目前还没有取得可确认的服务端结论，先保留已确认的事实与缺口。');
  }
  const analysis = stripYachSourceMetadata(input.analysis);
  if (analysis) lines.push('', analysis);
  return lines.join('\n');
}

function synthesisVerdictSeed(preliminary: string, intent: ResponseIntent): string {
  const matched = /判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)/.exec(preliminary)?.[1];
  if (matched) return matched;
  if (intent === 'explanation' || intent === 'lookup') return '信息查询';
  if (intent === 'incident') return '可能定位';
  return '证据不足';
}

/**
 * 综合轮输出归一：去掉内部溯源块、规范首行判定锚点。
 * 模型合理省略锚点时沿用原轮既有判定，随后仍经过全部证据强度与引用校验。
 */
function normalizeYachSynthesisAnswer(text: string, preliminary: string, intent: ResponseIntent): string {
  const raw = stripYachSourceMetadata(text).trim();
  if (!raw) return '';
  const lines = raw.split(/\r?\n/);
  const first = lines[0] ?? '';
  const matched = /^\s*(?:\*\*|__)?\s*判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)\s*(?:[（(]\s*初步\s*[)）])?\s*[。.]?\s*(?:\*\*|__)?\s*(.*)$/.exec(first);
  if (matched) {
    const verdict = matched[1]!;
    const trailing = matched[2]!.trim();
    const rest = lines.slice(1).join('\n').trim();
    const body = [trailing, rest].filter(Boolean).join('\n\n');
    return body ? `判定：${verdict}\n\n${body}` : '';
  }
  // 已出现但位置/格式不规范的判定行留给原校验拒绝，避免悄悄修正多锚点或错位锚点。
  if (/判定\s*[:：]/.test(raw)) return raw;
  // 仅对明确带结论段的结构化输出补回原轮判定；普通无锚点文本仍交给校验拒绝。
  const structuredConclusion = /(?:^|\n)\s*(?:#{1,6}\s*(?:核心|最终)?结论(?:\*\*)?\s*(?:\r?\n|$)|(?:\*\*)?(?:核心|最终)?结论(?:\*\*)?\s*[:：])/.test(raw);
  if (!structuredConclusion) return raw;
  return `判定：${synthesisVerdictSeed(preliminary, intent)}\n\n${raw}`;
}

export async function synthesizeYachFollowupReply(input: {
  modelConfiguration: ModelConfiguration;
  conversation: ConversationRecord;
  outcome: CompassFollowupOutcome;
  /** 发起协查时的协查问题（兼容旧调用方/测试）。 */
  question?: string;
  /** 发起协查时的原问题（用户原文）：优先用于意图与综合。 */
  originalQuestion?: string;
  /** 发起协查那一轮的 assistant 消息 id：锚定「客户端侧初步判定」。 */
  preliminaryMessageId?: string;
  /** 客户端侧源码分析正文（纯服务端原因时为 null）。 */
  analysis?: string | null;
  /** 原问题的已解析意图；缺省按原问题纯函数推导。 */
  intent?: ResponseIntent;
  /** 本轮可供综合稿引用的真实证据（先构造后生成，不允许猜编号）。 */
  availableEvidence?: SynthesisEvidence[];
  /** 本次协查回执的外部证据编号；缺省从 availableEvidence 的 compass_followup 来源推导。 */
  receiptEvidenceIds?: string[];
  /** 仍未解决的缺口，供综合稿保留，不得在改写中消除。 */
  gaps?: string[];
  mastra?: Mastra;
  /** 测试可注入的模型轮实现；缺省走真实 Mastra Agent（无工具）。 */
  runRound?: (prompt: string) => Promise<FollowupAnalysis | null>;
  onSkip?: (reason: string) => void;
  onUsage?: (usage: Pick<FollowupAnalysis, 'inputTokens' | 'outputTokens'>) => void;
}): Promise<FollowupAnalysis | null> {
  const { conversation, outcome } = input;
  if (outcome.state !== 'completed' || !outcome.text.trim() || outcome.truncated) {
    input.onSkip?.('协查未完成或无结论文本');
    return null;
  }

  const preliminary = preliminaryAnswer(conversation, input.preliminaryMessageId);
  if (input.preliminaryMessageId && !preliminary) {
    input.onSkip?.('发起协查的原回答缺失');
    return null;
  }
  const questionText = input.originalQuestion?.trim() || input.question?.trim() || lastUserText(conversation);
  const intent = input.intent ?? classifyResponseIntent(questionText);
  const evidence = input.availableEvidence ?? [];
  const receiptIds = new Set(input.receiptEvidenceIds ?? evidence
    .filter((item) => item.receipt === true
      || (item.kind === 'external' && item.source === 'compass:compass_followup'))
    .map((item) => item.id));
  const orderedEvidence = [
    ...evidence.filter((item) => receiptIds.has(item.id)),
    ...evidence.filter((item) => !receiptIds.has(item.id)),
  ];
  const evidenceLines = orderedEvidence.length
    ? orderedEvidence.map((item) => `- ${item.id}（${item.kind}${item.source ? ` / ${item.source}` : ''}${item.location ? ` / ${item.location}` : ''}${receiptIds.has(item.id) ? '；本次完成态服务端回执，服务端主张必须引用' : ''}）`).join('\n')
    : '（本轮没有可引用的已登记证据编号）';
  const receiptList = [...receiptIds];
  const prompt = [
    `用户问题原文：${questionText}`,
    `原问题意图：${INTENT_LABEL[intent]}`,
    '',
    '可引用证据（只能引用以下真实 ev-ID，不得编造新编号）：',
    evidenceLines,
    ...(receiptList.length ? [
      '',
      `【必须引用】本次服务端完成态回执编号：${receiptList.join('、')}。凡写到服务端字段实际值、类型、接口行为或服务端结论，必须在该句或该段引用此编号；只引客户端源码读取页会被系统拒绝。`,
    ] : []),
    '',
    '内部初稿（未对外发送，不得继承其中没有证据的判断）：',
    preliminary || '（无）',
    '',
    `服务端协查结论（来源：本轮完成态回执${receiptList.length ? ` ${receiptList.join('、')}` : ''}，已去除内部溯源信息）：`,
    stripYachSourceMetadata(outcome.text),
    ...(input.analysis?.trim() ? ['', '客户端侧源码补充分析：', input.analysis.trim()] : []),
    ...(input.gaps?.length ? ['', '未解决缺口：', ...input.gaps.map((gap) => `- ${gap}`)] : []),
  ].join('\n');

  const runRound = input.runRound ?? (async (promptText: string) => {
    const model = await input.modelConfiguration.languageModel(input.conversation.model_override);
    const agent = new Agent({
      id: 'yach-followup-synthesis',
      name: 'Yach Followup Synthesis',
      instructions: synthesisInstructionsFor(intent),
      model,
      ...(input.mastra ? { mastra: input.mastra } : {}),
    });
    const output = await agent.stream(promptText, {
      abortSignal: AbortSignal.timeout(SYNTHESIS_TIMEOUT_MS),
      maxSteps: 2,
      tracingOptions: {
        metadata: {
          conversation_id: input.conversation.id,
          conversation_created_at: input.conversation.created_at ?? null,
          message_id: null,
          purpose: 'yach_followup_synthesis',
          x_opik_request_id: getOpikRequestId() ?? null,
        },
      },
    });
    const usagePromise = output.usage.catch(() => null);
    let text = '';
    let streamFailed = false;
    const thinkingSteps: string[] = [];
    try {
      for await (const chunk of output.fullStream) {
        accumulateThinking(thinkingSteps, chunk);
        if (chunk.type === 'step-start') text = '';
        if (chunk.type === 'text-delta') text += chunk.payload.text;
      }
    } catch {
      streamFailed = true;
    } finally {
      if (input.mastra) recordRoundThinking(input.conversation.id, thinkingSteps);
    }
    const usage = await usagePromise;
    return { text: streamFailed ? '' : text, inputTokens: usage?.inputTokens ?? null, outputTokens: usage?.outputTokens ?? null };
  });

  try {
    const evidenceScopeProvided = evidence.length > 0 || input.receiptEvidenceIds !== undefined;
    const allowed = new Set(evidence.map((item) => item.id));
    const evidenceById = new Map(evidence.map((item) => [item.id, item]));
    const evaluate = (raw: string) => {
      const cleaned = normalizeYachSynthesisAnswer(raw, preliminary, intent);
      const verdicts = cleaned.match(/判定\s*[:：]/g);
      const validVerdict = /^判定\s*[:：]\s*(已定位|可能定位|证据不足|工具异常|信息查询)[ \t]*\r?\n\s*\S/.test(cleaned)
        && !/[（(]\s*初步\s*[）)]/.test(cleaned);
      const cited = [...cleaned.matchAll(/(?<![A-Za-z0-9_-])ev-[A-Za-z0-9_-]+(?![A-Za-z0-9_-])/g)].map((match) => match[0]);
      const citationsValid = cited.every((id) => allowed.has(id))
        && (allowed.size === 0 || cited.length > 0);
      // 综合稿使用服务端结论作确定主张时，必须引用本次协查回执证据，不能只引客户端读取页。
      const serverClaimNeedsReceipt = evidenceScopeProvided
        && hasDefinitiveServerClaim(cleaned, 'mixed')
        && !cited.some((id) => receiptIds.has(id));
      const parsedVerdict = parseVerdictMarker(cleaned);
      const strengthIssue = parsedVerdict ? answerStrengthIssue(cleaned, parsedVerdict) : null;
      const pageIssue = fabricatedComparisonPageIssue(cleaned, (id) => evidenceById.get(id));
      return { cleaned, verdicts, validVerdict, citationsValid, serverClaimNeedsReceipt, strengthIssue, pageIssue };
    };
    const passesExceptReceipt = (checked: ReturnType<typeof evaluate>) =>
      checked.verdicts?.length === 1 && checked.validVerdict && checked.citationsValid
      && !checked.strengthIssue && !checked.pageIssue && checked.cleaned.length <= SYNTHESIS_MAX_CHARS;
    const passes = (checked: ReturnType<typeof evaluate>) =>
      passesExceptReceipt(checked) && !checked.serverClaimNeedsReceipt;

    let result = await runRound(prompt);
    if (result) input.onUsage?.({ inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    let checked = evaluate(result?.text ?? '');
    // 仅当其他校验全部通过、唯一问题是漏引本次回执时，用同一综合模型带明确反馈重试一次。
    if (!passes(checked) && passesExceptReceipt(checked) && checked.serverClaimNeedsReceipt && receiptList.length) {
      console.warn('[followup-analysis] 综合答复漏引服务端回执，带反馈重试一次', {
        conversationId: conversation.id,
      });
      const retryPrompt = [
        prompt,
        '',
        `上一次综合稿因“服务端主张未引用本次完成态回执编号”被拒绝。请保留已确认的结论与服务端关键字段，不要新增无证据判断；凡涉及服务端字段实际值、类型、接口行为或服务端结论，必须在对应句子或段落引用 ${receiptList.join('、')}；客户端源码事实继续引用对应的源码 ev-ID。只输出最终答复。`,
      ].join('\n');
      const retry = await runRound(retryPrompt);
      if (retry) input.onUsage?.({ inputTokens: retry.inputTokens, outputTokens: retry.outputTokens });
      result = retry ?? result;
      checked = evaluate(retry?.text ?? '');
    }
    if (!passes(checked)) {
      console.warn('[followup-analysis] 综合答复格式校验失败，回退拼装文案', {
        conversationId: conversation.id,
      });
      input.onSkip?.('综合轮无产出或格式校验失败');
      return null;
    }
    console.warn('[followup-analysis] 知音楼综合答复完成', {
      conversationId: conversation.id,
      chars: checked.cleaned.length,
    });
    return {
      text: checked.cleaned,
      inputTokens: result?.inputTokens ?? null,
      outputTokens: result?.outputTokens ?? null,
    };
  } catch (error) {
    console.warn('[followup-analysis] 综合答复轮失败，回退拼装文案', {
      conversationId: conversation.id,
      error: error instanceof Error ? error.message : String(error),
    });
    input.onSkip?.(`综合轮异常：${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
