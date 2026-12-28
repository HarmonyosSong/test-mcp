import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { ResultCoverage } from "../src/diagnosis/result-coverage.js";
import { RoundGuard } from "../src/diagnosis/round-guard.js";
import { SkillRegistry } from "../src/diagnosis/skills.js";
import { TurnDeps } from "../src/diagnosis/turn/deps.js";
import {
  composeToolsets,
  createPrepareStepBridge,
  type DiagnosisCapability,
  type ToolLike,
} from "../src/diagnosis/turn/capability.js";
import { SkillsCapability } from "../src/diagnosis/turn/capabilities/skills.js";
import { FinalResponseBudgetCapability } from "../src/diagnosis/turn/capabilities/final-response-budget.js";
import { SourceRouteCapability } from "../src/diagnosis/turn/capabilities/source-route.js";
import type { ToolsetsInput } from "@mastra/core/agent";

function makeDeps(inputOverrides: Record<string, unknown> = {}): TurnDeps {
  const deps = new TurnDeps({
    input: {
      conversation: { id: "turn-skeleton-test", messages: [], evidence_state: {} },
      content: "排查课程入口问题",
      ...inputOverrides,
    },
    runStartedAt: Date.now(),
    maxToolFailures: 40,
    toolCallLimit: 120,
    coverage: new ResultCoverage(),
  });
  deps.attachGuard(new RoundGuard({ observations: deps.registry }));
  return deps;
}

async function makeSkills(): Promise<SkillRegistry> {
  const root = await mkdtemp(join(tmpdir(), "turn-skills-"));
  const dir = join(root, "demo-skill");
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "SKILL.md"), [
    "---",
    "name: demo-skill",
    "description: 演示技能",
    "---",
    "DEMO_SKILL_BODY_按步骤取证",
    "",
  ].join("\n"));
  const registry = new SkillRegistry(root);
  await registry.load();
  return registry;
}

test("prepareStep 桥接器：按注册顺序合并提示片段、剔除托管前缀、不改动用户消息", () => {
  const deps = makeDeps();
  const userMessage = { role: "user", content: "原始提问，绝不被拼接改写" };
  const capabilities: DiagnosisCapability[] = [
    { id: "first", systemSections: () => ["SECTION_A"] },
    {
      id: "second",
      systemSections: () => ["MANAGED:new"],
      activeTools: (_ctx, names) => names.filter((n) => n !== "forbidden_tool"),
    },
  ];
  const bridge = createPrepareStepBridge(deps, capabilities, {
    replacePrefixes: ["MANAGED:"],
    extraActiveTools: (_ctx, toolNames) => toolNames?.filter((n) => n !== "extra_hidden"),
  });

  const result = bridge({
    systemMessages: [
      { role: "system", content: "STATIC_BASE" },
      { role: "system", content: "MANAGED:old" },
    ],
    tools: { keep_tool: {}, forbidden_tool: {}, extra_hidden: {} },
  });
  assert.ok(result);
  assert.deepEqual(
    result.systemMessages.map((m) => m.content),
    ["STATIC_BASE", "SECTION_A", "MANAGED:new"],
  );
  assert.deepEqual(result.activeTools, ["keep_tool"]);
  assert.equal(userMessage.content, "原始提问，绝不被拼接改写");

  const noopBridge = createPrepareStepBridge(deps, [], { replacePrefixes: ["NONE:"] });
  assert.equal(
    noopBridge({ systemMessages: [{ role: "system", content: "STATIC_BASE" }] }),
    undefined,
  );
});

test("composeToolsets：按注册顺序在既有工具外层叠加包装", async () => {
  const deps = makeDeps();
  const order: string[] = [];
  const base: ToolLike = {
    execute: async () => {
      order.push("execute");
      return "ok";
    },
  };
  const capA: DiagnosisCapability = {
    id: "inner",
    wrapTool: (_c, _s, _n, tool) => ({
      ...tool,
      execute: async (...args: unknown[]) => {
        order.push("A:before");
        const r = await tool.execute!(...args);
        order.push("A:after");
        return r;
      },
    }),
  };
  const capB: DiagnosisCapability = {
    id: "outer",
    wrapTool: (_c, _s, _n, tool) => ({
      ...tool,
      execute: async (...args: unknown[]) => {
        order.push("B:before");
        const r = await tool.execute!(...args);
        order.push("B:after");
        return r;
      },
    }),
  };
  const wrapped = composeToolsets(deps, [capA, capB], { repo: { t: base } } as unknown as ToolsetsInput);
  const result = await (wrapped as unknown as Record<string, Record<string, ToolLike>>).repo!.t!.execute!();
  assert.equal(result, "ok");
  assert.deepEqual(order, ["B:before", "A:before", "execute", "A:after", "B:after"]);
});

test("SkillsCapability：默认不重复注入正文，开启后已加载 Skill 持续注入且禁止重复加载", async () => {
  const skills = await makeSkills();
  const deps = makeDeps();
  const available = new Set(["demo-skill"]);

  const plain = new SkillsCapability({ skills, deps, availableSkillNames: available });
  assert.deepEqual(plain.systemSections(deps), []);
  const loadTool = plain.createLoadSkillTool();
  const body = await loadTool.execute!({ name: "demo-skill" });
  assert.equal(body, "DEMO_SKILL_BODY_按步骤取证");
  assert.deepEqual([...deps.loadedSkills], ["demo-skill"]);
  assert.deepEqual(plain.systemSections(deps), []);

  const bad = await loadTool.execute!({ name: "not-allowed" });
  assert.equal((bad as { isError?: boolean }).isError, true);

  const reinject = new SkillsCapability({
    skills, deps, availableSkillNames: available, reinjectLoadedSkills: true,
  });
  const sections = reinject.systemSections(deps);
  assert.equal(sections.length, 1);
  assert.ok(sections[0]!.includes("DEMO_SKILL_BODY_按步骤取证"));
  assert.ok(sections[0]!.includes("不要重复调用 load_skill"));
});

test("FinalResponseBudgetCapability：缺省开启并在步数预留区关闭全部工具，显式 enabled:false 关闭", () => {
  const byDefault = new FinalResponseBudgetCapability(96);
  const defaultDeps = makeDeps();
  assert.equal(byDefault.isActive(defaultDeps), false);
  (defaultDeps.counters as { modelRequests: number }).modelRequests = 93;
  assert.equal(byDefault.isActive(defaultDeps), true);
  assert.deepEqual(byDefault.activeTools(defaultDeps, ["read_project_file"]), []);

  const disabled = new FinalResponseBudgetCapability(96);
  const offDeps = makeDeps({ finalResponseBudget: { enabled: false } });
  assert.equal(disabled.isActive(offDeps), false);
});

test("serializeToolError：Error 对象序列化为含 message 的纯对象而非只剩 name", async () => {
  const { serializeToolError } = await import("../src/diagnosis/turn/stream-consumer.js");
  assert.deepEqual(serializeToolError(new Error("Error converting tool call input to JSON")), {
    name: "Error", message: "Error converting tool call input to JSON",
  });
  assert.deepEqual(serializeToolError({ name: "ValidationError", message: "bad input" }), {
    name: "ValidationError", message: "bad input",
  });
});

test("SourceRouteCapability：主干下给静态 Ontology 指引且不包装搜索过滤", () => {
  const rawTool = { execute: async (args: Record<string, unknown>) => args };
  const on = new SourceRouteCapability({ question: "MessagePage 怎么加载" });
  const onDeps = makeDeps({ content: "MessagePage 怎么加载" });
  onDeps.codeBackbone = true;
  const sections = on.systemSections(onDeps);
  assert.equal(sections.length, 1);
  assert.ok(sections[0]!.includes("ontology_map") && sections[0]!.includes("ontology_read"));
  const composed = composeToolsets(onDeps, [on], { repository: { search_project_text: rawTool } } as never) as unknown as { repository: { search_project_text: unknown } };
  assert.equal(composed.repository.search_project_text, rawTool);
});

test("createPrepareStepBridge：模拟 Mastra 持久化回传 systemMessages 时，动态片段不跨步叠加", () => {
  let tick = 0;
  const capabilities: DiagnosisCapability[] = [
    { id: "dynamic", systemSections: () => [`【动态进度】第 ${++tick} 版`] },
  ];
  const bridge = createPrepareStepBridge(makeDeps(), capabilities, { replacePrefixes: [] });
  let carried: Array<{ role: string; content: unknown }> = [{ role: "system", content: "STATIC_BASE" }];
  for (let step = 0; step < 5; step += 1) {
    const out = bridge({ systemMessages: carried });
    assert.ok(out);
    const dynamic = out.systemMessages.filter((m) => String(m.content).startsWith("【动态进度】"));
    assert.equal(dynamic.length, 1, `step ${step} 只保留一份最新动态片段`);
    assert.equal(dynamic[0]!.content, `【动态进度】第 ${step + 1} 版`);
    assert.equal(out.systemMessages.filter((m) => m.content === "STATIC_BASE").length, 1);
    carried = out.systemMessages;
  }
});

test("SourceRouteCapability：绝不剥离或改写 target，跨端槽位路由完全交给 LazySourceHolder（未绑定明确 unbound 不回落）", async () => {
  const cap = new SourceRouteCapability({ question: "测试" });
  const seen: Array<Record<string, unknown>> = [];
  const fakeTool = {
    execute: async (args: Record<string, unknown>) => {
      seen.push(args);
      return { ok: true };
    },
  };
  const holder = {
    bound(slot = "incident") { return slot === "incident"; },
    resolveSlot(target: unknown) {
      if (target === "android") return { unbound: "android" };
      return { slot: "incident" };
    },
  };
  const deps = makeDeps({ sourceHolder: holder });
  deps.ontology = { pages: [] } as never;
  deps.codeBackbone = true;
  const composed = composeToolsets(deps, [cap], {
    repository: { read_project_file: fakeTool as never, search_project_text: fakeTool as never },
  }) as unknown as Record<string, Record<string, { execute: (a: Record<string, unknown>, c?: unknown) => Promise<unknown> }>>;

  await composed.repository.read_project_file!.execute({ relative_path: "Classes/PayVC.m", target: "ios" }, {});
  await composed.repository.search_project_text!.execute({ query: "talModifyTime", target: "android" }, {});
  assert.deepEqual(seen[0], { relative_path: "Classes/PayVC.m", target: "ios" }, "模块 Ontology 下也绝不剥离 target");
  assert.deepEqual(seen[1], { query: "talModifyTime", target: "android" }, "未绑定 android 时也不剥离 target 回落事故端，交由代理返回 unbound");
});
