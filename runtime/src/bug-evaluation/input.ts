/** 洗 Zeus HTML steps 为纯文本，禁止把 reason/solution 喂给模型。 */
export function htmlToPlainText(html: string | null | undefined): string {
  if (!html) return '';
  return html
    .replace(/<\s*br\s*\/?>/gi, '\n')
    .replace(/<\/\s*p\s*>/gi, '\n')
    .replace(/<\/\s*div\s*>/gi, '\n')
    .replace(/<\/\s*li\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** Agent 输入：仅 title + steps 纯文本。 */
export function buildEvalUserMessage(input: {
  bugId: string;
  title: string;
  steps: string | null;
}): string {
  const stepsText = htmlToPlainText(input.steps);
  const parts = [
    `线上问题评测 #${input.bugId}`,
    `标题：${input.title.trim() || `bug-${input.bugId}`}`,
  ];
  if (stepsText) {
    parts.push('问题描述：', stepsText);
  } else {
    parts.push('问题描述：（列表未提供 steps）');
  }
  return parts.join('\n');
}
