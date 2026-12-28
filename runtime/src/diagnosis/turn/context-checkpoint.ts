import { historyFor } from "./prompt.js";
import { parseFinalEnvelope } from "../final-envelope.js";

export type CheckpointMessage = { role: string; content: unknown; [key: string]: unknown };

const ALLOWED_ROLES = new Set(["user", "assistant", "tool"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function asCheckpointMessage(value: unknown): CheckpointMessage | null {
  if (!isRecord(value) || typeof value.role !== "string" || !ALLOWED_ROLES.has(value.role) || !("content" in value)) {
    return null;
  }
  return value as CheckpointMessage;
}

function hasToolCallPart(msg: CheckpointMessage): boolean {
  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return false;
  return msg.content.some((part) => isRecord(part) && part.type === "tool-call");
}

/**
 * 检查点消息配对完整性：role 仅限 user/assistant/tool，非 tool 开头，
 * 每个 tool-result 的 toolCallId 必须匹配前面未闭合的 assistant tool-call，且结束时无未闭合 tool-call。
 */
export function validateCheckpointPairing(messages: readonly unknown[]): boolean {
  if (!Array.isArray(messages) || !messages.length) return false;
  const pending = new Set<string>();
  for (let i = 0; i < messages.length; i++) {
    const msg = asCheckpointMessage(messages[i]);
    if (!msg) return false;
    if (i === 0 && msg.role === "tool") return false;
    if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (isRecord(part) && part.type === "tool-call") {
          if (typeof part.toolCallId !== "string" || !part.toolCallId) return false;
          pending.add(part.toolCallId);
        }
      }
    } else if (msg.role === "tool") {
      if (!Array.isArray(msg.content) || msg.content.length === 0) return false;
      for (const part of msg.content) {
        if (!isRecord(part) || part.type !== "tool-result" || typeof part.toolCallId !== "string") return false;
        if (!pending.delete(part.toolCallId)) return false;
      }
    }
  }
  return pending.size === 0;
}

function stripProviderOptions(value: unknown): void {
  if (Array.isArray(value)) {
    for (const item of value) stripProviderOptions(item);
    return;
  }
  if (!isRecord(value)) return;
  delete value.providerOptions;
  for (const item of Object.values(value)) stripProviderOptions(item);
}

function cleanJsonMessages(messages: readonly CheckpointMessage[]): CheckpointMessage[] {
  return messages.map((msg) => {
    const cloned = JSON.parse(JSON.stringify(msg)) as CheckpointMessage;
    stripProviderOptions(cloned);
    if (Array.isArray(cloned.content) && (cloned.role === "user" || cloned.role === "assistant")) {
      const parts = cloned.content;
      if (parts.length > 0 && parts.every((p) => isRecord(p) && p.type === "text" && typeof p.text === "string")) {
        cloned.content = parts.map((p) => (p as { text: string }).text).join("");
      }
    }
    if (cloned.role === "assistant" && typeof cloned.content === "string" && cloned.content.includes("diagnosis-meta")) {
      cloned.content = parseFinalEnvelope(cloned.content).displayText;
    }
    return cloned;
  });
}

function messageBytes(msg: CheckpointMessage): number {
  return JSON.stringify(msg).length + 16;
}

/** 按 user 消息边界分组整组裁剪，保证 assistant tool-call 与其 tool 结果永不被拆散、首条必为 user。 */
function trimByGroups(messages: readonly CheckpointMessage[], maxChars: number): CheckpointMessage[] {
  const firstUserIdx = messages.findIndex((m) => m.role === "user");
  if (firstUserIdx < 0) return [];
  const sliced = messages.slice(firstUserIdx);
  const groups: CheckpointMessage[][] = [];
  for (const msg of sliced) {
    if (msg.role === "user" || groups.length === 0) groups.push([msg]);
    else groups[groups.length - 1]!.push(msg);
  }
  let total = groups.reduce((sum, g) => sum + g.reduce((s, m) => s + messageBytes(m), 0), 0);
  while (groups.length > 1 && total > maxChars) {
    const dropped = groups.shift()!;
    total -= dropped.reduce((s, m) => s + messageBytes(m), 0);
  }
  const out = groups.flat();
  return validateCheckpointPairing(out) ? out : [];
}

/**
 * 终稿校验打回后的重试历史：保留本轮真实产生的 assistant tool-call 与 tool 源码结果消息，
 * 避免模型只剩 ev-ID 目录却看不到源码而盲写或重复全量搜索。
 */
function extractCompleteToolBlocks(messages: readonly CheckpointMessage[]): CheckpointMessage[] {
  const out: CheckpointMessage[] = [];
  let cur: CheckpointMessage[] = [];
  let pending = new Set<string>();
  const reset = () => {
    cur = [];
    pending = new Set<string>();
  };
  const flushIfClosed = () => {
    if (cur.length && pending.size === 0) out.push(...cur);
    reset();
  };
  for (const msg of messages) {
    if (msg.role === "assistant" && hasToolCallPart(msg)) {
      if (pending.size > 0) reset();
      cur.push(msg);
      for (const part of msg.content as unknown[]) {
        if (isRecord(part) && part.type === "tool-call" && typeof part.toolCallId === "string") {
          pending.add(part.toolCallId);
        }
      }
      continue;
    }
    if (msg.role === "tool" && cur.length > 0) {
      cur.push(msg);
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (isRecord(part) && part.type === "tool-result" && typeof part.toolCallId === "string") {
            pending.delete(part.toolCallId);
          }
        }
      }
      flushIfClosed();
      continue;
    }
    if (pending.size > 0) reset();
  }
  flushIfClosed();
  return out;
}

export function buildRetryHistory(
  initialHistory: readonly CheckpointMessage[],
  rawModelMessages: unknown[],
  feedback: string,
  maxChars = 160_000,
): CheckpointMessage[] {
  const baseClean = cleanJsonMessages(initialHistory.filter((m) => m.role !== "system").map((m) => ({ ...m })));
  const fallback = () => baseClean.concat([{ role: "user", content: feedback }]);
  try {
    const filtered = rawModelMessages
      .map(asCheckpointMessage)
      .filter((m): m is CheckpointMessage => m !== null && m.role !== "system");
    const cleaned = cleanJsonMessages(filtered);
    let prefix = 0;
    const limit = Math.min(baseClean.length, cleaned.length);
    while (prefix < limit && JSON.stringify(baseClean[prefix]) === JSON.stringify(cleaned[prefix])) prefix += 1;
    const toolBlocks = extractCompleteToolBlocks(cleaned.slice(prefix));
    if (!toolBlocks.length) return fallback();
    const head = baseClean.length ? baseClean : [{ role: "user", content: "本轮任务问题" }];
    const budget = Math.max(maxChars, 160_000);
    const trimmedCore = trimByGroups([...head, ...toolBlocks], budget);
    const candidate = [...(trimmedCore.length ? trimmedCore : head), { role: "user", content: feedback }];
    return validateCheckpointPairing(candidate) ? candidate : fallback();
  } catch {
    return fallback();
  }
}

/** 从流输出对象安全提取压缩器处理后的模型上下文消息（aiV5 ModelMessage[]）。 */
export function modelMessagesOfStreamOutput(output: unknown): unknown[] {
  try {
    const fn = (output as { messageList?: { get?: { all?: { aiV5?: { model?: () => unknown } } } } })
      ?.messageList?.get?.all?.aiV5?.model;
    if (typeof fn !== "function") return [];
    const result = (fn as () => unknown).call((output as { messageList: { get: { all: { aiV5: object } } } }).messageList.get.all.aiV5);
    return Array.isArray(result) ? result : [];
  } catch {
    return [];
  }
}

/**
 * 下一轮模型初始历史：有合法持久检查点则从检查点恢复并追加本轮 user 提问（双轨模型侧）；
 * 否则（老会话 messages_state 为空/格式不兼容）回退到从 UI 完整消息 historyFor 重建。
 */
export function initialModelHistory(
  rawCheckpoint: unknown,
  replay: Parameters<typeof historyFor>[0],
  currentContent: string,
  maxChars: number,
): CheckpointMessage[] {
  if (Array.isArray(rawCheckpoint) && rawCheckpoint.length > 0) {
    const normalized = rawCheckpoint.map(asCheckpointMessage).filter((m): m is CheckpointMessage => m !== null);
    if (normalized.length === rawCheckpoint.length && validateCheckpointPairing(normalized)) {
      const cleaned = cleanJsonMessages(normalized).filter((m) => m.role !== "system");
      const withUser = [...cleaned, { role: "user", content: currentContent }];
      if (validateCheckpointPairing(withUser)) {
        const trimmed = trimByGroups(withUser, maxChars);
        if (trimmed.length) return trimmed;
      }
    }
  }
  return historyFor(replay, currentContent, maxChars).map((m) => ({ role: m.role, content: m.content }));
}

/**
 * 成功终态提交的新压缩检查点：取模型末步真实上下文（含 ev-file 外置指针/检查点摘要与完整 tool 配对），
 * 末尾替换为校验通过的干净 finalText；任何异常都回退为「初始输入历史 + 干净 finalText」，保证配对合法。
 */
export function buildCommittedCheckpoint(
  rawModelMessages: unknown[],
  finalText: string,
  fallbackHistory: readonly CheckpointMessage[],
  maxChars: number,
): CheckpointMessage[] {
  const baseClean = cleanJsonMessages(fallbackHistory.filter((m) => m.role !== "system").map((m) => ({ ...m })));
  const fallback = () => {
    const candidate = [...baseClean, { role: "assistant", content: finalText }];
    const trimmed = trimByGroups(candidate, maxChars);
    return trimmed.length ? trimmed : [{ role: "user", content: "" }, { role: "assistant", content: finalText }];
  };
  try {
    const filtered = rawModelMessages.map(asCheckpointMessage).filter((m): m is CheckpointMessage => m !== null && m.role !== "system");
    if (!filtered.length) return fallback();
    const cleaned = cleanJsonMessages(filtered);
    const lastUserIdx = cleaned.map((m) => m.role).lastIndexOf("user");
    // 只取末条 user（当前提问或末次重试反馈）之后的工具调用/结果段；文本草稿与重试反馈由干净基线替代。
    const afterLastUser = lastUserIdx >= 0 ? cleaned.slice(lastUserIdx + 1) : [];
    const toolSegment = afterLastUser.filter((m) => (m.role === "assistant" && hasToolCallPart(m)) || m.role === "tool");
    const candidate = [...baseClean, ...toolSegment, { role: "assistant", content: finalText }];
    if (!validateCheckpointPairing(candidate)) return fallback();
    const trimmed = trimByGroups(candidate, maxChars);
    return trimmed.length && validateCheckpointPairing(trimmed) ? trimmed : fallback();
  } catch {
    return fallback();
  }
}
