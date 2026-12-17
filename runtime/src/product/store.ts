import { createHash } from "node:crypto";

import type { Client } from "@libsql/client";

import { ensureProductSchema } from "../migration/legacy.js";
import {
  ChatMessageSchema,
  ConversationRecordSchema,
  RepositoryRecordSchema,
  RepositorySnapshotSchema,
  type ChatMessage,
  type ConversationRecord,
  type RepositoryRecord,
  type RepositorySnapshot,
} from "../domain/schemas.js";

type ProductEntity = "conversation" | "repository" | "snapshot";

const tableByEntity: Record<ProductEntity, string> = {
  conversation: "product_conversations",
  repository: "product_repositories",
  snapshot: "product_snapshots",
};

function digest(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function toData(value: unknown): string {
  return JSON.stringify(value);
}

function parseData<T>(value: unknown): T {
  if (typeof value !== "string")
    throw new Error("product record data is not text");
  return JSON.parse(value) as T;
}

export class ProductNotFoundError extends Error {}

/** CAS 写冲突：携带当前最新记录与 hash，调用方据此重施加增量后重试。 */
export class ConversationWriteConflictError extends Error {
  constructor(
    message: string,
    public readonly latest: { record: ConversationRecord; recordHash: string },
  ) {
    super(message);
  }
}

export class ProductConflictError extends Error {}

export interface ConversationSummary {
  id: string;
  title: string;
  channel: 'web' | 'yach_im';
  eval_bug_id: string | null;
  repository_name: string | null;
  message_count: number;
  updated_at: string;
}

export class ProductStore {
  private ready: Promise<void> | undefined;

  constructor(private readonly client: Client) {}

  async initialize(): Promise<void> {
    this.ready ??= (async () => {
      await ensureProductSchema(this.client);
      await this.repairInterruptedConversations();
    })();
    await this.ready;
  }

  async listConversations(): Promise<ConversationSummary[]> {
    await this.initialize();
    const result = await this.client.execute(
      "SELECT data FROM product_conversations ORDER BY updated_at DESC",
    );
    return result.rows.map((row) => {
      const conversation = ConversationRecordSchema.parse(
        parseData<unknown>(row.data),
      );
      return {
        id: conversation.id,
        title: conversation.title,
        channel: conversation.channel ?? 'web',
        eval_bug_id: conversation.eval_bug_id ?? null,
        repository_name: conversation.repository_name,
        message_count: conversation.messages.length,
        updated_at: conversation.updated_at,
      };
    });
  }

  /**
   * 全量会话原始 data（解析后对象）——快照 GC 使用索引反推等运维扫描用；
   * 不走 schema parse（容忍旧数据缺字段，GC 只做字段存在性提取）。
   */
  async listConversationData(): Promise<unknown[]> {
    await this.initialize();
    const result = await this.client.execute("SELECT data FROM product_conversations");
    return result.rows.map((row) => parseData<unknown>(row.data));
  }

  async getConversation(id: string): Promise<ConversationRecord> {
    await this.initialize();
    const result = await this.client.execute({
      sql: "SELECT data FROM product_conversations WHERE id = ?",
      args: [id],
    });
    const row = result.rows[0];
    if (!row) throw new ProductNotFoundError(`conversation not found: ${id}`);
    return ConversationRecordSchema.parse(parseData<unknown>(row.data));
  }

  /**
   * 读取会话连同持久化 hash：CAS 写通道（saveConversationCAS）的读取侧。
   * hash 是服务端 digest(data) 的存储值，调用方不得自行重算（zod parse 注入默认值
   * 的历史记录重算会不一致）。
   */
  async getConversationWithHash(
    id: string,
  ): Promise<{ record: ConversationRecord; recordHash: string }> {
    await this.initialize();
    const result = await this.client.execute({
      sql: "SELECT data, record_hash FROM product_conversations WHERE id = ?",
      args: [id],
    });
    const row = result.rows[0];
    if (!row) throw new ProductNotFoundError(`conversation not found: ${id}`);
    return {
      record: ConversationRecordSchema.parse(parseData<unknown>(row.data)),
      recordHash: String(row.record_hash),
    };
  }

  /**
   * Compare-and-swap 写：纯 UPDATE WHERE id+hash，rowsAffected=0 抛
   * ConversationWriteConflictError（携带最新记录）。**禁止回退 INSERT**——
   * 已删会话不得被在途写者复活（删除的 409 检查只缩窗口，本语义是主机制）。
   */
  async saveConversationCAS(
    conversation: ConversationRecord,
    expectedHash: string,
  ): Promise<{ record: ConversationRecord; recordHash: string }> {
    await this.initialize();
    const parsed = ConversationRecordSchema.parse(conversation);
    const data = toData(parsed);
    const nextHash = digest(data);
    const result = await this.client.execute({
      sql: `UPDATE product_conversations SET data = ?, record_hash = ?, updated_at = ?
            WHERE id = ? AND record_hash = ?`,
      args: [data, nextHash, parsed.updated_at, parsed.id, expectedHash],
    });
    if (result.rowsAffected === 0) {
      let latest: { record: ConversationRecord; recordHash: string };
      try {
        latest = await this.getConversationWithHash(parsed.id);
      } catch (error) {
        if (error instanceof ProductNotFoundError) {
          throw new ConversationWriteConflictError(
            `会话已删除或不存在，拒绝在途写者复活: ${parsed.id}`,
            { record: parsed, recordHash: expectedHash },
          );
        }
        throw error;
      }
      throw new ConversationWriteConflictError(
        `会话写冲突（record_hash 已变化）: ${parsed.id}`,
        latest,
      );
    }
    return { record: parsed, recordHash: nextHash };
  }

  /** 全量会话记录（含消息）：仅供内部统计聚合用（如问题归档正确率），量级小不分页。 */
  async listConversationRecords(): Promise<ConversationRecord[]> {
    await this.initialize();
    const result = await this.client.execute(
      "SELECT data FROM product_conversations ORDER BY updated_at DESC",
    );
    return result.rows.map((row) =>
      ConversationRecordSchema.parse(parseData<unknown>(row.data)),
    );
  }

  async saveConversation(
    conversation: ConversationRecord,
  ): Promise<ConversationRecord> {
    await this.initialize();
    return this.saveConversationReady(conversation);
  }

  private async saveConversationReady(
    conversation: ConversationRecord,
  ): Promise<ConversationRecord> {
    const parsed = ConversationRecordSchema.parse(conversation);
    const data = toData(parsed);
    await this.client.execute({
      sql: `INSERT INTO product_conversations (id, data, record_hash, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data = excluded.data,
              record_hash = excluded.record_hash, updated_at = excluded.updated_at`,
      args: [parsed.id, data, digest(data), parsed.updated_at],
    });
    return parsed;
  }

  async createConversation(
    input: Partial<ConversationRecord> = {},
  ): Promise<ConversationRecord> {
    const conversation = ConversationRecordSchema.parse({
      ...input,
      messages: input.messages ?? [],
      messages_state: input.messages_state ?? [],
      evidence_state: input.evidence_state ?? {},
    });
    return this.saveConversation(conversation);
  }

  async deleteConversation(id: string): Promise<void> {
    await this.initialize();
    const result = await this.client.execute({
      sql: "DELETE FROM product_conversations WHERE id = ?",
      args: [id],
    });
    if (result.rowsAffected !== 1)
      throw new ProductNotFoundError(`conversation not found: ${id}`);
  }

  async listRepositories(): Promise<RepositoryRecord[]> {
    await this.initialize();
    const result = await this.client.execute(
      "SELECT data FROM product_repositories ORDER BY data",
    );
    return result.rows.map((row) =>
      RepositoryRecordSchema.parse(parseData<unknown>(row.data)),
    );
  }

  async getRepository(id: string): Promise<RepositoryRecord> {
    const records = await this.listRepositories();
    const record = records.find((item) => item.id === id);
    if (!record) throw new ProductNotFoundError(`repository not found: ${id}`);
    return record;
  }

  async saveRepository(
    repository: RepositoryRecord,
  ): Promise<RepositoryRecord> {
    await this.initialize();
    const parsed = RepositoryRecordSchema.parse(repository);
    const data = toData(parsed);
    await this.client.execute({
      sql: `INSERT INTO product_repositories (id, data, record_hash, updated_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data = excluded.data,
              record_hash = excluded.record_hash, updated_at = excluded.updated_at`,
      args: [parsed.id, data, digest(data), parsed.updated_at],
    });
    return parsed;
  }

  async saveSnapshot(
    snapshot: RepositorySnapshot,
  ): Promise<RepositorySnapshot> {
    await this.initialize();
    const parsed = RepositorySnapshotSchema.parse(snapshot);
    const data = toData(parsed);
    const id = `${parsed.repository_id}:${parsed.resolved_commit}`;
    await this.client.execute({
      sql: `INSERT INTO product_snapshots (id, data, record_hash, created_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET data = excluded.data,
              record_hash = excluded.record_hash, created_at = excluded.created_at`,
      args: [id, data, digest(data), parsed.created_at],
    });
    return parsed;
  }

  async getSnapshot(
    repositoryId: string,
    commit: string,
  ): Promise<RepositorySnapshot> {
    await this.initialize();
    const result = await this.client.execute({
      sql: "SELECT data FROM product_snapshots WHERE id = ?",
      args: [`${repositoryId}:${commit}`],
    });
    const row = result.rows[0];
    if (!row)
      throw new ProductNotFoundError(
        `snapshot not found: ${repositoryId}:${commit}`,
      );
    return RepositorySnapshotSchema.parse(parseData<unknown>(row.data));
  }

  private async repairInterruptedConversations(): Promise<void> {
    const result = await this.client.execute(
      "SELECT data FROM product_conversations",
    );
    for (const row of result.rows) {
      const conversation = ConversationRecordSchema.parse(
        parseData<unknown>(row.data),
      );
      // 人工审批流（waiting_confirmation）已随编排层退役：代码不再写入该状态，
      // 历史遗留一律按中断修复。
      const hasStreaming = conversation.messages.some(
        (message) => message.status === "streaming",
      );
      const wasInterrupted =
        hasStreaming ||
        conversation.run_state === "running" ||
        conversation.run_state === "waiting_confirmation";
      if (!wasInterrupted) continue;
      const messages = conversation.messages.map((message) => {
        if (message.status !== "streaming") return message;
        return ChatMessageSchema.parse({
          ...message,
          status: "failed",
          error: "回复中断：服务重启前未完成",
          ...(message.investigation && { investigation: {
            ...message.investigation, validation: "interrupted", verdict: null,
            gaps: [...message.investigation.gaps, "服务重启，调查未完成"],
          } }),
          content: "",
          steps: message.steps.map((step) =>
            step.status === "running"
              ? {
                  ...step,
                  status: "failed",
                  summary: "服务重启前工具调用中断，结果未知",
                }
              : step,
          ),
          report: null,
        });
      });
      await this.saveConversationReady({
        ...conversation,
        messages,
        run_state: "failed",
      });
    }
  }

  async close(): Promise<void> {
    await this.client.close();
  }
}

export function messageWithStatus(
  message: ChatMessage,
  status: ChatMessage["status"],
  patch: Partial<ChatMessage> = {},
): ChatMessage {
  return ChatMessageSchema.parse({ ...message, ...patch, status });
}

export { tableByEntity };
