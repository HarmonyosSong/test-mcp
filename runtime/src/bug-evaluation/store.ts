import { randomUUID } from 'node:crypto';

import type { Client } from '@libsql/client';

import { ensureEvalSchema } from './schema.js';
import {
  openedAtFromMs,
  zeusDetailUrl,
} from './zeus.js';
import type {
  EvalCaseListItem,
  EvalRunRecord,
  EvalRunResult,
  EvalRunStatus,
  EvalSourceBug,
  ManualEvalCaseInput,
  ZeusOnlineBugRow,
} from './types.js';

const MANUAL_SOURCE_MARKER = '"manual":true';

export function isManualSourceBug(bug: Pick<EvalSourceBug, 'bug_id' | 'source_payload'>): boolean {
  return bug.bug_id.startsWith('manual-') || bug.source_payload.includes(MANUAL_SOURCE_MARKER);
}

export function toPublicEvalCase(bug: EvalSourceBug): Omit<EvalCaseListItem, 'latest_run'> {
  const { source_payload: _payload, ...rest } = bug;
  const manual = isManualSourceBug(bug);
  return {
    ...rest,
    manual,
    zeus_detail_url: manual ? '' : zeusDetailUrl(bug.bug_id),
  };
}

function toCaseListItem(
  item: EvalSourceBug,
  latest: EvalRunRecord | null,
): EvalCaseListItem {
  return {
    ...toPublicEvalCase(item),
    latest_run: latest
      ? {
          id: latest.id,
          run_no: latest.run_no,
          eval_status: latest.eval_status,
          eval_result: latest.eval_result,
          eval_score: latest.eval_score,
          finished_at: latest.finished_at,
          created_at: latest.created_at,
        }
      : null,
  };
}

export class EvalConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalConflictError';
  }
}

export class EvalNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalNotFoundError';
  }
}

function asText(value: unknown): string | null {
  if (value == null) return null;
  const text = String(value);
  return text.length > 0 ? text : null;
}

function asNumber(value: unknown): number | null {
  if (value == null || value === '') return null;
  const num = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(num) ? num : null;
}

function mapSourceRow(row: Record<string, unknown>): EvalSourceBug {
  return {
    bug_id: String(row.bug_id),
    product_id: Number(row.product_id),
    title: String(row.title ?? ''),
    status: asText(row.status),
    module_name: asText(row.module_name),
    assigned_user: asText(row.assigned_user),
    resolution: asText(row.resolution),
    reason: asText(row.reason),
    solution_desc: asText(row.solution_desc),
    steps: asText(row.steps),
    bug_type: asText(row.bug_type),
    feedback_count: asNumber(row.feedback_count),
    opened_at: asText(row.opened_at),
    source_payload: String(row.source_payload ?? '{}'),
    imported_at: String(row.imported_at),
    imported_by: asText(row.imported_by),
    imported_by_name: asText(row.imported_by_name),
    updated_at: String(row.updated_at),
    clean_description: asText(row.clean_description),
    clean_reason: asText(row.clean_reason),
    cleaned_at: asText(row.cleaned_at),
  };
}

function mapRunRow(row: Record<string, unknown>): EvalRunRecord {
  return {
    id: String(row.id),
    bug_id: String(row.bug_id),
    run_no: Number(row.run_no),
    conversation_id: asText(row.conversation_id),
    agent_input: asText(row.agent_input),
    eval_status: String(row.eval_status) as EvalRunStatus,
    eval_result: (asText(row.eval_result) as EvalRunResult | null),
    eval_score: asNumber(row.eval_score),
    eval_summary: asText(row.eval_summary),
    eval_error: asText(row.eval_error),
    started_at: asText(row.started_at),
    finished_at: asText(row.finished_at),
    created_at: String(row.created_at),
    created_by: asText(row.created_by),
    updated_at: String(row.updated_at),
  };
}

export class EvalUnprocessableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'EvalUnprocessableError';
  }
}

export class EvalStore {
  private ready: Promise<void> | undefined;

  constructor(private readonly client: Client) {}

  async initialize(): Promise<void> {
    this.ready ??= ensureEvalSchema(this.client);
    await this.ready;
  }

  async listImportedBugIds(): Promise<Set<string>> {
    await this.initialize();
    const result = await this.client.execute('SELECT bug_id FROM eval_source_bugs');
    return new Set(result.rows.map((row) => String(row.bug_id)));
  }

  async getSourceBug(bugId: string): Promise<EvalSourceBug | null> {
    await this.initialize();
    const result = await this.client.execute({
      sql: 'SELECT * FROM eval_source_bugs WHERE bug_id = ?',
      args: [bugId],
    });
    const row = result.rows[0];
    return row ? mapSourceRow(row as unknown as Record<string, unknown>) : null;
  }

  async importBug(
    row: ZeusOnlineBugRow,
    options: {
      productId: number;
      importedBy: string | null;
      importedByName?: string | null;
    },
  ): Promise<EvalSourceBug> {
    await this.initialize();
    const bugId = String(row.id);
    const existing = await this.getSourceBug(bugId);
    if (existing) throw new EvalConflictError(`已入库: ${bugId}`);

    const now = new Date().toISOString();
    const title = asText(row.title) || `bug-${bugId}`;
    const openedAt = openedAtFromMs(
      typeof row.openedDate === 'number' ? row.openedDate : asNumber(row.openedDate) ?? undefined,
    );
    const record: EvalSourceBug = {
      bug_id: bugId,
      product_id: options.productId,
      title,
      status: asText(row.status),
      module_name: asText(row.moduleName),
      assigned_user: asText(row.assignedUser),
      resolution: asText(row.resolution),
      reason: asText(row.reason),
      solution_desc: asText(row.solutionDesc),
      steps: asText(row.steps),
      bug_type: asText(row.type),
      feedback_count: asNumber(row.feedbackCount),
      opened_at: openedAt,
      source_payload: JSON.stringify(row),
      imported_at: now,
      imported_by: options.importedBy,
      imported_by_name: asText(options.importedByName) || asText(options.importedBy),
      updated_at: now,
      clean_description: null,
      clean_reason: null,
      cleaned_at: null,
    };

    await this.client.execute({
      sql: `INSERT INTO eval_source_bugs (
        bug_id, product_id, title, status, module_name, assigned_user, resolution,
        reason, solution_desc, steps, bug_type, feedback_count, opened_at,
        source_payload, imported_at, imported_by, imported_by_name, updated_at,
        clean_description, clean_reason, cleaned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        record.bug_id,
        record.product_id,
        record.title,
        record.status,
        record.module_name,
        record.assigned_user,
        record.resolution,
        record.reason,
        record.solution_desc,
        record.steps,
        record.bug_type,
        record.feedback_count,
        record.opened_at,
        record.source_payload,
        record.imported_at,
        record.imported_by,
        record.imported_by_name,
        record.updated_at,
        record.clean_description,
        record.clean_reason,
        record.cleaned_at,
      ],
    });
    return record;
  }

  /** 手动录入评测样本，自动生成 bug_id。 */
  async createManualBug(
    input: ManualEvalCaseInput,
    options: {
      productId: number;
      importedBy: string | null;
      importedByName?: string | null;
    },
  ): Promise<EvalSourceBug> {
    await this.initialize();
    const title = input.title.trim();
    const description = input.description.trim();
    const reason = input.reason.trim();
    if (!title) throw new EvalUnprocessableError('标题不能为空');
    if (!description) throw new EvalUnprocessableError('问题描述不能为空');
    if (!reason) throw new EvalUnprocessableError('问题原因不能为空');

    const now = new Date().toISOString();
    const bugId = `manual-${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const record: EvalSourceBug = {
      bug_id: bugId,
      product_id: options.productId,
      title,
      status: null,
      module_name: asText(input.module_name),
      assigned_user: null,
      resolution: null,
      reason,
      solution_desc: null,
      steps: description,
      bug_type: 'manual',
      feedback_count: null,
      opened_at: now,
      source_payload: JSON.stringify({
        manual: true,
        id: bugId,
        title,
        moduleName: input.module_name ?? null,
        reason,
        steps: description,
      }),
      imported_at: now,
      imported_by: options.importedBy,
      imported_by_name: asText(options.importedByName) || asText(options.importedBy),
      updated_at: now,
      clean_description: description,
      clean_reason: reason,
      cleaned_at: now,
    };

    await this.client.execute({
      sql: `INSERT INTO eval_source_bugs (
        bug_id, product_id, title, status, module_name, assigned_user, resolution,
        reason, solution_desc, steps, bug_type, feedback_count, opened_at,
        source_payload, imported_at, imported_by, imported_by_name, updated_at,
        clean_description, clean_reason, cleaned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        record.bug_id,
        record.product_id,
        record.title,
        record.status,
        record.module_name,
        record.assigned_user,
        record.resolution,
        record.reason,
        record.solution_desc,
        record.steps,
        record.bug_type,
        record.feedback_count,
        record.opened_at,
        record.source_payload,
        record.imported_at,
        record.imported_by,
        record.imported_by_name,
        record.updated_at,
        record.clean_description,
        record.clean_reason,
        record.cleaned_at,
      ],
    });
    return record;
  }

  /** 回填操作者姓名（通讯录解析后持久化）。 */
  async updateImportedByName(bugId: string, name: string): Promise<void> {
    await this.initialize();
    const trimmed = name.trim();
    if (!trimmed) return;
    await this.client.execute({
      sql: `UPDATE eval_source_bugs
            SET imported_by_name = ?, updated_at = ?
            WHERE bug_id = ?`,
      args: [trimmed, new Date().toISOString(), bugId],
    });
  }

  /** 保存评测样本（问题描述 / 问题原因），可多次覆盖。 */
  async saveClean(
    bugId: string,
    input: { description: string; reason: string },
  ): Promise<EvalSourceBug> {
    await this.initialize();
    const existing = await this.getSourceBug(bugId);
    if (!existing) throw new EvalNotFoundError(`未找到已入库记录: ${bugId}`);

    const description = input.description.trim();
    const reason = input.reason.trim();
    if (!description) {
      throw new EvalUnprocessableError('问题描述不能为空');
    }

    const now = new Date().toISOString();
    await this.client.execute({
      sql: `UPDATE eval_source_bugs
            SET clean_description = ?, clean_reason = ?, cleaned_at = ?, updated_at = ?
            WHERE bug_id = ?`,
      args: [description, reason || null, now, now, bugId],
    });
    const updated = await this.getSourceBug(bugId);
    if (!updated) throw new EvalNotFoundError(`未找到已入库记录: ${bugId}`);
    return updated;
  }

  async deleteBug(bugId: string): Promise<void> {
    await this.initialize();
    // 显式删 runs，避免部分环境未开 FK CASCADE。
    await this.client.execute({
      sql: 'DELETE FROM eval_run_records WHERE bug_id = ?',
      args: [bugId],
    });
    const result = await this.client.execute({
      sql: 'DELETE FROM eval_source_bugs WHERE bug_id = ?',
      args: [bugId],
    });
    if (result.rowsAffected !== 1) {
      throw new EvalNotFoundError(`未找到已入库记录: ${bugId}`);
    }
  }

  async listCases(): Promise<EvalCaseListItem[]> {
    await this.initialize();
    const result = await this.client.execute(
      'SELECT * FROM eval_source_bugs ORDER BY imported_at DESC',
    );
    const cases = result.rows.map((row) => mapSourceRow(row as unknown as Record<string, unknown>));
    const items: EvalCaseListItem[] = [];
    for (const item of cases) {
      const latest = await this.getLatestRun(item.bug_id);
      items.push(toCaseListItem(item, latest));
    }
    return items;
  }

  async listRuns(bugId: string): Promise<EvalRunRecord[]> {
    await this.initialize();
    const source = await this.getSourceBug(bugId);
    if (!source) throw new EvalNotFoundError(`未找到已入库记录: ${bugId}`);
    const result = await this.client.execute({
      sql: `SELECT * FROM eval_run_records
            WHERE bug_id = ?
            ORDER BY run_no DESC, created_at DESC`,
      args: [bugId],
    });
    return result.rows.map((row) => mapRunRow(row as unknown as Record<string, unknown>));
  }

  async getLatestRun(bugId: string): Promise<EvalRunRecord | null> {
    await this.initialize();
    const result = await this.client.execute({
      sql: `SELECT * FROM eval_run_records
            WHERE bug_id = ?
            ORDER BY run_no DESC
            LIMIT 1`,
      args: [bugId],
    });
    const row = result.rows[0];
    return row ? mapRunRow(row as unknown as Record<string, unknown>) : null;
  }

  async getRun(runId: string): Promise<EvalRunRecord | null> {
    await this.initialize();
    const result = await this.client.execute({
      sql: 'SELECT * FROM eval_run_records WHERE id = ?',
      args: [runId],
    });
    const row = result.rows[0];
    return row ? mapRunRow(row as unknown as Record<string, unknown>) : null;
  }

  /** 删除单轮评测记录（不删源 bug / 会话）。 */
  async deleteRun(runId: string): Promise<{ bug_id: string; id: string }> {
    await this.initialize();
    const current = await this.getRun(runId);
    if (!current) throw new EvalNotFoundError(`未找到评测记录: ${runId}`);
    await this.client.execute({
      sql: 'DELETE FROM eval_run_records WHERE id = ?',
      args: [runId],
    });
    return { bug_id: current.bug_id, id: current.id };
  }

  /** 新建一轮 running 记录（含 conversation_id / agent_input）。 */
  async createRunningRun(input: {
    bugId: string;
    conversationId: string;
    agentInput: string;
    createdBy: string | null;
  }): Promise<EvalRunRecord> {
    await this.initialize();
    const source = await this.getSourceBug(input.bugId);
    if (!source) throw new EvalNotFoundError(`未找到已入库记录: ${input.bugId}`);
    // 无标准原因也允许开跑；比对打分在收束时按有无标准答案分支。
    const latest = await this.getLatestRun(input.bugId);
    const now = new Date().toISOString();
    const record: EvalRunRecord = {
      id: randomUUID(),
      bug_id: input.bugId,
      run_no: latest ? latest.run_no + 1 : 1,
      conversation_id: input.conversationId,
      agent_input: input.agentInput,
      eval_status: 'running',
      eval_result: null,
      eval_score: null,
      eval_summary: null,
      eval_error: null,
      started_at: now,
      finished_at: null,
      created_at: now,
      created_by: input.createdBy,
      updated_at: now,
    };
    await this.insertRunRow(record);
    return record;
  }

  async updateRun(
    runId: string,
    patch: Partial<
      Pick<
        EvalRunRecord,
        | 'eval_status'
        | 'eval_result'
        | 'eval_score'
        | 'eval_summary'
        | 'eval_error'
        | 'finished_at'
        | 'conversation_id'
      >
    >,
  ): Promise<EvalRunRecord> {
    await this.initialize();
    const current = await this.getRun(runId);
    if (!current) throw new EvalNotFoundError(`未找到评测记录: ${runId}`);
    const updated: EvalRunRecord = {
      ...current,
      ...patch,
      updated_at: new Date().toISOString(),
    };
    await this.client.execute({
      sql: `UPDATE eval_run_records SET
        conversation_id = ?, eval_status = ?, eval_result = ?, eval_score = ?,
        eval_summary = ?, eval_error = ?, finished_at = ?, updated_at = ?
        WHERE id = ?`,
      args: [
        updated.conversation_id,
        updated.eval_status,
        updated.eval_result,
        updated.eval_score,
        updated.eval_summary,
        updated.eval_error,
        updated.finished_at,
        updated.updated_at,
        updated.id,
      ],
    });
    return updated;
  }

  /** 测试辅助：插入任意状态记录。 */
  async insertRunForTests(
    bugId: string,
    partial: Partial<EvalRunRecord> = {},
  ): Promise<EvalRunRecord> {
    await this.initialize();
    const source = await this.getSourceBug(bugId);
    if (!source) throw new EvalNotFoundError(`未找到已入库记录: ${bugId}`);
    const latest = await this.getLatestRun(bugId);
    const now = new Date().toISOString();
    const record: EvalRunRecord = {
      id: partial.id ?? randomUUID(),
      bug_id: bugId,
      run_no: partial.run_no ?? (latest ? latest.run_no + 1 : 1),
      conversation_id: partial.conversation_id ?? null,
      agent_input: partial.agent_input ?? null,
      eval_status: partial.eval_status ?? 'pending',
      eval_result: partial.eval_result ?? null,
      eval_score: partial.eval_score ?? null,
      eval_summary: partial.eval_summary ?? null,
      eval_error: partial.eval_error ?? null,
      started_at: partial.started_at ?? null,
      finished_at: partial.finished_at ?? null,
      created_at: partial.created_at ?? now,
      created_by: partial.created_by ?? null,
      updated_at: partial.updated_at ?? now,
    };
    await this.insertRunRow(record);
    return record;
  }

  private async insertRunRow(record: EvalRunRecord): Promise<void> {
    await this.client.execute({
      sql: `INSERT INTO eval_run_records (
        id, bug_id, run_no, conversation_id, agent_input, eval_status, eval_result, eval_score, eval_summary,
        eval_error, started_at, finished_at, created_at, created_by, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        record.id,
        record.bug_id,
        record.run_no,
        record.conversation_id,
        record.agent_input,
        record.eval_status,
        record.eval_result,
        record.eval_score,
        record.eval_summary,
        record.eval_error,
        record.started_at,
        record.finished_at,
        record.created_at,
        record.created_by,
        record.updated_at,
      ],
    });
  }
}
