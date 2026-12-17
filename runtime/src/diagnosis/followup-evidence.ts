import { ObservationRegistry, type ObservationEntry } from './observations.js';
import { scopeOf, isRelevantObservation } from './investigation.js';
import type { ChatMessage, ConversationRecord } from '../domain/schemas.js';
import type { CompassFollowupOutcome } from '../capabilities/consult-tool.js';

// Match exact repository paths, including component mounts. No basename fallback.
// Quoted paths may contain spaces. Require a matching closing quote on the
// path or position so the end of an earlier inline code span cannot open one.
const POSITION = /(?:(?<quote>[\x60"'])(?<quoted>[\p{L}\p{N}_@.+/-]+(?: [\p{L}\p{N}_@.+/-]+)*\.[a-zA-Z0-9]+)(?:\k<quote>|(?=[:：#]L?\d+(?:[-–—~～至]L?\d+)?\k<quote>))|(?<plain>[\p{L}\p{N}_@.+/-]+\.[a-zA-Z0-9]+))\s*(?:[:：#]\s*L?|第\s*)(?<start>\d+)(?:\s*[-–—~～至]\s*L?(?<end>\d+))?/gu;

/** Validate the final text against the delivered pages, never requested ranges or search hits. */
export function groundSourceAnalysis(text: string, entries: Iterable<ObservationEntry>) {
  const reads = [...entries].filter(entry => entry.kind === 'source' && entry.source_context
    && entry.source === 'mcp:read_project_file' && entry.location);
  const used = new Map<string, ObservationEntry>();
  for (const match of text.matchAll(POSITION)) {
    const { quoted, plain, start: first, end: lastLine } = match.groups!;
    const path = quoted ?? plain;
    const start = Number(first);
    const end = Number(lastLine ?? first);
    if (!Number.isSafeInteger(end) || start < 1 || end < start) return null;
    const page = reads.find(entry => {
      const location = entry.location!;
      const separator = location.lastIndexOf(':');
      const last = entry.observation_context?.delivered_end_line;
      return location.slice(0, separator) === path && Number(location.slice(separator + 1)) <= start
        && typeof last === 'number' && last >= end;
    });
    if (!page) return null;
    used.set(page.id, page);
  }
  if (!used.size || /\bev-[\w-]+/.test(text)) return null;
  return { text: text + '\n\n依据 ' + [...used.keys()].join('、'), sources: [...used.values()] };
}

export function receiptEvidence(conversation: ConversationRecord, parent: ChatMessage, consultationId: string,
  outcome: CompassFollowupOutcome, sources: ObservationEntry[] = [], gaps: string[] = []): ChatMessage['followup_evidence'] {
  const questionId = parent.investigation?.question_id;
  if (!questionId) return;
  const observations = new ObservationRegistry();
  const complete = outcome.state === 'completed' && !!outcome.text.trim() && !outcome.truncated;
  if (complete) {
    observations.capture('compass_followup', {}, {
      consultation_id: consultationId, status: 'completed', conclusion: outcome.text,
    });
  }
  const entries: NonNullable<ChatMessage['followup_evidence']>['entries'] = [];
  for (const entry of [...observations.entries.values(), ...(complete ? sources : [])]) {
    if (entry.kind !== 'external' && entry.kind !== 'source') continue;
    entries.push({ ...entry, kind: entry.kind, observation_context: { ...entry.observation_context,
      ...(entry.kind === 'external' ? { receipt_scope: scopeOf(conversation) } : {}),
    } });
  }
  const missing = !complete ? [outcome.truncated ? '服务端回执被截断，请核实完整结果。' : '未收到有效的服务端结论。'] : [];
  return {
    question_id: questionId, scope: scopeOf(conversation), consultation_id: consultationId,
    entries, gaps: [...missing, ...gaps],
  };
}

type Scope = Parameters<typeof isRelevantObservation>[1];
export function sameReceiptScope(receipt: NonNullable<ChatMessage['followup_evidence']>, scope: Scope): boolean {
  return (['platform','version','build'] as const).every(key => receipt.scope[key] === (scope[key] ?? null));
}

/** Rejoin only receipts with a matching parent, task, question and scope. */
export function restoreReceipts(registry: ObservationRegistry, messages: ChatMessage[], scope: Scope,
  consultations: readonly { id?: string; message_id?: string; status: string }[] = []) {
  const questions = new Set(messages.filter(m => m.role === 'user').map(m => m.id));
  const parents = new Map(messages.filter(m => m.role === 'assistant' && m.investigation).map(m => [m.id, m]));
  const references = new Map<string, string[]>();
  for (const message of messages) {
    const receipt = message.followup_evidence;
    const parentId = message.tool_usage?.parent_message_id;
    if (!receipt || typeof parentId !== 'string' || message.status !== 'completed' || message.role !== 'assistant'
        || !questions.has(receipt.question_id)
        || parents.get(parentId)?.investigation?.question_id !== receipt.question_id
        || !sameReceiptScope(receipt, scope)
        || !consultations.some(c => c.id === receipt.consultation_id && c.message_id === parentId && c.status === 'completed')) continue;
    const remote = receipt.entries.find(entry => entry.source === 'compass:compass_followup' && entry.kind === 'external'
      && entry.observation_context?.consultation_id === receipt.consultation_id
      && !entry.observation_context.truncated && isRelevantObservation(entry, scope));
    if (!remote) continue;
    const ids: string[] = [];
    for (const entry of receipt.entries) {
      if (!isRelevantObservation(entry, scope)) continue;
      if (entry.kind === 'external' && entry !== remote) continue;
      registry.restoreReceipt(entry);
      ids.push(entry.id);
    }
    if (ids.length) references.set(message.id, ids);
  }
  return references;
}
