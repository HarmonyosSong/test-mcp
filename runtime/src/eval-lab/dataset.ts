import { parse as parseYaml } from 'yaml';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';

/**
 * 评测问题集加载与校验（spec §6.1）：
 * - verdict 词表与判定层共用（rules.ts 从此再导出），避免两处漂移；
 * - question 上限 20,000 字符（SendMessageRequestSchema），加载即拦截；
 * - evidence_valid_until 过期的题进 skipped（显式可见），不静默照跑——防日志留存腐化题库。
 */

/** verdict 判定锚点词表：与 runtime final-answer-validator 保持一致。 */
export const VERDICT_TERMS = ['已定位', '可能定位', '证据不足', '工具异常', '信息查询'] as const;

/** 单题 schema 导出：runtime eval-lab CRUD 校验复用（schema 单一事实源，不复制）。 */
export const EvalCaseSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'id 只能含字母数字 ._- 且以字母数字开头'),
  question: z.string().trim().min(1, 'question 不能为空').max(20000, 'question 超过 20000 字符上限'),
  expected_scope: z
    .object({
      platform: z.string().optional(),
      version: z.string().optional(),
      // 多端对比题：要求成功绑定的平台集合（绑定史从终稿 steps 的 prepare_source 事件提取）。
      platforms: z.array(z.enum(['harmony', 'android', 'ios'])).min(2, '多端对比 platforms 至少两个平台').optional(),
    })
    .optional(),
  gold: z.object({
    verdict: z.enum(VERDICT_TERMS).optional(),
    root_cause: z.string().trim().min(1, 'gold.root_cause 不能为空'),
    key_facts: z.array(z.string()),
    // 人工确认的正确链路参考（步骤序列），存在时进 judge prompt 供比对关键环节。
    trace: z.array(z.string().trim().min(1)).max(200, 'gold.trace 最多 200 步').optional(),
  }),
  evidence_valid_until: z.string().optional(),
});

export type EvalCase = z.infer<typeof EvalCaseSchema>;

export type ParseEvalDatasetResult = {
  cases: EvalCase[];
  skipped: Array<{ id: string; reason: string }>;
};

export function parseEvalDataset(raw: string, now: Date = new Date()): ParseEvalDatasetResult {
  const parsed: unknown = parseYaml(raw);
  if (!Array.isArray(parsed)) throw new Error('数据集顶层必须是数组（- id: ...）');
  const cases: EvalCase[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const ids = new Set<string>();
  for (const [index, item] of parsed.entries()) {
    const result = EvalCaseSchema.safeParse(item);
    if (!result.success) {
      const id = typeof (item as { id?: unknown })?.id === 'string' ? (item as { id: string }).id : `第 ${index + 1} 项`;
      throw new Error(`数据集题 ${id} 校验失败：${result.error.issues.map((issue) => issue.message).join('；')}`);
    }
    const evalCase = result.data;
    if (ids.has(evalCase.id)) throw new Error(`数据集存在重复 id：${evalCase.id}`);
    ids.add(evalCase.id);
    // badcase 草稿（导入时 root_cause 占位「（待人工补）」）：可留库但不进评测，防污染成功率。
    if (evalCase.gold.root_cause.startsWith('（待人工补')) {
      skipped.push({ id: evalCase.id, reason: 'gold 待人工补（badcase 草稿），补齐后自动恢复参评' });
      continue;
    }
    if (evalCase.evidence_valid_until && Date.parse(evalCase.evidence_valid_until) < now.getTime()) {
      skipped.push({ id: evalCase.id, reason: `证据已过期（evidence_valid_until=${evalCase.evidence_valid_until}）` });
      continue;
    }
    cases.push(evalCase);
  }
  return { cases, skipped };
}

/**
 * 目录合并加载（~20 个题库文件场景：全量评测 = 整个 datasets/ 目录）。
 * 文件名排序稳定；单文件校验失败错误前缀带文件名；跨文件 id 重复拒绝（不静默合并）。
 */
export async function loadEvalDatasetDir(dir: string, now: Date = new Date()): Promise<ParseEvalDatasetResult> {
  const entries = (await readdir(dir))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  const cases: EvalCase[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];
  const seen = new Map<string, string>();
  for (const name of entries) {
    let result: ParseEvalDatasetResult;
    try {
      result = parseEvalDataset(await readFile(join(dir, name), 'utf8'), now);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`题库文件 ${name}：${message}`);
    }
    for (const evalCase of result.cases) {
      const firstFile = seen.get(evalCase.id);
      if (firstFile) {
        throw new Error(`数据集存在跨文件重复 id：${evalCase.id}（${firstFile}, ${name}）`);
      }
      seen.set(evalCase.id, name);
    }
    cases.push(...result.cases);
    skipped.push(...result.skipped);
  }
  return { cases, skipped };
}

/** file 走单文件、dir 走目录合并；cases 为空（全过期/空库）抛「0 题可跑」护栏，不放行到 promptfoo。 */
export async function resolveEvalCases(pathOrDir: string, now: Date = new Date()): Promise<ParseEvalDatasetResult> {
  const stats = await stat(pathOrDir);
  const result = stats.isDirectory()
    ? await loadEvalDatasetDir(pathOrDir, now)
    : parseEvalDataset(await readFile(pathOrDir, 'utf8'), now);
  if (result.cases.length === 0) {
    throw new Error(`0 题可跑（跳过 ${result.skipped.length} 题）——检查题库路径与 evidence_valid_until`);
  }
  return result;
}
