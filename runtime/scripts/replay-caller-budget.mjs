// Replay observed citation and package failures independently of model scores.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { hasUnresolvedCallSiteReference } from '../src/diagnosis/call-site-references.ts';
import { replayAnswer } from './replay-caller-answer.mjs';

const read = path=>readFileSync(new URL(path,import.meta.url),'utf8');
const raw = read('../src/evaluation/datasets/caller-budget.jsonl');
const fixtures = raw.trim().split('\n').map(line=>JSON.parse(line));
const archive = JSON.parse(read('../../experiments/runtime_audit/caller-budget-2026-12-15.json'));
assert.equal(createHash('sha256').update(raw).digest('hex'),archive.manifest.dataset_sha256);
const rejected = [];
let checked = 0;
for (const group of ['legacy','candidate','retest']) {
  for (const row of archive[group].cases) {
    const cited = {...row,reads:row.reads.filter(read=>read.cited)};
    const unresolved = hasUnresolvedCallSiteReference(row.response);
    const conflict = replayAnswer(fixtures,cited);
    if (unresolved || conflict) {
      rejected.push([group,row.case_id,!!conflict]);
      assert.ok(unresolved);
      if (conflict) {
        assert.match(conflict,/package ui.*package api/);
        const response = row.response.replace('的包一致','的包不同');
        assert.equal(replayAnswer(fixtures,{...cited,response}),undefined);
      } else assert.match(row.response,/H2:1、H2:4/);
    }
    checked++;
  }
}
assert.equal(checked,9);
assert.deepEqual(rejected,[['legacy','caller-budget-collection:0',false],['retest','caller-budget-binding:0',true]]);
console.log(JSON.stringify({checked,rejected}));
