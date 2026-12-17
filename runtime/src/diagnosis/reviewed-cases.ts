import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

/**
 * Only publish references to canonical knowledge IDs. Private case text, identifiers,
 * reviewer names and incident logs never enter other conversations.
 */
export async function updateCaseReference(path: string, value: {
  review?: { outcome?: string; evidence_ids?: string[] };
  knowledge_entry?: string;
}): Promise<void> {
  const dir = join(dirname(path), 'reviewed-links');
  const key = createHash('sha256').update(path).digest('hex');
  const destination = join(dir, key + '.json');
  if (value.review?.outcome !== 'confirmed' || !value.review.evidence_ids?.length
      || !value.knowledge_entry || !/^[a-z0-9][a-z0-9-]*$/.test(value.knowledge_entry)) {
    await rm(destination, { force: true });
    return;
  }
  await mkdir(dir, {recursive:true, mode:0o700});
  const temp = destination + '.' + process.pid + '.tmp';
  await writeFile(temp, JSON.stringify(value.knowledge_entry), {mode:0o600});
  await rename(temp, destination);
}

/** Join only after normal cross-domain retrieval, without changing the order or adding evidence. */
export async function withReviewedCases(directory: string, result: unknown): Promise<unknown> {
  if (!result || typeof result !== 'object' || !('hits' in result) || !Array.isArray(result.hits)) return result;
  // Cached retrieval results may contain a hint from an earlier review state.
  // Rebuild it from the current link files on every lookup, including cache hits.
  const baseResult = Object.hasOwn(result, 'case_hints')
    ? Object.fromEntries(Object.entries(result).filter(([key]) => key !== 'case_hints'))
    : result as Record<string, unknown>;
  const ids = new Set<string>();
  for (const hit of baseResult.hits as unknown[]) {
    if (!hit || typeof hit !== 'object') continue;
    const entry = hit as { name?: unknown; references?: unknown };
    if (typeof entry.name === 'string') ids.add(entry.name);
    if (Array.isArray(entry.references)) for (const ref of entry.references) if (typeof ref === 'string') ids.add(ref);
  }
  if (!ids.size) return baseResult;
  const dir = join(directory, 'reviewed-links');
  const names = await readdir(dir).catch(() => []);
  const counts = new Map<string, number>();
  const files = names.filter(name => /^[a-f0-9]{64}\.json$/.test(name));
  for (let index = 0; index < files.length; index += 16) {
    await Promise.all(files.slice(index, index + 16).map(async name => {
      try {
        const id: unknown = JSON.parse(await readFile(join(dir, name), 'utf8'));
        if (typeof id === 'string' && ids.has(id)) counts.set(id, (counts.get(id) ?? 0) + 1);
      } catch { /* A damaged optional reference cannot break knowledge retrieval. */ }
    }));
  }
  const matches = [...ids].filter(id => counts.has(id)).slice(0, 3)
    .map(id => ({ knowledge_entry: id, reviewed_cases: counts.get(id) }));
  return matches.length ? { ...result, case_hints: {
    matches, limitation: '历史复核仅用于寻找判据，次数不代表概率，必须用本次观测验证。' },
  } : baseResult;
}
