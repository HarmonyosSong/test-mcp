// Run after building Web with eval/node_modules/.bin/tsx web/scripts/verify-draft-review.mjs.
// Route the production browser bundle and MCP client through an isolated in-memory Hono app.
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../eval/node_modules/playwright/index.mjs';
import { Hono } from '../../runtime/node_modules/hono/dist/index.js';
import { createConversationRoutes } from '../../runtime/src/http/conversations.ts';
import { ConversationRecordSchema } from '../../runtime/src/domain/schemas.ts';
import { archiveDiagnosisCase } from '../../runtime/src/observability/cases.ts';
import { reviewCase } from '../../runtime/src/evaluation/cases.ts';
import { createEvalLabModule } from '../../runtime/src/eval-lab/index.ts';
import { turnCaseId } from '../../runtime/src/eval-lab/badcases.ts';
import { createEvalClient } from '../../eval-mcp/src/client.ts';
import { autoDraft } from '../../eval-mcp/src/draft.ts';
import { resolveEvalCases } from '../../eval/src/dataset.ts';
import { buildPromptfooTests } from '../../eval/src/promptfoo-tests.ts';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const folder = await mkdtemp(join(tmpdir(), 'eval-review-'));
const cause = '入口在缓存尚未就绪时读取了空值';
const feedback = { verdict: 'failed', at: '2026-12-14T00:00:00Z' };
const conversations = [{ id: 'conv-review', messages: [
  { role: 'user', id: 'q1', content: '旧问题' },
  { role: 'assistant', id: 'a1', status: 'completed', steps: [{ tool: 'old', status: 'completed' }] },
  { role: 'user', id: 'q2', content: '课程页首次进入崩溃，原因是什么？' },
  { role: 'assistant', id: 'a2', status: 'completed', analysis_feedback: feedback,
    steps: [{ tool: 'read_file', status: 'completed' }] },
  { role: 'user', id: 'q3', content: '后续问题' },
  { role: 'assistant', id: 'a3', status: 'completed', analysis_feedback: { ...feedback, at:'2026-12-16T00:00:00Z', actual_cause:'另一轮根因' }, steps: [{ tool: 'future', status: 'completed' }] },
] }];
const caseArchiveDir = join(folder, 'archive');
const { routes } = createEvalLabModule({ config: {projectRoot: folder, caseArchiveDir}, datasetsDir: folder,
  listConversationData: async () => conversations });
const client = createEvalClient({ baseUrl:'http://localhost', token:'test',
  fetcher: (url, init) => routes.request(new URL(url).pathname.slice('/api/eval-lab'.length) + new URL(url).search, init) });
const browser = await chromium.launch({ headless:true });
try {
  const options = { watermarkFile:join(folder,'watermark.txt') };
  const { file, drafts } = await autoDraft(client, options);
  assert.equal(drafts.length, 2);
  assert.equal((await client.listBadcases()).length, 1);
  assert.equal((await client.listBadcases('turn')).length, 2);
  feedback.at = '2026-12-15T00:00:00Z';
  feedback.actual_cause = cause;
  assert.equal((await autoDraft(client, options)).drafts.length, 0);
  await assert.rejects(resolveEvalCases(folder), /0 题可跑/);
  const id = drafts[1].id;
  assert.notEqual(id, drafts[0].id);
  const original = await client.getCase(file, id);
  assert.deepEqual(original.case.draft_source.trace, ['read_file']);
  assert.equal(original.case.gold.trace, undefined);
  assert.equal(original.case.question, conversations[0].messages[2].content);
  const page = await browser.newPage({ viewport:{ width:1280,height:960 } });
  const errors = [];
  const captures = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  const api = { session:{authMode:'local', identity:{subject:'dev',displayName:'复核人'}}, health:{},
    meta:{context_windows:{}}, 'model/status':{model_name:'test',configured:true},
    'model/providers':[], 'model/available-models':['test'], conversations:[] };
  const log = { id:'ev-aaaaaaaaaaaaaaaa', kind:'log', source:'mcp:query', location:'player.log:10' };
  const conversation = ConversationRecordSchema.parse({
    id:'conv-archive', title:'课程视频无法播放', owner_subject:'dev', evidence_state:{entries:[log]}, messages:[
      { role:'user', id:'u', content:'群聊隐私【当前提问】课程视频无法播放' },
      { role:'assistant', id:'m', status:'completed', content:'判定：已定位\n原报告，网络异常。', investigation:{
        question_id:'u', scope:{platform:'ios',version:'7.2.1',build:null}, verdict:'located', validation:'accepted',
        evidence:[{ ...log, cited:true }], gaps:[], facts:[], fact_evidence:[], hypotheses:[], next_checks:[], scope_changed:false,
      } },
    ],
  });
  const chat = new Hono();
  chat.use('*', async (context, next) => { context.set('identity', api.session.identity); await next(); });
  chat.route('/', createConversationRoutes({ getConversation:async id => id === 'conv-queue' ? queueConversation : conversation },
    undefined, undefined, undefined, {caseArchiveDir}));
  await page.route('**/*', async route => {
    const req = route.request();
    const url = new URL(req.url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const file = url.pathname.replace('/xesapp-agent/', '');
    if (!file.startsWith('api/')) return route.fulfill({ path:join(root, !file || file === 'eval-lab' ? 'index.html' : file) });
    if (file.endsWith('/case-review')) {
      const res = await chat.request(file.slice(3), { method:req.method(), headers:req.headers(), body:req.postData() ?? undefined });
      return route.fulfill({ status:res.status, headers:Object.fromEntries(res.headers), body:await res.text() });
    }
    if (!file.startsWith('api/eval-lab/')) return route.fulfill({ json:api[file.slice(4)] ?? {} });
    const path = file.slice('api/eval-lab'.length);
    if (path.endsWith('/capture-log-fixtures')) {
      captures.push(req.postDataJSON());
      return route.fulfill({ json:{ fixtures:{ full_count:1,truncated_count:0,dropped_count:0 } } });
    }
    const res = await routes.request(path + url.search, { method:req.method(), headers:req.headers(), body:req.postData() ?? undefined });
    return route.fulfill({ status:res.status, headers:Object.fromEntries(res.headers), body:await res.text() });
  });
  await page.goto('http://127.0.0.1:8780/xesapp-agent/eval-lab');
  const open = page.getByRole('row').filter({hasText:id}).getByRole('button', { name:'打开复核' });
  const accept = page.getByRole('button', { name:'采用反馈根因' });
  const save = page.getByRole('button', { name:'确认并保存题目' });
  await open.click();
  await page.getByText(/这轮反馈在建题后有更新/).waitFor();
  await accept.click();
  assert.equal(await page.getByLabel('gold 根因').inputValue(), cause);
  assert.equal(await page.getByLabel('gold 正确链路参考').inputValue(), '');
  await client.upsertCase(file, { ...original.case, question:'他人已补充复现背景' }, original.etag);
  for (let i = 0; i < 2; i++) {
    const response = page.waitForResponse(res => res.request().method() === 'PUT');
    await save.click();
    assert.equal((await response).status(), 409);
    await page.getByText(/题库已更新或题号冲突/).waitFor();
  }
  assert.equal((await client.getCase(file, id)).case.question, '他人已补充复现背景');
  await page.getByRole('button', { name:'取消' }).click();
  await open.click();
  assert.equal(await page.getByLabel('题干（版本号写进题干）').inputValue(), '他人已补充复现背景');
  await accept.click();
  await save.click();
  await page.getByText(/本轮日志已捕获/).waitFor();
  assert.deepEqual(captures, [{ conversation_id:'conv-review',message_id:'a2' }]);
  const { cases, skipped } = await resolveEvalCases(folder);
  assert.deepEqual(skipped.map(item => item.id), [drafts[0].id]);
  assert.equal(cases[0].draft_source, undefined);
  assert.equal(cases[0].gold.trace, undefined);
  const tests = buildPromptfooTests(cases);
  assert.equal(tests.length, 1);
  assert.equal(tests[0].vars.gold_root_cause, cause);
  assert.equal(tests[0].vars.gold_trace, null);
  const archived = await archiveDiagnosisCase(caseArchiveDir, conversation, 'm');
  const reviewed = { outcome:'confirmed', rootCause:'播放地址失效', reviewer:'复核人', evidenceIds:[log.id] };
  const queueConversation = ConversationRecordSchema.parse({ ...conversation, id:'conv-queue', title:'待复核案例', messages:[
    { ...conversation.messages[0], id:'uq' },
    { ...conversation.messages[1], id:'mq', investigation:{ ...conversation.messages[1].investigation, question_id:'uq' } },
  ] });
  const queuedArchive = await archiveDiagnosisCase(caseArchiveDir, queueConversation, 'mq');
  await reviewCase(queuedArchive, { ...reviewed, rootCause:'待复核答案', diagnosis:undefined });
  api.conversations = [{...conversation,message_count:2},{...queueConversation,message_count:2}];
  api['conversations/conv-archive'] = conversation;
  api['conversations/conv-queue'] = queueConversation;
  await page.goto('http://127.0.0.1:8780/xesapp-agent/');
  const reviewButton = page.getByRole('button', {name:'复核根因'});
  await reviewButton.click();
  await page.getByLabel('复核结论').selectOption('confirmed');
  await page.getByLabel('原回答的根因判断').selectOption('incorrect');
  await page.getByLabel('已核实的根因和理由').fill(reviewed.rootCause);
  const saveReview = page.getByRole('button', {name:'保存复核'});
  assert.equal(await saveReview.isDisabled(), true);
  await page.getByRole('checkbox', { name:/player.log/ }).check();
  await page.setViewportSize({width:375,height:812});
  const form = page.locator('.case-review-form');
  assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth && el.getBoundingClientRect().right <= window.innerWidth));
  await saveReview.click();
  await page.getByText(/根因已确认，可在评测实验室生成草稿/).waitFor();
  await page.setViewportSize({width:1280,height:960});
  await reviewButton.click();
  assert.equal(await page.getByLabel('原回答的根因判断').inputValue(),'incorrect');
  assert.equal(await page.getByLabel('已核实的根因和理由').inputValue(),reviewed.rootCause);
  await page.goto('http://127.0.0.1:8780/xesapp-agent/eval-lab');
  await page.getByRole('button', {name:'查看复核统计'}).click();
  const quality = page.getByLabel('人工复核统计');
  await quality.waitFor();
  assert.match(await quality.getByRole('row').filter({hasText:'已定位'}).innerText(), /1 \/ 2（50%）.*1 \/ 1（100%）/);
  assert.match(await quality.getByRole('row').filter({hasText:'可能定位'}).innerText(), /尚无判定/);
  assert.doesNotMatch(await quality.innerText(), /待复核答案|课程视频无法播放|群聊隐私/);
  const generate = page.getByRole('button', {name:'生成复核草稿'});
  await generate.click();
  const archivedRow = page.getByRole('row').filter({hasText:turnCaseId('conv-archive', 'm')});
  await archivedRow.getByRole('button', {name:'打开复核'}).click();
  assert.equal(await page.getByLabel('题干（版本号写进题干）').inputValue(), '课程视频无法播放');
  assert.match(await page.getByLabel('gold 根因').inputValue(), /^（待人工补/);
  const adopt = page.getByRole('button', {name:'采用复核根因'});
  await adopt.click();
  await reviewCase(archived, {...reviewed, outcome:'rejected'});
  await save.click();
  await page.getByText(/原案例复核已变更/).waitFor();
  await page.getByRole('button', {name:'取消'}).click();
  await archivedRow.getByRole('button', {name:'打开复核'}).click();
  await page.getByText(/请独立核实/).waitFor();
  assert.equal(await adopt.count(), 0);
  await page.getByRole('button', {name:'取消'}).click();
  await reviewCase(archived, { ...reviewed, diagnosis:'incorrect' });
  await archivedRow.getByRole('button', {name:'打开复核'}).click();
  await adopt.click();
  await save.click();
  await page.getByText(/本轮日志已捕获/).waitFor();
  assert.deepEqual(captures.at(-1), {conversation_id:'conv-archive',message_id:'m'});
  await generate.click();
  await page.getByText(/新增 0 道复核草稿，已有 2 道/).waitFor();
  const promoted = buildPromptfooTests((await resolveEvalCases(join(folder,'reviewed.yaml'))).cases);
  assert.equal(promoted.length, 1);
  assert.equal(promoted[0].vars.gold_root_cause, reviewed.rootCause);
  assert.doesNotMatch(JSON.stringify(promoted), /日志隐私|群聊隐私|复核人|conv-archive|原报告|review_digest/);
  await page.goto('http://127.0.0.1:8780/xesapp-agent/');
  await page.getByRole('button', {name:'评测实验室'}).click();
  await page.getByRole('button', {name:'查看复核统计'}).click();
  const queue = page.getByLabel('人工复核统计').getByRole('button', {name:'打开原回答复核'});
  await quality.waitFor();
  assert.equal(await queue.count(), 1);
  await queue.click();
  const target = page.locator('#review-answer');
  await target.getByRole('button', {name:'复核根因'}).click();
  assert.equal(await page.getByLabel('已核实的根因和理由').inputValue(), '待复核答案');
  await page.getByLabel('原回答的根因判断').selectOption('incorrect');
  await saveReview.click();
  await page.getByText(/根因已确认，可在评测实验室生成草稿/).waitFor();
  assert.equal(new URL(page.url()).pathname, '/xesapp-agent/');
  assert.deepEqual(errors, []);
  console.log('Draft review verified through MCP, Runtime, Web and eval');
} finally {
  await browser.close();
  await rm(folder, { recursive:true,force:true });
}
