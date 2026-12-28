import type { Agent } from "@mastra/core/agent";
import { recordRoundThinking } from "../../observability/conversation-span-file-exporter.js";
import { closePendingToolEvents, isToolResultError, truncate, type DiagnosisStreamEvent } from "./types.js";
import { summarizeToolArguments } from "../source-binding.js";
import type { RoundModelUsage } from "../model-usage.js";
import type { ToolEvent } from "../../domain/schemas.js";
import type { TurnDeps } from "./deps.js";

export function serializeToolError(error: unknown): { name: string; message: string } {
  if (error instanceof Error) return { name: error.name || "Error", message: error.message || String(error) };
  if (error && typeof error === "object") {
    const record = error as { name?: unknown; message?: unknown };
    const name = typeof record.name === "string" && record.name ? record.name : "Error";
    const message = typeof record.message === "string" && record.message ? record.message : JSON.stringify(error);
    return { name, message: message || "工具执行失败" };
  }
  return { name: "Error", message: String(error ?? "工具执行失败") };
}

export interface ModelStreamConsumption {
  bufferedText: string;
  lastStepInputTokens: number | null;
  lastStepCacheReadTokens: number | null;
}

export interface ConsumeModelStreamOptions {
  deps: TurnDeps;
  usage: RoundModelUsage;
  watermark: { inputTokens: number | null; cacheReadTokens: number | null; wasAborted: boolean };
  onModelToolCall: (id: string, name: string, args: Record<string, unknown>) => void;
  onToolResult: (result: {
    id: string; name: string; args: Record<string, unknown>;
    value: unknown; isError: boolean; kind: "result" | "error";
  }) => void;
}

export async function* consumeModelStream(
  output: Awaited<ReturnType<Agent["stream"]>>,
  options: ConsumeModelStreamOptions,
): AsyncGenerator<DiagnosisStreamEvent, ModelStreamConsumption> {
  const { deps } = options;
  let bufferedText = "";
  let stepStart = 0;
  const thinkingSteps: string[] = [];
const usagePromise = output.usage.catch(() => null);
try {
    for await (const chunk of output.fullStream) {
        if (chunk.type === "step-start") {
            stepStart = bufferedText.length;
            (deps.counters.modelRequests)
                += 1;
            thinkingSteps.push("");
        }
        else if (chunk.type === "reasoning-delta") {
            if (thinkingSteps.length === 0)
                thinkingSteps.push("");
            thinkingSteps[thinkingSteps.length - 1] += (chunk.payload as {
                text?: string;
            }).text ?? "";
        }
        else if (chunk.type === "text-delta") {
            bufferedText += chunk.payload.text;
        }
        else if (chunk.type === "tool-call") {
            // 只保留最终回答步骤；在调用工具之前发出的过渡语不进入报告与判定校验。
            bufferedText = bufferedText.slice(0, stepStart);
            (deps.counters.attempted)
                += 1;
            if (chunk.payload.args === undefined)
                deps.guard.stats.blocked += 1;
            const args = (chunk.payload.args ?? {}) as Record<string, unknown>;
            (deps.modelToolArgs).set(chunk.payload.toolCallId, args);
            if ((deps.steps).has(chunk.payload.toolCallId)) {
                (deps.counters.failed)
                    += 1;
                throw new Error("模型返回了重复的工具调用 ID");
            }
            options.onModelToolCall(chunk.payload.toolCallId, chunk.payload.toolName, args);
            const event: ToolEvent = {
                id: chunk.payload.toolCallId,
                tool: chunk.payload.toolName,
                status: "running",
                summary: `调用 ${chunk.payload.toolName}`,
                arguments_summary: summarizeToolArguments(chunk.payload.toolName, args),
                result_summary: null,
                duration_ms: null,
                created_at: new Date().toISOString(),
            };
            (deps.steps).set(event.id, event);
            (deps.toolStartedAt).set(event.id, Date.now());
            (deps.input).onToolTrace?.({ phase: 'request', call_id: event.id, tool: event.tool, arguments: args, created_at: event.created_at });
            yield { type: "tool-start", event };
        }
        else if (chunk.type === "tool-result") {
            const prior = (deps.steps).get(chunk.payload.toolCallId);
            if (!prior || prior.status !== "running") {
                (deps.counters.failed)
                    += 1;
                throw new Error("收到没有匹配调用的工具结果");
            }
            if (chunk.payload.isError)
                (deps.counters.failed)
                    += 1;
            const observed = chunk.payload.result;
            const modelArgs = (deps.modelToolArgs).get(chunk.payload.toolCallId) ?? {};
            const isError = chunk.payload.isError === true || isToolResultError(observed);
            if (isToolResultError(observed) && !chunk.payload.isError)
                (deps.counters.failed)
                    += 1;
            options.onToolResult({
                id: chunk.payload.toolCallId, name: prior.tool, args: modelArgs,
                value: observed, isError, kind: "result",
            });
            const event: ToolEvent = {
                ...prior,
                status: isError ? "failed" : "completed",
                result_summary: truncate(observed),
                duration_ms: Math.max(0, Date.now() - ((deps.toolStartedAt).get(prior.id) ?? Date.now())),
            };
            (deps.steps).set(event.id, event);
            (deps.toolStartedAt).delete(prior.id);
            (deps.input).onToolTrace?.({
                phase: 'response', call_id: event.id, tool: event.tool, status: isError ? 'failed' : 'completed',
                result: observed, duration_ms: event.duration_ms, created_at: new Date().toISOString(),
            });
            yield { type: "tool-end", event, evidence_state: (deps.registry).snapshot() };
        }
        else if (chunk.type === "tool-error") {
            (deps.counters.failed)
                += 1;
            const prior = (deps.steps).get(chunk.payload.toolCallId);
            if (!prior || prior.status !== "running")
                throw new Error("收到没有匹配调用的工具错误");
            options.onToolResult({
                id: chunk.payload.toolCallId, name: prior.tool,
                args: (deps.modelToolArgs).get(chunk.payload.toolCallId) ?? {},
                value: chunk.payload.error, isError: true, kind: "error",
            });
            const serializedError = serializeToolError(chunk.payload.error);
            const event: ToolEvent = {
                ...prior,
                status: "failed",
                result_summary: truncate(serializedError),
                duration_ms: Math.max(0, Date.now() - ((deps.toolStartedAt).get(prior.id) ?? Date.now())),
            };
            (deps.steps).set(event.id, event);
            (deps.toolStartedAt).delete(prior.id);
            (deps.input).onToolTrace?.({
                phase: 'response', call_id: event.id, tool: event.tool, status: 'failed',
                result: null, error: serializedError, duration_ms: event.duration_ms, created_at: new Date().toISOString(),
            });
            yield { type: "tool-end", event, evidence_state: (deps.registry).snapshot() };
        }
        else if (chunk.type === "abort") {
            options.watermark.wasAborted = true;
        }
        else if (chunk.type === "step-finish") {
            // 与 AI 观测 trace 的「上下文快照」同口径：最后一次带用量步骤的输入 tokens。
            const stepUsage = (chunk.payload as {
                output?: {
                    usage?: {
                        inputTokens?: unknown;
                        inputDetails?: {
                            cacheRead?: unknown;
                        };
                        cachedInputTokens?: unknown;
                    };
                };
            }).output?.usage;
            if (typeof stepUsage?.inputTokens === "number" && Number.isFinite(stepUsage.inputTokens)) {
                (options.watermark.inputTokens)
                    = stepUsage.inputTokens;
                // cacheRead 两种形状兼容（与轮聚合处的口径一致）。
                const cacheRead = stepUsage.inputDetails?.cacheRead ?? stepUsage.cachedInputTokens;
                (options.watermark.cacheReadTokens)
                    =
                        typeof cacheRead === "number" && Number.isFinite(cacheRead) ? cacheRead : null;
            }
        }
        else if (chunk.type === "error") {
            throw new Error(truncate(chunk.payload.error, 1000));
        }
    }
}
catch (error) {
    (options.usage).record(null);
    throw error;
}
finally {
    // 每次 agent.stream 对应一条 trace（含出错中断的），思考记录与之严格一一对应。
    recordRoundThinking((deps.input).conversation.id, thinkingSteps);
}
if ((deps.input).abortSignal?.aborted || options.watermark.wasAborted) {
    (options.usage).record(null);
    throw new Error("回复中断：请求已取消");
}
(options.usage).record(await usagePromise);
for (const event of closePendingToolEvents((deps.steps), (deps.toolStartedAt), "工具调用未收到结果")) {
    (deps.counters.failed)
        += 1;
    (deps.input).onToolTrace?.({
        phase: 'response', call_id: event.id, tool: event.tool, status: 'failed',
        result: null, error: "工具调用未收到结果", duration_ms: event.duration_ms, created_at: new Date().toISOString(),
    });
    yield { type: "tool-end", event, evidence_state: (deps.registry).snapshot() };
}

  return { bufferedText, lastStepInputTokens: options.watermark.inputTokens, lastStepCacheReadTokens: options.watermark.cacheReadTokens };
}
