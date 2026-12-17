// Offline regression for the archived synthetic answers. Never infer a read
// from a trace. Only reconstruct cited pages with recorded delivery bounds.
import assert from 'node:assert/strict';
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';

export function replayAnswer(fixtures, row, {wholeFiles=false}={}) {
  const fixture = fixtures.find(f => f.id + ':0' === row.case_id);
  const prompt = fixture.prompts[0];
  const literal = prompt.match(/\x60(\/[^\x60]+)\x60/)[1];
  const discovery = new CallerDiscovery(literal, prompt);
  const refs = new Map();
  const entries = new Map();
  for (const {platform, location, id, end} of row.reads) {
    const [path, start] = location.split(':');
    const lines = fixture.platform_files[platform][path].trimEnd().split('\n');
    const first = Number(start);
    assert.ok(Number.isSafeInteger(first) && Number.isSafeInteger(end) && first>=1 && first<=end && end<=lines.length);
    if (wholeFiles) {
      assert.equal(first,1);
      assert.equal(end,lines.length);
    }
    assert.ok(row.response.includes(id));
    const content = lines.slice(first-1,end).map((line, i) => (i + first) + ': ' + line).join('\n');
    if (!refs.has(platform)) refs.set(platform, new Set());
    refs.get(platform).add(id);
    entries.set(id, {id, source: 'mcp:read_project_file', location, observation_context: {delivered_end_line: end}});
    discovery.next(platform, {path, start_line: first, end_line: end, total_lines: lines.length, content, truncated: false}, id);
  }
  assert.equal(refs.size, 2);
  return discovery.conflict(row.response, refs, true, id => entries.get(id));
}
