import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * 评测问题集加载与校验（spec §6.1）：
 * - verdict 词表与判定层共用（rules.ts 从此再导出），避免两处漂移；
 * - question 上限 20,000 字符（SendMessageRequestSchema），加载即拦截；
 * - evidence_valid_until 过期的题进 skipped（显式可见），不静默照跑——防日志留存腐化题库。
 */

/** verdict 判定锚点词表：与 runtime final-answer-validator 保持一致。 */
export const VERDICT_TERMS = ['已定位', '可能定位', '证据不足', '工具异常', '信息查询'] as const;

const EvalCaseSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'id 只能含字母数字 ._- 且以字母数字开头'),
  question: z.string().trim().min(1, 'question 不能为空').max(20000, 'question 超过 20000 字符上限'),
  expected_scope: z
    .object({
      platform: z.string().optional(),
      version: z.string().optional(),
    })
    .optional(),
  gold: z.object({
    verdict: z.enum(VERDICT_TERMS).optional(),
    root_cause: z.string().trim().min(1, 'gold.root_cause 不能为空'),
    key_facts: z.array(z.string()),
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
    if (evalCase.evidence_valid_until && Date.parse(evalCase.evidence_valid_until) < now.getTime()) {
      skipped.push({ id: evalCase.id, reason: `证据已过期（evidence_valid_until=${evalCase.evidence_valid_until}）` });
      continue;
    }
    cases.push(evalCase);
  }
  return { cases, skipped };
}
