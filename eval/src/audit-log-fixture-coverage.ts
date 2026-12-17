import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { addReplayDiagnostics, emptyReplayDiagnostics } from '../../runtime/src/eval-lab/log-fixture-audit.js';
import type { LogFixtureFile } from '../../runtime/src/eval-lab/log-fixtures.js';
import { extractAttempts } from '../../runtime/src/eval-lab/report.js';
import { startLogMock } from './log-mock.js';

const root = fileURLToPath(new URL('../', import.meta.url));
async function files(folder: string): Promise<string[]> {
  const dir = join(root, folder);
  try {
    return (await readdir(dir, { withFileTypes: true }))
      .filter(file => file.isFile() && file.name.endsWith('.json')).map(file => join(dir, file.name));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

// Replay original queries against a loopback-only mock. Do not print IDs, arguments, or payloads.
async function audit() {
  const replay = { fixtures: 0, full: 0, truncated: 0, dropped: 0, mismatches: 0, ...emptyReplayDiagnostics() };
  for (const path of await files('datasets/fixtures')) {
    const fixture = JSON.parse(await readFile(path, 'utf8')) as LogFixtureFile;
    replay.fixtures++;
    replay.dropped += fixture.dropped.length;
    const mock = await startLogMock(fixture);
    const client = new Client({ name: 'log-audit', version: '1' });
    try {
      await client.connect(new StreamableHTTPClientTransport(new URL(mock.url)));
      for (const entry of fixture.entries) {
        if (entry.fidelity === 'truncated') { replay.truncated++; continue; }
        if (entry.fidelity !== 'full' || typeof entry.result_text !== 'string') throw new Error();
        replay.full++;
        const result = await client.callTool({ name: entry.tool, arguments: entry.args });
        if (!!result.isError !== !!entry.is_error || !Array.isArray(result.content) || result.content.length !== 1
          || result.content[0]?.text !== entry.result_text) replay.mismatches++;
      }
      addReplayDiagnostics(replay, mock.diagnostics());
      if (mock.stats().misses || replay.mismatches) process.exitCode = 1;
    } finally {
      await client.close().catch(() => undefined);
      await mock.close();
    }
  }
  const history = { reports: 0, other_json: 0, rows: 0, replay_rows: 0, unclassified_rows: 0,
    hits: 0, misses: 0, zero_hit_with_calls: 0, rows_with_misses: 0 };
  for (const path of await files('reports')) {
    const attempts = extractAttempts(JSON.parse(await readFile(path, 'utf8')));
    if (!attempts) { history.other_json++; continue; }
    history.reports++;
    history.rows += attempts.length;
    for (const { log_fixtures: stats } of attempts) {
      if (!stats) continue;
      history.replay_rows++;
      history.hits += stats.hits;
      history.misses += stats.misses;
      if (!stats.diagnostics) history.unclassified_rows++;
      if (stats.misses) history.rows_with_misses++;
      if (!stats.hits && stats.misses) history.zero_hit_with_calls++;
    }
  }
  console.log(JSON.stringify({ replay, history }, null, 2));
}
await audit().catch(() => {
  console.error('本地审计中断，请检查录制文件、报告格式和本地回放服务。');
  process.exitCode = 1;
});
