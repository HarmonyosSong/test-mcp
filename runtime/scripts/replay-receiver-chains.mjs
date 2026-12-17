// Replay the short-circuit check against archived answers without calling a model.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { CallerDiscovery } from '../src/diagnosis/caller-discovery.ts';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const source = read('../src/evaluation/datasets/receiver-chains.jsonl');
const dataset = source.trim().split('\n').map(line => JSON.parse(line));
const hash = createHash('sha256').update(source).digest('hex');
const runs = JSON.parse(read('../../experiments/runtime_audit/receiver-chains-2026-12-15.json'));
const rejected = [];
let checked = 0;
for (const run of runs) {
  assert.equal(run.dataset_sha256, hash);
  for (const item of run.cases) {
    if (item.status !== 'completed') continue;
    const fixture = dataset.find(c => c.id + ':0' === item.case_id);
    const discovery = new CallerDiscovery('/ticket/preview', fixture.prompts[0]);
    const refs = new Map();
    for (const {platform, path, id, start, end} of item.source_reads) {
      const lines = fixture.platform_files[platform][path].trimEnd().split('\n');
      assert.equal(start, 1);
      assert.equal(end, lines.length);
      const ids = refs.get(platform) ?? new Set();
      ids.add(id);
      refs.set(platform, ids);
      const content = lines.map((line, index) => (index + 1) + ': ' + line).join('\n');
      const page = {path, content, start_line:start, end_line:end, total_lines:end, truncated:false};
      const parent = path === 'ui/SeatPage.ets'
        ? {path:'logic/SeatModel.ets', symbol:'SeatModel', depth:2} : undefined;
      discovery.next(platform, page, id, parent);
    }
    const feedback = discovery.conflict(item.response, refs);
    if (feedback?.includes('可选链短路')) rejected.push([run.name, item.case_id]);
    checked++;
  }
}
assert.equal(checked, 11);
assert.deepEqual(rejected, [['text-final', 'seat-absent:0']]);
console.log(JSON.stringify({checked, rejected}));
