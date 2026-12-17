import { DatabaseSync } from 'node:sqlite';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConversationRecordSchema, type ConversationRecord } from '../../runtime/src/domain/schemas.js';
import { resolveEvalCases } from './dataset.js';
import { auditTurnLogs } from './turn-log-replay.js';

async function main() {
  const root = fileURLToPath(new URL('../../', import.meta.url));
  const data = join(root, '.data/mastra');
  const datasets = join(root, 'eval/datasets');
  const { cases } = await resolveEvalCases(datasets);
  const files = new Set(await readdir(join(datasets, 'fixtures')).catch(error => {
    if (error.code !== 'ENOENT') throw error;
    return [];
  }));
  const db = new DatabaseSync(join(data, 'runtime.db'), {readOnly:true});
  const conversations: ConversationRecord[] = [];
  let invalid = 0;
  try {
    for (const row of db.prepare('SELECT id, data FROM product_conversations').iterate()) {
      try {
        const parsed = ConversationRecordSchema.parse(JSON.parse(String(row.data)));
        if (parsed.id !== row.id) { invalid++; continue; }
        conversations.push(parsed);
      } catch { invalid++; }
    }
  } finally {
    db.close();
  }
  const stats = await auditTurnLogs(conversations, cases.filter(c => !files.has(c.id + '.json')), join(data, 'observability'));
  console.log(JSON.stringify({ conversations:conversations.length, invalid, ...stats }, null, 2));
  if (invalid || !stats.replayed || stats.mismatches) process.exitCode = 1;
}

await main().catch(() => {
  console.error('无法完成历史回放，请检查本地只读数据库和会话追踪文件。');
  process.exitCode = 1;
});
