/**
 * badcase 自动草稿：纯函数规划（planDrafts）+ 编排（autoDraft）+ 原子写工具。
 * 护栏契约：草稿 root_cause 以「（待人工补」开头 → 服务端 parseEvalDataset 跳过不参评，
 * 人工补齐 gold 后自动恢复参评（自动化只到草稿，gold 人工确认契约不破）。
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import type { BadcaseSummary, EvalClient } from './client.js';
import { EvalHttpError } from './client.js';

/** 草稿默认落库文件（专用题库，避免混入人工维护的正式题文件）。 */
export const DEFAULT_DRAFT_FILE = 'badcases.yaml';

/** 草稿题 payload（EvalCase 子集）：不预填 verdict（gold 无 verdict 合法），key_facts 留空待人工补。 */
export type EvalCasePayload = {
  id: string;
  question: string;
  gold: { root_cause: string; key_facts: string[]; trace?: string[] };
};

/**
 * 题 id 建议：badcase-<反馈日期 yyyymmdd>-<会话短码>。
 * 口径对齐 web/src/eval-lab/utils.ts suggestBadcaseId（web/runtime/mcp 分包，代码不共享）：
 * 去 conv- 前缀、剔非法字符（题 id 正则只允许字母数字 ._-），空短码回落 unknown、空日期回落 00000000。
 */
export function suggestBadcaseId(conversationId: string, feedbackAt: string): string {
  const shortCode = conversationId.replace(/^conv-/, '').replace(/[^A-Za-z0-9._-]/g, '') || 'unknown';
  const day = feedbackAt.slice(0, 10).replaceAll('-', '');
  return `badcase-${day || '00000000'}-${shortCode}`;
}

/**
 * 纯函数规划：feedback_at > watermark 且推导 id 不在 existingCaseIds → 建草稿。
 * - question 此阶段为清单展示值（500 截断）：写远端前必须由 autoDraft 用 getBadcase 详情全文覆盖；
 * - nextWatermark = 已处理（过水位线，含被去重跳过）的最大 feedback_at；无处理项保持原水位。
 */
export function planDrafts(
  badcases: BadcaseSummary[],
  existingCaseIds: Iterable<string>,
  watermark: string | null,
): { drafts: EvalCasePayload[]; nextWatermark: string } {
  const existing = new Set(existingCaseIds);
  const drafts: EvalCasePayload[] = [];
  let nextWatermark = watermark ?? '';
  for (const item of badcases) {
    if (watermark !== null && item.feedback_at <= watermark) continue;
    if (item.feedback_at > nextWatermark) nextWatermark = item.feedback_at;
    const id = suggestBadcaseId(item.conversation_id, item.feedback_at);
    if (existing.has(id)) continue;
    drafts.push({
      id,
      question: item.question,
      gold: { root_cause: `（待人工补）线上 badcase ${item.conversation_id}`, key_facts: [] },
    });
  }
  return { drafts, nextWatermark };
}

/**
 * 原子写：同目录临时文件 + rename 替换（kill -9 不会留下半截正式文件）。
 * 临时名不带 .yaml 后缀——残留不得被题库目录加载（/\.ya?ml$/ 过滤）当正式题库。
 * 父目录不存在时自动创建（水位文件/镜像目录首写场景）。
 */
export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true });
  const tmp = join(dir, `.tmp-${Date.now()}-${randomBytes(6).toString('hex')}`);
  try {
    await writeFile(tmp, content, 'utf8');
    await rename(tmp, filePath);
  } catch (error) {
    // 失败清掉临时文件（best-effort：清理失败不掩盖原始错误）
    await unlink(tmp).catch(() => undefined);
    throw error;
  }
}

/** 读水位文件：缺失/空内容 → null（全部 badcase 参与）；否则取 trim 后的时间戳字符串。 */
async function readWatermark(filePath: string): Promise<string | null> {
  let raw: string;
  try {
    raw = await readFile(filePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
  const trimmed = raw.trim();
  return trimmed === '' ? null : trimmed;
}

/**
 * 已导入 id 全集：跨全部题库文件收集 cases + skipped 的 id。
 * skipped（草稿/过期题）只有 {id, reason} 没有 body，但 id 足以去重——
 * 草稿对 listCases 的 cases 不可见，漏掉 skipped 会导致重复 POST 撞 409。
 */
async function collectExistingCaseIds(client: EvalClient): Promise<Set<string>> {
  const data = (await client.listDatasets()) as { datasets?: Array<{ file: string }> };
  const ids = new Set<string>();
  for (const { file } of data.datasets ?? []) {
    const { cases, skipped } = await client.listCases(file);
    for (const item of cases) ids.add(item.id);
    for (const item of (skipped as Array<{ id?: string }> | null) ?? []) {
      if (typeof item.id === 'string') ids.add(item.id);
    }
  }
  return ids;
}

export type AutoDraftResult = {
  file: string;
  drafts: Array<{ id: string; conversation_id: string }>;
  /** 永久失败隔离区（HTTP 400 校验类：空题干/超 20000/trace 超 200 步等）：水位已越过，待人工处理。 */
  skipped_permanent: Array<{ conversation_id: string; id: string; error: string }>;
  nextWatermark: string;
};

/**
 * 自动草稿编排：读水位 → listBadcases → 收集已导入 id → planDrafts →
 * 逐个取详情全文（getBadcase）→ upsertCase 无锁 POST 新建占位草稿 → 原子写新水位。
 * 失败分流：
 * - 永久失败（HTTP 400 校验类毒丸）：逐条隔离记入 skipped_permanent，水位越过该条，继续后续；
 * - 瞬时失败（网络/409/5xx 等）：抛错停止且水位不动（下次重试；已建草稿靠 skipped id 去重）。
 */
export async function autoDraft(
  client: EvalClient,
  options: { watermarkFile: string; file?: string },
): Promise<AutoDraftResult> {
  const targetFile = options.file ?? DEFAULT_DRAFT_FILE;
  const watermark = await readWatermark(options.watermarkFile);
  const badcases = await client.listBadcases();
  const existingIds = await collectExistingCaseIds(client);
  const { drafts, nextWatermark } = planDrafts(badcases, existingIds, watermark);

  const created: Array<{ id: string; conversation_id: string }> = [];
  const skippedPermanent: AutoDraftResult['skipped_permanent'] = [];
  for (const draft of drafts) {
    // 按推导 id 反查源 badcase（planDrafts 的产物与清单一一对应）
    const source = badcases.find((item) => suggestBadcaseId(item.conversation_id, item.feedback_at) === draft.id);
    if (!source) throw new Error(`草稿源 badcase 未找到：${draft.id}`);
    try {
      // 全文题干 + trace 必须来自详情端点（清单 question 是 500 展示截断值）
      const detail = await client.getBadcase(source.conversation_id);
      const body: EvalCasePayload = {
        id: draft.id,
        question: detail.question,
        gold: { root_cause: draft.gold.root_cause, key_facts: [], trace: detail.trace },
      };
      // 无 If-Match → POST 新建（服务端按 id upsert，id 已存在会 409，由 skipped 去重前置挡掉）
      await client.upsertCase(targetFile, body);
      created.push({ id: draft.id, conversation_id: source.conversation_id });
    } catch (error) {
      // 永久失败（400 校验类毒丸）：隔离本条继续后续，水位越过其 feedback_at（已计入 nextWatermark），
      // 防毒丸永久阻塞自动闭环；其余（网络/409/5xx/无 status）瞬时失败原样上抛：停止、水位不动。
      if (error instanceof EvalHttpError && error.status === 400) {
        skippedPermanent.push({ conversation_id: source.conversation_id, id: draft.id, error: error.message });
        continue;
      }
      throw error;
    }
  }

  // 水位未前进则不触碰文件（无新 badcase 时保持原样，减少无意义写）
  if (nextWatermark !== (watermark ?? '')) {
    await writeFileAtomic(options.watermarkFile, `${nextWatermark}\n`);
  }
  return { file: targetFile, drafts: created, skipped_permanent: skippedPermanent, nextWatermark };
}
