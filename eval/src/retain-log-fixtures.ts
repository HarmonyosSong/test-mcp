/**
 * 批量留存评测题日志 fixture（防线上日志过保留期后题目回放腐化）。
 *
 * 数据全部来自本地已落盘的会话 trace（observabilityDir 下各会话 traces 目录内的 JSON）与
 * evidence-offload 补全文件，不查询线上日志；默认也不访问 log-mcp 抓 schema（复用已有 fixture 的
 * tool_schemas 快照，mock 侧对缺省 schema 宽松兜底）。
 *
 * 用法（仓库根目录或 eval/ 目录均可）：
 *   npm --prefix eval run retain-log-fixtures -- [--overwrite] [--max-sessions 8] [--db <runtime.db>]
 *
 * 留存策略：
 * - 默认不覆盖已存在的 <datasets>/fixtures/<case-id>.json；
 * - 候选会话必须与本题问题高相关（hex id 后缀命中或最长公共子串达标），且题目含 9 位以上数字编号
 *   （学员编号/uid）时要求候选会话非 hex 命中也必须包含全部编号，杜绝串不同学员日志；
 * - 每题合并最富的最多 maxSessions 个同题会话的捕获条目，按 log-mock 完全相同的规范化键去重，
 *   优先保留 full 且非空的大结果，提高评测时不同查询措辞的回放命中率；
 * - 写盘前先在内存里起 startLogMock 全量回放自检（0 miss、0 mismatch），不通过不写文件。
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import yaml from 'yaml';

import { readConversationTraceTools } from '../../runtime/src/eval-lab/log-fixture-io.js';
import {
  captureLogFixtures,
  fixtureMatchKey,
  normalizeArgsWithDefaults,
  type LogFixtureEntry,
  type LogFixtureFile,
} from '../../runtime/src/eval-lab/log-fixtures.js';
import { LOG_MCP_TOOL_NAMES } from '../../runtime/src/model/metadata.js';
import { startLogMock } from './log-mock.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const QUERY_TOOLS = new Set(['search_both_logs', 'cloud_search', 'query', 'dsl_search']);

export type ConversationMeta = {
  id: string;
  eval_bug_id?: string;
  user_texts: string[];
};

export function longestCommonSubstringLen(a: string, b: string, cap = 700): number {
  const s = a.slice(0, cap), t = b.slice(0, cap);
  let prev = new Array<number>(t.length + 1).fill(0), best = 0;
  for (let i = 1; i <= s.length; i += 1) {
    const cur = new Array<number>(t.length + 1).fill(0);
    for (let j = 1; j <= t.length; j += 1) {
      if (s[i - 1] === t[j - 1]) {
        cur[j] = prev[j - 1] + 1;
        if (cur[j] > best) best = cur[j];
      }
    }
    prev = cur;
  }
  return best;
}

/** 会话是否属于该题：hex 源会话标识直接命中优先；其余要求问题文本高重合且学员编号/uid 完全一致。 */
export function conversationMatchesCase(
  caseItem: { id: string; question: string },
  conv: ConversationMeta,
): { match: boolean; hexMatch: boolean; rel: number } {
  const suffix = caseItem.id.split('-').pop() ?? '';
  const hexMatch = Boolean(suffix && suffix.length >= 8 && conv.id.includes(suffix))
    || conv.eval_bug_id === caseItem.id;
  const qClean = caseItem.question.replace(/@[^\s@]+/g, '').trim();
  let maxLcs = 0;
  for (const ut of conv.user_texts.slice(0, 8)) {
    maxLcs = Math.max(maxLcs, longestCommonSubstringLen(qClean, ut));
  }
  const minLcs = Math.min(28, Math.max(12, qClean.length - 4));
  if (!hexMatch && maxLcs < minLcs) return { match: false, hexMatch, rel: maxLcs };
  if (!hexMatch) {
    const requiredDigits = [...new Set(caseItem.question.match(/\d{9,}/g) ?? [])];
    const convText = conv.user_texts.join('\n');
    if (requiredDigits.length && !requiredDigits.every((d) => convText.includes(d))) {
      return { match: false, hexMatch, rel: maxLcs };
    }
  }
  return { match: true, hexMatch, rel: hexMatch ? 200 : maxLcs };
}

function entryScore(e: LogFixtureEntry): number {
  const text = String(e.result_text ?? '');
  const fullScore = e.fidelity === 'full' ? 2 : 1;
  const richScore = QUERY_TOOLS.has(e.tool) && text.length > 1000 ? 1 : 0;
  return fullScore * 1e12 + richScore * 1e10 + Math.min(text.length, 1e8);
}

/** 与 log-mock 索引完全相同的规范化键去重；优先保留 full 与非空大日志结果（不受输入顺序干扰）。 */
export function dedupEntriesPreferRich(
  entries: readonly LogFixtureEntry[],
  toolSchemas: Record<string, unknown>,
): LogFixtureEntry[] {
  const byKey = new Map<string, LogFixtureEntry>();
  for (const e of entries) {
    const normalized = normalizeArgsWithDefaults(e.args, toolSchemas[e.tool]);
    const key = fixtureMatchKey(e.tool, normalized);
    const prev = byKey.get(key);
    if (!prev || entryScore(e) > entryScore(prev)) byKey.set(key, e);
  }
  return [...byKey.values()];
}

export async function verifyFixtureReplay(fixture: LogFixtureFile): Promise<{
  ok: boolean; fullChecked: number; mismatches: number; misses: number;
}> {
  const mock = await startLogMock(fixture);
  const client = new Client({ name: 'retain-fixture-verify', version: '1' });
  let fullChecked = 0, mismatches = 0;
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(mock.url)));
    for (const entry of fixture.entries) {
      if (entry.fidelity !== 'full') continue;
      fullChecked += 1;
      const res = await client.callTool({ name: entry.tool, arguments: entry.args }) as {
        isError?: boolean; content?: Array<{ text?: string }>;
      };
      if (!!res.isError !== !!entry.is_error || !Array.isArray(res.content)
        || res.content.length !== 1 || res.content[0]?.text !== entry.result_text) {
        mismatches += 1;
      }
    }
    const stats = mock.stats();
    return { ok: mismatches === 0 && stats.misses === 0, fullChecked, mismatches, misses: stats.misses };
  } finally {
    await client.close().catch(() => undefined);
    await mock.close();
  }
}

async function readOffloadEntries(offloadDir: string, convId: string) {
  const dir = join(offloadDir, convId);
  let names: string[] = [];
  try { names = await readdir(dir); } catch { return []; }
  const out: Array<{ tool: string; args_summary: string; result_text: string; stored_at: string }> = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(await readFile(join(dir, name), 'utf8')) as Record<string, unknown>;
      if (typeof parsed.tool === 'string' && typeof parsed.args_summary === 'string'
        && typeof parsed.result_text === 'string' && typeof parsed.stored_at === 'string') {
        out.push({
          tool: parsed.tool, args_summary: parsed.args_summary,
          result_text: parsed.result_text, stored_at: parsed.stored_at,
        });
      }
    } catch { /* 坏文件跳过 */ }
  }
  return out;
}

function loadConversationMetaFromSqlite(dbPath: string): ConversationMeta[] {
  const py = [
    'import json, sqlite3, sys',
    'con = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)',
    'out = []',
    'for cid, raw in con.execute("SELECT id, data FROM product_conversations").fetchall():',
    '    try:',
    '        d = json.loads(raw)',
    '    except Exception:',
    '        continue',
    '    uts = [m.get("content") or "" for m in (d.get("messages") or []) if m.get("role") == "user"]',
    '    out.append({"id": cid, "eval_bug_id": d.get("eval_bug_id") or "", "user_texts": uts[:20]})',
    'print(json.dumps(out, ensure_ascii=False))',
  ].join('\n');
  const raw = execFileSync('python3', ['-c', py, dbPath], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return JSON.parse(raw) as ConversationMeta[];
}

async function pickExistingToolSchemas(fixturesDir: string): Promise<Record<string, unknown>> {
  let names: string[] = [];
  try { names = (await readdir(fixturesDir)).filter((n) => n.endsWith('.json')).sort(); } catch { return {}; }
  for (const name of names) {
    try {
      const parsed = JSON.parse(await readFile(join(fixturesDir, name), 'utf8')) as { tool_schemas?: Record<string, unknown> };
      if (parsed.tool_schemas && Object.keys(parsed.tool_schemas).length) return parsed.tool_schemas;
    } catch { /* skip */ }
  }
  return {};
}

async function main(argv: string[]): Promise<void> {
  const hasFlag = (flag: string) => argv.includes(flag);
  const argValue = (name: string, fallback: string) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1]! : fallback;
  };

  const datasetsDir = resolve(argValue('--datasets', join(REPO_ROOT, 'eval/datasets')));
  const datasetFile = argValue('--dataset', 'seed.yaml');
  const dbPath = resolve(argValue('--db', join(REPO_ROOT, '.data/mastra/runtime.db')));
  const observabilityDir = resolve(argValue('--observability-dir', join(REPO_ROOT, '.data/mastra/observability')));
  const offloadDir = resolve(argValue('--offload-dir', join(REPO_ROOT, '.data/mastra/evidence-offload')));
  const maxSessions = Math.max(1, Number(argValue('--max-sessions', '8')) || 8);
  const overwrite = hasFlag('--overwrite');

  const seedDoc = yaml.parse(await readFile(join(datasetsDir, datasetFile), 'utf8')) as Array<{ id: string; question: string }>;
  const cases = Array.isArray(seedDoc) ? seedDoc : ((seedDoc as { cases?: Array<{ id: string; question: string }> }).cases ?? []);
  const fixturesDir = join(datasetsDir, 'fixtures');
  await mkdir(fixturesDir, { recursive: true });
  const toolSchemas = await pickExistingToolSchemas(fixturesDir);
  const convs = loadConversationMetaFromSqlite(dbPath);

  const summary: Array<Record<string, unknown>> = [];
  for (const c of cases) {
    const targetPath = join(fixturesDir, `${c.id}.json`);
    if (existsSync(targetPath) && !overwrite) {
      summary.push({ case_id: c.id, action: 'skipped_existing' });
      continue;
    }
    const candidates: Array<{
      convId: string; rel: number; richEntries: number; richChars: number;
      entries: LogFixtureEntry[];
    }> = [];
    for (const conv of convs) {
      const m = conversationMatchesCase(c, conv);
      if (!m.match) continue;
      let traceTools;
      try {
        traceTools = await readConversationTraceTools(observabilityDir, conv.id);
      } catch { continue; }
      const offload = await readOffloadEntries(offloadDir, conv.id);
      const { entries } = captureLogFixtures({
        traceTools, offloadEntries: offload, logToolNames: LOG_MCP_TOOL_NAMES, toolSchemas,
      });
      if (!entries.length) continue;
      let richEntries = 0, richChars = 0;
      for (const e of entries) {
        const t = String(e.result_text ?? '');
        if (QUERY_TOOLS.has(e.tool) && t.length > 1000) { richEntries += 1; richChars += t.length; }
      }
      candidates.push({ convId: conv.id, rel: m.rel, entries, richEntries, richChars });
    }
    candidates.sort((a, b) => b.richEntries - a.richEntries || b.richChars - a.richChars || b.rel - a.rel);
    if (!candidates.length) {
      summary.push({ case_id: c.id, action: 'no_local_trace' });
      continue;
    }
    const top = candidates.slice(0, maxSessions);
    const entries = dedupEntriesPreferRich(top.flatMap((x) => x.entries), toolSchemas);
    const fixture = {
      case_id: c.id,
      source_conversation: top[0]!.convId,
      source_conversations: top.map((x) => x.convId),
      captured_at: new Date().toISOString(),
      tool_schemas: toolSchemas,
      entries,
      dropped: [],
    } as LogFixtureFile;
    const check = await verifyFixtureReplay(fixture);
    if (!check.ok) {
      summary.push({ case_id: c.id, action: 'verify_failed', ...check });
      continue;
    }
    const tmp = join(fixturesDir, `.tmp-${process.pid}-${c.id}.json`);
    await writeFile(tmp, `${JSON.stringify(fixture, null, 2)}\n`, 'utf8');
    await rename(tmp, targetPath);
    summary.push({
      case_id: c.id, action: 'wrote', sessions: top.length, source_conversation: top[0]!.convId,
      entries: entries.length, ...check,
    });
  }
  console.log(JSON.stringify(summary, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
