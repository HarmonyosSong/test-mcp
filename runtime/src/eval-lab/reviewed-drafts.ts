import { archiveId as identifier, readArchive, ReviewInvalid, savedReview } from '../evaluation/case-review.js';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

import { observedIds, reviewedPlatform, reviewFingerprint } from '../evaluation/reviewed-turn.js';
import { firstUserQuestion, turnCaseId } from './badcases.js';
import { EvalCaseSchema, type EvalCase } from './dataset.js';

export const REVIEWED_FILE = 'reviewed.yaml';
const confirmedReview = savedReview.extend({
  outcome: z.literal('confirmed'),
  evidence_ids: savedReview.shape.evidence_ids.min(1),
});

// Archives also contain full messages, tool payloads and logs. Read one at a time,
// never follow links and return only the minimal fields used by the review UI.
async function readCandidate(dir: string, name: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]*\.json$/.test(name)) return;
  try {
    const { value } = await readArchive(join(dir, name));
    if (value.evaluation || value?.review === null || ['uncertain', 'rejected'].includes(value?.review?.outcome)) return null;
    const review = confirmedReview.parse(value.review);
    const conversation_id = identifier.parse(value.conversation_id);
    const message_id = identifier.parse(value.message_id);
    const message = value.message;
    if (value.id !== `${conversation_id}-${message_id}` || name !== value.id + '.json'
      || message.id !== message_id || message.role !== 'assistant' || message.status !== 'completed'
      || message.tool_usage?.parent_message_id) return;
    const observed = observedIds(value);
    if (!review.evidence_ids.every(id => observed.has(id))) return;
    const platform = reviewedPlatform(value);
    const version = message.investigation?.scope?.version?.trim();
    const draft = EvalCaseSchema.parse({
      id: turnCaseId(conversation_id, message_id),
      question: firstUserQuestion([{ role: 'user', content: value.input }]),
      ...(platform && version ? { expected_scope: { platform, version } } : {}),
      draft_source: { conversation_id, message_id, feedback_at: review.reviewed_at, review_digest: reviewFingerprint(value) },
      gold: { root_cause: '（待人工补）请核对复核结论与适用范围', key_facts: [] },
    });
    return { draft, cause: review.root_cause };
  } catch (error) {
    // A corrupt archive should not block valid siblings. Surface storage failures.
    if (error instanceof ReviewInvalid || error instanceof SyntaxError || error instanceof z.ZodError || error instanceof TypeError
      || ['ENOENT', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '')) return;
    throw error;
  }
}

export async function collectReviewedDrafts(dir: string) {
  const drafts: EvalCase[] = [];
  let invalid = 0;
  let unconfirmed = 0;
  const files = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const file of files.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!file.name.endsWith('.json')) continue;
    const result = file.isFile() ? await readCandidate(dir, file.name) : undefined;
    if (result === null) unconfirmed++;
    else if (!result) invalid++;
    else drafts.push(result.draft);
  }
  return { drafts, invalid, unconfirmed };
}

export async function currentReviewedCause(dir: string | undefined, item: EvalCase) {
  const source = item.draft_source;
  if (!dir || !source?.review_digest || !source.message_id
    || !identifier.safeParse(source.conversation_id).success || !identifier.safeParse(source.message_id).success) return;
  const candidate = await readCandidate(dir, `${source.conversation_id}-${source.message_id}.json`);
  if (candidate?.draft.id === item.id && source.review_digest === candidate.draft.draft_source?.review_digest) {
    return candidate.cause;
  }
}
