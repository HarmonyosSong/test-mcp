import dotenv from 'dotenv';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { calibrateConflicts } from './conflict-calibration.js';
import { resolveEvalCases } from './dataset.js';
import { judgeReport } from './judge.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const output = resolve(root, '../.data/eval-calibration');
dotenv.config({ path: resolve(root, '../.env'), quiet: true });
const { OPENAI_BASE_URL: baseUrl, OPENAI_API_KEY: apiKey } = process.env;
if (!baseUrl || !apiKey) throw new Error('缺少 judge 模型配置');
const model = 'qwen4-max';
const { cases } = await resolveEvalCases(join(root, 'datasets'));
const labels = JSON.parse(await readFile(process.argv[2] ?? join(output, 'labels.json'), 'utf8'));
const { samples, ...stats } = await calibrateConflicts(labels, cases,
  async file => JSON.parse(await readFile(join(root, 'reports/traces', file), 'utf8')),
  input => judgeReport(input, { baseUrl, apiKey, model }),
);
await mkdir(output, { recursive: true });
const created_at = new Date().toISOString();
const path = join(output, 'conflicts-' + created_at.replaceAll(':', '-') + '.json');
await writeFile(path, JSON.stringify({ created_at, model, ...stats, samples }, null, 2) + '\n', { flag: 'wx' });
console.log(stats, path);
if (stats.errors || stats.disagreements) process.exitCode = 1;
