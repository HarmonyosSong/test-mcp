import type { DiagnosticReport, FailureReason, ResolutionState } from '../types';

export type UsageFeedbackVerdict = 'correct' | 'vague' | 'failed' | 'none';

export type UsageRangeKey = 'today' | 'yesterday' | '3d' | '7d' | '30d';

export type UsagePeriod = UsageRangeKey | `date=${string}`;
export type QualityScope = Exclude<DiagnosticReport['verdict'], 'info_lookup'> | 'all';

export interface QualityGroup {
  total: number;
  correct: number;
  vague: number;
  failed: number;
  correct_with_cause: number;
  resolution: Record<ResolutionState, number>;
  reasons: Record<FailureReason, number>;
  correct_tokens: { sum: number; samples: number };
  first_evidence_ms: { sum: number; samples: number };
  unclassified_signals: { tool_failed: number; gaps: number; uncited: number };
}

export interface UsageStatsSummary {
  quality?: Record<QualityScope, QualityGroup>;
  unique_users: number;
  conversations: number;
  user_messages: number;
  with_verdict: number;
  feedback: {
    correct: number;
    vague: number;
    failed: number;
    none: number;
  };
}

export interface UsageStatsItem {
  conversation_id: string;
  message_id: string;
  answer_id?: string | null;
  diagnostic_verdict?: Exclude<QualityScope, 'all'> | null;
  channel: 'web' | 'yach_im';
  owner_subject: string | null;
  owner_display_name: string | null;
  question: string;
  verdict: string | null;
  conclusion_excerpt: string | null;
  feedback: UsageFeedbackVerdict;
  feedback_by: string | null;
  at: string;
}

export interface UsageStatsResult {
  from: string;
  to: string;
  date: string;
  range: string | null;
  timezone: string;
  summary: UsageStatsSummary;
  items: UsageStatsItem[];
}
