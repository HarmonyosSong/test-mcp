import assert from 'node:assert/strict';
import test from 'node:test';
import { projectLogResult } from '../src/diagnosis/log-projection.js';
import { classifyLogFixtureResult } from '../src/eval-lab/log-fixture-audit.js';

test('fixture response audit separates records, aggregates, catalogs and empty results', () => {
  assert.equal(classifyLogFixtureResult('cloud_search', '{"total":1,"logs":[{"message":"x"}]}'), 'log_records');
  assert.equal(classifyLogFixtureResult('cloud_count', '{"total":8,"logs":[]}'), 'aggregate');
  assert.equal(classifyLogFixtureResult('search_services', '{"services":[{"id":1}]}'), 'metadata');
  assert.equal(classifyLogFixtureResult('cloud_search', '{"total":0,"logs":[]}'), 'empty');
  assert.equal(classifyLogFixtureResult('cloud_search', 'not-json'), 'unknown');
});

test('fixture response audit does not treat a positive catalog count as log evidence', () => {
  assert.equal(classifyLogFixtureResult('list_services', '{"count":4,"services":[{"id":1}]}'), 'metadata');
});

test('投影与运行时证据登记一致，包括无表格的单条记录及零条结果', () => {
  const classify = (logs: unknown[]) => classifyLogFixtureResult('cloud_search', String(projectLogResult({ logs })));
  assert.equal(classify([]), 'empty');
  assert.equal(classify([{ msg: 'first' }]), 'log_records');
  assert.equal(classify([{ msg: 'first' }, { msg: 'second' }]), 'log_records');
  assert.equal(classifyLogFixtureResult('query', '# 日志检索结果\n| x |\n|---|\n| y |'), 'unknown');
  assert.equal(classifyLogFixtureResult('dsl_search', '{"hits":[{"id":3}]}'), 'log_records');
  assert.equal(classifyLogFixtureResult('cloud_search', '{"logs":[{}]}'), 'unknown');
});

test('查空与扫描缺失分开，有一侧返回可登记的日志时仍计为有记录', () => {
  const classify = (scanned_services: number, results: unknown[], partial_failures: unknown[]) =>
    classifyLogFixtureResult('search_both_logs', JSON.stringify({ logcenter: { scanned_services, results }, partial_failures }));
  assert.equal(classify(0, [], []), 'incomplete');
  assert.equal(classify(2, [], [{}]), 'incomplete');
  assert.equal(classify(2, [], []), 'empty');
  assert.equal(classify(2, [{ logs: [{ msg: 'x' }] }], [{}]), 'log_records');
  assert.equal(classifyLogFixtureResult('cloud_search', '{"error":{"total":0}}'), 'incomplete');
});
