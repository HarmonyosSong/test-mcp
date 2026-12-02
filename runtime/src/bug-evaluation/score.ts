import type { EvalRunResult } from './types.js';

export type RuleScoreOutcome = {
  result: EvalRunResult | null;
  score: number | null;
  summary: string;
  verdict_excerpt: string;
};

function clampScore(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** 优先摘「判定：」段，否则整段助手正文。 */
export function extractVerdictText(agentText: string): string {
  const trimmed = agentText.trim();
  if (!trimmed) return '';
  const match = trimmed.match(/判定[：:]\s*([\s\S]*?)(?=\n{2,}|$)/);
  if (match?.[1]?.trim()) return match[1].trim();
  // 兼容「判定」单独成行后的后续段落。
  const lineMatch = trimmed.match(/(?:^|\n)\s*判定[：:]?\s*\n([\s\S]+)$/);
  if (lineMatch?.[1]?.trim()) return lineMatch[1].trim();
  return trimmed;
}

function normalizeCompact(text: string): string {
  return text.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 中文 bigram + 英文/数字词，用作粗粒度关键词重合。 */
export function extractTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const compact = text.replace(/\s+/g, '');
  for (let i = 0; i < compact.length - 1; i += 1) {
    const a = compact[i]!;
    const b = compact[i + 1]!;
    if (/[\u4e00-\u9fff]/.test(a) && /[\u4e00-\u9fff]/.test(b)) {
      tokens.add(a + b);
    }
  }
  for (const match of text.toLowerCase().match(/[a-z][a-z0-9_]{2,}/g) ?? []) {
    tokens.add(match);
  }
  for (const match of text.match(/\d{2,}/g) ?? []) {
    tokens.add(match);
  }
  return tokens;
}

function overlapRatio(reasonTokens: Set<string>, verdictTokens: Set<string>): number {
  if (reasonTokens.size === 0) return 0;
  let hit = 0;
  for (const token of reasonTokens) {
    if (verdictTokens.has(token)) hit += 1;
  }
  return hit / reasonTokens.size;
}

function looksLikeAskingMore(text: string): boolean {
  return /请提供|需要.*(日志|版本|截图|复现)|信息不足|无法判断|暂时无法|缺少.*(日志|版本)|请补充/.test(
    text,
  );
}

function looksLikeRootCause(text: string): boolean {
  return /原因|根因|导致|因为|由于|bug|缺陷|空指针|崩溃|兼容|配置错误|逻辑错误|判定/.test(
    text,
  );
}

/**
 * 无标准答案时也允许开跑：只归档排查结论，不做 found/wrong 比对。
 */
export function finalizeEvalScore(
  agentText: string,
  reason: string | null | undefined,
): RuleScoreOutcome {
  const verdict = extractVerdictText(agentText);
  if (!reason?.trim()) {
    return {
      result: null,
      score: null,
      summary: `无标准答案（reason），已完成排查未比对。摘录：${verdict.slice(0, 160) || '（空）'}`,
      verdict_excerpt: verdict.slice(0, 400),
    };
  }
  return scoreAgainstReason(agentText, reason);
}

/**
 * 试运行规则打分：与 reason 粗比对，不调用裁判模型。
 * found / not_found / wrong + 0–100。
 */
export function scoreAgainstReason(agentText: string, reason: string): RuleScoreOutcome {
  const verdict = extractVerdictText(agentText);
  const reasonTrimmed = reason.trim();
  const verdictNorm = normalizeCompact(verdict);
  const reasonNorm = normalizeCompact(reasonTrimmed);

  if (!verdictNorm || verdictNorm.length < 8 || looksLikeAskingMore(verdict)) {
    const score = clampScore(Math.min(35, verdictNorm.length * 2));
    return {
      result: 'not_found',
      score,
      summary: `未给出有效根因（或仍在索要信息）。摘录：${verdict.slice(0, 160) || '（空）'}`,
      verdict_excerpt: verdict.slice(0, 400),
    };
  }

  const reasonTokens = extractTokens(reasonTrimmed);
  const verdictTokens = extractTokens(verdict);
  const overlap = overlapRatio(reasonTokens, verdictTokens);
  const substringHit =
    (reasonNorm.length >= 6 && verdictNorm.includes(reasonNorm)) ||
    (verdictNorm.length >= 6 && reasonNorm.includes(verdictNorm));

  if (substringHit || overlap >= 0.35) {
    const score = clampScore(70 + overlap * 30 + (substringHit ? 5 : 0));
    return {
      result: 'found',
      score,
      summary: `与 reason 同向（重合 ${(overlap * 100).toFixed(0)}%）。摘录：${verdict.slice(0, 160)}`,
      verdict_excerpt: verdict.slice(0, 400),
    };
  }

  if (looksLikeRootCause(verdict) && overlap < 0.15) {
    const score = clampScore(20 + overlap * 100);
    return {
      result: 'wrong',
      score,
      summary: `给出了根因表述，但与 reason 明显不符（重合 ${(overlap * 100).toFixed(0)}%）。摘录：${verdict.slice(0, 160)}`,
      verdict_excerpt: verdict.slice(0, 400),
    };
  }

  if (overlap >= 0.2) {
    const score = clampScore(55 + overlap * 40);
    return {
      result: 'found',
      score,
      summary: `与 reason 部分同向（重合 ${(overlap * 100).toFixed(0)}%）。摘录：${verdict.slice(0, 160)}`,
      verdict_excerpt: verdict.slice(0, 400),
    };
  }

  const score = clampScore(25 + overlap * 80);
  return {
    result: looksLikeRootCause(verdict) ? 'wrong' : 'not_found',
    score,
    summary: `结论与 reason 重合偏低（${(overlap * 100).toFixed(0)}%）。摘录：${verdict.slice(0, 160)}`,
    verdict_excerpt: verdict.slice(0, 400),
  };
}
