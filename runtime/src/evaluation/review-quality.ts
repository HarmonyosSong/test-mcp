import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { isFaultFinalAnswer } from '../channels/yach/archive.js';
import { parseVerdictMarker } from '../diagnosis/final-answer-validator.js';
import { archiveId, readArchive, ReviewInvalid, savedReview } from './case-review.js';
import { observedIds } from './reviewed-turn.js';

function group() {
  return { total: 0, eligible: 0, confirmed: 0, correct: 0, incorrect: 0, measured: 0, tokens: 0 };
}

function summarize({ total, eligible, confirmed, correct, incorrect, measured, tokens }: ReturnType<typeof group>) {
  const rated = correct + incorrect;
  return {
    total, eligible, confirmed, rated, correct, incorrect, measured,
    coverage: total ? rated / total : null,
    error_rate: rated ? incorrect / rated : null,
    // Include the cost of wrong diagnoses. Never average just the cheap successes.
    tokens_per_correct: correct && rated === measured ? Math.round(tokens / correct) : null,
  };
}

export async function reviewQuality(dir: string) {
  const groups = { located: group(), probable: group() };
  const queue: Array<{ conversation_id: string; message_id: string; verdict: 'located' | 'probable';
    created_at: string | null; eligible_evidence: number }> = [];
  let invalid = 0;
  let excluded = 0;
  const files = await readdir(dir, { withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  for (const file of files) {
    if (!file.name.endsWith('.json')) continue;
    if (!file.isFile()) { invalid++; continue; }
    try {
      const { value } = await readArchive(join(dir, file.name));
      const { message, conversation_id, message_id } = value;
      if (!archiveId.safeParse(conversation_id).success || !archiveId.safeParse(message_id).success
          || value.id !== conversation_id + '-' + message_id || file.name !== value.id + '.json'
          || message.id !== message_id) { invalid++; continue; }
      if (value.evaluation || message.role !== 'assistant' || message.status !== 'completed'
          || message.tool_usage?.parent_message_id || !isFaultFinalAnswer(message.content, message.response_context?.intent)
          || (message.investigation && message.investigation.validation !== 'accepted')) {
        excluded++;
        continue;
      }
      const verdict = parseVerdictMarker(message.content);
      if ((message.investigation?.verdict ?? message.report?.verdict ?? verdict) !== verdict) { invalid++; continue; }
      if (verdict !== 'located' && verdict !== 'probable') { excluded++; continue; }
      const bucket = groups[verdict];
      bucket.total++;
      const eligible = observedIds(value);
      if (eligible.size) {
        bucket.eligible++;
        const priorReview = savedReview.safeParse(value.review);
        const hasRating = priorReview.success && priorReview.data.outcome === 'confirmed'
          && ['correct', 'incorrect'].includes(priorReview.data.diagnosis ?? '')
          && priorReview.data.evidence_ids.length > 0
          && priorReview.data.evidence_ids.every(id => eligible.has(id));
        if (!hasRating && value.review?.outcome !== 'rejected') {
          queue.push({ conversation_id, message_id, verdict, created_at: message.created_at ?? null,
            eligible_evidence: eligible.size });
        }
      }
      if (!value.review || value.review.outcome !== 'confirmed') continue;
      const review = savedReview.parse(value.review);
      if (!review.evidence_ids.length || !review.evidence_ids.every(id => eligible.has(id))) { invalid++; continue; }
      bucket.confirmed++;
      if (!review.diagnosis || review.diagnosis === 'unrated') continue;
      bucket[review.diagnosis]++;
      const legacySummaryCost = Number(message.tool_usage?.summaries) > 0
        && typeof message.tool_usage?.summary_requests !== 'number';
      if (!legacySummaryCost && [message.input_tokens, message.output_tokens].every(n => Number.isSafeInteger(n) && n >= 0)) {
        bucket.measured++;
        bucket.tokens += message.input_tokens + message.output_tokens;
      }
    } catch (error) {
      if (error instanceof ReviewInvalid || error instanceof SyntaxError || error instanceof z.ZodError
        || error instanceof TypeError || (error as NodeJS.ErrnoException).code === 'ENOENT') invalid++;
      else throw error;
    }
  }
  queue.sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? '')
    || a.conversation_id.localeCompare(b.conversation_id) || a.message_id.localeCompare(b.message_id));
  return { located: summarize(groups.located), probable: summarize(groups.probable),
    review_queue: queue.slice(0, 100), review_queue_total: queue.length, invalid, excluded };
}
