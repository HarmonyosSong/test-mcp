// Use the real stats route with an in-memory store, no network or user data.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from '../../eval/node_modules/playwright/index.mjs';
import { createUsageRoutes } from '../../runtime/src/usage/routes.ts';
import { ConversationRecordSchema } from '../../runtime/src/domain/schemas.ts';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const output = resolve(root, '../../.data/investigation-preview');
await mkdir(output, { recursive: true });
const day = '2025-10-01';
const at = day + 'T03:00:00Z';
const records = [
  ['已定位', 'correct', { resolution_state: 'resolved', actual_cause: '示例' },
    { input_tokens: 12000, output_tokens: 432, tool_usage: { first_evidence_ms: 3210 } }],
  ['已定位', 'correct'],
  ['已定位', 'failed', { failure_reason: 'reasoning', resolution_state: 'open' }],
  ['已定位', 'vague', {}, { steps: [{ status: 'failed', tool: 'query', summary: '失败' }] }],
  ['已定位'], ['已定位'],
  ['可能定位', 'correct', { resolution_state: 'resolved' }, { input_tokens: 0, output_tokens: 0 }],
  ['证据不足'], ['信息查询', 'correct'],
].map(([label, verdict, extra, fields], i) => ConversationRecordSchema.parse({
  id: 'case' + i, owner_subject: 'demo' + (i % 2), owner_display_name: i % 2 ? '陈阳' : '林晓',
  messages: [
    { role: 'user', created_at: at, content: '演示问题' },
    { role: 'assistant', created_at: at, content: '判定：' + label, ...fields,
      analysis_feedback: verdict && { verdict, at, ...extra } },
  ],
}));
const failed = records[2];
const answer = failed.messages[1];
// The question is old but its answer appears in a conversation with multiple later rounds.
const later = '2025-10-02T02:00:00Z';
for (let i = 0; i < 12; i++) {
  failed.messages.push(...ConversationRecordSchema.parse({ messages: [
    { role: 'user', content: '追加问题', created_at: later },
    { role: 'assistant', content: '判定：可能定位', created_at: later },
  ] }).messages);
}
const app = createUsageRoutes({ timeZone: 'Asia/Shanghai', store: {
  async listConversationRecords() { return records; },
} });
const api = {
  session: { authMode: 'local', identity: { subject: 'dev', displayName: '林晓' } }, health: {},
  meta: { context_windows: { 'deepseek-flash': 65536 } },
  'model/status': { model_name: 'deepseek-flash', configured: true },
  'model/providers': [], 'model/available-models': ['deepseek-flash'], conversations: [records[4], failed].map(row => ({ ...row, message_count: row.messages.length })),
  'conversations/case4': records[4], 'conversations/case2': failed,
};
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1380, height: 1000 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  const errors = [];
  const requests = [];
  let missing = true;
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  await page.route('**/*', async route => {
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const file = url.pathname.replace('/xesapp-agent/', '');
    if (!file.startsWith('api/')) return route.fulfill({ path: resolve(root, file === 'usage' ? 'index.html' : file) });
    if (file === 'api/usage/stats') {
      requests.push(url.search);
      const response = await app.request('/stats' + url.search);
      const json = await response.json();
      if (url.searchParams.get('range') === 'today') delete json.summary.quality;
      return route.fulfill({ json });
    }
    if (file === 'api/conversations/case2' && missing) {
      missing = false;
      return route.fulfill({ json: { ...failed, messages: failed.messages.slice(2) } });
    }
    if (file === 'api/conversations/case2/messages/' + answer.id + '/feedback') {
      answer.analysis_feedback = { ...answer.analysis_feedback, at, ...route.request().postDataJSON() };
      if (answer.analysis_feedback.verdict === 'correct') delete answer.analysis_feedback.failure_reason;
      return route.fulfill({ json: { ok: true, feedback: answer.analysis_feedback } });
    }
    return route.fulfill({ json: api[file.slice(4)] ?? {} });
  });
  await page.goto('http://127.0.0.1:8780/xesapp-agent/usage?date=' + day);
  const panel = page.getByRole('region', { name: '诊断质量复核' });
  const select = panel.getByLabel('筛选诊断结论');
  await select.waitFor();
  assert.equal(requests.at(-1), '?date=' + day);
  assert.equal(await select.inputValue(), 'located');
  const rates = () => panel.locator('dd').allTextContents();
  assert.deepEqual(await rates(), ['66.7%', '25.0%', '50.0%', '50.0%']);
  assert.match(await panel.innerText(), /原因判断错误 1/);
  assert.match(await panel.innerText(), /工具失败 1 轮/);
  await panel.getByText('查看耗时和 Token 用量').click();
  assert.match(await panel.innerText(), /12,432 Token/);
  assert.match(await panel.innerText(), /3.21 秒/);
  for (const width of [1380, 390, 320]) {
    await page.setViewportSize({ width, height: 1000 });
    const usage = page.locator('.usage-page');
    assert.ok(await usage.evaluate(el => el.scrollWidth <= el.clientWidth), 'overflow ' + width);
    assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth));
    await page.screenshot({ path: resolve(output, 'quality-' + width + '.png') });
  }
  await select.selectOption('probable');
  assert.deepEqual(await rates(), ['100.0%', '0.0%', '0.0%', '100.0%']);
  assert.match(await panel.innerText(), /0 Token/);
  await select.selectOption('insufficient_evidence');
  assert.deepEqual(await rates(), ['0.0%', '—', '—', '—']);
  await select.selectOption('tool_error');
  assert.match(await panel.innerText(), /暂无「工具异常」结论/);
  await select.selectOption('all');
  assert.deepEqual(await rates(), ['62.5%', '20.0%', '33.3%', '66.7%']);
  await page.getByRole('button', { name: '近 7 天' }).click();
  await panel.getByText('该范围内暂无诊断结论。').waitFor();
  assert.equal(requests.at(-1), '?range=7d');
  await page.goBack();
  await panel.getByText('原因判断错误 1').waitFor();
  assert.equal(requests.at(-1), '?date=' + day);
  await panel.getByText(/回到原回答复核/).click();
  const list = panel.locator('.quality-list');
  assert.equal(await list.locator('button').count(), 2);
  assert.match(await list.locator('button').first().innerText(), /失败/);
  await list.getByLabel('筛选评价').selectOption('failed');
  await list.locator('button').click();
  await page.getByText(/找不到原回答/).waitFor();
  assert.equal(await panel.isVisible(), true);
  await list.locator('button').click();
  const target = page.locator('#review-answer');
  await target.waitFor();
  await page.waitForFunction(() => document.activeElement?.id === 'review-answer');
  assert.ok(await target.evaluate(el => el.getBoundingClientRect().top >= 0 && el.getBoundingClientRect().top < 600));
  await target.locator('.archive-feedback-correct').click();
  await target.locator('.archive-feedback-correct.selected').waitFor();
  await page.goBack();
  await panel.waitFor();
  assert.deepEqual(await rates(), ['66.7%', '0.0%', '33.3%', '50.0%']);
  await list.getByText('没有符合条件的回答。').waitFor();
  assert.equal(await list.getByLabel('筛选评价').inputValue(), 'failed');
  await page.getByRole('button', { name: '今天' }).click();
  await page.getByText('该时间范围内暂无使用记录。').waitFor();
  assert.equal(await panel.count(), 0);
  assert.deepEqual(errors, []);
  console.log('Usage quality verified at 1380, 390, 320 px including digest dates, filters and legacy payloads');
} finally {
  await browser.close();
}
