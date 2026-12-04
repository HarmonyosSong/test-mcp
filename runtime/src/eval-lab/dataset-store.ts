import { mkdir, readdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { parse as parseYamlDoc, stringify as stringifyYaml } from 'yaml';

import { EvalCaseSchema, parseEvalDataset, type EvalCase } from './dataset.js';

/**
 * eval-lab 题库文件读写（spec：写回 YAML，单一事实源保持 git 可追溯）：
 * - 写操作经模块级 promise 链串行（防两个浏览器同时改互相覆盖）；
 * - 写入 = 读全量 → 合并 → stringify（字段序固定）→ 同目录 .tmp- 文件 → rename（原子替换）；
 * - 写前整体过 parseEvalDataset 校验，非法不落盘。
 */

export class EvalLabNotFoundError extends Error {}
export class EvalLabConflictError extends Error {}
export class EvalLabBadRequestError extends Error {}

export type DatasetFileSummary = { file: string; case_count: number; skipped_count: number };

/** :file 参数白名单：basename 且 .yaml/.yml——挡路径穿越。 */
export function assertDatasetFileName(file: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*\.ya?ml$/.test(file) || file.includes('..')) {
    throw new EvalLabBadRequestError(`非法题库文件名：${file}`);
  }
}

/** 模块级串行写队列：同一 runtime 进程内所有写操作排队执行。 */
let writeQueue: Promise<unknown> = Promise.resolve();

function enqueue<T>(fn: () => Promise<T>): Promise<T> {
  const next = writeQueue.then(fn, fn);
  writeQueue = next.catch(() => undefined);
  return next;
}

/** 序列化单题：字段序固定 id → question → expected_scope → gold → evidence_valid_until。 */
function orderCase(evalCase: EvalCase): Record<string, unknown> {
  return {
    id: evalCase.id,
    question: evalCase.question,
    ...(evalCase.expected_scope ? { expected_scope: evalCase.expected_scope } : {}),
    gold: {
      ...(evalCase.gold.verdict ? { verdict: evalCase.gold.verdict } : {}),
      root_cause: evalCase.gold.root_cause,
      key_facts: evalCase.gold.key_facts,
    },
    ...(evalCase.evidence_valid_until ? { evidence_valid_until: evalCase.evidence_valid_until } : {}),
  };
}

export async function listDatasets(dir: string): Promise<DatasetFileSummary[]> {
  const entries = (await readdir(dir).catch(() => [] as string[]))
    .filter((name) => /\.ya?ml$/.test(name))
    .sort();
  const summaries: DatasetFileSummary[] = [];
  for (const file of entries) {
    const { cases, skipped } = parseEvalDataset(await readFile(join(dir, file), 'utf8'));
    summaries.push({ file, case_count: cases.length, skipped_count: skipped.length });
  }
  return summaries;
}

export async function readCases(dir: string, file: string): Promise<{ cases: EvalCase[]; skipped: Array<{ id: string; reason: string }> }> {
  assertDatasetFileName(file);
  let raw: string;
  try {
    raw = await readFile(join(dir, file), 'utf8');
  } catch {
    throw new EvalLabNotFoundError(`题库文件不存在：${file}`);
  }
  return parseEvalDataset(raw);
}

/** 建/改题目（originalId 存在 = 按原 id 定位的 PUT；否则 = POST 新建，id 已存在 409）。 */
export async function upsertCase(dir: string, file: string, evalCase: EvalCase, originalId?: string): Promise<void> {
  return enqueue(async () => {
    assertDatasetFileName(file);
    const path = join(dir, file);
    let rawList: unknown[];
    try {
      rawList = parseRawList(await readFile(path, 'utf8'));
    } catch {
      if (originalId) throw new EvalLabNotFoundError(`题库文件不存在：${file}`);
      rawList = [];
    }
    const next = rawList.map((item) => orderCase(EvalCaseSchema.parse(item)));
    if (originalId) {
      const index = next.findIndex((item) => item.id === originalId);
      if (index < 0) throw new EvalLabNotFoundError(`题目不存在：${originalId}`);
      const duplicate = next.findIndex((item, i) => item.id === evalCase.id && i !== index);
      if (duplicate >= 0) throw new EvalLabConflictError(`题目 id 已存在：${evalCase.id}`);
      next[index] = orderCase(evalCase);
    } else {
      if (next.some((item) => item.id === evalCase.id)) {
        throw new EvalLabConflictError(`题目 id 已存在：${evalCase.id}`);
      }
      next.push(orderCase(evalCase));
    }
    const serialized = stringifyYaml(next);
    // 写前整体校验（含过期跳过逻辑之外的 schema 全量），非法不落盘。
    parseEvalDataset(serialized);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(tmp, serialized);
    await rename(tmp, path);
  });
}

export async function deleteCase(dir: string, file: string, id: string): Promise<void> {
  return enqueue(async () => {
    assertDatasetFileName(file);
    const path = join(dir, file);
    let rawList: unknown[];
    try {
      rawList = parseRawList(await readFile(path, 'utf8'));
    } catch {
      throw new EvalLabNotFoundError(`题库文件不存在：${file}`);
    }
    const next = rawList.map((item) => orderCase(EvalCaseSchema.parse(item)));
    const index = next.findIndex((item) => item.id === id);
    if (index < 0) throw new EvalLabNotFoundError(`题目不存在：${id}`);
    next.splice(index, 1);
    const serialized = stringifyYaml(next);
    const tmp = join(dir, `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}.yaml`);
    await writeFile(tmp, serialized);
    await rename(tmp, path);
  });
}

function parseRawList(raw: string): unknown[] {
  const parsed: unknown = parseYamlDoc(raw);
  if (!Array.isArray(parsed)) throw new Error('题库文件顶层必须是数组');
  return parsed;
}
