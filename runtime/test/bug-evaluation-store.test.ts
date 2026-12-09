import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { createClient } from '@libsql/client';

import { EvalStore } from '../src/bug-evaluation/store.js';
import { ensureProductSchema } from '../src/migration/legacy.js';

async function withStore(run: (store: EvalStore) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'bug-eval-'));
  try {
    const client = createClient({ url: `file:${join(directory, 'runtime.db')}` });
    await ensureProductSchema(client);
    const store = new EvalStore(client);
    await store.initialize();
    await run(store);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('EvalStore imports by bug id, lists cases, and cascades delete runs', async () => {
  await withStore(async (store) => {
    const imported = await store.importBug(
      {
        id: 65610,
        title: '知识树不变绿',
        status: '激活',
        moduleName: '首页模块',
        assignedUser: '李全',
        resolution: '',
        reason: null,
        solutionDesc: null,
        steps: '<p>学员编号1</p>',
        type: 'codeerror',
        feedbackCount: 1,
        openedDate: 1795960761000,
      },
      { productId: 129, importedBy: '347273', importedByName: '测试同学' },
    );
    assert.equal(imported.bug_id, '65610');
    assert.equal(imported.product_id, 129);
    assert.equal(imported.imported_by_name, '测试同学');
    assert.ok(imported.opened_at?.includes('2026-11-29'));

    await assert.rejects(
      () => store.importBug({ id: 65610, title: 'dup' }, { productId: 129, importedBy: null }),
      /已入库/,
    );

    const run = await store.insertRunForTests('65610', {
      conversation_id: 'conv-eval-1',
      agent_input: '线上问题评测 #65610\n标题：知识树不变绿',
      eval_status: 'completed',
      eval_result: 'found',
      eval_score: 90,
      eval_summary: '定位正确',
    });
    assert.equal(run.run_no, 1);
    assert.equal(run.conversation_id, 'conv-eval-1');
    assert.match(run.agent_input ?? '', /知识树不变绿/);

    const sample = await store.saveClean('65610', {
      description: '学员编号1，知识树不变绿',
      reason: '',
    });
    assert.ok(sample.cleaned_at);
    assert.equal(sample.clean_description, '学员编号1，知识树不变绿');

    // 未编辑样本也可开跑；无标准原因时收束阶段不做比对。
    const running = await store.createRunningRun({
      bugId: '65610',
      conversationId: 'conv-x',
      agentInput: '线上问题评测 #65610',
      createdBy: null,
    });
    assert.equal(running.eval_status, 'running');
    assert.equal(running.conversation_id, 'conv-x');

    const cases = await store.listCases();
    assert.equal(cases.length, 1);
    assert.equal(cases[0]?.latest_run?.eval_status, 'running');

    const runs = await store.listRuns('65610');
    assert.equal(runs.length, 2);

    await store.deleteRun(running.id);
    const deletedRun = await store.deleteRun(run.id);
    assert.equal(deletedRun.id, run.id);
    assert.equal(deletedRun.bug_id, '65610');
    assert.equal((await store.listRuns('65610')).length, 0);
    await assert.rejects(() => store.deleteRun(run.id), /未找到评测记录/);

    const again = await store.insertRunForTests('65610', {
      eval_status: 'completed',
      eval_result: 'wrong',
      eval_score: 10,
    });
    // 已无历史轮次时从 1 重新编号。
    assert.equal(again.run_no, 1);

    await store.deleteBug('65610');
    assert.deepEqual(await store.listCases(), []);
    await assert.rejects(() => store.listRuns('65610'), /未找到/);

    const manual = await store.createManualBug(
      {
        title: '手动样本',
        module_name: '学习',
        description: '打开页面白屏',
        reason: '空指针',
      },
      { productId: 129, importedBy: '347273', importedByName: '测试同学' },
    );
    assert.match(manual.bug_id, /^manual-/);
    assert.equal(manual.clean_description, '打开页面白屏');
    assert.equal(manual.imported_by_name, '测试同学');
    assert.equal(manual.status, null);
    assert.equal(manual.assigned_user, null);
    const listed = await store.listCases();
    assert.equal(listed.length, 1);
    assert.equal(listed[0]?.manual, true);
    assert.equal(listed[0]?.zeus_detail_url, '');
    await assert.rejects(
      () =>
        store.createManualBug(
          { title: '缺原因', description: '有描述', reason: '  ' },
          { productId: 129, importedBy: null },
        ),
      /问题原因不能为空/,
    );
  });
});
