// Read-only Android snapshot replay via the product stdio client. No model calls.
// Expected call lines are used for scoring only, never to plan a source read.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CapabilityMcp } from '../src/capabilities/mcp.ts';
import { graphCallerPages } from '../src/diagnosis/graph-callers.ts';
import { ObservationRegistry } from '../src/diagnosis/observations.ts';
import { continueToSearchHit } from '../src/diagnosis/source-read.ts';

const [directory, output] = process.argv.slice(2);
assert(directory && output, 'Pass the Android business modules snapshot and a new report path');
const root = resolve(directory);
const {repository_id, resolved_commit} = JSON.parse(await readFile(resolve(root, '.harmony-agent-snapshot.json'), 'utf8'));
assert.equal(resolved_commit, 'f604488268683e40fbed8d25c697969d6f8af3a2');
assert.equal(repository_id, 'registry-535a93b85d26852d7c15');
const path = 'purchase/src/main/java/com/tal/xes/business/purchase/mvvm/cart/repository/CourseCartRemoteRepository.kt';
const targets = [
  ['requestClassConflict', 113, 'requestCartAmount', 93],
  ['postCouponVirtualCancel', 208, 'requestPrepareOrder', 227],
  ['getDetailedSelectedInfo', 339, 'requestPrepareOrder', 232],
  ['getClassId', 371, 'requestPrepareOrder', 277],
];
const registry = new ObservationRegistry({
  resolveSource: target => target === 'android' ? {
    platform: target, key: resolved_commit, mounts: [{repository_id, resolved_commit, mount_path: ''}],
  } : null,
});
const client = new CapabilityMcp({
  projectRoot: fileURLToPath(new URL('../../', import.meta.url)), mcpCommand: 'uv',
  codeIndexMode: 'builtin', codeIndexTransport: 'stdio', codeIndexTimeoutSeconds: 90,
});
const report = {resolved_commit, path, queries: [], navigationCalls: 0, reads: 0, chars: 0};
const session = await client.createRepositorySession('android-cart-readback', root);
async function invoke(name, args) {
  const response = await session.toolsets.repository[name].execute(args, {});
  assert(!response.isError, name);
  const data = response.result ?? response;
  const before = registry.size;
  const captured = registry.capture(name, {...args, target: 'android'}, data);
  if (name !== 'read_project_file') {
    report.navigationCalls++;
    assert.equal(registry.size, before);
    report.snapshot ??= data.snapshot_id;
    assert.equal(data.snapshot_id, report.snapshot);
    assert.equal(data.adapter_truncated, false);
    assert.equal(data.index_coverage.kotlin_grammar, 'tree-sitter-kotlin');
    return data;
  }
  const [entry] = captured.evidence_refs;
  assert.equal(entry.source_context.resolved_commit, resolved_commit);
  assert.equal(entry.source_context.repository_id, repository_id);
  assert.equal(entry.source_context.path, args.relative_path);
  assert.deepEqual(entry.observation_context.source_platforms, ['android']);
  assert.equal(entry.observation_context.delivered_end_line, data.end_line);
  report.reads++;
  report.chars += data.content.length;
  return data;
}

try {
  const outline = await invoke('get_code_outline', {relative_path: path});
  report.eligibleFiles = outline.index_coverage.eligible_files;
  for (const [name, declaration, caller, expected] of targets) {
    const matches = outline.navigation.rows.filter(([n, , span]) =>
      n === name && span.startsWith(declaration + '-'));
    assert.equal(matches.length, 1);
    const symbol = matches[0][3];
    const trace = await invoke('trace_code_path', {function_name: symbol, direction: 'inbound', depth: 1, limit: 6});
    const windows = graphCallerPages(trace, report.snapshot, symbol, path, '核对调用方及实参', 'android');
    const delivered = new Map();
    for (const {relative_path, start_line, end_line, max_chars, hitLine} of windows) {
      let args = {relative_path, start_line, end_line, max_chars};
      for (let i = 0; args && i < 3; i++) {
        const page = await invoke('read_project_file', args);
        if (page.path === path) for (const line of page.content.split('\n')) {
          const [, number, text] = line.match(/^(\d+): (.*)$/);
          delivered.set(Number(number), text);
        }
        args = continueToSearchHit(args, page, hitLine);
      }
    }
    const sites = trace.navigation.locations;
    const hit = sites.find(row => row.path === path && row.name === caller &&
      row.hop === 1 && row.call_line === expected && row.callee === symbol);
    const source = delivered.get(expected);
    const expression = (name === 'requestClassConflict' ? 'this.' : '') + name + '(';
    const foundAndRead = Boolean(hit && source && source.includes(expression) &&
      Buffer.byteLength(source.slice(0, source.indexOf(expression))) + 1 === hit.call_byte_column);
    report.queries.push({name, declaration, caller, expected, scan: trace.navigation.scan,
      foundAndRead, returned: sites.length, windows: windows.length,
      callerDeclarationRead: Boolean(hit && delivered.get(hit.start_line)?.includes('fun ' + caller + '('))});
  }
} finally {
  await session.client.disconnect();
}
report.observations = registry.size;
report.foundAndRead = report.queries.filter(q => q.foundAndRead).length;
report.callerDeclarationsRead = report.queries.filter(q => q.callerDeclarationRead).length;
report.passed = report.foundAndRead === targets.length && report.callerDeclarationsRead === targets.length;
await writeFile(output, JSON.stringify(report, null, 2) + '\n', {flag: 'wx'});
console.log(report);
assert(report.passed, 'Inspect missing call or declaration reads in the report');
