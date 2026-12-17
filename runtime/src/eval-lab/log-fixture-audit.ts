import { LOG_PROJECTION_HEADER, unwrapLogResult } from '../diagnosis/log-projection.js';
import { ObservationRegistry } from '../diagnosis/observations.js';
import { incompleteLogResult } from '../diagnosis/result-coverage.js';

export function emptyReplayDiagnostics() {
  return {
    hit_kinds: { log_records: 0, aggregate: 0, metadata: 0, empty: 0, incomplete: 0, unknown: 0 },
    miss_kinds: { truncated_entry: 0, unrecorded_query: 0, unrecorded_tool: 0 },
  };
}

export type LogFixtureReplayDiagnostics = ReturnType<typeof emptyReplayDiagnostics>;
export type LogFixtureResultKind = keyof LogFixtureReplayDiagnostics['hit_kinds'];

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const catalogFields = new Map([
  ['search_services', 'services'], ['list_services', 'services'], ['get_fields', 'fields'],
  ['cloud_accounts', 'accounts'], ['cloud_topics', 'topics'], ['cloud_collections', 'collections'],
]);

/** A positive result means the runtime can issue a log reference, even on partial success.
 * It says nothing about whether the model used it or whether the root cause is correct. */
export function classifyLogFixtureResult(
  tool: string, resultText: string, args: Record<string, unknown> = {},
): LogFixtureResultKind {
  const value = unwrapLogResult({ content: [{ type: 'text', text: resultText }] });
  const query = ['query', 'cloud_search', 'dsl_search', 'search_both_logs'].includes(tool);
  if (query) {
    const registry = new ObservationRegistry();
    registry.capture(tool, args, value);
    if (registry.size) return 'log_records';
  }
  if (typeof value === 'string' && query && value.startsWith(LOG_PROJECTION_HEADER + '\n')) {
    if (incompleteLogResult(tool, args, value)) return 'incomplete';
    if (value.includes('\n> 投影说明：') && /^## .+（0 条）/m.test(value)
      && !/^## .+（[1-9]\d* 条）/m.test(value) && value.includes('\n（无日志）')) return 'empty';
    return 'unknown';
  }
  if (!record(value)) return 'unknown';
  if (value.error || value.isError || value.ok === false
    || (Array.isArray(value.partial_failures) && value.partial_failures.length)) return 'incomplete';
  const catalog = catalogFields.get(tool);
  if (catalog && Array.isArray(value[catalog])) return value[catalog].length ? 'metadata' : 'empty';
  if (tool === 'cloud_probe' && typeof value.accessible === 'boolean') return 'metadata';
  if (tool === 'get_storage_type' && value.storage_type != null) return 'metadata';
  if (query) {
    if (incompleteLogResult(tool, args, value)) return 'incomplete';
    if (tool === 'search_both_logs') {
      const sides = [value.logcenter, value.cloud].filter(record);
      return sides.length && sides.every(side => Array.isArray(side.results) && !side.results.length
        && !side.matched_services && !side.matched_topics) ? 'empty' : 'unknown';
    }
    const rows = tool === 'dsl_search' ? value.hits : value.logs;
    if (Array.isArray(rows) && rows.length > 0) return 'unknown';
    if (Array.isArray(rows) && !value.total) return 'empty';
  }
  if ((query || tool === 'cloud_count' || tool === 'count') && typeof value.total === 'number') {
    if (value.total > 0) return 'aggregate';
    if (value.total === 0) return 'empty';
  }
  return 'unknown';
}

/** Only accept complete partitions. Copy known counters, never arbitrary archive fields. */
export function readReplayDiagnostics(value: unknown, hits: number, misses: number): LogFixtureReplayDiagnostics | null {
  if (!record(value)) return null;
  const result = emptyReplayDiagnostics();
  for (const [key, expected] of [['hit_kinds', hits], ['miss_kinds', misses]] as const) {
    const source = value[key];
    if (!record(source)) return null;
    const target: Record<string, number> = result[key];
    let total = 0;
    for (const kind of Object.keys(target)) {
      const count = source[kind];
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) return null;
      target[kind] = count;
      total += count;
    }
    if (total !== expected) return null;
  }
  return result;
}

export function addReplayDiagnostics(target: LogFixtureReplayDiagnostics, source: LogFixtureReplayDiagnostics) {
  for (const key of ['hit_kinds', 'miss_kinds'] as const) {
    const bucket: Record<string, number> = target[key];
    for (const [kind, count] of Object.entries(source[key])) bucket[kind] = bucket[kind]! + count;
  }
}
