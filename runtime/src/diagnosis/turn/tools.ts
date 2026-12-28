import { createTool } from "@mastra/core/tools";
import { z } from "zod";
import { ProgressSchema, checkProgress, type Progress } from "../investigation.js";
import { requestNoteSupported } from "../request-evidence.js";
import { assertsIncidentCause, conflictingLogField } from "../incident-evidence.js";
import type { ToolLike } from "./capability.js";
import type { TurnDeps } from "./deps.js";

/** 调查摘要工具：只接受当前有效观测 ID 支撑的事实，不凭用户现象或知识条目写事实。 */
export function createRecordInvestigationTool(deps: TurnDeps): ToolLike {
  return createTool({
    id: "record_investigation",
    description: "更新完整调查摘要。facts 只能写附真实工具 ev-ID 的事实，不能写用户现象、知识条目、ev-user 或空引用。没有工具观测时 facts 传 []。待验证原因填 hypotheses，status=pending 可传 evidence_ids=[]。需要补什么填 gaps，下一步填 next_checks。不含个人信息。",
    inputSchema: ProgressSchema,
    execute: async (notes) => {
      const valid = (part: Progress) => checkProgress(part, (id) => deps.registry.get(id), deps.input.conversation);
      const supported = (item: Progress["facts"][number] | Progress["hypotheses"][number]) => {
        if ("status" in item && item.status === "pending") return true;
        if (deps.unresolvedAttempt() && (assertsIncidentCause(item.text) || ("status" in item && item.status === "supported"))) return false;
        const entries = item.evidence_ids.map((id) => deps.registry.get(id)!).filter(Boolean);
        if (deps.missingIncident && entries.every((entry) => entry.kind === "source")
          && (assertsIncidentCause(item.text) || ("status" in item && item.status === "supported"))) return false;
        if (deps.targetRequests.length && conflictingLogField(item.text, entries)) return false;
        return requestNoteSupported(item, deps.targetRequests, (id) => deps.registry.get(id));
      };
      const facts = notes.facts.filter((fact) => valid({ ...notes, facts: [fact], hypotheses: [] })
        && supported(fact));
      const hypotheses = notes.hypotheses.filter((item) => valid({ ...notes, facts: [], hypotheses: [item] })
        && supported(item));
      const excluded = notes.facts.length + notes.hypotheses.length - facts.length - hypotheses.length;
      deps.counters.excludedClaims += excluded;
      if (excluded && !facts.length && !hypotheses.length && !notes.gaps.length && !notes.next_checks.length) {
        return { isError: true, message: "未保存。事实、支持或排除的候选须引用当前有效工具观测。明确列出请求编号时，逐个引用对应的现场记录。" };
      }
      deps.progress = { ...notes, facts, hypotheses };
      deps.counters.progressUpdates += 1;
      deps.updateProgress();
      return {
        status: excluded ? "partial" : "recorded",
        facts: facts.length,
        hypotheses: hypotheses.length,
        excluded,
        ...(excluded ? { limitation: "缺少有效观测的条目未保存，不可据此支持或排除原因。其余条目已记录。" } : {}),
      };
    },
  }) as unknown as ToolLike;
}

const readEvidenceSchema = z.object({
  file: z.string().regex(/^[A-Za-z0-9_-]{1,120}$/),
  offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(200).max(8_000).default(4_000),
});

export function createReadEvidenceTool(evictor: { offloadStore: { readSlice(file: string, offset: number, limit: number): Promise<unknown> } } | null): ToolLike | null {
  if (!evictor) return null;
  return createTool({
    id: "read_evidence",
    description:
      "取回已外置（[ev-file:...] 指针）的完整工具结果片段。仅当指针指向的细节是定案必需时调用；" +
      "用 offset/limit 分段读取（每次 ≤4000 字符），取到所需即停，不要整段全拉。",
    inputSchema: readEvidenceSchema,
    execute: async ({ file, offset, limit }) => {
      try {
        const slice = await evictor.offloadStore.readSlice(file, offset, limit);
        if (slice == null || slice === '') {
          return { message: `未找到已外置结果 ${file}（可能当前会话尚未发生上下文外置或指针已过期）。请基于上下文已展示内容或重新调用原工具读取核实。` };
        }
        return slice;
      } catch (error) {
        return { isError: true, error: `读取外置结果失败（${file}）：${error instanceof Error ? error.message : String(error)}。可重新调用原工具获取。` };
      }
    },
  }) as unknown as ToolLike;
}
