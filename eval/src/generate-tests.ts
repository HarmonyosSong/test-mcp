import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { resolveEvalCases } from './dataset.js';
import { buildPromptfooTests } from './promptfoo-tests.js';

/**
 * 数据集 → promptfoo tests 生成器（ledger Ruling：promptfoo 原生 YAML tests 入口绕不过
 * 我们的校验/过期跳过，故先生成再跑）。用法：
 *   tsx src/generate-tests.ts [数据集文件或目录] [--filter <case-id>]
 * 缺省读整个 datasets/ 目录（~20 文件全量场景合并加载，跨文件 id 查重）。
 * 产物：eval/.generated/tests.json；过期题打印跳过清单；0 题可跑直接报错护栏。
 */

const evalRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const args = process.argv.slice(2);
const filterIndex = args.indexOf('--filter');
const filter = filterIndex >= 0 ? args[filterIndex + 1] : undefined;
// 位置参数 = 数据集路径；无 --filter 时不得误剔首个参数。
const positional = args.filter((_, index) => filterIndex < 0 || (index !== filterIndex && index !== filterIndex + 1));
const datasetPath = resolve(evalRoot, positional[0] ?? 'datasets');

const { cases, skipped } = await resolveEvalCases(datasetPath);
for (const item of skipped) {
  console.warn(`[跳过] ${item.id}：${item.reason}`);
}
const selected = filter ? cases.filter((item) => item.id === filter) : cases;
if (filter && selected.length === 0) {
  throw new Error(`--filter ${filter} 未命中任何可跑题目（在册 ${cases.length} 题，跳过 ${skipped.length} 题）`);
}

const tests = buildPromptfooTests(selected);

const outPath = resolve(evalRoot, '.generated/tests.json');
await mkdir(dirname(outPath), { recursive: true });
await writeFile(outPath, JSON.stringify(tests, null, 2));
console.log(`已生成 ${tests.length} 题 → ${outPath}`);
