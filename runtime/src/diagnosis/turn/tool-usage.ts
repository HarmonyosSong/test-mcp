import type { RoundModelUsage } from "../model-usage.js";
import type { SourceRouteTracker } from "../source-scope-router.js";
import type { ToolResultEvictor } from "../context-eviction.js";
import type { TurnDeps } from "./deps.js";

export interface ToolUsageStatsOptions {
  deps: TurnDeps;
  sourceRouteTracker: SourceRouteTracker;
  evictor: ToolResultEvictor | null;
  modelRequests: number;
  usage: RoundModelUsage;
}

export function buildToolUsage(options: ToolUsageStatsOptions): Record<string, number | string> {
  const { deps, evictor, modelRequests, usage } = options;
  const routeState = options.sourceRouteTracker.state();
return {
    attempted: (deps.counters.attempted),
    failed: (deps.counters.failed),
    accepted: (deps.counters.attempted)
        -
            (deps.counters.failed),
    budget_attempted: (deps.guard).stats.attempts,
    budget_failures: (deps.guard).stats.failures,
    blocked: (deps.guard).stats.blocked,
    reused: (deps.guard).stats.cacheHits,
    coalesced_reads: (deps.guard).stats.coalescedReads,
    peak_reads: (deps.guard).stats.peakReads,
    nudges: (deps.guard).stats.nudges,
    soft_closed: (deps.guard).stats.softClosed ? 1 : 0,
    observations: (deps.registry).size,
    ...((deps.firstEvidenceMs)
        === undefined ? {} : { first_evidence_ms: (deps.firstEvidenceMs) }),
    progress_updates: (deps.counters.progressUpdates),
    excluded_claims: (deps.counters.excludedClaims),
    validation_retries: (deps.counters.validationRetries),
    source_read_validation_triggers: (deps.counters.sourceReadValidationTriggers),
    source_read_validation_retries: (deps.counters.sourceReadValidationRetries),
    source_read_validation_recovered: (deps.counters.sourceReadValidationRecovered),
    source_read_validation_fallbacks: (deps.counters.sourceReadValidationFallbacks),
    server_consult_required: (deps.investigationScopeAssessment).a2aRequired ? 1 : 0,
    server_consult_called: (deps.serverConsultToolCalled)() ? 1 : 0,
    server_consult_recovered: (deps.counters.serverConsultRecovered),
    server_consult_fallbacks: (deps.counters.serverConsultFallbacks),
    server_claim_downgraded: (deps.counters.serverClaimDowngraded),
    server_claim_without_remote_evidence: (deps.counters.serverClaimWithoutRemoteEvidence),
    source_ontology_available: routeState.ontologyAvailable ? 1 : 0,
    source_route_enabled: routeState.enabled ? 1 : 0,
    source_route_applicable: routeState.applicable ? 1 : 0,
    source_route_hit: routeState.hit ? 1 : 0,
    source_route_applied: routeState.applied ? 1 : 0,
    source_route_scope_kind: routeState.scopeKind,
    source_route_scope_path: routeState.scopePath,
    source_route_component_path: routeState.componentPath,
    source_route_component_name: routeState.componentName,
    source_route_description: routeState.componentDescription,
    ...(routeState.moduleId ? { source_route_module_id: routeState.moduleId } : {}),
    ...(routeState.moduleName ? { source_route_module_name: routeState.moduleName } : {}),
    ...(routeState.moduleDescription ? { source_route_module_description: routeState.moduleDescription } : {}),
    source_route_page_route: routeState.pageRoute,
    source_route_page_fallback_reason: routeState.pageFallbackReason,
    source_route_route_confidence: routeState.routeConfidence,
    source_route_manifest_source: routeState.manifestSource,
    source_route_candidate_files: routeState.candidateFiles,
    source_route_final_files: routeState.finalFiles,
    source_route_primary_files: routeState.primaryFiles,
    source_route_shared_files: routeState.sharedFiles,
    source_route_unknown_dependencies: routeState.unknownDependencies,
    source_route_dependency_hops: routeState.dependencyHops,
    source_route_dependency_edge_counts: routeState.dependencyEdgeCounts,
    source_route_total_files: routeState.totalFiles,
    source_route_scope_reduction_permille: Math.round(routeState.reductionRatio * 1000),
    source_route_fallback_reason: routeState.fallbackReason,
    source_route_hidden_calls: routeState.hiddenCalls,
    source_route_hidden_duration_ms: routeState.hiddenDurationMs,
    source_route_search_calls: routeState.searchCalls,
    source_route_narrowed_searches: routeState.narrowedSearches,
    source_route_search_results_filtered_calls: routeState.searchResultsFilteredCalls,
    source_route_search_results_filtered_rows: routeState.searchResultsFilteredRows,
    source_route_allowed_files_passed_calls: routeState.allowedFilesPassedCalls,
    source_route_allowed_files_passed_by_tool: routeState.allowedFilesPassedByTool,
    source_route_explicit_scope_preserved_calls: routeState.explicitScopePreservedCalls,
    source_route_trace_calls: routeState.traceCalls,
    source_route_trace_nonempty: routeState.traceNonempty,
    source_route_trace_kept_rows: routeState.traceKeptRows,
    source_route_trace_removed_rows: routeState.traceRemovedRows,
    source_route_trace_filtered_rows: routeState.traceRemovedRows,
    source_route_trace_fallback_reason: routeState.traceFallbackReasons.join(','),
    source_route_dependency_files: routeStateCounter(routeState, 'dependencyFiles', 'dependencyFileCount'),
    source_route_read_calls: routeStateCounter(routeState, 'readCalls'),
    source_route_read_out_of_scope: routeStateCounter(routeState, 'outOfScopeReads', 'outOfScopeReadCalls'),
    source_route_out_of_scope_read_reasons: routeState.outOfScopeReadReasons,
    source_route_list_calls: routeStateCounter(routeState, 'listCalls'),
    source_route_list_filtered: routeStateCounter(routeState, 'listFilteredCalls'),
    source_route_list_scoped_calls: routeState.listScopedCalls,
    source_route_symbol_search_calls: routeStateCounter(routeState, 'symbolSearchCalls'),
    source_route_symbol_search_out_of_scope: routeStateCounter(routeState, 'outOfScopeSymbolSearches', 'outOfScopeSymbolSearchCalls'),
    source_route_symbol_search_scoped_calls: routeState.symbolSearchScopedCalls,
    source_route_outline_calls: routeStateCounter(routeState, 'outlineCalls'),
    source_route_outline_out_of_scope: routeStateCounter(routeState, 'outOfScopeOutlines', 'outOfScopeOutlineCalls'),
    resolved_source_citations: (deps.counters.resolvedSourceCitations),
    ...((deps.targetRequests).length ? { request_targets: (deps.targetRequests).length, request_evidence_matched: (deps.matchedRequests)() } : {}),
    model_requests: (modelRequests)
        + (usage).summaryRequests,
    summary_requests: (usage).summaryRequests,
    eviction_passes: (evictor)
        ?.stats.passes ?? 0,
    evicted_results: (evictor)
        ?.stats.evicted ?? 0,
    evicted_chars: (evictor)
        ?.stats.evictedChars ?? 0,
    ephemeral_cleared: (evictor)
        ?.stats.ephemeralCleared ?? 0,
    summaries: (evictor)
        ?.stats.summaries ?? 0,
    ...((usage).cacheReadTokens == null ? {} : { cache_read_tokens: (usage).cacheReadTokens }),
    elapsed_ms: Date.now() -
        (deps.runStartedAt),
};

}

function routeStateCounter(state: unknown, ...keys: string[]): number {
  if (!state || typeof state !== "object") return 0;
  for (const key of keys) {
    const value = (state as Record<string, unknown>)[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (Array.isArray(value)) return value.length;
  }
  return 0;
}

