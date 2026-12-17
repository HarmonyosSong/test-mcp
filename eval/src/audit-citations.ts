import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEvalCases } from './dataset.js';
import { summarizeCitations } from './citation-audit.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const dir = join(root, 'reports/traces');
const { cases } = await resolveEvalCases(join(root, 'datasets'));
const files = (await readdir(dir, { withFileTypes: true }))
  .filter(file => file.isFile() && file.name.endsWith('.json')).map(file => file.name);
const stats = await summarizeCitations(files, cases, async name => {
  const raw = await readFile(join(dir, name), 'utf8');
  try { return JSON.parse(raw); } catch { return null; }
});
console.log(JSON.stringify(stats, null, 2));
if (!stats.matched || stats.invalid) process.exitCode = 1;
