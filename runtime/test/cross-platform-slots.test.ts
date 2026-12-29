import test from "node:test";
import assert from "node:assert/strict";

import { LazySourceHolder, createLazySourceToolset } from "../src/capabilities/lazy-source.js";
import { createPrepareSourceTool } from "../src/capabilities/prepare-source-tool.js";
import { buildConsultationBrief } from "../src/capabilities/consult-tool.js";
import { ConversationRecordSchema } from "../src/domain/schemas.js";
import { SourceRouteCapability } from "../src/diagnosis/turn/capabilities/source-route.js";
import { composeToolsets, type ToolLike } from "../src/diagnosis/turn/capability.js";
import { TurnDeps } from "../src/diagnosis/turn/deps.js";
import { ResultCoverage } from "../src/diagnosis/result-coverage.js";
import {
  buildOntologyModuleContext,
  createOntologyMapTool,
  createOntologyReadTool,
  formatOntologyGuide,
  ontologyUnboundPlatformHint,
  type OntologyModuleContext,
} from "../src/diagnosis/turn/ontology.js";
import { createOntologySlotResolver, type SlotHolderLike } from "../src/diagnosis/turn/ontology-slots.js";

function makeTurnDeps(conversation: Record<string, unknown>, content = "跨报去结算按钮"): TurnDeps {
  return new TurnDeps({
    input: { conversation, content } as never,
    runStartedAt: Date.now(), maxToolFailures: 40, toolCallLimit: 120, coverage: new ResultCoverage(),
  } as never);
}

test("跨端源码槽位契约：未绑定 android 时传 target=android 明确返回 unbound，绝不回落鸿蒙主槽；绑定后读安卓会话", async () => {
  const harmonySearches: Record<string, unknown>[] = [];
  const androidSearches: Record<string, unknown>[] = [];
  const provider = {
    createRepositorySession: async (_convId: string, snapshotPath: string) => ({
      client: { disconnect: async () => undefined },
      toolsets: {
        repository: snapshotPath.includes("android")
          ? {
            search_project_text: {
              execute: async (args: Record<string, unknown>) => {
                androidSearches.push(args);
                return { matches: [{ path: "components/atc_course/A.kt", line: 10, excerpt: "fun goPay()" }] };
              },
            },
          }
          : {
            search_project_text: {
              execute: async (args: Record<string, unknown>) => {
                harmonySearches.push(args);
                return { matches: [{ path: "XesOrder/A.ets", line: 3, excerpt: "去结算" }] };
              },
            },
          },
      },
    }),
  };
  const holder = new LazySourceHolder(provider as never, "conv-cross-test");
  await holder.bind("/ws/harmony", "incident", "harmony");

  const lazyTools = createLazySourceToolset(holder).repository;
  const cap = new SourceRouteCapability({ question: "跨报跨端对照" });
  const deps = makeTurnDeps({ id: "conv-cross-test", messages: [] });
  deps.ontology = { pages: [] } as never;
  deps.codeBackbone = true;

  // 即使命中模块 Ontology，SourceRouteCapability 也不再包装/剥离 target
  const composed = composeToolsets(deps, [cap], { repository: lazyTools } as never) as unknown as {
    repository: Record<string, { execute: (a: Record<string, unknown>, c?: unknown) => Promise<Record<string, unknown>> }>;
  };
  const searchTool = composed.repository.search_project_text!;

  const unboundRes = await searchTool.execute({ query: "去结算", target: "android" });
  assert.equal(unboundRes.status, "unbound");
  assert.match(String(unboundRes.limitation), /未绑定/);
  assert.equal(harmonySearches.length, 0, "未绑定的 android target 绝不能静默回落搜索鸿蒙工作区");
  assert.equal(androidSearches.length, 0);

  await holder.bind("/ws/android", "android");
  const boundRes = await searchTool.execute({ query: "goPay", target: "android" });
  assert.equal((boundRes.matches as unknown[]).length, 1);
  assert.equal(androidSearches.length, 1);
  assert.equal(androidSearches[0]!.query, "goPay");
  assert.equal("target" in androidSearches[0]!, false, "target 仅作代理路由参数，下发 Python MCP 前剥离");
  assert.equal(harmonySearches.length, 0);
});

test("prepare_source：主端已绑定时普通重绑短路为 already_bound，不同 platform 正常绑对照槽且不污染主端 scope", async () => {
  const conversation = ConversationRecordSchema.parse({
    id: "conv-prep-test", title: "t", platform: "harmony", version: "7.105.0",
    workspace_path: "/ws/harmony", product_line: "xueersi",
    repository_id: "repo-h", resolved_commit: "a".repeat(40), requested_ref: "7.105.0",
  });
  const sessions: string[] = [];
  const holder = new LazySourceHolder({
    createRepositorySession: async (_id: string, ws: string) => {
      sessions.push(ws);
      return { client: { disconnect: async () => undefined }, toolsets: {} };
    },
  } as never, conversation.id);
  await holder.bind("/ws/harmony", "incident", "harmony");

  const bindCalls: Array<{ platform: string }> = [];
  const bind = async (input: { platform: "harmony" | "android" | "ios" }) => {
    bindCalls.push(input);
    return {
      platform: input.platform,
      product_line: "xueersi",
      version: "7.105.0",
      workspace_path: `/ws/${input.platform}`,
      repository_id: input.platform === "android" ? "repo-a" : "repo-h",
      repository_name: "repo",
      requested_ref: "7.105.0",
      resolved_commit: input.platform === "android" ? "b".repeat(40) : "a".repeat(40),
      source_repositories: [],
      source_completeness: "full",
      source_limitations: [],
    };
  };
  const tool = createPrepareSourceTool({ conversation, bind: bind as never, holder, content: "鸿蒙跨报" });
  const exec = (args: Record<string, unknown>) => tool.execute!(args, {} as never) as Promise<Record<string, unknown>>;

  const again = await exec({});
  assert.equal(again.status, "already_bound");
  const againPlat = await exec({ platform: "harmony" });
  assert.equal(againPlat.status, "already_bound");
  assert.equal(bindCalls.length, 0, "主端已绑定时重复绑主端不触发重新解析/物化");

  const cmp = await exec({ platform: "android" });
  assert.equal(cmp.status, "bound_compare");
  assert.equal(bindCalls.length, 1);
  assert.equal(bindCalls[0]!.platform, "android");
  assert.equal(conversation.platform, "harmony", "对照绑定不改动事故主平台");
  assert.equal(conversation.workspace_path, "/ws/harmony", "对照绑定不替换主工作区路径");
  assert.equal(conversation.compare_sources?.android?.platform, "android");
  assert.equal(holder.bound("android"), true);
  assert.ok(sessions.includes("/ws/android") && sessions.includes("/ws/harmony"));
});

test("Ontology 多平台槽位：未绑定平台提前拒绝且零读页/零菜单调用；绑定后按各自索引与 AST 菜单精确读对照端源码", async () => {
  const androidKt = "atc_course/src/main/java/com/tal/xes/business/atc/activity/CrossReportSucRecordActivity.kt";
  const androidMounted = `components/atc_course/${androidKt}`;
  const harmonyEts = "XesOrder/src/main/ets/components/crossReport/CrossReportListPage.ets";

  const boundSlots = new Set<string>(["incident"]);
  let androidBoundFlag = false;
  let menuCalls = 0;
  const readCalls: Array<{ relative_path: string; target?: string }> = [];

  const holderMock: SlotHolderLike = {
    bound: (slot = "incident") => slot === "incident" || (slot === "android" && androidBoundFlag) || boundSlots.has(slot),
    resolveSlot: (target) => {
      if (target === "harmony" || target === "incident" || target == null) return { slot: "incident" };
      if (target === "android") return androidBoundFlag ? { slot: "android" } : { unbound: "android" };
      if (target === "ios") return { unbound: "ios" };
      return { unbound: "compare" };
    },
    findTool: (name, slot = "incident") => {
      if (name === "snapshot_file_index") {
        return {
          execute: async () => ({
            files: slot === "android" ? [androidMounted] : [harmonyEts],
          }),
        };
      }
      if (name === "get_symbol_menu") {
        return {
          execute: async (args: Record<string, unknown>) => {
            const relative_paths = args.relative_paths as string[];
            menuCalls += 1;
            return {
              files: relative_paths.map((p) => ({
                relative_path: p,
                symbols: slot === "android"
                  ? [{ name: "initView", owner: "CrossReportSucRecordActivity", kind: "method", start_line: 103, end_line: 115, lines: 13 }]
                  : [{ name: "build", owner: "CrossReportListPage", kind: "method", start_line: 5, end_line: 20, lines: 16 }],
                fields: [],
                route_urls: [],
                outline_degraded: false,
              })),
            };
          },
        };
      }
      return null;
    },
  };

  const slots = createOntologySlotResolver({
    holder: holderMock,
    mainPlatform: () => "harmony",
  });

  const gaps = (n: number) => Array.from({ length: n }, (_, i) => `gap-${i}`);
  const hint = {
    id: "cross-report", name: "跨报",
    platforms: {
      harmony: { pages: [{ name: "CrossReportListPage", component: "XesOrder", source: `${harmonyEts}:1`, route: "talxesapp://order/list" }], known_gaps: gaps(7).map((g) => `h:${g}`) },
      android: {
        pages: [{ name: "CrossReportSucRecordActivity", component: "atc_course", source: `${androidKt}:48`, route: "" }],
        known_gaps: gaps(7).map((g) => `a:${g}`),
      },
      ios: { pages: [{ name: "XesAppCrossReportVC", component: "XesAppCourseCenter", source: "XesAppCourseCenter/VC.m:10", route: "talxesapp://CourseCenter/CrossReport" }], known_gaps: gaps(7).map((g) => `i:${g}`) },
    },
  };
  const ctx: OntologyModuleContext = buildOntologyModuleContext(hint, [harmonyEts]);

  // known_gaps 三端轮转配额：7+7+7 截到 12 时每端各 4 条，iOS 不再被 slice(0,12) 清零
  assert.equal(ctx.knownGaps.length, 12);
  assert.equal(ctx.knownGaps.filter((g) => g.startsWith("harmony:")).length, 4);
  assert.equal(ctx.knownGaps.filter((g) => g.startsWith("android:")).length, 4);
  assert.equal(ctx.knownGaps.filter((g) => g.startsWith("ios:")).length, 4);
  assert.ok(formatOntologyGuide(ctx).includes("不要把里面的字符串直接当 relative_path"));

  const deps = { observedIds: new Set<string>(), registry: { get: () => undefined } } as unknown as TurnDeps;
  const mapTool = createOntologyMapTool(() => ctx, deps, {
    slots,
    ensureContextReady: async (m) => {
      if (!m) return;
      for (const pl of ["harmony", "android"]) {
        if (slots.isPlatformBound(pl)) {
          const h = slots.forPlatform(pl);
          const { enrichOntologyPlatformPages } = await import("../src/diagnosis/turn/ontology.js");
          await enrichOntologyPlatformPages(m, pl, h.astCache, await h.fileIndex());
        }
      }
      m.astMenuReady = true;
    },
  });
  const readTool = createOntologyReadTool(
    () => ctx,
    async (args) => {
      readCalls.push(args);
      if (args.target !== "android") throw new Error("跨端对照读页必须带 target=android，实际收到 " + String(args.target));
      return {
        result: { path: args.relative_path, start_line: args.start_line, end_line: args.end_line, content: `${args.start_line}: class CrossReportSucRecordActivity` },
        evidence_refs: [{ id: "ev-android00112233", observation_context: { delivered_end_line: args.end_line } }],
      };
    },
    { slots },
  );

  // 1) 未绑定 android：ontology_map / ontology_read 都明确 unbound，且零菜单调用、零读页调用
  const unboundMap = await mapTool.execute!({ platform: "android", query: "CrossReportSucRecordActivity" }) as Record<string, unknown>;
  assert.equal(unboundMap.unbound, true);
  assert.deepEqual(unboundMap.files, []);

  const unboundRead = await readTool.execute!({ items: [{ page: "CrossReportSucRecordActivity", platform: "android", symbols: ["initView"] }] }) as { items: unknown[]; failed: Array<{ unbound?: boolean; error: string }> };
  assert.equal(unboundRead.items.length, 0);
  assert.equal(unboundRead.failed[0]!.unbound, true);
  assert.ok(unboundRead.failed[0]!.error.includes("尚未绑定"));

  // 即使只传 .kt 路径未传 platform，也能按后缀识别为 android 槽未绑定而不去鸿蒙仓乱读
  const ktPathRead = await readTool.execute!({ items: [{ relative_path: androidKt, start_line: 103, end_line: 110 }] }) as { failed: Array<{ unbound?: boolean }> };
  assert.equal(ktPathRead.failed[0]!.unbound, true);
  assert.equal(readCalls.length, 0, "未绑定对照端时不产生任何跨工作区错误读文件调用");
  const menuCallsBeforeBind = menuCalls;

  // 2) 绑定 android 后：模块地图里安卓页面有真实 AST 方法且路径经安卓索引映射，鸿蒙路径不被篡改
  androidBoundFlag = true;
  boundSlots.add("android");
  ctx.astMenuReady = false;
  const modMap = await mapTool.execute!({}) as {
    known_gaps: string[];
    unbound_platforms?: string[];
    pages: Array<{ platform: string; name: string; relative_path: string; total_symbols: number; snapshot_bound?: boolean; core_methods: string[] }>;
  };
  const andPage = modMap.pages.find((p) => p.name === "CrossReportSucRecordActivity")!;
  const harPage = modMap.pages.find((p) => p.name === "CrossReportListPage")!;
  assert.equal(andPage.snapshot_bound, true);
  assert.equal(andPage.relative_path, androidMounted);
  assert.equal(andPage.total_symbols, 1);
  assert.ok(andPage.core_methods.some((m) => m.startsWith("initView:103")));
  assert.equal(harPage.relative_path, harmonyEts);
  assert.equal(harPage.snapshot_bound, true);
  assert.ok(modMap.unbound_platforms?.includes("ios"));
  assert.ok(menuCalls > menuCallsBeforeBind);

  // 3) ontology_read 指定 android 精确读 initView 方法源码并带 target=android
  const readRes = await readTool.execute!({
    items: [{ relative_path: androidMounted, platform: "android", symbols: ["initView"] }],
  }) as { items: Array<{ ev_id: string; platform: string; start_line: number; end_line: number }>; failed: unknown[] };
  assert.equal(readRes.failed.length, 0);
  assert.equal(readRes.items.length, 1);
  assert.equal(readRes.items[0]!.platform, "android");
  assert.equal(readRes.items[0]!.ev_id, "ev-android00112233");
  assert.equal(readRes.items[0]!.start_line, 103);
  assert.equal(readRes.items[0]!.end_line, 115);
  assert.ok(readCalls.every((c) => c.target === "android"));

  // 4) 纯函数提示文案不含残缺路径要求
  assert.ok(ontologyUnboundPlatformHint("ios").includes("ios"));
});

test("buildConsultationBrief 附带服务端协查边界，约束 Compass 不输出客户端源码缺失甩锅段落", () => {
  const conv = ConversationRecordSchema.parse({
    id: "c1", title: "t",
    messages: [{ id: "m1", role: "user", content: "鸿蒙跨报去结算不显示", status: "completed", created_at: new Date().toISOString(), steps: [] }],
  });
  const brief = buildConsultationBrief(conv, "查 successRecord 的 kuabaoStatus 枚举含义", "");
  assert.ok(brief.includes("协查范围约束"));
  assert.ok(brief.includes("不要替客户端侧下原生客户端代码结论"));
  assert.ok(brief.includes("查 successRecord 的 kuabaoStatus 枚举含义"));
});


test("终稿校验 feedback 聚焦修正具体引用与无依据断言，不再诱导模型改判「证据不足」", async () => {
  const { validateFinalAnswer } = await import("../src/diagnosis/final-answer-validator.js");
  const { ObservationRegistry } = await import("../src/diagnosis/observations.js");
  const registry = new ObservationRegistry();
  for (const text of [
    "判定：已定位\n服务端导致问题但没有现场证据。",
    "判定：已定位\n提到某错误码 ev-0000000000000000，但 ID 不存在。",
  ]) {
    const res = validateFinalAnswer(text, registry, {
      question: "学员 12345 请求失败", targetRequests: [], calledTools: [],
      requireReadPageCitation: true,
    });
    assert.equal(res.ok, false);
    assert.ok(!("feedback" in res && /改判「证据不足」|改为「证据不足」|请用「判定：证据不足」/.test(res.feedback)), `不应诱导改判证据不足：${res.ok ? "" : res.feedback}`);
  }
});

test('防小作文回流：RoundGuard 不再给读搜结果塞 coverage_hint/round_guard_reminder，Ontology 不再塞教学 hint/note', async () => {
  const { RoundGuard } = await import("../src/diagnosis/round-guard.js");
  const { ObservationRegistry } = await import("../src/diagnosis/observations.js");
  const guard = new RoundGuard({ observations: new ObservationRegistry(), noProgressNudgeAt: 1 });
  const readTool = guard.wrap({
    execute: async () => ({ path: "A.ets", start_line: 1, end_line: 10, truncated: true, next_line: 11, content: "1: a" }),
  } as never, "repository", "read_project_file") as { execute: (a: Record<string, unknown>) => Promise<unknown> };
  const r = await readTool.execute({ relative_path: "A.ets", start_line: 1, end_line: 50 }) as { result: Record<string, unknown> };
  assert.equal(r.result.truncated, true);
  assert.equal(r.result.next_line, 11);
  assert.equal("coverage_hint" in r.result, false, "截断续读提示用 next_line 字段表达，不塞 coverage_hint");

  for (let i = 0; i < 3; i++) {
    const sTool = guard.wrap({ execute: async () => ({ matches: [], scanned_files: 10, next_cursor: null }) } as never, "repository", "search_project_text") as { execute: (a: Record<string, unknown>) => Promise<unknown> };
    const s = await sTool.execute({ query: `q${i}` }) as { result: Record<string, unknown> };
    assert.equal("coverage_hint" in s.result, false);
    assert.equal("round_guard_reminder" in s.result, false);
  }
  assert.ok(guard.stats.nudges > 0, "无进展观测计数仍保留");

  const ctx = buildOntologyModuleContext({
    id: "m", name: "模块",
    platforms: { harmony: { pages: [{ name: "P", component: "C", source: "a.ets:1", route: "" }], known_gaps: [] } },
  } as never, ["a.ets"]);
  ctx.pages[0]!.symbols = [{ name: "build", owner: "P", kind: "method", start_line: 1, end_line: 3, lines: 3 }];
  const deps = { observedIds: new Set<string>(), registry: { get: () => undefined } } as never;
  const mapTool = createOntologyMapTool(() => ctx, deps);
  const mOut = await mapTool.execute!({}) as Record<string, unknown>;
  assert.equal("platforms_hint" in mOut, false);

  const readOnto = createOntologyReadTool(() => ctx, async (args) => ({
    result: { path: args.relative_path, start_line: args.start_line, end_line: args.end_line, content: `${args.start_line}: code` },
    evidence_refs: [{ id: "ev-abcdef0123456789", observation_context: { delivered_end_line: args.end_line } }],
  }));
  const pagesOut = await readOnto.execute!({ pages: ["P"] }) as Record<string, unknown>;
  assert.equal("note" in pagesOut, false, "pages 模式成功返回不附教学 note");
  const itemsOut = await readOnto.execute!({ items: [{ page: "P", symbols: ["build"] }] }) as Record<string, unknown>;
  assert.equal("note" in itemsOut, false, "items 模式成功返回不附教学 note");
});
