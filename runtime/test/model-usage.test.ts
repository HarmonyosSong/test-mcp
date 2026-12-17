import assert from 'node:assert/strict';
import test from 'node:test';
import { RoundModelUsage } from '../src/diagnosis/model-usage.js';

test('摘要失败不能抹去请求次数，未知用量不得被后续回答覆盖', async () => {
  const cost = new RoundModelUsage();
  assert.equal(cost.inputTokens, null);
  await assert.rejects(cost.summary(async () => { throw new Error('unavailable'); }), /unavailable/);
  cost.record({ inputTokens: 10, outputTokens: 4, cachedInputTokens: 0 });
  assert.equal(cost.summaryRequests, 1);
  assert.deepEqual([cost.inputTokens, cost.outputTokens, cost.cacheReadTokens], [null, null, null]);
});

test('不同格式的用量分项累计，缺少缓存命中量时保留未知', async () => {
  const cost = new RoundModelUsage();
  cost.record({ inputTokens: 10, outputTokens: 4, inputTokenDetails: { cacheReadTokens: 0 } });
  assert.equal(cost.cacheReadTokens, 0);
  await cost.summary(async () => ({ usage: { inputTokens: { total: 15 }, outputTokens: { total: 3 } } }));
  cost.record({ inputTokens: 12, outputTokens: 2, inputDetails: { cacheRead: 2 } });
  assert.deepEqual([cost.inputTokens, cost.outputTokens, cost.cacheReadTokens], [37, 9, null]);
});
