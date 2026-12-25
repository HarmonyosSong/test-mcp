import test from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Mastra } from "@mastra/core/mastra";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import { DiagnosisAgent, type DiagnosisStreamEvent } from "../src/diagnosis/agent.js";
import { SkillRegistry } from "../src/diagnosis/skills.js";
import { ModelConfiguration } from "../src/model/configuration.js";
import type { SourceRouteModuleHint } from "../src/diagnosis/source-scope-router.js";

type Turn = { text: string } | { tool: string; args: Record<string, unknown> };

async function runWithCapture(turns: Turn[], options: {
  toolsets: Record<string, Record<string, unknown>>;
  content: string;
  sourceScopeRouting?: boolean;
  sourceRouteModules?: readonly SourceRouteModuleHint[];
}) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const skills = new SkillRegistry(resolve(projectRoot, "skills"));
  await skills.load();
  const offeredTools: string[][] = [];
  const systemPrompts: string[] = [];
  const toolEndTexts: string[] = [];
  let index = 0;
  const mock = new MastraLanguageModelV2Mock({
    doStream: async (call: { tools?: Array<{ name: string }>; prompt?: Array<{ role: string; content: unknown }> }) => {
      offeredTools.push((call.tools ?? []).map((t) => t.name));
      if (index === 0) {
        systemPrompts.push(...(call.prompt ?? []).filter((p) => p.role === "system").map((p) => String(p.content)));
      }
      const turn = turns[index++];
      if (!turn) throw new Error("scripted model ran out of responses");
      const chunks: any[] = [{ type: "stream-start", warnings: [] }];
      if ("tool" in turn) {
        chunks.push({ type: "tool-call", toolCallId: `call-${index}`, toolName: turn.tool, input: JSON.stringify(turn.args) });
      } else {
        chunks.push({ type: "text-start", id: `t${index}` }, { type: "text-delta", id: `t${index}`, delta: turn.text }, { type: "text-end", id: `t${index}` });
      }
      chunks.push({
        type: "finish", finishReason: "tool" in turn ? "tool-calls" : "stop",
        usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
      });
      return { stream: new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }) };
    },
  });
  const configuration = new ModelConfiguration({ filePath: "/tmp/unused-tool-surface-model.json", env: {} });
  Object.defineProperty(configuration, "languageModel", { value: async () => mock });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));
  const events: DiagnosisStreamEvent[] = [];
  for await (const ev of diagnosis.stream({
    conversation: { id: "tool-surface", messages: [], evidence_state: {} },
    content: options.content,
    toolsets: options.toolsets as never,
    sourceScopeRouting: options.sourceScopeRouting,
    sourceRouteModules: options.sourceRouteModules,
  })) {
    events.push(ev);
    if (ev.type === "tool-end") toolEndTexts.push(JSON.stringify(ev.event));
  }
  return { events, offeredTools: offeredTools[0] ?? [], systemText: systemPrompts.join("\n"), toolEndTexts };
}

function fullFakeToolsets() {
  const noop = (name: string, result: unknown) => createTool({
    id: name, description: name, inputSchema: z.object({}).passthrough(),
    execute: async () => result,
  });
  return {
    repository: {
      list_project_files: createTool({
        id: "list_project_files", description: "list", inputSchema: z.object({ pattern: z.string().optional(), limit: z.number().optional() }),
        execute: async () => ["XesAppMain/Pages/SettingPage.ets", "XesAppMain/Pages/Other.ets"],
      }),
      read_project_file: createTool({
        id: "read_project_file", description: "read", inputSchema: z.object({ relative_path: z.string() }).passthrough(),
        execute: async ({ relative_path }) => ({ path: relative_path, start_line: 1, end_line: 10, content: "1: code" }),
      }),
      search_project_text: createTool({
        id: "search_project_text", description: "search", inputSchema: z.object({ query: z.string() }).passthrough(),
        execute: async () => ({ matches: [] }),
      }),
      search_code_symbols: noop("search_code_symbols", { locations: [] }),
      get_code_outline: noop("get_code_outline", { locations: [] }),
      trace_code_path: noop("trace_code_path", { locations: [] }),
      get_symbol_menu: noop("get_symbol_menu", { files: [], count: 0 }),
    },
    round: {
      prepare_source: noop("prepare_source", { status: "bound" }),
      prepare_h5_source: noop("prepare_h5_source", { status: "bound" }),
    },
    code_index: {
      search_code_index: noop("search_code_index", { status: "no_match" }),
    },
  };
}

test("非 Ontology 模式：不挂载 ontology_map/ontology_read 与内部 get_symbol_menu，保留 prepare_source 与代码导航工具", async () => {
  const { events, offeredTools, systemText } = await runWithCapture([
    { text: "判定：信息查询\n知识回答。" },
  ], { toolsets: fullFakeToolsets(), content: "简单问一下规则" });
  const completed = events.at(-1);
  assert.equal(completed?.type, "completed");
  assert.ok(!offeredTools.includes("ontology_map"));
  assert.ok(!offeredTools.includes("ontology_read"));
  assert.ok(!offeredTools.includes("get_symbol_menu"));
  assert.ok(offeredTools.includes("prepare_source"));
  assert.ok(offeredTools.includes("search_code_symbols"));
  assert.ok(systemText.includes("prepare_source"));
  assert.ok(systemText.includes("代码导航工具约束"));
});

test("Ontology 模式：模型面摘除 prepare_source/code_index/旧图导航，排除 dynamic-source-context，保留读搜与 ontology 工具", async () => {
  const modules: SourceRouteModuleHint[] = [{
    id: "settings",
    name: "设置",
    aliases: ["设置模块"],
    business: "设置模块",
    platforms: {
      harmony: {
        components: ["XesAppMain"],
        pages: [{ name: "SettingPage", component: "XesAppMain", source: "XesAppMain/Pages/SettingPage.ets:10", route: "talxesapp://setting" }],
        summary: "设置入口",
      },
    },
  }];
  const { events, offeredTools, systemText, toolEndTexts } = await runWithCapture([
    { tool: "load_skill", args: { name: "dynamic-source-context" } },
    { text: "判定：信息查询\n已完成模块梳理。" },
  ], { toolsets: fullFakeToolsets(), content: "帮我梳理一下设置模块的逻辑", sourceScopeRouting: true, sourceRouteModules: modules });

  const completed = events.at(-1);
  assert.equal(completed?.type, "completed");
  for (const name of ["ontology_map", "ontology_read", "read_project_file", "search_project_text", "list_project_files", "load_skill"]) {
    assert.ok(offeredTools.includes(name), `Ontology 模式应提供 ${name}`);
  }
  for (const name of ["get_symbol_menu", "prepare_source", "prepare_h5_source", "search_code_symbols", "get_code_outline", "trace_code_path", "search_code_index"]) {
    assert.ok(!offeredTools.includes(name), `Ontology 模式不应暴露冲突/内部工具 ${name}`);
  }
  assert.ok(!systemText.includes("- dynamic-source-context:"), "技能目录不得列出冲突的 dynamic-source-context");
  assert.ok(!systemText.includes("代码导航工具约束"), "Ontology 模式不应再注入旧图导航约束 prompt");
  assert.ok(toolEndTexts.some((t) => t.includes("dynamic-source-context") && t.includes("unavailable skill")), "load_skill 应对 dynamic-source-context 拒绝加载");
});
