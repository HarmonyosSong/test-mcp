import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { Mastra } from "@mastra/core/mastra";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";

import { ModelConfiguration } from "../src/model/configuration.js";
import { SkillRegistry } from "../src/diagnosis/skills.js";
import { DiagnosisAgent } from "../src/diagnosis/agent.js";

test("skillReinjection=true 时，模型调用 load_skill 后的下一次请求在 system 消息中收到持续 Skill 正文", async () => {
  const root = await mkdtemp(join(tmpdir(), "skill-reinject-agent-"));
  await mkdir(join(root, "demo-skill"), { recursive: true });
  await writeFile(join(root, "demo-skill", "SKILL.md"), [
    "---",
    "name: demo-skill",
    "description: 演示技能正文",
    "---",
    "REINJECTED_BODY_每次请求都要遵守的取证纪律",
    "",
  ].join("\n"));
  const skills = new SkillRegistry(root);
  await skills.load();

  const prompts: Array<{ systemTexts: string[] }> = [];
  const responses = [
    { tool: "load_skill", args: { name: "demo-skill" } },
    { text: "判定：信息查询\n已按技能说明完成。" },
  ];
  let callIdx = 0;
  const mock = new MastraLanguageModelV2Mock({
    doStream: async (call: { prompt?: Array<Record<string, unknown>> }) => {
      const systemTexts = (call.prompt ?? [])
        .filter((part) => part.role === "system")
        .map((part) => String((part as { content?: unknown }).content ?? ""));
      prompts.push({ systemTexts });
      const turn = responses[callIdx++];
      const chunks: Record<string, unknown>[] = [{ type: "stream-start", warnings: [] }];
      if ("tool" in turn!) {
        chunks.push({ type: "tool-call", toolCallId: `c${callIdx}`, toolName: turn.tool, input: JSON.stringify(turn.args) });
      } else {
        chunks.push({ type: "text-start", id: "t1" }, { type: "text-delta", id: "t1", delta: (turn as { text: string }).text }, { type: "text-end", id: "t1" });
      }
      chunks.push({ type: "finish", finishReason: "tool" in turn! ? "tool-calls" : "stop", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } });
      return {
        stream: new ReadableStream({
          start(controller) {
            for (const chunk of chunks) controller.enqueue(chunk);
            controller.close();
          },
        }),
      };
    },
  } as never);
  const configuration = new ModelConfiguration({ filePath: "/tmp/no-such-model-config.json", env: {} });
  Object.defineProperty(configuration, "languageModel", { value: async () => mock });

  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));
  const events: unknown[] = [];
  for await (const ev of diagnosis.stream({
    conversation: { id: "reinject-conv", messages: [], evidence_state: {} },
    content: "先加载演示技能再回答",
    skillReinjection: true,
  } as never)) {
    events.push(ev);
  }
  const completed = events.find((e): e is { type: "completed"; text: string } => (e as { type: string }).type === "completed");
  assert.ok(completed, `expected completed, got ${JSON.stringify(events.map((e) => (e as { type: string }).type))}`);
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[0]!.systemTexts.some((t) => t.includes("REINJECTED_BODY_")));
  assert.ok(prompts[1]!.systemTexts.some((t) => t.includes("REINJECTED_BODY_") && t.includes("不要重复调用 load_skill")));
});
