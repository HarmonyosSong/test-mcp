// Offline browser test. Serve the production bundle from disk and mock all HTTP, including SSE.
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { chromium } from '../../eval/node_modules/playwright/index.mjs';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const output = resolve(root, '../../.data/investigation-preview');
await mkdir(output, { recursive: true });
const time = '2026-12-14T04:10:00Z';
const id = 'ev-0123456789abcdef';
const source = 'ev-abcdef0123456789';
const uncited = 'ev-cccccccccccccccc';
function turn(n) {
  const question = 'q' + n;
  return [
    { id: question, role: 'user', created_at: time, steps: [], status: 'completed',
      content: n === 1 ? '安卓 9.4.5，今天 12:10 点课程回放后一直转圈，重新登录也无效。' : '补充一下，手机用的是 9.4.6。请重新核实。' },
    { id: 'a' + n, role: 'assistant', status: 'completed', created_at: time,
      content: '判定：可能定位\n\n**播放器未能取得回放地址。** 请求在 8 秒后超时（' + id + '），客户端随后进入等待分支（' + source + '）。',
      steps: ['search_both_logs','prepare_source','read_project_file'].map((tool,i) => ({
        tool,id:String(i),status:'completed',summary:'调用完成',duration_ms:250,
      })),
      input_tokens:18240,output_tokens:609,
      investigation: {
        question_id:question, scope:{platform:'android', version:n === 1 ? '9.4.5' : '9.4.6',build:'412'},
        ...(n === 2 ? {platforms: [
          {platform:'android',version:'9.4.6',build:'412',evidence_ids:[source]},
          {platform:'harmony',version:'9.4.6',build:null,evidence_ids:[uncited]},
          {platform:'ios',version:'9.4.6',build:null,evidence_ids:[]},
        ]} : {}),
        verdict:'probable',validation:'accepted',scope_changed:n > 1,
        evidence:[
          { id,kind:'log',source:'mcp:query',location:'logcenter/player [3 条]',cited:true },
          ...(n === 2 ? [{ id:uncited,kind:'source',source:'mcp:search_project_text',location:'Player.ets:2',cited:false }] : []),
          { id:source,kind:'source',source:'mcp:read_project_file',location:'Player.kt:53',repository_id:'app/player',commit:'abc1234ffe7998',cited:true },
        ],
        facts:['回放地址请求耗时超过 8 秒'],fact_evidence:[[id]],
        hypotheses:[{text:'媒体接口响应超时',status:'supported',evidence_ids:[id]}],
        gaps:['还不能区分服务端响应慢和网络延迟。'],next_checks:['核对 12:10 前后媒体服务的请求耗时。'],
      },
    },
  ];
}
const base = {
  updated_at:time,created_at:time,platform:'android',version:'9.4.5',resolved_commit:'abc1234ffe7998',
  repository_name:'xes-android',requested_ref:'release-9.4.5',consultations:[],
};
const a = { ...base, id:'conv-A',title:'安卓端课程回放加载异常',messages:turn(1) };
const b = { ...base, id:'conv-B',title:'课堂签到按钮无法点击',messages:[] };
const api = {
  session:{authMode:'local',identity:{subject:'dev',displayName:'林晓'}},health:{},
  meta:{context_windows:{'deepseek-flash':65536}},'model/status':{model_name:'deepseek-flash',configured:true},
  'model/providers':[],'model/available-models':['deepseek-flash'],
  conversations:[a,b].map(c=>({...c,message_count:c.messages.length})),
  'conversations/conv-A':a,'conversations/conv-B':b,
};
const browser = await chromium.launch({headless:true});
try {
  const page = await browser.newPage({viewport:{width:1280,height:940},reducedMotion:'reduce',permissions:['clipboard-read','clipboard-write']});
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror',e=>errors.push(e.message));
  let rejectB = true;
  const posts = [];
  await page.route('**/*',async route=>{
    const url = new URL(route.request().url());
    if (url.hostname !== '127.0.0.1') return route.abort();
    const file = url.pathname.replace('/xesapp-agent/','');
    if (!file.startsWith('api/')) return route.fulfill({path:resolve(root,file || 'index.html')});
    const path = file.slice(4);
    if (path.endsWith('/feedback')) {
      const feedback = { ...route.request().postDataJSON(), at:time, by_name:'复核人' };
      return route.fulfill({json:{ok:true,feedback}});
    }
    if (route.request().method() === 'POST') {
      posts.push(path);
      if (posts.length === 1) return route.fulfill({status:429,json:{detail:'当前诊断任务较多'}});
      const [q,answer] = turn(2);
      const pending = {...answer, status:'streaming',content:'',steps:[],investigation:undefined};
      const started = {...a,messages:[...a.messages,q,pending]};
      a.messages.push(q,answer);
      const events = [
        { type:'RUN_STARTED', conversation:started },
        { type:'TOOL_CALL_END', message_id:answer.id, tool_event:answer.steps[0], investigation:answer.investigation },
        { type:'RUN_FINISHED', conversation:a },
      ];
      return route.fulfill({contentType:'text/event-stream',body:events.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('')});
    }
    if (rejectB && api[path] === b) return route.fulfill({status:500,json:{}});
    return route.fulfill({json:api[path] ?? {}});
  });
  await page.goto('http://127.0.0.1:8780/xesapp-agent/');
  const draft = page.getByLabel('消息输入框');
  const clickRef = async n => {
    const answer = page.locator('.chat-message-assistant').nth(n);
    const ref = answer.locator('.chat-markdown .evidence-ref').first();
    assert.equal(await ref.innerText(),'[1]');
    await ref.click();
    assert.equal(await answer.locator('.source-line:focus').getAttribute('data-evidence'),id);
    assert.equal(await page.locator('details.round-sources[open]').count(),1);
  };
  const snap = async name => page.screenshot({path:resolve(output, 'odyssey-' + name + '.png')});
  await clickRef(0);
  await page.evaluate(()=>document.fonts.ready);
  await page.mouse.move(0,0);
  await snap('desktop');
  await page.locator('.round-title button').click();
  assert.match(await page.evaluate(()=>navigator.clipboard.readText()),/Player.kt:53/);
  await page.locator('.round-sources summary').click();
  await page.setViewportSize({width:375,height:812});
  await page.locator('.chat-messages').evaluate(el=>el.scrollTop=0);
  await snap('mobile');
  await page.locator('.mobile-sidebar-toggle').click();
  assert.ok(await page.locator('.app-sidebar').isVisible());
  await page.locator('.mobile-sidebar-toggle').click();
  await page.setViewportSize({width:1280,height:940});
  await draft.fill('A 的日志');
  await page.getByTitle(b.title).click();
  await page.getByText(/会话详情加载失败/).waitFor();
  await draft.press('Enter');
  await page.getByText('当前诊断任务较多').waitFor();
  assert.deepEqual(posts,['conversations/conv-A/messages']);
  assert.equal(await draft.inputValue(),'A 的日志');
  rejectB = false;
  await page.getByTitle(b.title).click();
  await page.getByText('插入排查模板').click();
  assert.match(await draft.inputValue(),/问题现象/);
  await page.locator('.chat-card-main').first().click();
  await page.locator('.round-title').waitFor();
  assert.equal(await draft.inputValue(),'A 的日志');
  await draft.fill(turn(2)[0].content);
  await draft.press('Enter');
  await page.getByText(/范围有变化/).waitFor();
  assert.equal(await draft.inputValue(),'');
  await clickRef(1);
  const second = page.locator('.chat-message-assistant').last();
  await second.locator('.platform-review .evidence-ref').click();
  assert.equal(await second.locator('.source-line:focus').getAttribute('data-evidence'),source);
  await second.getByText(/本轮无源码引用或新增观测/).waitFor();
  await second.getByText(/已查阅，正文未引用/).waitFor();
  await second.getByText('分析失败',{exact:true}).click();
  await second.getByText('补充处理结果').click();
  await second.getByLabel('分析偏差').selectOption('missing_evidence');
  await second.getByLabel('解决状态').selectOption('resolved');
  await second.getByLabel('实际根因').fill('人工确认媒体服务异常');
  await second.getByLabel('处理结果').fill('服务恢复后已验证');
  await second.getByText('保存记录').click();
  await second.getByText('查看处理记录').waitFor();
  await second.locator('.round-title button').click();
  const handoff = await page.evaluate(()=>navigator.clipboard.readText());
  assert.match(handoff,/人工确认媒体服务异常/);
  assert.match(handoff,/遗漏关键证据/);
  assert.match(handoff,/已解决/);
  assert.match(handoff,/Android.*正文引用.*ev-abcdef/);
  assert.match(handoff,/HarmonyOS.*已查阅，正文未引用/);
  assert.ok(!handoff.includes(uncited));
  await second.getByText('存为评测题').click();
  assert.equal(await page.getByLabel('gold 根因').inputValue(),'人工确认媒体服务异常');
  const receiptId = 'ev-1111111111111111';
  const original = a.messages.find(message => message.id === 'q1');
  original.content = '不应复制群聊背景\n【当前提问】' + original.content;
  a.messages.push({
    id:'late-receipt',role:'assistant',status:'completed',steps:[],created_at:time,
    content:'【服务端协查结果】\n请求参数缺失。协查依据 ' + receiptId + '\n\n客户端核实 Player.kt:54。依据 ' + source,
    followup_evidence:{
      question_id:'q1',scope:{platform:'android',version:'9.4.5',build:'412'},gaps:[],
      entries:[
        {id:receiptId,kind:'external',source:'compass:compass_followup',location:null},
        {id:source,kind:'source',source:'mcp:read_project_file',location:'Player.kt:51',
          source_context:{repository_id:'app/player',resolved_commit:'abc1234ffe7998'},
          observation_context:{delivered_end_line:57}},
      ],
    },
  });
  await page.reload();
  const late = page.locator('.chat-message-assistant').nth(2);
  await late.getByText('原问题').waitFor();
  assert.match(await late.innerText(),/安卓 9.4.5/);
  await late.locator('.chat-markdown .evidence-ref').last().click();
  assert.match(await late.locator('.source-line:focus').innerText(),/Player.kt:51-57/);
  await late.locator('.round-title button').click();
  const copied = await page.evaluate(()=>navigator.clipboard.readText());
  assert.match(copied,/安卓 9.4.5/);
  assert.match(copied,/服务端协查回执/);
  assert.doesNotMatch(copied,/不应复制群聊背景/);
  assert.doesNotMatch(copied,/9.4.6/);
  assert.ok(copied.includes(receiptId) && copied.includes(source));
  assert.deepEqual(errors,[]);
  console.log('PASS evidence navigation, clipboard, responsive layout, failed selection, retained draft, SSE and reused citations');
} finally { await browser.close(); }
