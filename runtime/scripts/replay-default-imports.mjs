// Offline regression for the archived synthetic answers. Never infer a read
// from a trace. Only reconstruct cited pages with recorded delivery bounds.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { replayAnswer } from './replay-caller-answer.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const raw = read('../src/evaluation/datasets/default-imports.jsonl');
const fixtures = raw.trim().split('\n').map(line => JSON.parse(line));
const rounds = JSON.parse(read('../../experiments/runtime_audit/default-imports-2026-12-15.json'));
for (const round of rounds) {
  assert.equal(createHash('sha256').update(raw).digest('hex'), round.manifest.dataset_sha256);
}

const replay = row => replayAnswer(fixtures,row,{wholeFiles:true});

const failures = [
  [rounds[0].retest, 'default-guard:0', /区分源码中声明的键/],
  [rounds[1].candidate, 'default-static-collision:0', /第 4 行/],
  [rounds[1].candidate, 'default-guard:0', /方法归属/],
];
for (const [run, id, expected] of failures) {
  const message = replay(run.cases.find(row => row.case_id === id));
  assert.match(message, expected);
  console.log(id, message);
}
// A clean replay only means these narrow checks found no conflict.
assert.equal(rounds[1].retest.cases.length, 3);
for (const row of rounds[1].retest.cases) assert.equal(replay(row), undefined);
console.log('Latest retest — no matching conflicts in three answers.');
