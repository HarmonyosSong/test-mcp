import { extractCurrentQuestion } from '../channels/yach/history.js';
import type { ChatMessage } from '../domain/schemas.js';

const NEW_PERSON = /^(?:请|麻烦)?(?:换|另(?:外)?)(?:一)?个(?:新)?(?:学员|用户)/;
const EXPLICIT_SWITCH = /^(?:请|麻烦)?(?:新问题|换(?:一)?个(?:新)?(?:问题|故障|工单)|另(?:外)?(?:一)?个(?:问题|故障|工单)|再问个新问题)/;
const COMPARE = /对比|比较|对照|两(?:个|位)学员|和上(?:个|一位)|与前(?:个|一位)|一起查/;

// Only explicit identity labels in the question count. Bare numbers can be orders,
// dates or builds. A card and a uid can legitimately describe the same person.
function identity(question: string) {
  const line = question.split('\n', 1)[0]!;
  if (COMPARE.test(line) || /\d\s*(?:和|与|、|及|vs)\s*\d/i.test(line)) return;
  const ids = new Set<string>();
  for (const match of line.matchAll(/(?:\b(uid)|学员\s*(?:编号|号|id|卡号)?)\s*(?:是|为|[:：=])?\s*(\d+)(?![\w]|\.\d)/gi)) {
    const digits = match[2]!;
    if (match[1] && digits.length <= 10) ids.add('uid:' + digits);
    else if (!match[1] && digits.length === 12) ids.add('card:' + digits);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

/** Slice only the model's view. The full conversation is retained for review. */
export function activeTopic(messages: readonly ChatMessage[], content?: string) {
  let last = messages.length - 1;
  while (last >= 0 && messages[last]?.role !== 'user') last--;
  const append = content !== undefined && messages[last]?.content !== content;
  const current = append ? messages.length : last;
  let start = 0;
  let boundaryId: string | undefined;
  const known = new Map<string, string>();
  for (let index = 0; index <= current; index++) {
    const message = messages[index];
    if (message && message.role !== 'user') continue;
    const question = extractCurrentQuestion(message?.content ?? content ?? '').trim();
    const id = identity(question);
    const kind = id?.split(':')[0];
    const previous = kind && known.get(kind);
    const newPerson = NEW_PERSON.test(question) && !COMPARE.test(question.split('\n', 1)[0]!);
    if (EXPLICIT_SWITCH.test(question) || newPerson || (previous && previous !== id)) {
      start = index;
      boundaryId = message?.id ?? 'pending-' + index;
      known.clear();
    }
    if (kind && id) known.set(kind, id);
  }
  const active = messages.slice(start);
  const ids = new Set(active.map(message => message.id));
  const scoped = active.filter(message => {
    const parent = message.tool_usage?.parent_message_id;
    return typeof parent === 'string' ? ids.has(parent)
      : !boundaryId || !message.tool_usage?.compass_followup;
  });
  // A group wrapper may itself replay old messages after a topic switch.
  const visible = boundaryId ? scoped.map(message => message.role === 'user'
    ? { ...message, content: extractCurrentQuestion(message.content) } : message) : scoped;
  const userTexts = visible.filter(message => message.role === 'user').map(message => message.content);
  if (append) userTexts.push(boundaryId ? extractCurrentQuestion(content) : content);
  return { messages: visible, userTexts, boundaryId, switched: !!boundaryId && start === current };
}
