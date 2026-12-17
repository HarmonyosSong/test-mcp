/**
 * 草稿纯函数与自动草稿编排测试：
 * - planDrafts：水位过滤 / 已导入去重 / 占位文案 / 日期 id / 水位前进（纯函数，不触网不碰 fs）；
 * - autoDraft：注入 stub client（不触网），验证只 POST 新 badcase、全文题干来自详情端点、水位原子前进；
 * - writeFileAtomic：tmp+rename 原子写，不留临时残留。
 * fs 全部走系统临时目录，测试后清理。
 */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';

import type { BadcaseDetail, BadcaseSummary, EvalClient } from '../src/client.js';
import { EvalHttpError } from '../src/client.js';
import { DEFAULT_DRAFT_FILE, autoDraft, planDrafts, suggestBadcaseId, writeFileAtomic } from '../src/draft.js';

/** 临时目录统一登记，测试结束一次性清理。 */
const tmpDirs: string[] = [];
async function makeTmpDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'eval-mcp-draft-'));
  tmpDirs.push(dir);
  return dir;
}
after(async () => {
  await Promise.all(tmpDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

/** 构造 badcase 清单条目（字段形状对齐服务端 extractBadcases）。 */
function makeBadcase(overrides: Partial<BadcaseSummary> & { conversation_id: string }): BadcaseSummary {
  return {
    title: '某会话',
    question: '清单展示值（可能被截断）',
    verdict: 'failed',
    feedback_at: '2026-12-02T10:00:00Z',
    feedback_by: '张三',
    updated_at: '2026-12-02T10:00:00Z',
    ...overrides,
  };
}

/** stub client：未覆盖的方法一律抛错（测试只允许走到预期的调用面）。 */
function stubClient(overrides: Partial<EvalClient>): EvalClient {
  const unexpected = (name: string) => (): never => {
    throw new Error(`stub client 不应调用 ${name}`);
  };
  const base: EvalClient = {
    listDatasets: unexpected('listDatasets'),
    listCases: unexpected('listCases'),
    getCase: unexpected('getCase'),
    upsertCase: unexpected('upsertCase'),
    deleteCase: unexpected('deleteCase'),
    startRun: unexpected('startRun'),
    getRun: unexpected('getRun'),
    cancelRun: unexpected('cancelRun'),
    getReport: unexpected('getReport'),
    listBadcases: unexpected('listBadcases'),
    getBadcase: unexpected('getBadcase'),
    captureLogFixtures: unexpected('captureLogFixtures'),
  };
  return { ...base, ...overrides };
}

describe('suggestBadcaseId（口径对齐 web/src/eval-lab/utils.ts）', () => {
  it('conv- 前缀剔除 + 反馈日期 yyyymmdd', () => {
    assert.equal(suggestBadcaseId('conv-abc123', '2026-12-03T10:00:00Z'), 'badcase-20261203-abc123');
  });
  it('非法字符剔除（题 id 正则只允许字母数字 ._-）', () => {
    assert.equal(suggestBadcaseId('conv-a/b?c*d', '2026-12-03T10:00:00Z'), 'badcase-20261203-abcd');
  });
  it('短码为空回落 unknown；日期为空回落 00000000', () => {
    assert.equal(suggestBadcaseId('conv-???', '2026-12-03T10:00:00Z'), 'badcase-20261203-unknown');
    assert.equal(suggestBadcaseId('conv-abc', ''), 'badcase-00000000-abc');
  });
});

describe('planDrafts 纯函数', () => {
  const A = makeBadcase({ conversation_id: 'conv-aaa', feedback_at: '2026-12-03T10:00:00Z' });
  const B = makeBadcase({ conversation_id: 'conv-bbb', feedback_at: '2026-12-01T09:00:00Z' });
  const C = makeBadcase({ conversation_id: 'conv-ccc', feedback_at: '2026-12-01T08:00:00Z' });

  it('水位过滤：feedback_at > watermark 才处理（等于/早于都跳过）', () => {
    const { drafts, nextWatermark } = planDrafts([A, B, C], [], '2026-12-01T09:00:00Z');
    assert.deepEqual(drafts.map((draft) => draft.id), ['badcase-20261203-aaa']);
    assert.equal(nextWatermark, A.feedback_at);
  });

  it('watermark 为 null：全部处理，nextWatermark=最大 feedback_at', () => {
    const { drafts, nextWatermark } = planDrafts([A, B, C], [], null);
    assert.equal(drafts.length, 3);
    assert.equal(nextWatermark, '2026-12-03T10:00:00Z');
  });

  it('去重：推导 id 已在 existingCaseIds → 不建草稿，但水位仍前进（视为已处理）', () => {
    const { drafts, nextWatermark } = planDrafts([A, B], ['badcase-20261203-aaa'], null);
    assert.deepEqual(drafts.map((draft) => draft.id), ['badcase-20261201-bbb']);
    assert.equal(nextWatermark, A.feedback_at);
  });

  it('占位文案与 gold 形状：root_cause 固定前缀（服务端不参评护栏）、key_facts 空、不预填 verdict', () => {
    const { drafts } = planDrafts([A], [], null);
    assert.equal(drafts[0].gold.root_cause, '（待人工补）线上 badcase conv-aaa');
    assert.ok(drafts[0].gold.root_cause.startsWith('（待人工补'));
    assert.deepEqual(drafts[0].gold.key_facts, []);
    assert.equal('verdict' in drafts[0].gold, false);
  });

  it('日期 id：badcase-<feedback_at 日期>-<会话短码>', () => {
    const { drafts } = planDrafts([makeBadcase({ conversation_id: 'conv-x9', feedback_at: '2026-11-30T23:59:59Z' })], [], null);
    assert.equal(drafts[0].id, 'badcase-20261130-x9');
  });

  it('question 此阶段为清单展示值（写远端前由 autoDraft 用详情全文覆盖）', () => {
    const { drafts } = planDrafts([A], [], null);
    assert.equal(drafts[0].question, A.question);
  });

  it('无处理项：水位保持原值；null 且空清单 → 空串', () => {
    assert.equal(planDrafts([B], [], '2026-12-02T00:00:00Z').nextWatermark, '2026-12-02T00:00:00Z');
    assert.equal(planDrafts([], [], null).nextWatermark, '');
  });
});

describe('writeFileAtomic 原子写', () => {
  it('新建（父目录自动创建）：内容落盘且无 .tmp- 残留', async () => {
    const dir = await makeTmpDir();
    const target = join(dir, 'sub', 'x.yaml');
    await writeFileAtomic(target, '- id: a\n');
    assert.equal(await readFile(target, 'utf8'), '- id: a\n');
    assert.deepEqual(await readdir(join(dir, 'sub')), ['x.yaml']);
  });

  it('覆盖既有文件：原子替换，无残留', async () => {
    const dir = await makeTmpDir();
    const target = join(dir, 'x.yaml');
    await writeFile(target, '旧内容');
    await writeFileAtomic(target, '新内容');
    assert.equal(await readFile(target, 'utf8'), '新内容');
    assert.deepEqual(await readdir(dir), ['x.yaml']);
  });
});

describe('autoDraft 编排（注入 stub client）', () => {
  const FULL_QUESTION = '全文题干：'.padEnd(600, '长'); // >500，证明不是清单展示截断值
  const DETAIL: BadcaseDetail = {
    conversation_id: 'conv-new',
    question: FULL_QUESTION,
    verdict: 'failed',
    feedback_at: '2026-12-02T10:00:00Z',
    trace: ['prepare_source(platform=harmony)', '【第 2 轮】', 'read_file(path=a.md)'],
  };

  /** 常用 stub：a.yaml 已有 c1 + 一条草稿 skipped（dup 的推导 id），远端只有 conv-new 是新增。 */
  function setupClient(calls: { upserts: Array<{ file: string; body: unknown; ifMatch?: string }>; details: string[] }) {
    const NEW = makeBadcase({ conversation_id: 'conv-new', feedback_at: '2026-12-02T10:00:00Z', question: '展示截断值' });
    const DUP = makeBadcase({ conversation_id: 'conv-dup', feedback_at: '2026-12-03T10:00:00Z' });
    const OLD = makeBadcase({ conversation_id: 'conv-old', feedback_at: '2026-11-30T10:00:00Z' });
    const client = stubClient({
      listBadcases: async () => [DUP, NEW, OLD],
      listDatasets: async () => ({ datasets: [{ file: 'a.yaml', case_count: 1, skipped_count: 1 }] }),
      listCases: async () => ({
        cases: [{ id: 'c1' }],
        skipped: [{ id: 'badcase-20261203-dup', reason: 'gold 待人工补（badcase 草稿）' }],
        etag: '"h1"',
      }),
      getBadcase: async (id) => {
        calls.details.push(id);
        return { ...DETAIL, conversation_id: id, feedback_at: [NEW, DUP, OLD].find(item => item.conversation_id === id)!.feedback_at };
      },
      upsertCase: async (file, body, ifMatch) => {
        calls.upserts.push({ file, body, ifMatch });
        return { case: body };
      },
    });
    return { client, NEW, DUP, OLD };
  }

  it('只 POST 新 badcase：全文题干/trace 来自详情，占位 root_cause，水位前进到已处理最大值（含去重项）', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'watermark.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z\n');
    const calls = { upserts: [] as Array<{ file: string; body: unknown; ifMatch?: string }>, details: [] as string[] };
    const { client } = setupClient(calls);

    const result = await autoDraft(client, { watermarkFile });

    // 只写 conv-new（DUP 的推导 id 已在 skipped、OLD 早于水位）；不带 If-Match → 走 POST 新建路径
    assert.equal(calls.upserts.length, 1);
    assert.equal(calls.upserts[0].file, DEFAULT_DRAFT_FILE);
    assert.equal(calls.upserts[0].ifMatch, undefined);
    const body = calls.upserts[0].body as { id: string; question: string; gold: { root_cause: string; key_facts: string[]; trace?: string[] } };
    assert.equal(body.id, 'badcase-20261202-new');
    assert.equal(body.question, FULL_QUESTION); // 详情全文，不是清单 500 展示值
    assert.equal(body.gold.root_cause, '（待人工补）线上 badcase conv-new');
    assert.deepEqual(body.gold.key_facts, []);
    assert.equal(body.gold.trace, undefined);
    assert.deepEqual((body as { draft_source?: { trace: string[] } }).draft_source?.trace, DETAIL.trace);
    assert.equal('verdict' in body.gold, false);
    // 详情只取新 badcase 的
    assert.deepEqual(calls.details, ['conv-new']);
    // 水位前进：DUP（12-03）虽被去重仍算已处理 → nextWatermark 取最大 feedback_at
    assert.equal(result.nextWatermark, '2026-12-03T10:00:00Z');
    assert.equal((await readFile(watermarkFile, 'utf8')).trim(), '2026-12-03T10:00:00Z');
    assert.deepEqual(result.drafts, [{ id: 'badcase-20261202-new', conversation_id: 'conv-new' }]);
    assert.equal(result.file, DEFAULT_DRAFT_FILE);
  });

  it('水位文件缺失 → 视为 null，全部 badcase 参与；处理后创建水位文件', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    const NEW = makeBadcase({ conversation_id: 'conv-new', feedback_at: '2026-12-02T10:00:00Z' });
    const calls = { upserts: [] as Array<{ file: string; body: unknown; ifMatch?: string }>, details: [] as string[] };
    const client = stubClient({
      listBadcases: async () => [NEW],
      listDatasets: async () => ({ datasets: [] }),
      getBadcase: async () => DETAIL,
      upsertCase: async (file, body, ifMatch) => {
        calls.upserts.push({ file, body, ifMatch });
        return { case: body };
      },
    });
    const result = await autoDraft(client, { watermarkFile });
    assert.equal(calls.upserts.length, 1);
    assert.equal(result.nextWatermark, NEW.feedback_at);
    assert.equal((await readFile(watermarkFile, 'utf8')).trim(), NEW.feedback_at);
  });

  it('无新 badcase：不写远端，水位保持原值', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-05T00:00:00Z');
    const calls = { upserts: [] as Array<{ file: string; body: unknown; ifMatch?: string }>, details: [] as string[] };
    const { client } = setupClient(calls);
    const result = await autoDraft(client, { watermarkFile });
    assert.equal(calls.upserts.length, 0);
    assert.deepEqual(result.drafts, []);
    assert.equal(result.nextWatermark, '2026-12-05T00:00:00Z');
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-05T00:00:00Z');
  });

  it('无 status 错误（视为瞬时）：抛错且水位文件不动（下次重试；已建草稿靠 skipped id 去重）', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const client = stubClient({
      listBadcases: async () => [makeBadcase({ conversation_id: 'conv-new', feedback_at: '2026-12-02T10:00:00Z' })],
      listDatasets: async () => ({ datasets: [] }),
      getBadcase: async () => DETAIL,
      upsertCase: async () => {
        throw new Error('题目校验失败：question 超过 20000 字符上限');
      },
    });
    await assert.rejects(() => autoDraft(client, { watermarkFile }), /题目校验失败/);
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-01T00:00:00Z');
  });

  it('existingCaseIds 跨全部题库文件收集（cases + skipped 的 id 都算已导入）', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    const NEW = makeBadcase({ conversation_id: 'conv-new', feedback_at: '2026-12-02T10:00:00Z' });
    const listed: string[] = [];
    const client = stubClient({
      listBadcases: async () => [NEW],
      listDatasets: async () => ({ datasets: [{ file: 'a.yaml' }, { file: 'b.yaml' }] }),
      listCases: async (file) => {
        listed.push(file);
        return file === 'b.yaml'
          ? { cases: [{ id: 'badcase-20261202-new' }], skipped: [] }
          : { cases: [], skipped: [] };
      },
      upsertCase: async () => {
        throw new Error('不应写远端（id 已存在于 b.yaml）');
      },
    });
    const result = await autoDraft(client, { watermarkFile });
    assert.deepEqual(listed.sort(), ['a.yaml', 'b.yaml']);
    assert.deepEqual(result.drafts, []);
    assert.equal(result.nextWatermark, NEW.feedback_at);
  });

  it('可选 file 参数：草稿写入指定题库文件', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    const calls = { upserts: [] as Array<{ file: string; body: unknown; ifMatch?: string }>, details: [] as string[] };
    const { client } = setupClient(calls);
    const result = await autoDraft(client, { watermarkFile, file: 'my-drafts.yaml' });
    assert.equal(result.file, 'my-drafts.yaml');
    assert.equal(calls.upserts[0].file, 'my-drafts.yaml');
  });
});

describe('autoDraft 失败分流（永久 400 隔离 vs 瞬时停止）', () => {
  const POISON = makeBadcase({ conversation_id: 'conv-poison', feedback_at: '2026-12-03T10:00:00Z' });
  const GOOD = makeBadcase({ conversation_id: 'conv-good', feedback_at: '2026-12-02T10:00:00Z' });
  const POISON_ID = 'badcase-20261203-poison';
  const GOOD_ID = 'badcase-20261202-good';

  /** 毒丸在前（feedback_at 倒序）：详情题干为空 → 服务端 400；后续 GOOD 正常。 */
  function setupPoisonClient(upsertError: (body: { id: string }) => Error | null, calls: { upserts: string[] }) {
    return stubClient({
      listBadcases: async () => [POISON, GOOD],
      listDatasets: async () => ({ datasets: [] }),
      getBadcase: async (id) => ({
        conversation_id: id,
        question: id === 'conv-poison' ? '' : '正常全文题干',
        verdict: 'failed',
        feedback_at: id === 'conv-poison' ? POISON.feedback_at : GOOD.feedback_at,
        trace: [],
      }),
      upsertCase: async (_file, body) => {
        const payload = body as { id: string };
        calls.upserts.push(payload.id);
        const error = upsertError(payload);
        if (error) throw error;
        return { case: body };
      },
    });
  }

  it('毒丸条（空题干 400）：记入 skipped_permanent、水位越过它、后续条正常建草稿', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const calls = { upserts: [] as string[] };
    const client = setupPoisonClient(
      (body) => (body.id === POISON_ID ? new EvalHttpError('题目校验失败：question 不能为空', 400) : null),
      calls,
    );
    const result = await autoDraft(client, { watermarkFile });
    // 毒丸被尝试后隔离，GOOD 继续处理（不因前条失败中断）
    assert.deepEqual(calls.upserts, [POISON_ID, GOOD_ID]);
    assert.deepEqual(result.skipped_permanent, [
      { conversation_id: 'conv-poison', id: POISON_ID, error: '题目校验失败：question 不能为空' },
    ]);
    assert.deepEqual(result.drafts, [{ id: GOOD_ID, conversation_id: 'conv-good' }]);
    // 水位越过毒丸的 feedback_at（已处理最大值），下次运行不再重试它
    assert.equal(result.nextWatermark, POISON.feedback_at);
    assert.equal((await readFile(watermarkFile, 'utf8')).trim(), POISON.feedback_at);
  });

  it('瞬时失败（网络错误，无 status）：停止、水位不动、错误上抛', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const calls = { upserts: [] as string[] };
    const client = setupPoisonClient(() => new Error('fetch failed'), calls);
    await assert.rejects(() => autoDraft(client, { watermarkFile }), /fetch failed/);
    assert.deepEqual(calls.upserts, [POISON_ID]); // 第一条失败即停，后续不处理
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-01T00:00:00Z');
  });

  it('409（id 已存在）走瞬时分支：停止、水位不动', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const calls = { upserts: [] as string[] };
    const client = setupPoisonClient(() => new EvalHttpError('题目 id 已存在：badcase-20261203-poison', 409), calls);
    await assert.rejects(() => autoDraft(client, { watermarkFile }), /题目 id 已存在/);
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-01T00:00:00Z');
  });

  it('5xx 走瞬时分支：停止、水位不动', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const calls = { upserts: [] as string[] };
    const client = setupPoisonClient(() => new EvalHttpError('HTTP 500', 500), calls);
    await assert.rejects(() => autoDraft(client, { watermarkFile }), /HTTP 500/);
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-01T00:00:00Z');
  });

  it('永久跳过之后再遇瞬时失败：整体水位仍不动（写水位在全部处理完成后）', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    await writeFile(watermarkFile, '2026-12-01T00:00:00Z');
    const calls = { upserts: [] as string[] };
    const client = setupPoisonClient(
      (body) => (body.id === POISON_ID ? new EvalHttpError('题目校验失败：question 不能为空', 400) : new Error('fetch failed')),
      calls,
    );
    await assert.rejects(() => autoDraft(client, { watermarkFile }), /fetch failed/);
    assert.deepEqual(calls.upserts, [POISON_ID, GOOD_ID]);
    assert.equal(await readFile(watermarkFile, 'utf8'), '2026-12-01T00:00:00Z');
  });

  it('无毒丸时 skipped_permanent 为空数组（结果形状稳定）', async () => {
    const dir = await makeTmpDir();
    const watermarkFile = join(dir, 'wm.txt');
    const calls = { upserts: [] as string[] };
    const client = setupPoisonClient(() => null, calls);
    const result = await autoDraft(client, { watermarkFile });
    assert.deepEqual(result.skipped_permanent, []);
    assert.equal(result.drafts.length, 2);
  });
});

it('自动草稿记录来源，反馈原文不写入 gold，反馈变化时不写题也不推进水位', async () => {
  const watermarkFile = join(await makeTmpDir(), 'wm.txt');
  const source = makeBadcase({ conversation_id: 'conv-review', message_id: 'msg-two' });
  const posted: unknown[] = [];
  let detail = { ...source, trace: ['read_file'], actual_cause: '仅在复核时展示', message_id: 'msg-three' };
  const client = stubClient({
    listDatasets: async () => ({ datasets: [] }),
    listBadcases: async () => [source],
    getBadcase: async () => detail,
    upsertCase: async (_, body) => posted.push(body),
  });
  await assert.rejects(autoDraft(client, { watermarkFile }), /反馈已更新/);
  await assert.rejects(readFile(watermarkFile), { code: 'ENOENT' });
  assert.equal(posted.length, 0);
  detail = { ...detail, message_id: 'msg-two' };
  await autoDraft(client, { watermarkFile });
  assert.deepEqual((posted[0] as {draft_source: unknown}).draft_source, {
    conversation_id: 'conv-review', message_id: 'msg-two', feedback_at: source.feedback_at, trace: ['read_file'],
  });
  assert.doesNotMatch(JSON.stringify(posted), /仅在复核时展示/);
});

it('逐轮补录旧水位之前和同一时间新增的回答，旧草稿按消息去重，修订反馈不重建', async () => {
  const watermarkFile = join(await makeTmpDir(), 'wm.txt');
  const previous = '2026-12-05T00:00:00Z';
  await writeFile(watermarkFile, previous);
  const turn = (id: string) => makeBadcase({
    conversation_id: 'conv-one', message_id: id, suggested_case_id: 'badcase-turn-' + id.repeat(24),
  });
  const items = [turn('a'), turn('b')];
  const saved: string[] = [];
  const client = stubClient({
    listBadcases: async scope => { assert.equal(scope, 'turn'); return items; },
    listDatasets: async () => ({ datasets: [{ file: 'old.yaml' }] }),
    listCases: async () => ({ cases: [], skipped: [{ id: 'badcase-20261201-one' }, ...saved.map(id => ({ id }))] }),
    getCase: async () => ({ case: { draft_source: { conversation_id: 'conv-one', message_id: 'a' } } }),
    getBadcase: async (_, id) => ({ ...items.find(item => item.message_id === id)!, trace: [id!] }),
    upsertCase: async (_, body) => saved.push(body.id!),
  });
  const first = await autoDraft(client, { watermarkFile });
  assert.equal(first.nextWatermark, previous);
  assert.deepEqual(saved, [turn('b').suggested_case_id]);
  items.push(turn('c'));
  items[1].feedback_at = '2026-12-06T00:00:00Z';
  const second = await autoDraft(client, { watermarkFile });
  assert.equal(second.nextWatermark, items[1].feedback_at);
  assert.deepEqual(saved, [turn('b').suggested_case_id, turn('c').suggested_case_id]);
  assert.deepEqual((await autoDraft(client, { watermarkFile })).drafts, []);
  assert.doesNotMatch(await readFile(watermarkFile + '.turns.json', 'utf8'), /conv-one|展示值/);
});

it('逐轮草稿遇到瞬时故障可重试，永久校验失败只隔离当前版本', async () => {
  const watermarkFile = join(await makeTmpDir(), 'wm.txt');
  const item = makeBadcase({
    conversation_id: 'conv-x', message_id: 'msg', suggested_case_id: 'badcase-turn-' + 'd'.repeat(24),
  });
  const attempts: string[] = [];
  const client = stubClient({
    listBadcases: async () => [item],
    listDatasets: async () => ({ datasets: [] }),
    getBadcase: async () => ({ ...item, trace: [] }),
    upsertCase: async (_, body) => {
      attempts.push(body.id!);
      if (attempts.length === 1) throw new EvalHttpError('暂不可用', 503);
      if (attempts.length === 2) throw new EvalHttpError('题干为空', 400);
    },
  });
  await assert.rejects(autoDraft(client, { watermarkFile }), /暂不可用/);
  await assert.rejects(readFile(watermarkFile + '.turns.json'), { code: 'ENOENT' });
  assert.equal((await autoDraft(client, { watermarkFile })).skipped_permanent.length, 1);
  await autoDraft(client, { watermarkFile });
  assert.equal(attempts.length, 2);
  item.feedback_at = '2026-12-03T00:00:00Z';
  assert.equal((await autoDraft(client, { watermarkFile })).drafts.length, 1);
});
