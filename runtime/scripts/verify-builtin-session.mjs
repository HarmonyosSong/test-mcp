// Exercise the Runtime's actual stdio client against the fixed 7.106 player example.
// Only record timings, counts and a snapshot id. No model calls or source bodies.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { graphCallerPages } from '../src/diagnosis/graph-callers.ts';

const [root, output] = process.argv.slice(2);
assert(root && output && !existsSync(output), 'Pass the 7.106 snapshot and a new output path');
const runtime = new CapabilityMcp({
  projectRoot: fileURLToPath(new URL('../../', import.meta.url)),
  mcpCommand: 'uv', codeIndexMode: 'builtin', codeIndexTransport: 'stdio', codeIndexTimeoutSeconds: 90,
});
const origin = 'XesMediaModule/src/main/ets/MediaCorePlay/AbstractBasePlayer.ets';
const elapsed = start => Math.round(performance.now() - start);

async function processes() {
  const query = promisify(execFile)('ps', ['-axo', 'pid=,ppid=,rss='], {timeout: 2000});
  const { stdout } = await query;
  return stdout.trim().split('\n').map(line => {
    const fields = line.trim().split(/\s+/);
    assert(fields.length === 3 && fields.every(v => /^\d+$/.test(v)));
    const [pid, parent, rss] = fields.map(Number);
    return {pid, parent, rss};
  }).filter(row => row.pid !== query.child.pid);
}

async function verify(round) {
  // Ignore pre-existing children such as the TypeScript loader. Remember any
  // observed descendants across samples even if their original parent exits.
  const existing = new Set((await processes()).map(row => row.pid));
  const observed = new Set();
  const samples = [];
  async function sample() {
    const rows = await processes();
    let count;
    do {
      count = observed.size;
      for (const {pid, parent} of rows) {
        if (!existing.has(pid) && (parent === process.pid || observed.has(parent))) observed.add(pid);
      }
    } while (observed.size !== count);
    const live = rows.filter(row => observed.has(row.pid));
    return {processes: live.length, rss_kib: live.reduce((sum, row) => sum + row.rss, 0)};
  }

  const start = performance.now();
  const session = await runtime.createRepositorySession('builtin-check-' + round, root);
  const run = {discovery_ms: elapsed(start), samples};
  try {
    const tools = session.toolsets.repository;
    async function call(name, args) {
      const result = await tools[name].execute(args, {});
      return result.result ?? result;
    }
    samples.push(await sample());
    const outline = await call('get_code_outline', {relative_path: origin});
    assert.equal(outline.index_coverage.engine, 'builtin');
    assert.equal(outline.index_coverage.ets_grammar, 'arkts');
    run.snapshot = outline.snapshot_id;
    const targets = outline.navigation.rows.filter(row => row[3].endsWith('.AbstractBasePlayer.getDuration'));
    assert.equal(targets.length, 1);
    const function_name = targets[0][3];
    const trace = await call('trace_code_path', {function_name, depth: 2, limit: 6});
    assert.equal(trace.snapshot_id, run.snapshot);
    assert.equal(trace.navigation.scan.limited, false);
    samples.push(await sample());
    const repeat = await call('trace_code_path', {function_name, depth: 2, limit: 6});
    assert.deepEqual(repeat, trace);
    const pages = graphCallerPages(repeat, run.snapshot, function_name, origin);
    assert.equal(pages.length, 6);
    const lines = new Map();
    for (const {relative_path, start_line, end_line, max_chars, hitLine} of pages) {
      const page = await call('read_project_file', {relative_path, start_line, end_line, max_chars});
      assert.equal(page.path, relative_path);
      for (const line of page.content.split('\n')) {
        const match = /^(\d+): (.*)$/.exec(line);
        if (match) lines.set(basename(relative_path) + '#' + match[1], match[2]);
      }
      assert(lines.has(basename(relative_path) + '#' + hitLine));
    }
    assert(lines.get('XesPlayer.ets#116')?.includes('this.player.getDuration('));
    assert(lines.get('XesAppAudioPlayerPage.ets#90')?.includes('this.player?.getDuration('));
    run.pages = pages.length;
    samples.push(await sample());
    assert(samples.every(row => row.processes > 0));
  } finally {
    const closing = performance.now();
    await session.client.disconnect();
    run.disconnect_ms = elapsed(closing);
    let remaining = await sample();
    run.immediate_remaining = remaining.processes;
    const wait = performance.now();
    while (remaining.processes && elapsed(wait) < 3000) {
      await sleep(100);
      remaining = await sample();
    }
    run.remaining = remaining.processes;
    run.shutdown_ms = elapsed(closing);
  }
  return run;
}

const runs = [];
for (let i = 1; i <= 3; i++) {
  const run = await verify(i);
  runs.push(run);
  if (run.remaining) break;
}
const passed = runs.length === 3 && runs.every(run => !run.remaining && run.snapshot === runs[0].snapshot);
writeFileSync(output, JSON.stringify({platform: process.platform, runs, passed}, null, 2) + '\n', {flag: 'wx'});
assert(passed, 'Check process cleanup and snapshot identity in the report');
