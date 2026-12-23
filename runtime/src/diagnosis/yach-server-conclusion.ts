/**
 * 知音楼老师侧服务端结论整理：
 * 1. 去掉 Compass 内部溯源/版本提示（代码来源、分支 tag、主集群部署差异等）；
 * 2. 回退拼装时把结论段落提到最前，再呈现服务端关键字段实际值与条件。
 * 原始回执仍保存在 consultation/finding/events 中，不在这里改写证据。
 */

const SOURCE_METADATA_LINE = /^\s*(?:[-*]\s*)?(?:\*\*)?代码来源(?:\*\*)?\s*[:：]/;
const VERSION_NOTE_LINE = /^\s*(?:[-*]\s*)?(?:\*\*)?版本提示(?:\*\*)?[\s　:：]/;
const VERSION_DETAIL_LINE = /^\s*[-*]\s*.*(?:主集群部署|最新成功构建|集群部署|部署版本|取码时)/;

/** 移除只面向内部排障的代码来源/版本提示块，保留代码块、正文、表格与缺口说明。 */
export function stripYachSourceMetadata(text: string | null | undefined): string {
  const raw = text ?? '';
  if (!raw.trim()) return '';
  const output: string[] = [];
  let inFence = false;
  let skippingVersionBlock = false;
  for (const line of raw.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      skippingVersionBlock = false;
      output.push(line);
      continue;
    }
    if (inFence) {
      output.push(line);
      continue;
    }
    if (SOURCE_METADATA_LINE.test(line)) {
      skippingVersionBlock = false;
      continue;
    }
    if (VERSION_NOTE_LINE.test(line)) {
      skippingVersionBlock = true;
      continue;
    }
    if (skippingVersionBlock) {
      if (VERSION_DETAIL_LINE.test(line)) continue;
      if (!line.trim()) {
        skippingVersionBlock = false;
        continue;
      }
      skippingVersionBlock = false;
    }
    output.push(line);
  }
  return output.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function splitParagraphs(text: string): string[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let inFence = false;
  const flush = () => {
    const block = current.join('\n').trim();
    if (block) blocks.push(block);
    current = [];
  };
  for (const line of text.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      current.push(line);
      continue;
    }
    if (!inFence && !line.trim()) {
      flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks;
}

const CONCLUSION_START = /^(?:#{1,6}\s*)?(?:\*\*)?(?:核心|最终)?结论(?:\*\*)?(?:\s*[:：]|\s*$)/;
const CONCLUSION_HEADING_ONLY = /^(?:#{1,6}\s*)?(?:\*\*)?(?:核心|最终)?结论(?:\*\*)?\s*[:：]?\s*$/;

/** 若服务端原文把结论放在字段表之后，整理为“先结论、后关键字段与条件”。 */
export function leadYachServerConclusion(text: string): string {
  const blocks = splitParagraphs(text);
  if (blocks.length < 2) return text;
  const index = blocks.findIndex((block) => CONCLUSION_START.test(block.trim()));
  if (index < 0 || index === 0) return text;
  let conclusion = blocks[index]!;
  let rest = blocks.filter((_, i) => i !== index);
  if (CONCLUSION_HEADING_ONLY.test(conclusion.trim()) && index + 1 < blocks.length) {
    const next = blocks[index + 1]!;
    conclusion = `${conclusion}\n\n${next}`;
    rest = blocks.filter((_, i) => i !== index && i !== index + 1);
  }
  return [conclusion, ...rest].join('\n\n').trim();
}
