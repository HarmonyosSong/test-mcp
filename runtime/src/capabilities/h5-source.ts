import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';

/**
 * H5 前端仓登记与挂载能力。
 *
 * 三个 H5 仓（英语绘本 / 磨耳朵 C 端 / 通用答题 H5）均为 master 滚动发布、
 * 无 tag、无「App 版本 → H5 代码」映射；绑定口径一律为分支 HEAD，
 * 现场对齐靠「问题时间 vs 分支提交历史」由模型推理。
 */

const REPOSITORY_ID = /^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_.-]+)+$/;

const H5AppRuleSchema = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_]{0,30}$/),
  name: z.string().min(1),
  repository_id: z.string().regex(REPOSITORY_ID),
  branch: z.string().min(1),
  aliases: z.array(z.string().min(1)).default([]),
});
const H5AppRulesSchema = z.array(H5AppRuleSchema);

export type H5AppRule = z.infer<typeof H5AppRuleSchema>;

/** 加载 <contractsDir>/h5-apps.yaml 登记；文件不存在返回空列表（工具随后如实降级），条目畸形抛错。 */
export async function loadH5AppRules(contractsDir: string): Promise<H5AppRule[]> {
  let text: string;
  try {
    text = await readFile(join(contractsDir, 'h5-apps.yaml'), 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  return H5AppRulesSchema.parse(parseYaml(text));
}
