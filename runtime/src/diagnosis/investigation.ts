import { z } from 'zod';
import type { ChatMessage, Investigation } from '../domain/schemas.js';
import { sourcePlatforms } from './source-binding.js';
import type { ObservationEntry } from './observations.js';

type ScopeBinding = {
  platform?: string | null; version?: string | null; build?: string | null;
  repository_id?: string | null; resolved_commit?: string | null;
  source_repositories?: readonly Repository[];
};
type Scope = ScopeBinding & {
  h5_sources?: readonly Repository[];
  compare_sources?: Partial<Record<string, ScopeBinding>> | null;
};
type Repository = { repository_id: string; resolved_commit: string };
const line = z.string().trim().min(1).max(220);
const refs = z.array(z.string().regex(/^ev-[a-f0-9]{16}$/)).max(4);
export const ProgressSchema = z.object({
  facts: z.array(z.object({ text: line, evidence_ids: refs.min(1) })).max(6).describe('只记有工具证据的事实。若只有用户描述或知识条目，整个 facts 传 []。'),
  hypotheses: z.array(z.object({
    text: line, status: z.enum(['pending', 'supported', 'rejected']), evidence_ids: refs,
  })).max(5),
  gaps: z.array(line).max(4),
  next_checks: z.array(line).max(3),
});
export type Progress = z.infer<typeof ProgressSchema>;

function repositoriesOf(binding: ScopeBinding): readonly Repository[] {
  if (binding.source_repositories?.length) return binding.source_repositories;
  return binding.repository_id && binding.resolved_commit
    ? [{ repository_id: binding.repository_id, resolved_commit: binding.resolved_commit }] : [];
}

function bindingsOf(scope: Scope): ScopeBinding[] {
  return [scope, ...Object.entries(scope.compare_sources ?? {}).flatMap(([platform, binding]) =>
    binding ? [{ ...binding, platform: binding.platform ?? platform }] : [])];
}

function sameScopeValue(left: unknown, right: unknown): boolean {
  return (left ?? null) === (right ?? null);
}

export function isRelevantObservation(entry: ObservationEntry, scope: Scope): boolean {
  if (entry.source === 'compass:compass_followup') {
    const original = entry.observation_context?.receipt_scope as Scope | undefined;
    return !!original && (['platform','version','build'] as const).every(key => sameScopeValue(original[key], scope[key]));
  }
  if (entry.kind === 'external' || entry.kind === 'log') return true;
  const identity = entry.source_context;
  if (entry.kind !== 'source' || !identity) return false;
  const matches = (repo: Repository) => repo.repository_id === identity.repository_id
    && repo.resolved_commit === identity.resolved_commit;
  const platforms = entry.observation_context?.source_platforms;
  return !!scope.h5_sources?.some(matches) || bindingsOf(scope).some(binding =>
    (!Array.isArray(platforms) || platforms.includes(binding.platform)) && repositoriesOf(binding).some(matches));
}

// Model notes are never observations. Persist only claims linked to actual, compatible observations.
export function checkProgress(progress: Progress, get: (id: string) => ObservationEntry | undefined, scope: Scope): boolean {
  return [...progress.facts, ...progress.hypotheses].every(item => {
    if (!item.evidence_ids.length && (!('status' in item) || item.status !== 'pending')) return false;
    return item.evidence_ids.every(id => {
      const entry = get(id);
      return entry && isRelevantObservation(entry, scope);
    });
  });
}

export function observationsIn(state: unknown): ObservationEntry[] {
  const entries = (state as { entries?: unknown } | null)?.entries;
  return Array.isArray(entries) ? entries.filter(entry => entry && typeof entry.id === 'string'
    && typeof entry.kind === 'string' && typeof entry.source === 'string') : [];
}

// Archive readers use observationsIn. Only this subset can support a current answer.
export function activeObservationsIn(state: unknown): ObservationEntry[] {
  const snapshot = state as { active_topic_id?: string; active_ids?: unknown } | null;
  const entries = observationsIn(state);
  if (!snapshot?.active_topic_id && !Array.isArray(snapshot?.active_ids)) return entries;
  const active = new Set(Array.isArray(snapshot.active_ids) ? snapshot.active_ids : []);
  return entries.filter(entry => active.has(entry.id));
}

export function citationIds(text: string): Set<string> {
  return new Set(text.replace(/```[\s\S]*?```/g, '').match(/\bev-(?:user-)?[0-9a-f]{12,16}\b/g) ?? []);
}

export function scopeOf(scope: Scope): Investigation['scope'] {
  return { platform: scope.platform ?? null, version: scope.version ?? null, build: scope.build ?? null };
}

export function investigationFor(input: {
  questionId: string;
  current: Scope & { evidence_state: unknown };
  original: Scope;
  initialIds: ReadonlySet<string>;
  message: ChatMessage;
  verdict: Investigation['verdict'];
  progress?: Progress;
  gaps?: string[];
}): Investigation {
  const { questionId, current, original, initialIds, message, verdict, progress } = input;
  const scope = scopeOf(current);
  const scopeChanged = (['platform', 'version', 'build', 'resolved_commit'] as const)
    .some(key => !sameScopeValue(original[key], current[key]));
  const validation = message.status === 'streaming' ? 'pending'
    : message.status === 'failed' ? 'interrupted' : verdict ? 'accepted' : 'degraded';
  const structuredClaims = (message.evidence_claims ?? []).map((item) => ({ text: item.text, evidence_ids: item.evidence_ids }));
  const cited = new Set([...citationIds(message.content), ...structuredClaims.flatMap((item) => item.evidence_ids)]);
  const entries = activeObservationsIn(current.evidence_state).filter(entry => isRelevantObservation(entry, current));
  const valid = new Set(entries.map(entry => entry.id));
  const active = (item: { evidence_ids: string[] }) => item.evidence_ids.every(id => valid.has(id));
  const facts = progress?.facts.filter(active) ?? [];
  const hypotheses = progress?.hypotheses.filter(active) ?? [];
  const used = new Set([...facts, ...hypotheses].flatMap(item => item.evidence_ids));
  const bindings = bindingsOf(current);
  const mounts = new Map(bindings.flatMap(binding => binding.platform
    ? [[binding.platform, repositoriesOf(binding)] as const] : []));
  const candidates = entries.filter(e => cited.has(e.id) || used.has(e.id) || !initialIds.has(e.id));
  const owners = new Map(candidates.map(entry => [entry.id, sourcePlatforms(entry, mounts)]));
  // Prioritize citations, notes and one observation per platform before truncating
  // the preview. A broad search on one client must not hide a later client.
  const representatives = new Map<string, string>();
  const priority = (id: string) => cited.has(id) ? 2 : used.has(id) ? 1 : 0;
  for (const entry of candidates) {
    for (const platform of owners.get(entry.id) ?? []) {
      const other = representatives.get(platform);
      if (!other || priority(entry.id) >= priority(other)) representatives.set(platform, entry.id);
    }
  }
  const reserved = new Set([...cited, ...used, ...representatives.values()]);
  const evidence = candidates
    .sort((a,b) => priority(b.id) - priority(a.id) || Number(reserved.has(b.id)) - Number(reserved.has(a.id)))
    .slice(0, Math.max(48, reserved.size)).map(({ id, kind, source, location, source_context, observation_context }) => ({
      id, kind, source, location: location ?? null, cited: cited.has(id),
      ...(source_context ? { repository_id: source_context.repository_id, commit: source_context.resolved_commit } : {}),
      ...(typeof observation_context?.delivered_end_line === 'number' ? { end_line: observation_context.delivered_end_line } : {}),
    }));
  const platforms = bindings.flatMap(binding => {
    const platform = binding.platform;
    if (!platform) return [];
    const ids = evidence.filter(entry => owners.get(entry.id)?.includes(platform)).map(entry => entry.id);
    return [{ platform, version: binding.version ?? null, build: binding.build ?? null, evidence_ids: ids }];
  });
  const gaps = new Set(input.gaps ?? []);
  if (validation === 'interrupted') gaps.add(message.error ?? '本次调查未完成');
  if (validation === 'degraded') gaps.add('结论未通过校验，请补充现场证据后继续。');
  if (scopeChanged) gaps.add('调查范围已更改，原版本结论需要重新核实。');
  for (const gap of progress?.gaps ?? []) gaps.add(gap);
  for (const step of message.steps) {
    if (step.status === 'failed') gaps.add(`${step.tool} 未能完成，相关信息有待核实。`);
  }
  const next = progress?.next_checks ?? [];
  return {
    question_id: questionId, scope, verdict, validation, evidence, scope_changed: scopeChanged,
    ...(structuredClaims.length ? { claims: structuredClaims } : {}),
    ...(platforms.length > 1 ? { platforms } : {}),
    facts: facts.map(item => item.text), fact_evidence: facts.map(item => item.evidence_ids), hypotheses,
    gaps: [...gaps].slice(0, 10),
    next_checks: next.length || !['degraded','interrupted'].includes(validation)
      ? next : ['核对故障发生时间、客户端版本和相关日志，再继续调查。'],
  };
}

// Deliberately pass only one prior checkpoint. Never promote a previous answer into evidence.
export function priorProgress(messages: ChatMessage[], scope: Scope): string {
  const prior = [...messages].reverse().find(item => item.investigation && item.status === 'completed')?.investigation;
  if (!prior || prior.validation !== 'accepted') return '';
  const changed = (['platform','version','build'] as const)
    .some(key => !sameScopeValue(prior.scope[key], scope[key]));
  const staleSource = prior.evidence.some(entry => entry.kind === 'source' && entry.repository_id && entry.commit &&
    !isRelevantObservation({ ...entry, source_context: {
      repository_id: entry.repository_id, resolved_commit: entry.commit, path: entry.location ?? '',
    } }, scope));
  if (changed || staleSource) return '上次调查范围与当前不同，按当前范围重新取证。';
  return JSON.stringify({ scope: prior.scope, facts: prior.facts.map((text, i) => ({ text, evidence_ids: prior.fact_evidence[i] })), hypotheses: prior.hypotheses, gaps: prior.gaps, next: prior.next_checks,
    references: prior.evidence.filter(entry => entry.cited).slice(0, 6).map(entry => entry.id) });
}
