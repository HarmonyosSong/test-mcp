import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { Mastra } from "@mastra/core/mastra";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import { DiagnosisAgent, type DiagnosisStreamEvent } from "../src/diagnosis/agent.js";
import { SkillRegistry } from "../src/diagnosis/skills.js";
import type { SourceRouteModuleHint } from "../src/diagnosis/source-scope-router.js";
import { ModelConfiguration } from "../src/model/configuration.js";

type Turn = { text: string } | { tool: string; args: Record<string, unknown> };

const META_OK = "\n```diagnosis-meta\n{\"consultation_requested\": false, \"server_claim\": false, \"evidence_ids\": [\"E1\"], \"claims\": []}\n```";

function buildWorkspace() {
  const files = new Map<string, string>();
  // 600 个排在前面的干扰文件：旧的 list_project_files(limit=500) 遍历序截断会完全漏掉真实模块文件。
  for (let i = 0; i < 600; i += 1) {
    files.set(`AAA_Noise/noise${i}.txt`, `noise ${i}\n`);
  }
  const pagePath = "components/XesAppOrder/XesAppOrder/Classes/Buy/Controller/XesAppBuyVC.m";
  files.set(pagePath, [
    "#import \"XesAppBuyVC.h\"",
    "@implementation XesAppBuyVC",
    "- (void)aboutToAppear {",
    "    [self requestData];",
    "}",
    "- (void)requestData {",
    "    NSString *url = @\"https://api.example.com/order/buy/list\";",
    "    [self.manager fetch:url];",
    "    // requestData body line 8",
    "    [self reloadTable];",
    "    // requestData body line 10",
    "}",
    "- (void)reloadTable {",
    "    [self.tableView reloadData];",
    "}",
    "@end",
  ].join("\n"));

  const msgPath = "XesMine/src/main/ets/components/message/MessagePage.ets";
  files.set(msgPath, [
    "@Entry",
    "export struct MessagePage {",
    "  private requestSessionList() {",
    "    const token = 'SESSION_LIST_TOKEN_777';",
    "    this.loadSessions(token);",
    "  }",
    "  build() { Column() {} }",
    "}",
  ].join("\n"));
  return { files, pagePath, msgPath };
}

async function runWithCapture(opts: {
  content: string;
  turns: Turn[];
  files: Map<string, string>;
  routeModules?: readonly SourceRouteModuleHint[];
  sourceScopeRouting?: boolean;
  workspaceBound?: boolean;
}) {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const skills = new SkillRegistry(resolve(projectRoot, "skills"));
  await skills.load();

  const allFiles = [...opts.files.keys()].sort();
  const offeredTools: string[][] = [];
  const systemPrompts: string[][] = [];
  const menuRequestedPaths: string[] = [];
  const searchArgsSeen: Array<Record<string, unknown>> = [];
  const modelPrompts: Array<Array<{ role: string; content: unknown }>> = [];
  const rejections: string[] = [];
  const readPathsBeforeModel: string[] = [];
  let readCallsTotal = 0;
  let index = 0;

  const symbolMenuTool = createTool({
    id: "get_symbol_menu",
    description: "menu",
    inputSchema: z.object({ relative_paths: z.array(z.string()) }),
    execute: async ({ relative_paths }) => {
      menuRequestedPaths.push(...relative_paths);
      return {
        files: relative_paths.map((p) => {
          const lines = (opts.files.get(p) ?? "").split("\n");
          const symbols: Array<Record<string, unknown>> = [];
          lines.forEach((l, i) => {
            const objcM = l.match(/^[-+]\s*\([^)]*\)\s*([A-Za-z_][A-Za-z0-9_]*)/);
            const etsM = l.match(/^\s*(?:private\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\)\s*\{/);
            if (objcM) {
              let end = i + 1;
              while (end < lines.length && lines[end]!.trim() !== "}") end += 1;
              symbols.push({ name: objcM[1], owner: p, kind: "method", start_line: i + 1, end_line: Math.min(lines.length, end + 1), lines: end - i + 1 });
            } else if (etsM) {
              let end = i + 1;
              while (end < lines.length && !lines[end]!.trim().startsWith("}")) end += 1;
              symbols.push({ name: etsM[1], owner: p, kind: "method", start_line: i + 1, end_line: Math.min(lines.length, end + 1), lines: end - i + 1 });
            }
          });
          const route_urls: Array<{ url: string; line: number }> = [];
          lines.forEach((l, i) => {
            for (const u of l.match(/https?:\/\/[^\s"']+/g) ?? []) route_urls.push({ url: u, line: i + 1 });
          });
          return { relative_path: p, symbols, fields: [], route_urls, outline_degraded: false };
        }),
        count: relative_paths.length,
      };
    },
  });

  const repository = {
    snapshot_file_index: createTool({
      id: "snapshot_file_index", description: "index", inputSchema: z.object({}).passthrough(),
      execute: async () => ({ result: { files: allFiles, total: allFiles.length, truncated: false } }),
    }),
    list_project_files: createTool({
      id: "list_project_files", description: "list", inputSchema: z.object({}).passthrough(),
      execute: async () => ({ files: allFiles.slice(0, 500) }),
    }),
    get_symbol_menu: symbolMenuTool,
    read_project_file: createTool({
      id: "read_project_file", description: "read", inputSchema: z.object({ relative_path: z.string() }).passthrough(),
      execute: async (args: Record<string, unknown>) => {
        readCallsTotal += 1;
        if (index === 0) readPathsBeforeModel.push(String(args.relative_path));
        const rel = String(args.relative_path);
        const full = opts.files.get(rel);
        if (full === undefined) {
          return { isError: true, content: [{ type: "text", text: `文件不存在: ${rel}` }] };
        }
        const lines = full.split("\n");
        const start = Number(args.start_line ?? 1);
        const end = Math.min(lines.length, Number(args.end_line ?? start + 199));
        const content = lines.slice(start - 1, end).join("\n");
        return { path: rel, start_line: start, end_line: end, total_lines: lines.length, content, next_line: end < lines.length ? end + 1 : null };
      },
    }),
    search_project_text: createTool({
      id: "search_project_text", description: "search", inputSchema: z.object({ query: z.string() }).passthrough(),
      execute: async (args: Record<string, unknown>) => {
        searchArgsSeen.push(args);
        const q = String(args.query ?? "").toLowerCase();
        const matches: Array<{ path: string; line: number; excerpt: string }> = [];
        for (const [p, text] of opts.files) {
          text.split("\n").forEach((l, i) => {
            if (l.toLowerCase().includes(q)) matches.push({ path: p, line: i + 1, excerpt: l });
          });
        }
        return { query: args.query, matches, scanned_files: opts.files.size, truncated: false, scan_limit_reached: false };
      },
    }),
    search_code_symbols: createTool({ id: "search_code_symbols", description: "s", inputSchema: z.object({}).passthrough(), execute: async () => ({ locations: [] }) }),
    get_code_outline: createTool({ id: "get_code_outline", description: "o", inputSchema: z.object({}).passthrough(), execute: async () => ({ locations: [] }) }),
    trace_code_path: createTool({ id: "trace_code_path", description: "t", inputSchema: z.object({}).passthrough(), execute: async () => ({ locations: [] }) }),
  };

  const toolsets = {
    repository,
    round: {
      prepare_source: createTool({ id: "prepare_source", description: "p", inputSchema: z.object({}).passthrough(), execute: async () => ({ status: "bound" }) }),
    },
    code_index: {
      search_code_index: createTool({ id: "search_code_index", description: "c", inputSchema: z.object({}).passthrough(), execute: async () => ({ status: "no_match" }) }),
    },
  };

  const mock = new MastraLanguageModelV2Mock({
    doStream: async (call: { tools?: Array<{ name: string }>; prompt?: Array<{ role: string; content: unknown }> }) => {
      offeredTools.push((call.tools ?? []).map((t) => t.name));
      systemPrompts.push((call.prompt ?? []).filter((p) => p.role === "system").map((p) => String(p.content)));
      modelPrompts.push(call.prompt ?? []);
      const turn = opts.turns[index++];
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
  const configuration = new ModelConfiguration({ filePath: "/tmp/unused-ontology-backbone-model.json", env: {} });
  Object.defineProperty(configuration, "languageModel", { value: async () => mock });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));
  const events: DiagnosisStreamEvent[] = [];
  for await (const ev of diagnosis.stream({
    conversation: {
      id: "ont-backbone-test", messages: [], evidence_state: {},
      workspace_path: opts.workspaceBound === false ? null : "/fake/ws",
      platform: "harmony",
      repository_id: "repo-fixture",
      repository_name: "repo-fixture",
      requested_ref: "main",
      resolved_commit: "a".repeat(40),
      source_repositories: [{
        repository_id: "repo-fixture", repository_name: "repo-fixture", requested_ref: "main",
        resolved_commit: "a".repeat(40), role: "shell", mount_path: "",
      }],
    } as never,
    content: opts.content,
    toolsets: toolsets as never,
    sourceScopeRouting: opts.sourceScopeRouting,
    sourceRouteModules: opts.routeModules,
    onFixtureRejection: (f: string) => { rejections.push(f); },
  } as never)) {
    events.push(ev);
  }
  const completed = events.find((e) => e.type === "completed" || e.type === "failed") as Extract<DiagnosisStreamEvent, { type: "completed" | "failed" }>;
  return {
    events, completed, offeredTools,
    firstTools: offeredTools[0] ?? [],
    systemText: (systemPrompts[0] ?? []).join("\n"),
    menuRequestedPaths, searchArgsSeen,
    modelPrompts, rejections, readPathsBeforeModel,
    getReadCallsTotal: () => readCallsTotal,
  };
}

const IOS_MODULE: SourceRouteModuleHint = {
  id: "order", name: "订单", aliases: ["订单模块"],
  platforms: {
    ios: {
      components: ["XesAppOrder"],
      // YAML source 不带 components/<Pod> 顶层前缀，必须靠全量文件索引后缀解析补全。
      pages: [{ name: "XesAppBuyVC", component: "XesAppOrder", source: "XesAppOrder/Classes/Buy/Controller/XesAppBuyVC.m:6", route: "talxesapp://order/buy", summary: "购买页 requestData(:6)" }],
    },
  },
};

test("模块 Ontology 主干：全量索引解析 100% 真实页面路径与 AST 菜单，模型面零旧图/白名单/流程 Skill，零隐藏预读", async () => {
  const ws = buildWorkspace();
  const r = await runWithCapture({
    content: "帮我梳理订单模块的购买逻辑",
    files: ws.files,
    routeModules: [IOS_MODULE],
    workspaceBound: true,
    turns: [
      { tool: "ontology_map", args: {} },
      { tool: "ontology_read", args: { items: [{ page: "XesAppBuyVC", symbols: ["requestData"] }] } },
      { text: "判定：信息查询\n购买页会请求订单列表。" + META_OK },
    ],
  });

  assert.equal(r.completed?.type, "completed", JSON.stringify({ completed: r.completed, rejections: r.rejections }));
  assert.equal((r.completed as Extract<DiagnosisStreamEvent, { type: "completed" }>).verdict, "info_lookup");

  // 启动到第一次模型请求之间：没有任何隐藏 read_project_file 源码预读。
  assert.deepEqual(r.readPathsBeforeModel, []);

  // get_symbol_menu 收到的每个路径都必须是真实存在的全量路径（零错前缀裸路径）。
  assert.ok(r.menuRequestedPaths.length > 0);
  for (const p of r.menuRequestedPaths) {
    assert.ok(ws.files.has(p), `menu requested non-existent path: ${p}`);
  }

  // 模型可见工具收敛：保留 Ontology 两件套与文本读搜兜底，剔除所有冲突旧工具与内部工具。
  for (const t of ["ontology_map", "ontology_read", "search_project_text", "read_project_file"]) {
    assert.ok(r.firstTools.includes(t), `missing backbone tool ${t}`);
  }
  for (const t of [
    "get_symbol_menu", "snapshot_file_index", "list_project_files", "load_business_context",
    "search_code_symbols", "get_code_outline", "trace_code_path", "search_code_index",
    "prepare_source", "record_investigation",
  ]) {
    assert.ok(!r.firstTools.includes(t), `must not expose ${t}, got ${r.firstTools}`);
  }

  assert.ok(r.systemText.includes("不要重复调用 prepare_source"));
  assert.ok(r.systemText.includes("ontology_read"));
  assert.ok(!r.systemText.includes("先用 load_skill 加载其正文"));
  assert.ok(!r.systemText.includes("代码导航工具约束"));
  assert.ok(!r.systemText.includes("- locate-app-issue:"));
  assert.ok(!r.systemText.includes("- report-app-diagnosis:"));

  // 搜索结果绝不带白名单收窄参数。
  assert.equal(r.searchArgsSeen.length, 0);
});

test("非模块 Ontology 主干：query 查任意页面 AST 菜单并按 symbols 读到精确方法体与 ev_id，白名单过滤不存在", async () => {
  const ws = buildWorkspace();
  const r = await runWithCapture({
    content: "MessagePage 怎么加载会话列表？",
    files: ws.files,
    routeModules: [IOS_MODULE],
    workspaceBound: true,
    turns: [
      { tool: "ontology_map", args: { query: "MessagePage" } },
      { tool: "ontology_read", args: { items: [{ relative_path: "XesMine/src/main/ets/components/message/MessagePage.ets", symbols: ["requestSessionList"] }] } },
      { text: "判定：信息查询\n会话列表在 requestSessionList 中加载。" + META_OK },
    ],
  });

  assert.equal(r.completed?.type, "completed", JSON.stringify({ completed: r.completed, rejections: r.rejections }));
  assert.ok(r.firstTools.includes("ontology_map") && r.firstTools.includes("ontology_read"));
  assert.ok(!r.firstTools.includes("search_code_symbols"));

  // 第三次模型请求（ontology_map 与 ontology_read 都返回后）的输入里必须包含读到的源码 token。
  const secondPromptStr = JSON.stringify(r.modelPrompts[2]);
  assert.ok(secondPromptStr.includes("SESSION_LIST_TOKEN_777"), "model must see method source body");
  assert.ok(secondPromptStr.includes("requestSessionList"));

  // 即使模型显式传宽 file_glob 搜索字符串，也绝不注入 allowed_files 收窄或过滤。
  const r2 = await runWithCapture({
    content: "搜一下 SESSION_LIST_TOKEN_777 在哪里",
    files: ws.files,
    workspaceBound: true,
    turns: [
      { tool: "search_project_text", args: { query: "SESSION_LIST_TOKEN_777", file_glob: "**/*" } },
      { tool: "ontology_read", args: { pages: ["MessagePage"] } },
      { text: "判定：信息查询\n定位到会话列表页。" + META_OK },
    ],
  });
  assert.equal(r2.completed?.type, "completed");
  assert.equal(r2.searchArgsSeen.length, 1);
  assert.equal(r2.searchArgsSeen[0]!.allowed_files, undefined, "route must not inject allowed_files");
  assert.ok(JSON.stringify(r2.modelPrompts[2]).includes("SESSION_LIST_TOKEN_777"));
});

test("终稿校验打回重答时保留上一轮工具源码上下文，不再丢源码只剩 ev-ID 目录", async () => {
  const ws = buildWorkspace();
  const r = await runWithCapture({
    content: "MessagePage 怎么加载会话列表？",
    files: ws.files,
    workspaceBound: true,
    turns: [
      { tool: "ontology_read", args: { items: [{ relative_path: "XesMine/src/main/ets/components/message/MessagePage.ets", symbols: ["requestSessionList"] }] } },
      // 第 1 次草稿：信息查询但零引用 ev-ID 且有读页 -> 触发读页底线打回
      { text: "判定：信息查询\n会话列表逻辑说明但未引用证据编号。" },
      // 第 2 次（重答）：应能在 prompt 中看到上一轮源码 token，并带上正确句柄通过校验
      { text: "判定：信息查询\n会话列表在 requestSessionList 中加载。" + META_OK },
    ],
  });
  assert.equal(r.completed?.type, "completed");
  assert.equal(r.modelPrompts.length, 3, `expected 1 initial + 1 tool followup + 1 retry, got ${r.modelPrompts.length}`);
  const retryPromptStr = JSON.stringify(r.modelPrompts[2]);
  assert.ok(retryPromptStr.includes("SESSION_LIST_TOKEN_777"), "retry prompt must still contain previous source read content");
  assert.equal((r.completed as Extract<DiagnosisStreamEvent, { type: "completed" }>).text.includes("未通过证据校验"), false);
});

test("sourceScopeRouting=false 显式对照臂：不挂 ontology_map/ontology_read，回到非 Ontology 工具面", async () => {
  const ws = buildWorkspace();
  const r = await runWithCapture({
    content: "简单问一下规则",
    files: ws.files,
    sourceScopeRouting: false,
    workspaceBound: false,
    turns: [{ text: "判定：信息查询\n规则说明。" }],
  });
  assert.equal(r.completed?.type, "completed");
  assert.ok(!r.firstTools.includes("ontology_map"));
  assert.ok(!r.firstTools.includes("ontology_read"));
});

test("ontology_map / ontology_read 在 isClosed 时与 RoundGuard 同步关闭，不再返回半成品源码", async () => {
  const { createOntologyMapTool, createOntologyReadTool } = await import("../src/diagnosis/turn/ontology.js");
  const { TurnDeps } = await import("../src/diagnosis/turn/deps.js");
  const { ResultCoverage } = await import("../src/diagnosis/result-coverage.js");
  const deps = new TurnDeps({
    input: { conversation: { id: "c-closed", messages: [], evidence_state: {} }, content: "x" },
    runStartedAt: Date.now(), maxToolFailures: 40, toolCallLimit: 120, coverage: new ResultCoverage(),
  });
  let reads = 0;
  const opts = { isClosed: () => true };
  const mapOut = await createOntologyMapTool(() => null, deps, opts).execute!({ query: "A" }) as { soft_closed?: boolean };
  const readOut = await createOntologyReadTool(() => null, async () => { reads += 1; return {}; }, opts)
    .execute!({ items: [{ relative_path: "A.ets", symbols: ["foo"] }] }) as { soft_closed?: boolean };
  assert.equal(mapOut.soft_closed, true);
  assert.equal(readOut.soft_closed, true);
  assert.equal(reads, 0);
});
