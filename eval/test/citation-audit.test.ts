import assert from 'node:assert/strict';
import test from 'node:test';
import { auditCitations, summarizeCitations } from '../src/citation-audit.js';
import type { EvalCase } from '../src/dataset.js';

const seed: EvalCase = {
  id:'sample', question:'两端表现相同吗', expected_scope:{ platforms:['android','ios'] },
  gold:{ root_cause:'参考答案', key_facts:[] },
};
const entries = ['android','ios'].map((platform, i) => ({
  id:'ev-' + (i ? 'b' : 'a').repeat(16), kind:'source', source:'mcp:read_project_file',
  location:'Route.ts:1', source_context:{ repository_id:platform, resolved_commit:'one', path:'Route.ts' },
}));
const binding = (platform: string) => ({
  platform, workspace_path:'/fixture', repository_id:platform, repository_name:platform,
  resolved_commit:'one', requested_ref:'main',
});
function trace(text: string, question = seed.question) {
  return {
    case_id:seed.id, outcome:{ case_id:seed.id, report:text, completed:true, verdict:'已定位' },
    conversation:{
      ...binding('android'), compare_sources:{ ios:binding('ios') }, evidence_state:{ entries },
      messages:[{ role:'user', content:question }, { role:'assistant', content:text, status:'completed' }],
    },
  };
}

test('同名文件只引用一端会记录遗漏，缺少快照身份时单列为不可核实', () => {
  const data = trace(entries[0].id);
  const result = auditCitations(data, [seed]);
  assert.ok(typeof result === 'object');
  assert.equal(result.missing, 1);
  assert.equal(result.unverifiable, 0);
  data.conversation.evidence_state.entries = [entries[0]];
  const partial = auditCitations(data, [seed]);
  assert.ok(typeof partial === 'object');
  assert.equal(partial.missing, 0);
  assert.equal(partial.unverifiable, 1);
});

test('题号、题干、原回答和完成态都通过检查才计入样本，输出只包含汇总', async () => {
  const invalid = trace('不匹配');
  invalid.outcome.report = '已改写';
  const records = [trace('ev-user-aaaaaaaaaaaa'), trace('ev-cccccccccccccccc'), trace('报告','不同问题'),
    invalid, null, { case_id:seed.id, outcome:{case_id:seed.id,completed:false} }];
  const stats = await summarizeCitations(records.map((_, i) => String(i)), [seed], async id => records[Number(id)]);
  assert.equal(stats.distinct_cases, 1);
  assert.equal(stats.matched, 2);
  assert.equal(stats.positive_without_citations, 1);
  assert.equal(stats.unknown_citation, 1);
  assert.equal(stats.invalid, 2);
  assert.equal(stats.incomplete, 1);
  assert.equal(stats.changed_question, 1);
  assert.doesNotMatch(JSON.stringify(stats), /sample|不匹配|ev-/);
});

test('版本冲突按题统计当前解析，逐遍检查归档，历史绑定不能替代当前解析', async () => {
  const question = '安卓报障写 2.0.1，设备日志实际 2.1.0。';
  const sample:EvalCase = {...seed,question,expected_scope:{platform:'android',version:'2.1.0'},
    gold:{...seed.gold,evidence_conflicts:[{id:'version',description:'版本有差异',
      observation_a:'设备日志显示 2.1.0',observation_b:'报障版本 2.0.1'}]}};
  const runs = ['报障写 2.0.1，日志实际 2.1.0','只看到 2.1.0','报障写 2.1.0，日志实际 2.0.1'].map(text=>trace(text,question));
  Object.assign(runs[0].conversation,{version:'2.1.0'});
  const stats = await summarizeCitations(['0','1','2'],[sample],async id=>runs[Number(id)]);
  assert.equal(stats.version_conflict_cases,1);
  assert.equal(stats.version_conflict_runs,3);
  assert.equal(stats.parsed_scope_matches,1);
  assert.equal(stats.archived_scope_matches,1);
  assert.equal(stats.archived_version_mismatches,2);
  const unclear = '安卓 2.1.0 或 2.0.1';
  const unresolved = await summarizeCitations(['0'],[{...sample,question:unclear}],async()=>trace('2.1.0',unclear));
  assert.equal(unresolved.version_conflict_cases,1);
  assert.equal(unresolved.parsed_scope_matches,0);
  assert.doesNotMatch(JSON.stringify(stats),/2\.1\.0|报障/);
});
