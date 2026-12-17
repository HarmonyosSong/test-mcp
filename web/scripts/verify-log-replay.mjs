// Run after building Web with eval/node_modules/.bin/tsx web/scripts/verify-log-replay.mjs.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '../../eval/node_modules/playwright/index.mjs';
import { aggregateReport, extractAttempts } from '../../runtime/src/eval-lab/report.ts';

const root = fileURLToPath(new URL('../dist/', import.meta.url));
const run = { id:'test', status:'done', dataset:'synthetic', repeat:3, started_at:new Date().toISOString(), log_tail:[] };
const diagnostics = {
  hit_kinds:{ log_records:1, metadata:1, empty:0, aggregate:0, incomplete:1, unknown:0 },
  miss_kinds:{ unrecorded_query:1, unrecorded_tool:0, truncated_entry:1 },
};
const report = { results:{ results:[
  { hits:3, misses:2, entries:4, diagnostics },
  { hits:1, misses:0, entries:4 },
  null,
].map(log_fixtures => ({ vars:{case_id:'test'}, response:{metadata:{log_fixtures}} })) } };
const api = {
  session:{authMode:'local',identity:{subject:'dev',displayName:'评测'}}, health:{}, meta:{context_windows:{}},
  'model/status':{model_name:'test',configured:true}, 'model/providers':[], 'model/available-models':['test'],
  conversations:[], 'eval-lab/datasets':{datasets:[]}, 'eval-lab/runs':{runs:[run]},
  'eval-lab/runs/test':{run,aggregate:aggregateReport(report),attempts:extractAttempts(report)},
};
const browser = await chromium.launch({ headless:true });
try {
  for (const width of [1280, 390]) {
    const page = await browser.newPage({ viewport:{width,height:900} });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.hostname !== '127.0.0.1') return route.abort();
      const file = url.pathname.replace('/xesapp-agent/', '');
      if (file.startsWith('api/')) return route.fulfill({json:api[file.slice(4)] ?? {}});
      return route.fulfill({path:join(root, file === 'eval-lab' ? 'index.html' : file)});
    });
    await page.goto('http://127.0.0.1:8780/xesapp-agent/eval-lab');
    await page.getByRole('button',{name:'详情'}).click();
    const summary = page.getByRole('region',{name:'日志回放覆盖'});
    const text = await summary.innerText();
    assert.match(text,/命中 4 次 · 未命中 2 次/);
    assert.match(text,/有可引用日志 1\/1 遍/);
    assert.match(text,/1 遍只有总数/);
    assert.match(text,/1 遍有未命中调用/);
    await page.locator('.eval-lab-attempts summary').click();
    const rows = await page.locator('.eval-lab-attempts tbody tr').allInnerTexts();
    assert.match(rows[0],/查询不完整 1 次 · 参数不匹配 1 次 · 录制被截断 1 次/);
    assert.match(rows[1],/仅有总数，分类未知/);
    assert.doesNotMatch(rows[2],/日志回放/);
    assert.deepEqual(errors,[]);
    await page.close();
  }
  console.log('Replay summary and attempt details passed at 1280px and 390px');
} finally {
  await browser.close();
}
