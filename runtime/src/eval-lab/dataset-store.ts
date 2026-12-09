import { createHash } from 'node:crypto';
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

/**
 * 写路径临时文件命名：不带 .yaml 后缀——kill -9 在 writeFile 与 rename 之间留下的
 * 残留不得被题库目录加载（/\.ya?ml$/ 过滤）当正式题库（重复 id 会卡死全量评测）。
 */
export function datasetTmpFileName(): string {
  return `.tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

/**
 * 读题库原始数组：ENOENT → null（文件不存在，由调用方按场景决定 404 或新建）；
 * YAML 语法错/顶层非数组 → BadRequest「文件损坏」——不得当不存在静默覆盖（手工改坏是现实场景）。
 */
async function readRawListOrNull(path: string, file: string): Promise<unknown[] | null> {
  const bytes = await readBytesOrNull(path);
  return bytes === null ? null : parseRawBytes(bytes, file);
}

/** 读原始文件字节：ENOENT → null，其他错误原样抛出（CAS 与 parse 共用同一份字节）。 */
async function readBytesOrNull(path: string): Promise<Buffer | null> {
  try {
    return await readFile(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw error;
  }
}

/** 字节 → raw 数组：YAML 语法错/顶层非数组 → BadRequest「文件损坏」（与 readRawListOrNull 同语义）。 */
function parseRawBytes(bytes: Buffer, file: string): unknown[] {
  try {
    return parseRawList(bytes.toString('utf8'));
  } catch (error) {
    throw new EvalLabBadRequestError(
      `题库文件损坏：${file}（${(error as Error).message}）——请手工修复或 git 还原后再操作`,
    );
  }
}

/** 文件字节 sha256 hex（ETag/CAS 共用算法）。 */
function hashBytes(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * 队内 CAS（乐观锁）：expectedHash 缺省 = 现行为（向后兼容）；
 * 提供时与队列内刚读到的文件字节 sha256 比对，不一致（含文件不存在）→ 409 冲突。
 * 必须在 enqueue 内执行：队外预检存在 TOCTOU 窗口（检查与排队写之间可落入另一端写操作）。
 */
function assertExpectedHash(bytes: Buffer | null, expectedHash: string | undefined): void {
  if (expectedHash === undefined) return;
  const current = bytes === null ? null : hashBytes(bytes);
  if (current !== expectedHash) {
    throw new EvalLabConflictError('题目已被他人修改，请重取再改');
  }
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
      ...(evalCase.gold.trace && evalCase.gold.trace.length > 0 ? { trace: evalCase.gold.trace } : {}),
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

/**
 * 读题目（GET 单读）：同一份文件字节既产 body（parse）又产 hash（ETag），消除双读竞态。
 * 读失败 → NotFound（现行为）；损坏 YAML 的 parse 错误原样抛出（现行为）。
 */
export async function readCases(dir: string, file: string): Promise<{ cases: EvalCase[]; skipped: Array<{ id: string; reason: string }>; hash: string }> {
  assertDatasetFileName(file);
  let bytes: Buffer;
  try {
    bytes = await readFile(join(dir, file));
  } catch {
    throw new EvalLabNotFoundError(`题库文件不存在：${file}`);
  }
  return { ...parseEvalDataset(bytes.toString('utf8')), hash: hashBytes(bytes) };
}

/**
 * 原始文件字节 sha256 hex（ETag/If-Match 乐观锁的比对基准）；ENOENT → null。
 * 文件名白名单在此再挡一道：不得被穿越路径借道读文件。
 */
export async function fileContentHash(dir: string, file: string): Promise<string | null> {
  assertDatasetFileName(file);
  const bytes = await readBytesOrNull(join(dir, file));
  return bytes === null ? null : hashBytes(bytes);
}

/**
 * 跨文件 id 查重：只比对 raw id（不做全量 schema parse）；损坏的其他文件跳过
 * （它本就炸加载，不阻塞建题）；目标文件自身排除（文件内查重已在 upsertCase 做过）。
 */
async function assertIdUniqueAcrossFiles(dir: string, targetFile: string, id: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(dir);
  } catch (error) {
    // 目录尚不存在（首题创建，mkdir 在写盘时才执行）：无其他文件 = 无冲突。
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw error;
  }
  for (const other of entries.filter((name) => /\.ya?ml$/.test(name) && name !== targetFile)) {
    let rawList: unknown[] | null;
    try {
      rawList = await readRawListOrNull(join(dir, other), other);
    } catch (error) {
      if (error instanceof EvalLabBadRequestError) continue;
      throw error;
    }
    if (!rawList) continue;
    if (rawList.some((item) => (item as { id?: unknown })?.id === id)) {
      throw new EvalLabConflictError(`题目 id 已存在于其他题库文件：${other}（跨文件重复会卡死全量评测）`);
    }
  }
}

/**
 * 建/改题目（originalId 存在 = 按原 id 定位的 PUT；否则 = POST 新建，id 已存在 409）。
 * expectedHash 提供时在队内做 CAS：与当前文件字节不一致 → 409（缺省 = 现行为）。
 */
export async function upsertCase(dir: string, file: string, evalCase: EvalCase, originalId?: string, expectedHash?: string): Promise<void> {
  return enqueue(async () => {
    assertDatasetFileName(file);
    const path = join(dir, file);
    // 同一份字节先做 CAS 再 parse：冲突时不触碰文件，损坏语义（400）保持不变
    const bytes = await readBytesOrNull(path);
    assertExpectedHash(bytes, expectedHash);
    const existing = bytes === null ? null : parseRawBytes(bytes, file);
    if (!existing && originalId) throw new EvalLabNotFoundError(`题库文件不存在：${file}`);
    const rawList = existing ?? [];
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
    // 跨文件 id 查重：loadEvalDatasetDir 遇跨文件重复 id 直接抛错炸全量评测，写入时就要挡。
    await assertIdUniqueAcrossFiles(dir, file, evalCase.id);
    const serialized = stringifyYaml(next);
    // 写前整体校验（含过期跳过逻辑之外的 schema 全量），非法不落盘。
    parseEvalDataset(serialized);
    await mkdir(dir, { recursive: true });
    const tmp = join(dir, datasetTmpFileName());
    await writeFile(tmp, serialized);
    await rename(tmp, path);
  });
}

/** 删题。expectedHash 提供时在队内做 CAS：与当前文件字节不一致 → 409（缺省 = 现行为）。 */
export async function deleteCase(dir: string, file: string, id: string, expectedHash?: string): Promise<void> {
  return enqueue(async () => {
    assertDatasetFileName(file);
    const path = join(dir, file);
    const bytes = await readBytesOrNull(path);
    assertExpectedHash(bytes, expectedHash);
    const rawList = bytes === null ? null : parseRawBytes(bytes, file);
    if (!rawList) throw new EvalLabNotFoundError(`题库文件不存在：${file}`);
    const next = rawList.map((item) => orderCase(EvalCaseSchema.parse(item)));
    const index = next.findIndex((item) => item.id === id);
    if (index < 0) throw new EvalLabNotFoundError(`题目不存在：${id}`);
    next.splice(index, 1);
    const serialized = stringifyYaml(next);
    const tmp = join(dir, datasetTmpFileName());
    await writeFile(tmp, serialized);
    await rename(tmp, path);
  });
}

function parseRawList(raw: string): unknown[] {
  const parsed: unknown = parseYamlDoc(raw);
  if (!Array.isArray(parsed)) throw new Error('题库文件顶层必须是数组');
  return parsed;
}
