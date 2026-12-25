import test from "node:test";
import assert from "node:assert/strict";

import { RoundGuard } from "../src/diagnosis/round-guard.js";
import { ObservationRegistry } from "../src/diagnosis/observations.js";
import { createOntologyReadTool } from "../src/diagnosis/turn/ontology.js";

test("ontology_read 外层不包独占 guard 时，内部批量调用受同一 RoundGuard 管理的 read_project_file 不会死锁", async () => {
  const registry = new ObservationRegistry();
  const guard = new RoundGuard({ observations: registry });
  const innerRead = guard.wrap({
    execute: async (args: Record<string, unknown>) => {
      const start = Number(args.start_line ?? 1);
      const end = Number(args.end_line ?? start + 10);
      const lines: string[] = [];
      for (let i = start; i <= end; i++) lines.push(`${i}: return ${i};`);
      return {
        path: args.relative_path, start_line: start, end_line: end,
        total_lines: 200, truncated: false, content: lines.join("\n"),
      };
    },
  }, "repository", "read_project_file") as { execute: (args: Record<string, unknown>, ctx?: unknown) => Promise<unknown> };

  const tool = createOntologyReadTool(
    () => null,
    async (args) => innerRead.execute(args, {}),
  );

  // If a reentrant lock deadlock ever returns, Promise.race rejects in 2s instead of hanging forever.
  const result = await Promise.race([
    tool.execute!({
      items: [
        { relative_path: "pages/A.ets", start_line: 10, end_line: 20 },
        { relative_path: "src/B.kt", start_line: 30, end_line: 40 },
        { relative_path: "src/C.kt", start_line: 50, end_line: 60 },
      ],
    }) as Promise<{ items: Array<{ ev_id: string }>; failed: unknown[] }>,
    new Promise<never>((_, reject) => setTimeout(() => reject(new Error("ontology_read inner guard read deadlocked")), 2000)),
  ]);

  assert.equal(result.failed.length, 0);
  assert.equal(result.items.length, 3);
  for (const item of result.items) {
    assert.ok(item.ev_id.startsWith("ev-"));
    assert.ok(registry.get(item.ev_id), "returned ev_id must be a real registered read observation");
    assert.equal(registry.get(item.ev_id)?.source, "mcp:read_project_file");
  }
});

test("ontology_read 的 onInnerTrace 记录真实子 read_project_file 请求与带 evidence_refs 的响应", async () => {
  const { ObservationRegistry } = await import("../src/diagnosis/observations.js");
  const { RoundGuard } = await import("../src/diagnosis/round-guard.js");
  const registry = new ObservationRegistry();
  const guard = new RoundGuard({ observations: registry });
  const inner = guard.wrap({
    execute: async (args: Record<string, unknown>) => ({
      path: args.relative_path, start_line: args.start_line, end_line: args.end_line,
      total_lines: 100, truncated: false, content: "1: a\n2: b",
    }),
  }, "repository", "read_project_file") as { execute: (a: unknown) => Promise<unknown> };

  const trace: Array<{ phase: string; tool: string; result?: { evidence_refs?: Array<{ id: string }> } }> = [];
  const tool = createOntologyReadTool(() => null, async (args) => inner.execute(args), {
    onInnerTrace: (entry) => { if (entry.phase === "response" || entry.phase === "request") trace.push(entry as never); },
  });
  await tool.execute!({ items: [{ relative_path: "a.ets", start_line: 1, end_line: 2 }] });
  const responses = trace.filter((t) => t.phase === "response");
  assert.equal(responses.length, 1);
  assert.equal(trace[0]?.tool, "read_project_file");
  assert.ok(responses[0]!.result?.evidence_refs?.[0]?.id?.startsWith("ev-"));
});

test("pages 整页打包完整返回各方法片段，短句柄可还原为真实 ev-ID", async () => {
  const { buildOntologyModuleContext } = await import("../src/diagnosis/turn/ontology.js");
  const { TurnDeps } = await import("../src/diagnosis/turn/deps.js");
  const { ResultCoverage } = await import("../src/diagnosis/result-coverage.js");
  const ctx = buildOntologyModuleContext({
    name: "M", id: "m",
    platforms: { harmony: { pages: [
      { name: "P1", source: "p1.ets:1", summary: "f1(:5)" },
      { name: "P2", source: "p2.ets:1", summary: "f2(:5)" },
    ] } },
  }, ["p1.ets", "p2.ets"]);
  const deps = new TurnDeps({
    input: { conversation: { id: "c", messages: [], evidence_state: {} }, content: "x" },
    runStartedAt: Date.now(), maxToolFailures: 40, toolCallLimit: 120, coverage: new ResultCoverage(),
  });
  const tool = createOntologyReadTool(() => ctx, async (args) => ({
    result: { content: `code of ${args.start_line}-${args.end_line}`, start_line: args.start_line, end_line: Number(args.end_line) },
    evidence_refs: [{ id: `ev-real-${args.relative_path}-${args.start_line}` }],
  }), { handleFor: (ev) => deps.handleFor(ev) });

  const out = await tool.execute!({ pages: ["P1", "P2"] }) as { evidence_text: string };
  assert.ok(out.evidence_text.includes("=== P1") && out.evidence_text.includes("=== P2"));
  assert.ok(out.evidence_text.includes("[E1]"));
  const expanded = deps.expandHandles("根据 E1 和 E2 的结论");
  assert.ok(expanded.includes("ev-real-"));
  assert.ok(!expanded.includes("E1") && !expanded.includes("E2"));
});
