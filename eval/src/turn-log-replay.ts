import type { ConversationRecord } from '../../runtime/src/domain/schemas.js';
import { firstUserQuestion, traceOfMessages } from '../../runtime/src/eval-lab/badcases.js';
import { readConversationTraceTools } from '../../runtime/src/eval-lab/log-fixture-io.js';
import { EvalLabNotFoundError } from '../../runtime/src/eval-lab/dataset-store.js';
import { captureLogFixtures, type LogFixtureEntry } from '../../runtime/src/eval-lab/log-fixtures.js';
import { LOG_PROJECTION_HEADER } from '../../runtime/src/diagnosis/log-projection.js';
import { ObservationRegistry } from '../../runtime/src/diagnosis/observations.js';
import { ResultCoverage } from '../../runtime/src/diagnosis/result-coverage.js';
import { RoundGuard } from '../../runtime/src/diagnosis/round-guard.js';
import { LOG_MCP_TOOL_NAMES } from '../../runtime/src/model/metadata.js';
import type { EvalCase } from './dataset.js';

const queries = ['search_both_logs', 'cloud_search', 'query', 'dsl_search'];

/** Independent checks for explicit markers in archived projections. Do not infer complete coverage. */
function expectedProjection(text: string, cloud: boolean) {
  if (!text.startsWith(LOG_PROJECTION_HEADER + '\n') || !text.includes('\n> 投影说明：')) return null;
  const groups = [...text.matchAll(/^## .+?（(\d+) 条）/gm)];
  if (!groups.length) return null;
  return {
    positive: groups.some(group => Number(group[1]) > 0),
    gap: text.includes('\n- logcenter.scanned_services: 0\n')
      || (cloud && text.includes('\n- cloud.scanned_topics: 0\n'))
      || /^- (?:cloud\.|logcenter\.)?partial_failures\.0\.side:/m.test(text)
      || /^- (?:cloud\.|logcenter\.)?truncated\.(?:services_skipped|topics_skipped|logs_omitted): [1-9]/m.test(text),
  };
}

// A fresh registry for each call keeps another query's evidence or gap from masking a regression.
export async function replayLogCall(entry: LogFixtureEntry) {
  const observations = new ObservationRegistry();
  const coverage = new ResultCoverage();
  const guard = new RoundGuard({
    observations,
    onRawResult: coverage.observe.bind(coverage),
    onLogFailure: (name, args) => coverage.observe(name, args, {isError:true}),
  });
  const failure = new Error('历史工具调用失败');
  const tool = guard.wrap({
    execute: async (_args: object): Promise<unknown> => {
      if (entry.is_error && !entry.result_text) throw failure;
      return { content: [{ type: 'text', text: entry.result_text }], isError: !!entry.is_error };
    },
  }, 'log', entry.tool);
  const presented = await tool.execute(entry.args).catch(error => {
    if (error !== failure) throw error;
    return null;
  });
  const references = [...observations.entries.values()];
  const positive = references.length > 0;
  const gap = coverage.logIncomplete;
  const expected = entry.is_error ? null : expectedProjection(entry.result_text, entry.args.cloud != null);
  const display = JSON.stringify(presented);
  return {
    positive, gap, projected: !!expected, explicitGap: !!expected?.gap,
    mismatch: (entry.is_error && (positive || !gap)) || (expected !== null && (expected.positive !== positive
      || (expected.gap && !gap) || coverage.covers('UID:123 最近3天未登录')))
      || references.some(ref => !display.includes(ref.id) || (gap && !ref.observation_context?.partial)),
  };
}

type Answer = { conversation: string; message: string; signature: string };
function answers(conversations: ConversationRecord[]): Answer[] {
  return conversations.flatMap(({ id, messages, eval_bug_id }) => {
    if (eval_bug_id) return [];
    return messages.flatMap((answer, index) => {
      if (answer.role !== 'assistant' || answer.status !== 'completed' || answer.tool_usage.parent_message_id
        || answer.content.startsWith('【服务端协查结果】') || !answer.id
        || messages.filter(m => m.id === answer.id).length !== 1) return [];
      const before = messages.slice(0, index);
      const questionId = answer.investigation?.question_id;
      const question = before.reverse().find(m => m.role === 'user' && (!questionId || m.id === questionId));
      if (!question) return [];
      return [{ conversation: id, message: answer.id,
        signature: JSON.stringify([firstUserQuestion([question]), traceOfMessages([answer])]) }];
    });
  });
}

export async function auditTurnLogs(conversations: ConversationRecord[], cases: EvalCase[], observabilityDir: string) {
  const turns = answers(conversations);
  const stats = {
    answers: turns.length, readable: 0, turns_with_calls: 0, turns_with_logs: 0, turns_with_gaps: 0,
    calls: 0, skipped: 0, replayed: 0, errors: 0, errors_without_body: 0, with_logs: 0, with_gaps: 0, logs_and_gaps: 0,
    projected: 0, projected_explicit_gaps: 0, projected_gaps_detected: 0, mismatches: 0,
    seeds: { missing_fixtures: cases.length, unique_match: 0, ambiguous: 0, with_logs: 0, replayed: 0, other_log_tools: 0 },
  };
  const matched = new Set<Answer>();
  for (const item of cases) {
    if (!item.gold.trace?.length) continue;
    const signature = JSON.stringify([item.question.trim(), item.gold.trace]);
    const found = turns.filter(turn => turn.signature === signature);
    if (found.length > 1) stats.seeds.ambiguous++;
    if (found.length === 1) {
      stats.seeds.unique_match++;
      matched.add(found[0]!);
    }
  }
  for (const turn of turns) {
    let tools;
    try {
      tools = await readConversationTraceTools(observabilityDir, turn.conversation, turn.message, true);
    } catch (error) {
      if (error instanceof EvalLabNotFoundError) continue;
      throw error;
    }
    stats.readable++;
    let positive = false;
    let gap = false;
    const calls = tools.filter(tool => queries.includes(tool.name));
    if (matched.has(turn)) stats.seeds.other_log_tools += tools.filter(tool =>
      LOG_MCP_TOOL_NAMES.some(name => name === tool.name) && !queries.includes(tool.name)).length;
    if (calls.length) stats.turns_with_calls++;
    for (const tool of calls) {
      stats.calls++;
      // Per-call capture preserves retries and conflicting results for the very same arguments.
      const { entries } = captureLogFixtures({ traceTools:[tool], offloadEntries:[], logToolNames:queries });
      const entry = entries[0];
      if (!entry || entry.fidelity !== 'full' || (!entry.result_text && !entry.is_error) || typeof tool.success !== 'boolean') {
        stats.skipped++;
        continue;
      }
      const result = await replayLogCall(entry);
      stats.replayed++;
      if (matched.has(turn)) stats.seeds.replayed++;
      if (entry.is_error) stats.errors++;
      if (entry.is_error && !entry.result_text) stats.errors_without_body++;
      if (result.positive) { stats.with_logs++; positive = true; }
      if (result.gap) { stats.with_gaps++; gap = true; }
      if (result.positive && result.gap) stats.logs_and_gaps++;
      if (result.projected) stats.projected++;
      if (result.explicitGap) {
        stats.projected_explicit_gaps++;
        if (result.gap) stats.projected_gaps_detected++;
      }
      if (result.mismatch) stats.mismatches++;
    }
    if (positive) {
      stats.turns_with_logs++;
      if (matched.has(turn)) stats.seeds.with_logs++;
    }
    if (gap) stats.turns_with_gaps++;
  }
  return stats;
}
