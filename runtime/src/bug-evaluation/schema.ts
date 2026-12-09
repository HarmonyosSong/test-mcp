import type { Client } from '@libsql/client';

/** 旧库补列：CREATE IF NOT EXISTS 不会改已有表结构。 */
async function ensureEvalRunColumns(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(eval_run_records)');
  const names = new Set(info.rows.map((row) => String(row.name)));
  if (!names.has('conversation_id')) {
    await client.execute('ALTER TABLE eval_run_records ADD COLUMN conversation_id TEXT');
  }
  if (!names.has('agent_input')) {
    await client.execute('ALTER TABLE eval_run_records ADD COLUMN agent_input TEXT');
  }
}

/** 评测样本字段：问题描述 / 问题原因 / 保存时间 / 操作者姓名。 */
async function ensureEvalCleanColumns(client: Client): Promise<void> {
  const info = await client.execute('PRAGMA table_info(eval_source_bugs)');
  const names = new Set(info.rows.map((row) => String(row.name)));
  if (!names.has('clean_description')) {
    await client.execute('ALTER TABLE eval_source_bugs ADD COLUMN clean_description TEXT');
  }
  if (!names.has('clean_reason')) {
    await client.execute('ALTER TABLE eval_source_bugs ADD COLUMN clean_reason TEXT');
  }
  if (!names.has('cleaned_at')) {
    await client.execute('ALTER TABLE eval_source_bugs ADD COLUMN cleaned_at TEXT');
  }
  if (!names.has('imported_by_name')) {
    await client.execute('ALTER TABLE eval_source_bugs ADD COLUMN imported_by_name TEXT');
  }
}

/** LibSQL 评测源表 + 多轮记录表；与 product schema 同库。 */
export async function ensureEvalSchema(client: Client): Promise<void> {
  await client.batch([
    `CREATE TABLE IF NOT EXISTS eval_source_bugs (
      bug_id TEXT PRIMARY KEY,
      product_id INTEGER NOT NULL,
      title TEXT NOT NULL,
      status TEXT,
      module_name TEXT,
      assigned_user TEXT,
      resolution TEXT,
      reason TEXT,
      solution_desc TEXT,
      steps TEXT,
      bug_type TEXT,
      feedback_count INTEGER,
      opened_at TEXT,
      source_payload TEXT NOT NULL,
      imported_at TEXT NOT NULL,
      imported_by TEXT,
      imported_by_name TEXT,
      updated_at TEXT NOT NULL,
      clean_description TEXT,
      clean_reason TEXT,
      cleaned_at TEXT
    )`,
    `CREATE INDEX IF NOT EXISTS idx_eval_source_imported_at
      ON eval_source_bugs(imported_at DESC)`,
    `CREATE TABLE IF NOT EXISTS eval_run_records (
      id TEXT PRIMARY KEY,
      bug_id TEXT NOT NULL,
      run_no INTEGER NOT NULL,
      conversation_id TEXT,
      agent_input TEXT,
      eval_status TEXT NOT NULL,
      eval_result TEXT,
      eval_score REAL,
      eval_summary TEXT,
      eval_error TEXT,
      started_at TEXT,
      finished_at TEXT,
      created_at TEXT NOT NULL,
      created_by TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (bug_id, run_no),
      FOREIGN KEY (bug_id) REFERENCES eval_source_bugs(bug_id) ON DELETE CASCADE
    )`,
    `CREATE INDEX IF NOT EXISTS idx_eval_run_bug_created
      ON eval_run_records(bug_id, created_at DESC)`,
  ]);
  await ensureEvalRunColumns(client);
  await ensureEvalCleanColumns(client);
  await client.execute({
    sql: `INSERT INTO runtime_schema (name, version, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(name) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at`,
    args: ['eval-data', 5, new Date().toISOString()],
  });
}
