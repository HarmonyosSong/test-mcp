import { z } from 'zod';

import type { EvalCase } from './dataset.js';
import type { JudgeInput, JudgeOutcome } from './judge.js';

export const LabelSet = z.array(z.object({
  trace: z.string().regex(/^[A-Za-z0-9_.-]+\.json$/),
  conflict_id: z.string().trim().min(1),
  expected: z.boolean(),
  reason: z.string().trim().min(1),
})).min(1).superRefine((labels, ctx) => {
  const seen = new Set<string>();
  for (const label of labels) {
    const key = JSON.stringify([label.trace, label.conflict_id]);
    if (seen.has(key)) ctx.addIssue({ code: 'custom', message: '同一归档的冲突 id 重复 ' + key });
    seen.add(key);
  }
});

const Trace = z.object({
  case_id: z.string(),
  conversation: z.object({
    messages: z.array(z.object({
      role: z.string(),
      content: z.string(),
      steps: z.array(z.object({ tool: z.string(), status: z.string() })).optional(),
    })),
  }),
  outcome: z.object({
    case_id: z.string(),
    completed: z.literal(true),
    report: z.string().min(1),
    evidence: z.array(z.object({ id: z.string(), summary: z.string() })),
    binding: z.object({ platform: z.string().nullable(), version: z.string().nullable() }),
  }),
});

export function calibrationInput(raw: unknown, cases: EvalCase[], ids: string[]): JudgeInput {
  const { case_id, conversation, outcome } = Trace.parse(raw);
  const seed = cases.find(item => item.id === case_id);
  if (!seed || outcome.case_id !== case_id) throw new Error('归档题号与题库不匹配');
  const questions = conversation.messages.filter(m => m.role === 'user');
  if (questions.length !== 1 || questions[0]?.content.trim() !== seed.question) {
    throw new Error('归档题干与当前单轮题干不一致');
  }
  if (ids.some(id => !seed.gold.evidence_conflicts?.some(c => c.id === id))) {
    throw new Error('冲突 id 不在该题的标注中');
  }
  const answer = conversation.messages.find(m => m.role === 'assistant' && m.content === outcome.report);
  if (!answer || !outcome.report.trim()) throw new Error('归档回答与报告不匹配');
  return {
    question: seed.question, gold: seed.gold, report: outcome.report,
    binding: outcome.binding, evidence: outcome.evidence,
    steps_summary: (answer.steps ?? []).map(step => ({ tool: step.tool, ok: step.status === 'completed' })),
  };
}

export async function calibrateConflicts(
  rawLabels: unknown, cases: EvalCase[], readTrace: (file: string) => Promise<unknown>,
  judge: (input: JudgeInput) => Promise<JudgeOutcome>,
) {
  const labels = LabelSet.parse(rawLabels);
  const groups = new Map<string, typeof labels>();
  for (const label of labels) {
    const group = groups.get(label.trace) ?? [];
    group.push(label);
    groups.set(label.trace, group);
  }
  // Validate every archive before spending any model calls. Labels stay local.
  const jobs = [];
  for (const [trace, group] of groups) {
    try {
      const input = calibrationInput(await readTrace(trace), cases, group.map(label => label.conflict_id));
      jobs.push({ input, group });
    } catch (error) {
      throw new Error(trace + ' ' + (error instanceof Error ? error.message : String(error)));
    }
  }
  const samples = [];
  for (const { input, group } of jobs) {
    const result = await judge(input);
    for (const label of group) {
      const match = result.status === 'ok' ? result.evidence_conflicts.find(c => c.conflict_id === label.conflict_id) : null;
      samples.push({
        ...label, actual: match?.preserved ?? null,
        judge_reason: result.status === 'ok' ? match?.reason : result.error,
        diagnosis_success: result.status === 'ok' ? result.success : null,
      });
    }
  }
  const assessed = samples.filter(s => s.actual !== null);
  const agreed = assessed.filter(s => s.actual === s.expected).length;
  return {
    traces: jobs.length, total: samples.length, assessed: assessed.length, agreed,
    disagreements: assessed.length - agreed, errors: samples.length - assessed.length, samples,
  };
}
