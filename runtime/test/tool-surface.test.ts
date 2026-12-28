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
  sourceRouteModules?: readonly SourceRouteModuleHint[];
  sourceHolder?: unknown;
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
    sourceRouteModules: options.sourceRouteModules,
    sourceHolder: options.sourceHolder as never,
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

test("Ontology 主干默认开启（非模块）：挂 ontology_map/ontology_read 与文本读搜，内部/旧导航工具与流程 Skill 不进模型面", async () => {
  const { events, offeredTools, systemText } = await runWithCapture([
    { text: "判定：信息查询\n知识回答。" },
  ], { toolsets: fullFakeToolsets(), content: "简单问一下规则" });
  const completed = events.at(-1);
  assert.equal(completed?.type, "completed");
  for (const name of ["ontology_map", "ontology_read", "read_project_file", "search_project_text"]) {
    assert.ok(offeredTools.includes(name), `非模块主干应提供 ${name}`);
  }
  for (const name of ["get_symbol_menu", "snapshot_file_index", "list_project_files", "search_code_symbols", "get_code_outline", "trace_code_path", "search_code_index", "record_investigation"]) {
    assert.ok(!offeredTools.includes(name), `主干模式不应暴露冲突/内部工具 ${name}`);
  }
  assert.ok(!systemText.includes("先用 load_skill 加载其正文"));
  assert.ok(!systemText.includes("代码导航工具约束"));
  assert.ok(!systemText.includes("- locate-app-issue:"));
});

test("模块 Ontology：保留 prepare_source 供对照端绑定，摘除 code_index/旧图/内部工具与流程 Skill，保留 ontology 工具与文本兜底", async () => {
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
  ], { toolsets: fullFakeToolsets(), content: "帮我梳理一下设置模块的逻辑", sourceRouteModules: modules });

  const completed = events.at(-1);
  assert.equal(completed?.type, "completed");
  for (const name of ["ontology_map", "ontology_read", "read_project_file", "search_project_text"]) {
    assert.ok(offeredTools.includes(name), `模块 Ontology 应提供 ${name}`);
  }
  for (const name of ["get_symbol_menu", "snapshot_file_index", "list_project_files", "search_code_symbols", "get_code_outline", "trace_code_path", "search_code_index"]) {
    assert.ok(!offeredTools.includes(name), `模块 Ontology 不应暴露冲突/内部工具 ${name}`);
  }
  assert.ok(offeredTools.includes("prepare_source"), "prepare_source 保留供模型绑定对照端快照");
  assert.ok(!systemText.includes("- dynamic-source-context:"), "技能目录不得列出流程型 dynamic-source-context");
  assert.ok(!systemText.includes("代码导航工具约束"), "Ontology 模式不应再注入旧图导航约束 prompt");
  assert.ok(toolEndTexts.some((t) => t.includes("dynamic-source-context") && t.includes("unavailable skill")), "load_skill 应对已删除流程型 skill 拒绝加载");
});

test("源码未绑定但命中模块 Ontology 时提示先绑定；主槽已绑定也保留 prepare_source 并指引对照快照用法", async () => {
  const modules: SourceRouteModuleHint[] = [{
    id: "payment",
    name: "支付",
    aliases: ["支付", "收银台"],
    business: "支付模块",
    platforms: {
      android: {
        components: ["purchase"],
        pages: [{ name: "CheckstandActivity", component: "purchase", source: "purchase/CheckstandActivity.kt:10", route: "/CheckstandActivity" }],
      },
    },
  }];
  const unbound = await runWithCapture([
    { text: "判定：信息查询\n先绑定。" },
  ], {
    toolsets: fullFakeToolsets(),
    content: "帮我梳理一下支付模块的逻辑",
    sourceRouteModules: modules,
    sourceHolder: { bound: () => false },
  });
  assert.ok(unbound.offeredTools.includes("ontology_map") && unbound.offeredTools.includes("ontology_read"));
  assert.ok(unbound.offeredTools.includes("prepare_source"), "未绑定源码时 prepare_source 必须可用");
  assert.ok(unbound.systemText.includes("先调用 prepare_source"), "系统指引应明确要求先 prepare_source");
  assert.ok(unbound.systemText.includes("但当前会话尚未绑定源码快照"), "未绑定提示段应说明快照未绑定");
  assert.ok(!unbound.systemText.includes("本模块三端源码在同一主工作区"), "任何情况下都不得注入三端同主工作区的错误描述");
  assert.ok(unbound.systemText.includes("最新已登记版本"), "未绑定指引应写明缺省取最新已登记版本规则");

  const bound = await runWithCapture([
    { text: "判定：信息查询\n直接读。" },
  ], {
    toolsets: fullFakeToolsets(),
    content: "帮我梳理一下支付模块的逻辑",
    sourceRouteModules: modules,
    sourceHolder: { bound: () => true },
  });
  assert.ok(bound.offeredTools.includes("prepare_source"), "主槽已绑定时仍提供 prepare_source 供对照端绑定（重复绑主端由 already_bound 短路）");
  assert.ok(!bound.systemText.includes("本模块三端源码在同一主工作区"), "不得再声称三端源码在同一主工作区");
  assert.ok(bound.systemText.includes("对照快照") && bound.systemText.includes('target="平台名"'), "已绑定指引应说明对照快照绑定与 target/platform 查法");
  assert.ok(!bound.systemText.includes("但当前会话尚未绑定源码快照"));
});
