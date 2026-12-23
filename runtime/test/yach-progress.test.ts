import assert from 'node:assert/strict';
import test from 'node:test';

import {
  logSourceForTool,
  progressLabelForStreamEvent,
  progressLabelForTool,
  progressStepForTool,
  FOLLOWUP_SUBMITTED_LABEL,
  INITIAL_PROGRESS_LABEL,
  PROGRESS_IDLE_LABEL,
} from '../src/channels/yach/progress-map.js';
import { YachProgressCard, type YachCardApi } from '../src/channels/yach/progress.js';

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('progressStepForTool 区分学员/源码/知识/协查/远程日志', () => {
  assert.equal(progressStepForTool('lookup_learner'), 'learner');
  assert.equal(progressStepForTool('search_project_text'), 'source');
  assert.equal(progressStepForTool('search_knowledge'), 'knowledge');
  assert.equal(progressStepForTool('prepare_source'), 'source');
  assert.equal(progressStepForTool('consult_compass'), 'consult');
  assert.equal(progressStepForTool('request_compass_followup'), 'consult');
  assert.equal(progressStepForTool('search_both_logs'), 'logs');
  assert.equal(progressStepForTool('query'), 'logs');
  assert.equal(progressStepForTool('cloud_search'), 'logs');
});

test('进度文案按新设计：核对学员/版本/日志，仅工具开始显示提交核实', () => {
  assert.equal(progressLabelForTool('lookup_learner'), '正在核对学员信息');
  assert.equal(progressLabelForTool('prepare_source'), '正在核对相关版本的实现');
  assert.equal(progressLabelForTool('read_project_file'), '正在核对相关版本的实现');
  assert.equal(progressLabelForTool('search_project_text'), '正在核对相关版本的实现');
  assert.equal(progressLabelForTool('query'), '正在核对这次操作的记录');
  assert.equal(progressLabelForTool('cloud_search'), '正在核对这次操作的记录');
  assert.equal(progressLabelForTool('search_both_logs'), '正在核对这次操作的记录');
  assert.equal(progressLabelForTool('search_knowledge'), '正在查阅知识库');
  assert.equal(progressLabelForTool('consult_compass'), '正在向服务端提交核实请求');
  assert.equal(progressLabelForTool('request_compass_followup'), '正在向服务端提交核实请求');
});

test('logSourceForTool 保留日志来源识别兼容', () => {
  for (const tool of ['search_services', 'list_services', 'query', 'dsl_search']) assert.equal(logSourceForTool(tool), 'logcenter', tool);
  for (const tool of ['cloud_accounts', 'cloud_search', 'cloud_probe']) assert.equal(logSourceForTool(tool), 'cloud', tool);
  assert.equal(logSourceForTool('search_both_logs'), 'both');
  assert.equal(logSourceForTool('read_project_file'), null);
});

test('progressLabelForStreamEvent：正文增量不改变阶段，协查仅成功后显示已提交', () => {
  assert.equal(
    progressLabelForStreamEvent({ type: 'tool-start', event: { tool: 'lookup_learner' } as never }),
    '正在核对学员信息',
  );
  assert.equal(progressLabelForStreamEvent({ type: 'text', delta: '结论' }), null);
  assert.equal(
    progressLabelForStreamEvent({ type: 'failed', error: 'boom', failure_category: 'runtime_error' } as never),
    '诊断失败',
  );
  assert.equal(
    progressLabelForStreamEvent({ type: 'tool-end', event: { tool: 'lookup_learner' } as never, evidence_state: {} }),
    null,
  );
  assert.equal(
    progressLabelForStreamEvent({
      type: 'tool-end',
      event: { tool: 'request_compass_followup', status: 'completed', summary: '', result_summary: '{"status":"started"}' } as never,
      evidence_state: {},
    }),
    FOLLOWUP_SUBMITTED_LABEL,
  );
  assert.equal(
    progressLabelForStreamEvent({
      type: 'tool-end',
      event: { tool: 'request_compass_followup', status: 'completed', summary: '', result_summary: '{"status":"busy"}' } as never,
      evidence_state: {},
    }),
    null,
  );
  assert.equal(
    progressLabelForStreamEvent({
      type: 'tool-end',
      event: { tool: 'request_compass_followup', status: 'failed', summary: '', result_summary: '{"status":"started"}' } as never,
      evidence_state: {},
    }),
    null,
  );
});

test('进度卡首屏是收到提示，无固定任务清单，状态去重更新', async () => {
  const pushed: string[] = [];
  const api: YachCardApi = {
    async createCard() { return 'card-1'; },
    async pushCard(_cardId, content) { pushed.push(content); },
    async closeCard() {},
  };
  const card = new YachProgressCard(api, { toId: 'user-1', conversationType: '1' }, { flushMs: 5, idlePromptMs: 0 });
  card.onStreamEvent({ type: 'tool-start', event: { tool: 'lookup_learner' } as never });
  card.onStreamEvent({ type: 'tool-start', event: { tool: 'lookup_learner' } as never });
  card.onStreamEvent({ type: 'text', delta: '说明' });
  await card.finish('已回复');

  const all = pushed.join('\n');
  assert.match(all, new RegExp(`- ${INITIAL_PROGRESS_LABEL}（0 秒）`));
  assert.match(all, /正在核对学员信息/);
  assert.equal((all.match(/正在核对学员信息/g) ?? []).length, 1);
  assert.doesNotMatch(all, /正在整理结论/);
  assert.match(all, /\*\*已回复\*\*/);
});

test('无事件长等待最多补两条提示，间隔可调', async () => {
  const pushed: string[] = [];
  const api: YachCardApi = {
    async createCard() { return 'card-1'; },
    async pushCard(_cardId, content) { pushed.push(content); },
    async closeCard() {},
  };
  const card = new YachProgressCard(api, { toId: 'user-1', conversationType: '1' }, {
    idlePromptMs: 15, maxIdlePrompts: 2, flushMs: 5,
  });
  await sleep(110);
  await card.finish('已回复');
  const all = pushed.join('\n');
  assert.equal((all.match(new RegExp(PROGRESS_IDLE_LABEL, 'g')) ?? []).length, 2);
});

test('公开进度行总数受限，重复 finish 幂等且结束后忽略迟到事件', async () => {
  const pushed: string[] = [];
  let closes = 0;
  const api: YachCardApi = {
    async createCard() { return 'card-1'; },
    async pushCard(_cardId, content) { pushed.push(content); },
    async closeCard() { closes += 1; },
  };
  const card = new YachProgressCard(api, { toId: 'user-1', conversationType: '1' }, {
    flushMs: 1, idlePromptMs: 0, maxProgressLines: 4,
  });
  for (let i = 0; i < 12; i++) card.update(`状态-${i}`);
  await card.finish('已回复');
  card.update('迟到状态');
  await card.finish('再次结束');

  const all = pushed.join('\n');
  const bulletLines = all.split('\n').filter((line) => line.startsWith('- '));
  assert.ok(bulletLines.length <= 4, `bulletLines=${bulletLines.length}`);
  assert.doesNotMatch(all, /迟到状态/);
  assert.equal(closes, 1);
  assert.equal((all.match(/\*\*已回复\*\*/g) ?? []).length, 1);
});

test('首屏送达失败最多尝试一次普通收到提示，成功时不重复', async () => {
  let fallback = 0;
  const failing: YachCardApi = {
    async createCard() { throw new Error('network'); },
    async pushCard() {},
    async closeCard() {},
  };
  const card = new YachProgressCard(failing, { toId: 'u', conversationType: '1' }, {
    onInitialDeliveryFailed: () => { fallback += 1; },
  });
  await card.finish('已回复');
  assert.equal(fallback, 1);

  let okFallback = 0;
  const ok: YachCardApi = {
    async createCard() { return 'card-1'; },
    async pushCard() {},
    async closeCard() {},
  };
  const okCard = new YachProgressCard(ok, { toId: 'u', conversationType: '1' }, {
    flushMs: 1, idlePromptMs: 0, onInitialDeliveryFailed: () => { okFallback += 1; },
  });
  await okCard.finish('已回复');
  assert.equal(okFallback, 0);
});

test('迟到 create 成功后仍尽力关闭卡片，进度失败不阻塞 finish', async () => {
  const pushed: string[] = [];
  let closes = 0;
  const api: YachCardApi = {
    async createCard() { await sleep(20); return 'late-card'; },
    async pushCard(_id, content) { pushed.push(content); },
    async closeCard(id) { assert.equal(id, 'late-card'); closes += 1; },
  };
  const card = new YachProgressCard(api, { toId: 'u', conversationType: '1' }, { flushMs: 1, idlePromptMs: 0 });
  await card.finish('已回复');
  assert.equal(closes, 1);
  assert.match(pushed.join('\n'), /已回复/);

  const brokenPush: YachCardApi = {
    async createCard() { return 'card-1'; },
    async pushCard() { throw new Error('platform error'); },
    async closeCard() {},
  };
  const broken = new YachProgressCard(brokenPush, { toId: 'u', conversationType: '1' }, { flushMs: 1, idlePromptMs: 0 });
  await broken.finish('诊断失败');
});

test('建卡超时后迟到成功的卡片仍被关闭，迟到失败不产生未处理异常', async () => {
  const events: string[] = [];
  let resolveCreate!: (id: string) => void;
  const createPromise = new Promise<string>((resolve) => { resolveCreate = resolve; });
  const card = new YachProgressCard({
    createCard: async () => { events.push('create_requested'); return createPromise; },
    pushCard: async (id) => { events.push(`push:${id}`); },
    closeCard: async (id) => { events.push(`close:${id}`); },
  }, { toId: 'local-mock', conversationType: '1' }, {
    idlePromptMs: 0, flushMs: 0, operationTimeoutMs: 20,
    onInitialDeliveryFailed: () => { events.push('initial_fallback'); },
  });
  await card.finish('已回复');
  events.push('finish_resolved');
  resolveCreate('late-card');
  await sleep(40);
  assert.ok(events.includes('close:late-card'), `events=${events.join(',')}`);
  assert.deepEqual(events.slice(0, 2), ['create_requested', 'initial_fallback']);

  const failEvents: string[] = [];
  let rejectCreate!: (error: Error) => void;
  const failing = new Promise<string>((_, reject) => { rejectCreate = reject; });
  const lateFail = new YachProgressCard({
    createCard: async () => { failEvents.push('create_requested'); return failing; },
    pushCard: async () => {},
    closeCard: async () => { failEvents.push('close'); },
  }, { toId: 'local-mock', conversationType: '1' }, {
    idlePromptMs: 0, flushMs: 0, operationTimeoutMs: 20,
    onInitialDeliveryFailed: () => { failEvents.push('initial_fallback'); },
  });
  await lateFail.finish('已回复');
  rejectCreate(new Error('network late'));
  await sleep(30);
  assert.ok(failEvents.includes('initial_fallback'));
  assert.equal(failEvents.includes('close'), false);
});
