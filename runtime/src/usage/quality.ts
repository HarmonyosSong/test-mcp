import type { ChatMessage, Verdict } from '../domain/schemas.js';

type Feedback = NonNullable<ChatMessage['analysis_feedback']>;
type DiagnosticVerdict = Exclude<Verdict, 'info_lookup'>;

export interface QualityGroup {
  total: number;
  correct: number;
  vague: number;
  failed: number;
  correct_with_cause: number;
  resolution: Record<NonNullable<Feedback['resolution_state']>, number>;
  reasons: Record<NonNullable<Feedback['failure_reason']>, number>;
  correct_tokens: { sum: number; samples: number };
  first_evidence_ms: { sum: number; samples: number };
  unclassified_signals: { tool_failed: number; gaps: number; uncited: number };
}

function emptyGroup(): QualityGroup {
  return {
    total: 0, correct: 0, vague: 0, failed: 0, correct_with_cause: 0,
    resolution: { resolved: 0, open: 0, unknown: 0 },
    reasons: { scope: 0, missing_evidence: 0, reasoning: 0, tool: 0, communication: 0, unknown: 0 },
    correct_tokens: { sum: 0, samples: 0 },
    first_evidence_ms: { sum: 0, samples: 0 },
    unclassified_signals: { tool_failed: 0, gaps: 0, uncited: 0 },
  };
}

export type UsageQuality = Record<DiagnosticVerdict | 'all', QualityGroup>;

export function emptyQuality(): UsageQuality {
  return {
    all: emptyGroup(), located: emptyGroup(), probable: emptyGroup(),
    insufficient_evidence: emptyGroup(), tool_error: emptyGroup(),
  };
}

function measured(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

// Only the chosen answer contributes. Never combine a receipt's feedback with
// another message's observations or token counts, even in the same round.
function count(group: QualityGroup, answer: ChatMessage) {
  const feedback = answer.analysis_feedback;
  group.total++;
  group.resolution[feedback?.resolution_state ?? 'unknown']++;
  const elapsed = answer.tool_usage.first_evidence_ms;
  if (measured(elapsed)) {
    group.first_evidence_ms.sum += elapsed;
    group.first_evidence_ms.samples++;
  }
  if (!feedback) return;
  group[feedback.verdict]++;
  if (feedback.verdict === 'correct') {
    if (feedback.actual_cause?.trim()) group.correct_with_cause++;
    if (measured(answer.input_tokens) && measured(answer.output_tokens)) {
      group.correct_tokens.sum += answer.input_tokens + answer.output_tokens;
      group.correct_tokens.samples++;
    }
    return;
  }

  const reason = feedback.failure_reason ?? 'unknown';
  group.reasons[reason]++;
  if (reason !== 'unknown') return;

  // Independent review hints may overlap. Never infer a person's failure label.
  const signals = group.unclassified_signals;
  if (answer.steps.some(step => step.status === 'failed')) signals.tool_failed++;
  const info = answer.investigation;
  if (info?.gaps.length) signals.gaps++;
  if (info?.evidence.length && !info.evidence.some(entry => entry.cited)) signals.uncited++;
}

export function countQuality(quality: UsageQuality, verdict: Verdict, answer: ChatMessage) {
  if (verdict === 'info_lookup') return;
  count(quality.all, answer);
  count(quality[verdict], answer);
}
