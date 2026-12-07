import assert from 'node:assert/strict';
import test from 'node:test';

import { isRetriableNetworkError, withRetry } from '../src/retry.js';

/**
 * 网络类错误重试（2026-12-07 拍板）：内网网关间歇性断连，
 * agent 诊断轮与 judge 评分遇连接类错误自动重试再判死。
 */

test('isRetriableNetworkError：连接类错误命中，业务错误不命中', () => {
  // 2026-12-07 网关抖动真实报错原文
  assert.ok(isRetriableNetworkError('诊断轮失败：{"message":"Cannot connect to API: Connect Timeout Error (attempted address: test-gateway-openai-inner.speiyou.com:443)","name":"AI_APICallError"}'));
  assert.ok(isRetriableNetworkError('request failed, reason: connect ETIMEDOUT'));
  assert.ok(isRetriableNetworkError('fetch failed'));
  assert.ok(isRetriableNetworkError('judge 端点不可达'));
  assert.ok(isRetriableNetworkError('socket hang up'));
  // 非网络错误不重试：鉴权/请求错/业务判定
  assert.ok(!isRetriableNetworkError('judge 端点 HTTP 401'));
  assert.ok(!isRetriableNetworkError('verdict 不一致：实际=信息查询'));
  assert.ok(!isRetriableNetworkError(null));
  assert.ok(!isRetriableNetworkError(''));
});

test('withRetry：可重试错误用尽次数后返回最后一个结果（共调用 3 次）', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      return { error: 'Cannot connect to API: Connect Timeout Error' };
    },
    { retries: 2, backoffMs: [0, 0], shouldRetry: (r) => isRetriableNetworkError(r.error) },
  );
  assert.equal(calls, 3);
  assert.ok(result.error.includes('Cannot connect'));
});

test('withRetry：第二次成功即停（共调用 2 次）', async () => {
  let calls = 0;
  const result = await withRetry(
    async () => {
      calls += 1;
      return calls < 2 ? { error: 'fetch failed', ok: false } : { error: null, ok: true };
    },
    { retries: 2, backoffMs: [0, 0], shouldRetry: (r) => isRetriableNetworkError(r.error) },
  );
  assert.equal(calls, 2);
  assert.equal(result.ok, true);
});

test('withRetry：非可重试错误一次就停', async () => {
  let calls = 0;
  await withRetry(
    async () => {
      calls += 1;
      return { error: '诊断轮失败：模型返回内容为空' };
    },
    { retries: 2, backoffMs: [0, 0], shouldRetry: (r) => isRetriableNetworkError(r.error) },
  );
  assert.equal(calls, 1);
});
