import { mkdir, readFile, readdir } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';

import { loadRuntimeConfig } from '../config.js';
import { createRuntimeDatabase } from '../migration/legacy.js';
import { archiveDiagnosisCase } from '../observability/cases.js';
import { ProductStore } from '../product/store.js';
import { atomicJson, withCaseEdit } from './case-review.js';
export { reviewCase } from './case-review.js';

type CaseFile = Record<string, any>;

async function readCase(path: string): Promise<CaseFile> {
  const value = JSON.parse(await readFile(path, 'utf8'));
  if (!value || typeof value !== 'object' || typeof value.id !== 'string' || !value.message) throw new Error('invalid diagnosis case file');
  return value;
}

function casePath(path: string, directory: string): string {
  const resolved = resolve(directory, path);
  const relativePath = relative(resolve(directory), resolved);
  if (!relativePath || relativePath.startsWith('..') || relativePath.includes('/')) throw new Error('case must be a JSON file directly inside the case directory');
  return resolved;
}

export async function listCases(directory: string): Promise<Array<{ id: string; outcome: string; knowledge_entry: string }>> {
  await mkdir(directory, { recursive: true });
  const rows = [];
  for (const name of (await readdir(directory)).filter((value) => value.endsWith('.json')).sort()) {
    const value = await readCase(join(directory, name));
    rows.push({ id: value.id, outcome: value.review?.outcome ?? 'pending', knowledge_entry: value.knowledge_entry ?? '未提炼' });
  }
  return rows;
}

export async function captureCase(config: ReturnType<typeof loadRuntimeConfig>, conversationId: string, messageId: string, directory: string): Promise<string> {
  const database = createRuntimeDatabase(config);
  const store = new ProductStore(database);
  try {
    const conversation = await store.getConversation(conversationId);
    return await archiveDiagnosisCase(directory, conversation, messageId);
  } finally {
    await store.close();
  }
}

export async function linkCase(path: string, name: string): Promise<void> {
  return withCaseEdit(path, async () => {
    const value = await readCase(path);
    if (value.review?.outcome !== 'confirmed') throw new Error('只有确认案例可标记知识点');
    if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error('knowledge_entry 必须为 kebab-case 标识');
    value.knowledge_entry = name;
    value.linked_at = new Date().toISOString();
    await atomicJson(path, value);
  });
}

export function resolveCasePath(path: string, directory: string): string { return casePath(path, directory); }
