import type { ResponseIntent } from '../../domain/schemas.js';
import { stripYachSourceMetadata } from '../../diagnosis/yach-server-conclusion.js';
import { integrationWarn } from '../../observability/integration-log.js';
import { IM_MESSAGE_LIMIT } from './cli.js';

const TRUNCATE_SUFFIX = '\n…（已截断）';
const VERDICT_INLINE = /判定\s*[:：]\s*(?:已定位|可能定位|证据不足|工具异常|信息查询)(?:\s*[（(]\s*初步\s*[)）])?/;

export type YachDisplayOptions = {
  knownEvidenceIds?: Iterable<string>;
  /** 当前问题原文：用于保护用户正在讨论的 ev-ID 字面量。 */
  question?: string;
  intent?: ResponseIntent;
  maxLength?: number;
  /** 只有调用方确有可用的已鉴权入口时才传入；没有时不编造链接。 */
  basisUrl?: string;
};

function fallbackForIntent(intent?: ResponseIntent): string {
  if (intent === 'explanation' || intent === 'lookup') return '已核实相关信息，请打开工作台查看详情。';
  if (intent === 'incident') return '目前还不能确认这次异常的原因，请打开工作台查看详情。';
  return '已处理，请打开工作台查看详情。';
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function protectSegments(text: string): { protected: string; restore: (value: string) => string } {
  const saved: string[] = [];
  const token = (index: number) => `\uE000${index}\uE001`;
  const protectedText = text.replace(/(```[\s\S]*?```|`[^`\n]*`)/g, (match) => {
    const index = saved.length;
    saved.push(match);
    return token(index);
  });
  return {
    protected: protectedText,
    restore: (value: string) => value.replace(/\uE000(\d+)\uE001/g, (_m, index: string) => saved[Number(index)] ?? ''),
  };
}

function cleanAfterCitations(text: string): string {
  return text
    .replace(/[ \t]+([，。；：！？、])/g, '$1')
    .replace(/[（(\[【{]\s*(?:判定锚点|判定依据)\s*[:：]?\s*[）)\]】}]/g, '')
    .replace(/[（(\[【{]\s*[）)\]】}]/g, '')
    .replace(/\s*(?:判定锚点|判定依据)\s*[:：]\s*(?=[，。；、\n]|$)/g, '')
    .replace(/(^|\n)\s*(?:依据|来源|参考)\s*[:：]?\s*(?=\n|$)/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 确定性 IM 展示适配：内部答案保留判定锚点与真实 ev-ID，出站只移除系统标记。
 * 不知道/未注册的 ev- 字符串、代码块/行内代码里的字面量、用户问题中讨论的 ev-ID 保持原样。
 */
export function formatYachDisplayReply(text: string | null | undefined, options: YachDisplayOptions = {}): string {
  // 兜底再剥一次内部溯源：即便历史/模型输出回显了代码来源或版本提示，也不外发。
  const raw = stripYachSourceMetadata(text?.trim() ?? '');
  if (!raw) {
    integrationWarn('yach', 'display fallback', { reason: 'empty_internal_answer', intent: options.intent ?? 'unknown' });
    return fallbackForIntent(options.intent);
  }

  const lines = raw.split(/\r?\n/);
  let body = '';
  let foundAnchor = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const match = line.match(VERDICT_INLINE);
    if (!match || match.index === undefined) continue;
    let before = line.slice(0, match.index);
    let after = line.slice(match.index + match[0].length);
    if (/\*\*\s*$/.test(before) && /^\s*\*\*/.test(after)) {
      before = before.replace(/\*\*\s*$/, '');
      after = after.replace(/^\s*\*\*/, '');
    }
    const onlyMarkerPrefix = !before.replace(/[#*　\s]/g, '');
    const afterClean = /^[#*　\s]*$/.test(after) ? '' : after;
    const restAfter = [afterClean, ...lines.slice(index + 1)].join('\n').trim();
    foundAnchor = true;
    if (onlyMarkerPrefix || restAfter) {
      // 首行/独行锚点，或锚点前是工具间播报：从锚点后的正文开始。
      body = onlyMarkerPrefix
        ? [afterClean.trim(), ...lines.slice(index + 1)].join('\n').trim()
        : restAfter;
    } else {
      // 兼容句尾锚点：保留锚点前的结论正文，只移除系统锚点本身。
      const cleanedLines = [...lines.slice(0, index), `${before}${afterClean}`, ...lines.slice(index + 1)];
      body = cleanedLines.join('\n').trim();
    }
    break;
  }
  if (!foundAnchor) {
    integrationWarn('yach', 'display fallback', { reason: 'missing_verdict_anchor', intent: options.intent ?? 'unknown', chars: raw.length });
    return fallbackForIntent(options.intent);
  }
  if (!body) {
    integrationWarn('yach', 'display fallback', { reason: 'empty_after_anchor', intent: options.intent ?? 'unknown' });
    return fallbackForIntent(options.intent);
  }

  const known = [...new Set([...options.knownEvidenceIds ?? []].filter((id) => /^ev-[A-Za-z0-9_-]+$/.test(id)))];
  const questionIds = new Set((options.question?.match(/ev-[A-Za-z0-9_-]+/g) ?? []));
  const { protected: protectedBody, restore } = protectSegments(body);
  let cleaned = protectedBody;
  let removedCitation = false;

  if (known.length) {
    const idAlt = known.map(escapeRegExp).join('|');
    // 成组引用（【ev-…】/（ev-…、ev-…）/[ev-…]）整组移除。
    const group = new RegExp(
      `(?:【\\s*(?:${idAlt})(?:\\s*[、,，/]\\s*(?:${idAlt}))*\\s*】|（\\s*(?:${idAlt})(?:\\s*[、,，/]\\s*(?:${idAlt}))*\\s*）|\\(\\s*(?:${idAlt})(?:\\s*[、,，/]\\s*(?:${idAlt}))*\\s*\\)|\\[\\s*(?:${idAlt})(?:\\s*[、,，/]\\s*(?:${idAlt}))*\\s*\\]|\\{\\s*(?:${idAlt})(?:\\s*[、,，/]\\s*(?:${idAlt}))*\\s*\\})`,
      'g',
    );
    cleaned = cleaned.replace(group, () => { removedCitation = true; return ''; });

    // 用户问题正在讨论的裸 ev-ID 字面量先保护，其余已注册裸 ID 移除。
    const protectedIds = known.filter((id) => questionIds.has(id));
    if (protectedIds.length) {
      const protectRe = new RegExp(`(?<![A-Za-z0-9_-])(?:${protectedIds.map(escapeRegExp).join('|')})(?![A-Za-z0-9_-])`, 'g');
      const mentions: string[] = [];
      cleaned = cleaned.replace(protectRe, (match) => {
        const index = mentions.length;
        mentions.push(match);
        return `\uE100${index}\uE101`;
      });
      cleaned = cleaned.replace(new RegExp(`(?<![A-Za-z0-9_-])(?:${idAlt})(?![A-Za-z0-9_-])`, 'g'), () => { removedCitation = true; return ''; });
      cleaned = cleaned.replace(/\uE100(\d+)\uE101/g, (_m, index: string) => mentions[Number(index)] ?? '');
    } else {
      cleaned = cleaned.replace(new RegExp(`(?<![A-Za-z0-9_-])(?:${idAlt})(?![A-Za-z0-9_-])`, 'g'), () => { removedCitation = true; return ''; });
    }
  }

  // 在恢复受保护的代码片段之前清理引用占位产生的空括号/空白，避免改写代码内容。
  cleaned = cleanAfterCitations(cleaned);
  cleaned = restore(cleaned).trim();
  if (!cleaned) {
    integrationWarn('yach', 'display fallback', { reason: 'empty_after_citation_cleanup', intent: options.intent ?? 'unknown' });
    return fallbackForIntent(options.intent);
  }

  const url = options.basisUrl?.trim();
  if (url && /^(?:https?:\/\/|\/)/.test(url) && !cleaned.includes(url)) {
    cleaned += `\n\n依据：[查看完整记录](${url})`;
  } else if (removedCitation && !/依据|依据已|记录/.test(cleaned)) {
    cleaned += '\n\n以上依据已保存在工作台记录中。';
  }
  return truncateYachMessage(cleaned, options.maxLength ?? IM_MESSAGE_LIMIT);
}

/** 安全截断：优先段落/行边界，避免半行表格与未闭合代码块。 */
export function truncateYachMessage(text: string, limit: number, suffix = TRUNCATE_SUFFIX): string {
  if (text.length <= limit) return text;
  if (limit <= suffix.length) return suffix.slice(0, Math.max(0, limit));
  const budget = limit - suffix.length;
  let candidate = text.slice(0, budget);

  const paragraphBreak = candidate.lastIndexOf('\n\n');
  const lineBreak = candidate.lastIndexOf('\n');
  if (paragraphBreak >= Math.floor(budget * 0.5)) {
    candidate = candidate.slice(0, paragraphBreak);
  } else if (lineBreak >= Math.floor(budget * 0.35)) {
    candidate = candidate.slice(0, lineBreak);
  } else {
    const punctuationBreak = Math.max(...['。', '；', '！', '？', '.', ';', '!', '?'].map((mark) => candidate.lastIndexOf(mark)));
    if (punctuationBreak > 0) candidate = candidate.slice(0, punctuationBreak + 1);
  }
  candidate = candidate.trimEnd();

  // 若截断落在代码块内（奇数个围栏），回退到该围栏之前；若围栏就在开头，
  // 则预留闭合围栏空间后补上闭合围栏，绝不输出未闭合代码块。
  const fenceMatches = [...candidate.matchAll(/^```/gm)];
  if (fenceMatches.length % 2 === 1) {
    const lastFence = fenceMatches[fenceMatches.length - 1]?.index ?? 0;
    if (lastFence > 0) {
      candidate = candidate.slice(0, lastFence).trimEnd();
    } else {
      const closeFence = '\n```';
      const innerBudget = Math.max(0, budget - closeFence.length);
      const inner = candidate.slice(0, innerBudget).trimEnd();
      if (inner.startsWith('```') && inner.length >= 3) {
        candidate = `${inner}${closeFence}`;
      } else {
        candidate = inner.split('\n').filter((line) => !/^```/.test(line)).join('\n').trimEnd();
      }
    }
  }
  if (!candidate) {
    candidate = text.slice(0, budget)
      .split('\n')
      .filter((line) => !/^```/.test(line))
      .join('\n')
      .trimEnd();
  }
  if (!candidate) return suffix.slice(0, Math.max(0, limit));
  return `${candidate}${suffix}`;
}

/** 在正文末尾保留一个完整后缀块（如归档区/协查提示），超长时先安全裁正文。 */
export function fitYachMessageWithSuffix(body: string, suffixBlock: string, limit = IM_MESSAGE_LIMIT): string {
  if (body.length + suffixBlock.length + 2 <= limit) return `${body}\n\n${suffixBlock}`;
  const budget = Math.max(0, limit - suffixBlock.length - 2);
  const truncated = truncateYachMessage(body, budget);
  return `${truncated}\n\n${suffixBlock}`;
}
