import { appendFile, chmod, mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { ConversationRecord } from '../domain/schemas.js';
import { observationsIn } from '../diagnosis/investigation.js';
import { redactRecord } from '../security/redaction.js';

function prettyJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + '\n';
}

function jsonLine(value: unknown): string {
  return JSON.stringify(value) + '\n';
}

export async function archiveDiagnosisCase(
  directory: string,
  conversation: ConversationRecord,
  messageId: string,
  redact: (text: string) => string = (text) => text,
): Promise<string> {
  const message = conversation.messages.find((item) => item.id === messageId);
  if (!message || message.role !== 'assistant' || message.status === 'streaming') {
    throw new Error('only a terminal assistant turn can be archived');
  }
  const investigation = message.investigation;
  const preceding = conversation.messages.slice(0, conversation.messages.indexOf(message));
  const question = preceding.reverse().find(item => item.role === 'user'
    && (!investigation || item.id === investigation.question_id));
  const ids = new Set(investigation?.evidence.map(item => item.id));
  const evidence = investigation
    ? { registry_version: 1, entries: observationsIn(conversation.evidence_state).filter(entry => ids.has(entry.id)) }
    : conversation.evidence_state;
  const source = investigation?.evidence.find(item => item.cited && item.kind === 'source');
  const path = join(directory, `${conversation.id}-${message.id}.json`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await chmod(dirname(path), 0o700);
  try {
    await writeFile(path, prettyJson(redactRecord({
      id: `${conversation.id}-${message.id}`,
      conversation_id: conversation.id,
      message_id: message.id,
      ...(conversation.eval_bug_id ? { evaluation: true } : {}),
      captured_at: new Date().toISOString(),
      input: question?.content ?? '',
      repository_id: investigation ? source?.repository_id ?? null : conversation.repository_id,
      commit: investigation ? source?.commit ?? null : conversation.resolved_commit,
      message,
      evidence_state: evidence,
      review: null,
      knowledge_entry: null,
    }, redact)), { flag: 'wx', encoding: 'utf8', mode: 0o600 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  await chmod(path, 0o600);
  return path;
}

export async function appendDiagnosisOutcome(
  queryLogPath: string,
  conversationId: string,
  messageId: string,
  verdict: string | null,
  outcome: string,
): Promise<void> {
  const line = jsonLine({
    ts: new Date().toISOString(),
    tool: 'diagnosis_outcome',
    arguments: {},
    status: 'ok',
    duration_ms: 0,
    conversation_id: conversationId,
    message_id: messageId,
    verdict,
    outcome,
  });
  await mkdir(dirname(queryLogPath), { recursive: true, mode: 0o700 });
  await chmod(dirname(queryLogPath), 0o700);
  await appendFile(queryLogPath, line, { encoding: 'utf8', mode: 0o600 });
  await chmod(queryLogPath, 0o600);
}
