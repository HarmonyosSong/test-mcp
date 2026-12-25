import { createHash } from 'node:crypto';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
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
