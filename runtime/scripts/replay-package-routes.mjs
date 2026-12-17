import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { replayAnswer } from './replay-caller-answer.mjs';

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8');
const raw = read('../src/evaluation/datasets/package-routes.jsonl');
const fixtures = raw.trim().split('\n').map(line => JSON.parse(line));
const [round] = JSON.parse(read('../../experiments/runtime_audit/package-routes-2026-12-15.json'));
assert.equal(createHash('sha256').update(raw).digest('hex'),round.manifest.dataset_sha256);
for (const [id,expected] of [['package-renamed-static:0',/导入原文/],['package-receiver-entry:0',/data 下都写了/]]) {
  const message = replayAnswer(fixtures,round.candidate.cases.find(row=>row.case_id===id));
  assert.match(message,expected);
  console.log(id,message);
}
const [book,share] = round.retest.cases;
assert.equal(replayAnswer(fixtures,book),undefined);
const conflict = replayAnswer(fixtures,share);
assert.match(conflict,/同包导入/);
console.log(share.case_id,conflict);
assert.equal(replayAnswer(fixtures,{...share,response:share.response.replace('同包导入','跨包导入')}),undefined);
