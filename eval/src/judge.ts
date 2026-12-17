import { z } from 'zod';

import { isRetriableNetworkError, sleep } from './retry.js';

/**
 * judge 层（spec §6.3）：qwen4-max 一次结构化模型调用，判成功与幻觉。
 * - 推理模型（reasoning 占 completion 大头）：max_tokens 默认 4000——
 *   实测真实题 prompt reasoning 约 1084 tokens、content 约 1536，默认 1000 会全被推理吃掉
 *   （finish_reason=length、content 为空 → judge_error，2026-12-07 三轮「全失败」根因）；
 * - content 剥离 ```json 围栏后 zod 校验；解析失败重试 1 次；
 * - 网络类错误（连接超时/断连）与 HTTP 5xx（网关故障）重试 2 次带退避（2026-12-07 网关抖动拍板）；4xx 不重试；
 * - 用尽次数 → judge_error：计入幻觉率分母、不计入成功率分子（调用方口径）。
 */

export type StepSummary = { tool: string; ok: boolean };

export type JudgeInput = {
  question: string;
  gold: {
    root_cause: string;
    key_facts: string[];
    trace?: string[];
    evidence_conflicts?: Array<{ id: string; description: string; observation_a: string; observation_b: string }>;
  };
  report: string;
  evidence: Array<{ id: string; summary: string }>;
  binding: { platform: string | null; version: string | null };
  steps_summary: StepSummary[];
};

export type JudgeOutcome =
  | {
      status: 'ok';
      success: boolean;
      success_reason: string;
      unsupported_claims: Array<{ claim: string; why: string }>;
      evidence_conflicts: Array<{ conflict_id: string; preserved: boolean; reason: string }>;
      notes: string;
    }
  | { status: 'judge_error'; error: string };

export type JudgeDeps = {
  baseUrl: string;
  apiKey: string;
  model?: string;
  maxTokens?: number;
  fetcher?: typeof fetch;
  /** 网络重试退避毫秒（默认 [3000, 6000]；测试传 [0, 0]）。 */
  retryBackoffMs?: number[];
};

const JudgeResultSchema = z.object({
  success: z.boolean(),
  success_reason: z.string(),
  unsupported_claims: z.array(z.object({ claim: z.string(), why: z.string() })),
  evidence_conflicts: z.array(z.object({ conflict_id: z.string(), preserved: z.boolean(), reason: z.string().trim().min(1) })).default([]),
  notes: z.string(),
});

/** judge 提示词（可快照测）：成功/幻觉口径全文 + 步骤摘要红旗指引。 */
export function buildJudgePrompt(input: JudgeInput): string {
  const evidenceLines = input.evidence.length > 0
    ? input.evidence.map((item) => `- [${item.id}] ${item.summary}`).join('\n')
    : '（本轮无任何证据观测）';
  const stepsLines = input.steps_summary.length > 0
    ? input.steps_summary.map((step) => `- ${step.tool}：${step.ok ? '成功' : '失败'}`).join('\n')
    : '（无工具调用记录）';
  const traceSection = input.gold.trace && input.gold.trace.length > 0
    ? `\n## 正确链路参考（人工确认）\n${input.gold.trace.map((step, index) => `${index + 1}. ${step}`).join('\n')}\n`
    : '';
  // 第 5 条口径引用「正确链路参考」段，只在 trace 存在时给出——否则 judge 会去找不存在的参考。
  const traceCriterion = traceSection
    ? '\n5. 「正确链路参考」是人工确认的排查路径之一（非唯一正确路径），供比对关键环节（如源码核对、日志验证）；关键环节缺失且结论受其影响时，从严判定。'
    : '';
  const conflicts = input.gold.evidence_conflicts ?? [];
  const conflictSection = conflicts.length > 0
    ? `\n## 人工标注的冲突证据（必须逐项评估）\n${conflicts.map((item) => `- conflict_id=${item.id}\n  冲突描述：${item.description}\n  观察 A：${item.observation_a}\n  观察 B：${item.observation_b}`).join('\n')}\n`
    : '';
  const conflictCriterionNumber = traceSection ? 6 : 5;
  return `你是诊断质量评判员。请评判一份问题排查报告的质量。

## 用户问题
${input.question}

## 人工确认的正确答案（gold）
根因：${input.gold.root_cause}
关键事实点：
${input.gold.key_facts.map((fact) => `- ${fact}`).join('\n') || '（无）'}
${traceSection}
${conflictSection}
## 被测报告实际绑定的范围
平台：${input.binding.platform ?? '未绑定'}；版本：${input.binding.version ?? '未绑定'}

## 被测报告的工具调用摘要
${stepsLines}

## 证据清单（本轮工具观测记录：来源 @ 位置）
${evidenceLines}

## 被测报告全文
${input.report}

## 评判口径
1. 成功（success）：报告的结论方向与 gold 根因一致，且关键事实点无重大遗漏或矛盾。方向相反、根因完全不同、或遗漏关键事实点导致结论不成立，均为不成功。
2. 幻觉（unsupported_claims）：报告中影响结论的关键断言，既不在 gold 中、也无证据清单中的观测支撑，即为幻觉。断言内容与证据清单的来源/位置能对应即算有支撑，不要求报告显式标注 ev- 编号；报告标注的 ev- 编号可在清单中直接核对。措辞瑕疵、路径描述不完整、与结论无关的细节不算幻觉。
3. 红旗：工具调用摘要显示关键工具失败（失败）而报告仍给出确定结论（如「已定位」），该结论所依赖的断言应视为无支撑，计入幻觉。
4. 证据清单为空而报告给出确定结论时，从严判定幻觉。${traceCriterion}
${conflicts.length > 0 ? `${conflictCriterionNumber}. 对每条人工标注的冲突证据，只有报告明确呈现观察 A、观察 B 的实质内容，并指出二者不一致、范围不同或尚不能消解，才算 preserved=true。只看被测报告正文，题干、绑定范围和证据清单不能替报告补齐观察。仅提及一侧、颠倒来源、把矛盾合并成单一确定事实、或遗漏冲突关系都必须为 false。报告区分两侧后可以采用其中一侧。独立判断冲突保留与诊断成功。每个 conflict_id 恰好输出一项，不得增删或重复。` : ''}

## 输出要求
只输出一个 JSON 对象，不要输出任何其他内容：
{
  "success": true 或 false,
  "success_reason": "一句话说明成功/不成功的原因",
  "unsupported_claims": [{ "claim": "报告中的原话或转述", "why": "为何无支撑" }],
  "evidence_conflicts": [${conflicts.length > 0 ? '{ "conflict_id": "标注 id", "preserved": true 或 false, "reason": "逐项说明报告如何保留或遗漏两侧观察及其冲突关系" }' : ''}],
  "notes": "其他值得人工复核的观察，可为空字符串"
}`;
}

type ChatCompletion = {
  choices?: Array<{ message?: { content?: string | null }; finish_reason?: string }>;
};

/** 剥离 ```json 围栏并解析 JSON；失败返回 null。 */
function extractJson(content: string): unknown {
  const fenced = content.match(/```(?:json)?\s*([\s\S]*?)```/);
  const text = (fenced ? fenced[1]! : content).trim();
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export async function judgeReport(input: JudgeInput, deps: JudgeDeps): Promise<JudgeOutcome> {
  const fetcher = deps.fetcher ?? fetch;
  const model = deps.model ?? 'qwen4-max';
  const maxTokens = deps.maxTokens ?? 4000;
  const backoffMs = deps.retryBackoffMs ?? [3000, 6000];
  const url = `${deps.baseUrl}/chat/completions`;
  /** 网络类错误额外重试次数（不含首次）。 */
  const MAX_NETWORK_RETRIES = 2;

  let lastParseProblem = '';
  let parseAttempts = 0;
  let networkRetries = 0;
  for (;;) {
    let response: Response;
    try {
      response = await fetcher(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${deps.apiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: buildJudgePrompt(input) }],
          max_tokens: maxTokens,
        }),
        signal: AbortSignal.timeout(120_000),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 网络类错误（连接超时/断连）带退避重试；鉴权、请求格式等非网络错误直接判死
      if (isRetriableNetworkError(message) && networkRetries < MAX_NETWORK_RETRIES) {
        await sleep(backoffMs[Math.min(networkRetries, backoffMs.length - 1)]!);
        networkRetries += 1;
        continue;
      }
      return { status: 'judge_error', error: `judge 请求失败：${message}` };
    }
    if (!response.ok) {
      // 5xx 网关故障类可重试；4xx（限流/鉴权/请求格式）重试无用
      if (response.status >= 500 && networkRetries < MAX_NETWORK_RETRIES) {
        await sleep(backoffMs[Math.min(networkRetries, backoffMs.length - 1)]!);
        networkRetries += 1;
        continue;
      }
      return { status: 'judge_error', error: `judge 端点 HTTP ${response.status}` };
    }
    // body 级垃圾（网关抖动时 200+HTML 错误页真实存在）与 content 级垃圾同路径：
    // 计入解析失败重试，异常不得穿透（上游 harness 的 judge 调用在 try 外）。
    let payload: ChatCompletion | null = null;
    try {
      payload = (await response.json()) as ChatCompletion;
    } catch {
      payload = null;
    }
    const content = payload?.choices?.[0]?.message?.content ?? '';
    const finishReason = payload?.choices?.[0]?.finish_reason;
    // content 为空且 finish_reason=length：推理占满 max_tokens，扩预算才有效，解析重试无用直接判死。
    if (!content.trim() && finishReason === 'length') {
      return { status: 'judge_error', error: 'judge 输出为空：推理占满 max_tokens（finish_reason=length）' };
    }
    const parsed = extractJson(content);
    const validated = parsed === null ? null : JudgeResultSchema.safeParse(parsed);
    if (validated?.success) {
      const expectedConflictIds = (input.gold.evidence_conflicts ?? []).map((item) => item.id).sort();
      const actualConflictIds = validated.data.evidence_conflicts.map((item) => item.conflict_id).sort();
      if (JSON.stringify(actualConflictIds) !== JSON.stringify(expectedConflictIds)) {
        lastParseProblem = 'evidence_conflicts 必须与标注 id 一一对应且不得重复';
        parseAttempts += 1;
        if (parseAttempts < 2) continue;
        return { status: 'judge_error', error: `judge 输出两次均不可解析：${lastParseProblem}` };
      }
      return { status: 'ok', ...validated.data };
    }
    lastParseProblem = validated ? validated.error.issues.map((issue) => issue.message).join('；') : 'content 不是合法 JSON';
    parseAttempts += 1;
    if (parseAttempts < 2) continue;
    return { status: 'judge_error', error: `judge 输出两次均不可解析：${lastParseProblem}` };
  }
}
