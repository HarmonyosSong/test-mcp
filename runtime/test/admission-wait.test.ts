import assert from 'node:assert/strict';
import test from 'node:test';

import { waitForAdmissionGrant } from '../src/orchestration/admission-wait.js';
import { InMemoryRunAdmission } from '../src/orchestration/admission.js';

test('初次 acquire 成功立即返回 grant', async () => {
  const admission = new InMemoryRunAdmission(2);
  const outcome = await waitForAdmissionGrant(admission, {
    conversationId: 'c1',
    runId: 'r1',
    timeoutMs: 1_000,
  });
  assert.equal(outcome.status, 'acquired');
  if (outcome.status === 'acquired') assert.equal(outcome.grant.runId, 'r1');
});

test('初次失败进入等待循环，release 唤醒后重新 acquire 成功', async () => {
  const admission = new InMemoryRunAdmission(2);
  await admission.acquire({ conversationId: 'c1', runId: 'holder' });
  const waiting = waitForAdmissionGrant(admission, {
    conversationId: 'c1',
    runId: 'r2',
    timeoutMs: 2_000,
  });
  // 让等待循环先跑起来再释放。
  setTimeout(() => void admission.release('holder'), 50);
  const outcome = await waiting;
  assert.equal(outcome.status, 'acquired');
  if (outcome.status === 'acquired') assert.equal(outcome.grant.runId, 'r2');
});

test('等待超时被多次唤醒累计：别的会话抢走 release 后仍 busy，最终 timeout', async () => {
  const admission = new InMemoryRunAdmission(1);
  await admission.acquire({ conversationId: 'holder', runId: 'h1' });
  const started = Date.now();
  const waiting = waitForAdmissionGrant(admission, {
    conversationId: 'c1',
    runId: 'r2',
    timeoutMs: 300,
  });
  // 第一次唤醒时全局仍满（别的会话顶替），等待循环继续直到超时。
  setTimeout(() => {
    void admission.release('h1').then(() => admission.acquire({ conversationId: 'holder', runId: 'h2' }));
    setTimeout(() => void admission.release('h2'), 500);
  }, 100);
  const outcome = await waiting;
  assert.equal(outcome.status, 'timeout');
  assert.ok(Date.now() - started >= 290, '超时应累计跨多次唤醒');
});

test('等待期间 abort：返回 aborted 不再 acquire', async () => {
  const admission = new InMemoryRunAdmission(2);
  await admission.acquire({ conversationId: 'c1', runId: 'holder' });
  const controller = new AbortController();
  const waiting = waitForAdmissionGrant(admission, {
    conversationId: 'c1',
    runId: 'r2',
    signal: controller.signal,
    timeoutMs: 5_000,
  });
  setTimeout(() => controller.abort(), 50);
  const outcome = await waiting;
  assert.equal(outcome.status, 'aborted');
  // 中止后 holder 之外不应再有新 grant。
  assert.equal(admission.activeRunCount, 1);
});

/**
 * 终审 Important 1 回归：release 恰好落在「失败 acquire 与 waiter 注册之间」的窗口时
 * 不得丢唤醒——注册-复查协议下 waiter 已注册（被 release 唤醒）或复查直接命中容量。
 * 旧实现会睡满剩余超时（默认配置 600s）才重新 acquire。
 */
test('release 发生在 waiter 注册前也不丢失唤醒', async () => {
  const admission = new InMemoryRunAdmission(2);
  await admission.acquire({ conversationId: 'c1', runId: 'holder' });
  const started = Date.now();
  const waiting = waitForAdmissionGrant(admission, {
    conversationId: 'c1',
    runId: 'r2',
    timeoutMs: 2_000,
  });
  // 立即释放：恰好落在旧实现的丢失唤醒窗口内。
  await admission.release('holder');
  const outcome = await waiting;
  assert.equal(outcome.status, 'acquired');
  assert.ok(Date.now() - started < 500, '丢失唤醒会白等到兜底定时器到期');
});
