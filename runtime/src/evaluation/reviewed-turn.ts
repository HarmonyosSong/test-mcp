import { createHash } from 'node:crypto';
import { citationIds, observationsIn } from '../diagnosis/investigation.js';
import { ClientPlatformSchema, InvestigationSchema, SourceObservationContextSchema, type ToolEvent } from '../domain/schemas.js';

type Archive = Record<string, any>;

// Before investigation records, archives could contain the entire conversation
// registry. Require the exact citation and file read on this answer as well.
export function legacyReads(value: Archive) {
  const message = value.message;
  if (message.investigation || value.evidence_state?.registry_version !== 1
      || message.status !== 'completed' || message.role !== 'assistant' || typeof message.content !== 'string'
      || !Array.isArray(message.steps)) return [];
  const cited = citationIds(message.content);
  const entries = observationsIn(value.evidence_state);
  const seen = new Set<string>();
  const duplicate = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.id)) duplicate.add(entry.id);
    seen.add(entry.id);
  }
  return entries.flatMap(entry => {
    if (!cited.has(entry.id) || duplicate.has(entry.id) || !entry.location || entry.observation_context?.truncated) return [];
    let tool: string;
    let commit: string | undefined;
    if (entry.kind === 'source' && entry.source === 'mcp:read_project_file') {
      const context = SourceObservationContextSchema.safeParse(entry.source_context).data;
      if (!context || context.repository_id !== value.repository_id || context.resolved_commit !== value.commit) return [];
      tool = 'read_project_file';
      commit = context.resolved_commit;
    } else if (entry.kind === 'log' && entry.source.startsWith('mcp:')
      && ['query', 'search_both_logs', 'cloud_search', 'parse_hilog'].includes(entry.source.slice(4))) {
      tool = entry.source.slice(4);
    } else return [];
    const returned = message.steps.some((step: ToolEvent) => step?.tool === tool
      && step.status === 'completed' && step.result_summary?.includes(entry.id));
    return returned ? [{ id: entry.id, kind: entry.kind, source: entry.source, location: entry.location, ...(commit ? { commit } : {}) }] : [];
  });
}

export function observedIds(value: Archive): Set<string> {
  const observed = new Set<string>();
  if (value.message.investigation) {
    const round = InvestigationSchema.parse(value.message.investigation);
    const registry = new Map(observationsIn(value.evidence_state).map(entry => [entry.id, entry]));
    for (const citation of round.evidence) {
      const entry = registry.get(citation.id);
      if (!entry || entry.kind !== citation.kind || entry.source !== citation.source) continue;
      if (entry.kind === 'log' || (entry.kind === 'source' && entry.source_context
          && entry.source_context.repository_id === citation.repository_id
          && entry.source_context.resolved_commit === citation.commit)) observed.add(entry.id);
    }
  } else {
    const reported = new Set((value.message.report?.evidence ?? []).map((item: { id?: string; kind?: string }) =>
      ['source', 'log'].includes(item.kind ?? '') ? item.id : undefined).filter(Boolean));
    for (const item of legacyReads(value)) {
      if ((!value.message.report || reported.has(item.id)) && ['source', 'log'].includes(item.kind)) observed.add(item.id);
    }
  }
  return observed;
}

export function reviewedPlatform(value: Archive) {
  const investigation = value.message.investigation;
  // The primary client does not necessarily own the reviewed code in a comparison.
  if (investigation?.platforms?.length > 1) return;
  return ClientPlatformSchema.safeParse(investigation?.scope?.platform).data;
}

export function reviewFingerprint(value: Archive): string {
  const review = value.review;
  return createHash('sha256').update(JSON.stringify([
    value.id, review?.outcome, review?.root_cause, [...new Set(review?.evidence_ids ?? [])].sort(),
    value.message.investigation?.scope, value.message.investigation?.platforms,
  ])).digest('hex');
}
