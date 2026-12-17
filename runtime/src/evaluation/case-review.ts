import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { updateCaseReference } from '../diagnosis/reviewed-cases.js';
import { observedIds, reviewFingerprint } from './reviewed-turn.js';

export const archiveId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/);
export const reviewFields = z.object({
  outcome: z.enum(['confirmed', 'uncertain', 'rejected']),
  root_cause: z.string().trim().min(1),
  evidence_ids: z.array(z.string().trim().min(1)),
  diagnosis: z.enum(['correct', 'incorrect', 'unrated']).optional(),
});
export const savedReview = reviewFields.extend({
  reviewer: z.string().trim().min(1),
  reviewed_at: z.string().datetime({ offset: true }),
});

export class ReviewConflict extends Error {}
export class ReviewInvalid extends Error {}

export async function readArchive(path: string) {
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new ReviewInvalid('归档文件类型或大小不符合要求');
    const bytes = await handle.readFile();
    const value = JSON.parse(bytes.toString('utf8'));
    if (!value || typeof value.id !== 'string' || !value.message) throw new ReviewInvalid('归档内容不完整');
    return { value, revision: createHash('sha256').update(bytes).digest('hex') };
  } finally {
    await handle.close();
  }
}

// Serialize writers across the CLI and HTTP server. Keep the original archive
// readable until the replacement is ready, including during knowledge validation.
export async function withCaseEdit<T>(path: string, edit: () => Promise<T>) {
  const lock = path + '.edit';
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new ReviewConflict('案例正在编辑，请稍后重试');
    throw error;
  }
  try {
    return await edit();
  } finally {
    await rmdir(lock);
  }
}

export async function atomicJson(path: string, value: unknown) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temporary, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

export async function reviewCase(path: string, input: {
  outcome: string; rootCause: string; reviewer: string; evidenceIds: string[];
  diagnosis?: 'correct' | 'incorrect' | 'unrated'; revision?: string;
}): Promise<void> {
  await withCaseEdit(path, async () => {
    const { value, revision } = await readArchive(path);
    if (input.revision !== undefined && input.revision !== revision) {
      throw new ReviewConflict('案例已更新，请重新打开核对');
    }
    if (!input.reviewer.trim() || !input.rootCause.trim()) throw new ReviewInvalid('必须填写复核人和结论理由');
    const observed = observedIds(value);
    if (input.evidenceIds.some(id => !observed.has(id))) throw new ReviewInvalid('证据 ID 必须来自已校验报告的源码或日志观测');
    if (input.outcome === 'confirmed' && !input.evidenceIds.length) throw new ReviewInvalid('确认根因必须关联实际观测证据');
    if (input.outcome !== 'confirmed' && input.diagnosis && input.diagnosis !== 'unrated') {
      throw new ReviewInvalid('根因尚未确认，不能判定原回答是否正确');
    }
    const before = reviewFingerprint(value);
    value.review = savedReview.parse({
      outcome: input.outcome, root_cause: input.rootCause, reviewer: input.reviewer,
      evidence_ids: [...new Set(input.evidenceIds)], reviewed_at: new Date().toISOString(),
      diagnosis: input.diagnosis,
    });
    if (before !== reviewFingerprint(value) || input.outcome !== 'confirmed') {
      value.knowledge_entry = null;
      delete value.linked_at;
    }
    await atomicJson(path, value);
    await updateCaseReference(path, value);
  });
}
