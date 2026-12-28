import test from "node:test";
import assert from "node:assert/strict";

import {
  buildOntologyModuleContext,
  createOntologyMapTool,
  createOntologyReadTool,
  formatOntologyGuide,
  pageReadEvidence,
} from "../src/diagnosis/turn/ontology.js";
import type { SourceRouteModuleHint } from "../src/diagnosis/source-scope-router.js";
import { TurnDeps } from "../src/diagnosis/turn/deps.js";
import { ResultCoverage } from "../src/diagnosis/result-coverage.js";

const HINT: SourceRouteModuleHint = {
  id: "pay",
  name: "支付模块",
  platforms: {
    harmony: {
      pages: [
        { name: "PayPage", source: "pages/Pay.ets:10", role: "entry", summary: "提交 pay(:60)" },
      ],
      known_gaps: ["服务端回调未收录"],
    },
    android: {
      pages: [
        { name: "PayActivity", source: "src/PayActivity.kt:20", role: "entry", summary: "doPay(:40)" },
      ],
    },
    ios: {
      pages: [
        { name: "PayVC", source: "Classes/PayVC.m:15", role: "entry", summary: "submit(:80)" },
      ],
    },
  },
};

function makeDeps() {
  return new TurnDeps({
    input: { conversation: { id: "ont-tools", messages: [], evidence_state: {} }, content: "梳理支付模块" },
    runStartedAt: Date.now(), maxToolFailures: 40, toolCallLimit: 120, coverage: new ResultCoverage(),
  });
}

test("OntologyModuleContext 按平台解析 curated 页面路径与行号，指南强调 ev_id 与真实对照快照绑定口径", () => {
  const files = ["pages/Pay.ets", "src/PayActivity.kt", "Classes/PayVC.m"];
  const ctx = buildOntologyModuleContext(HINT, files);
  assert.equal(ctx.pages.length, 3);
  assert.equal(ctx.perPlatform.harmony, 1);
  assert.equal(ctx.perPlatform.android, 1);
  assert.equal(ctx.perPlatform.ios, 1);
  assert.ok(ctx.knownGaps.some((g) => g.includes("回调")));

  const guide = formatOntologyGuide(ctx);
  assert.ok(guide.includes("ontology_read"));
  assert.ok(guide.includes("prepare_source") && guide.includes("对照快照"));
  assert.ok(!guide.includes("本模块三端源码在同一主工作区"));
});

test("ontology_read 并行批量读取并原样返回内部真实读页 ev_id 与行内容", async () => {
  const ctx = buildOntologyModuleContext(HINT, []);
  let active = 0;
  let maxConcurrent = 0;
  const tool = createOntologyReadTool(
    () => ctx,
    async (args) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      const id = `ev-fake-${args.relative_path.replace(/\W/g, "")}-${args.start_line}`;
      return {
        result: {
          content: `1: line of ${args.relative_path}`,
          start_line: args.start_line,
          end_line: args.start_line,
          total_lines: 100,
        },
        evidence_refs: [{ id }],
      };
    },
  );
  const out = await tool.execute!({
    items: [{ page: "PayPage" }, { page: "PayActivity", start_line: 40, end_line: 60 }, { page: "PayVC" }],
  }) as { items: Array<{ ev_id: string; relative_path: string; start_line: number }>; failed: unknown[] };

  assert.equal(out.failed.length, 0);
  assert.equal(out.items.length, 3);
  assert.ok(maxConcurrent > 1, "ontology_read should fan out inner read_project_file calls concurrently");
  assert.equal(out.items[1]!.start_line, 40);
  for (const item of out.items) assert.ok(item.ev_id.startsWith("ev-fake-"));

  // Unknown page goes to failed, not whole-tool crash
  const partial = await tool.execute!({ items: [{ page: "不存在的页面XYZ" }] }) as { items: unknown[]; failed: unknown[] };
  assert.equal(partial.items.length, 0);
  assert.equal(partial.failed.length, 1);
});

test("ontology_map 返回已读页面的真实读页 ev-ID 列表，pageReadEvidence 聚合区间", async () => {
  const ctx = buildOntologyModuleContext(HINT, []);
  const deps = makeDeps();
  // Simulate two read pages registered into deps.observedIds + registry
  const reg = deps.registry as unknown as { add: (entry: unknown) => void };
  reg.add({
    id: "ev-p1", kind: "source", source: "mcp:read_project_file",
    location: "pages/Pay.ets:10",
    observation_context: { delivered_end_line: 70 },
  });
  deps.observedIds.add("ev-p1");
  const evidence = pageReadEvidence(deps, ctx.pages[0]!);
  assert.deepEqual(evidence, [{ ev_id: "ev-p1", start_line: 10, end_line: 70 }]);

  const tool = createOntologyMapTool(() => ctx, deps);
  const out = await tool.execute!({}) as { pages: Array<{ name: string; read_pages: unknown[] }> };
  assert.equal(out.pages[0]!.read_pages.length, 1);
  assert.equal(out.pages[1]!.read_pages.length, 0);
});

test("computePageRouteLinks 将 AST URL 字面量与 route 配对成同端页面跳转边", async () => {
  const { computePageRouteLinks } = await import("../src/diagnosis/turn/ontology.js");
  const pages = [
    { platform: "harmony", name: "ListPage", relativePath: "pages/List.ets", anchorLine: 1, role: "entry", route: "talxesapp://order/ListPage", summary: "", routeUrls: [{ url: "talxesapp://order/DetailPage?from=list", line: 88 }] },
    { platform: "harmony", name: "DetailPage", relativePath: "pages/Detail.ets", anchorLine: 1, role: "page", route: "talxesapp://order/DetailPage", summary: "" },
    { platform: "android", name: "DetailActivity", relativePath: "src/Detail.kt", anchorLine: 1, role: "page", route: "talxesapp://order/DetailPage", summary: "" },
  ];
  const edges = computePageRouteLinks(pages);
  assert.equal(edges.length, 1);
  assert.equal(edges[0]!.from_page, "ListPage");
  assert.equal(edges[0]!.to_page, "DetailPage");
  assert.equal(edges[0]!.line, 88);
});

test("ontology_read 按 symbols 用 AST 精确区间读取完整方法，未知符号给出候选而不瞎读", async () => {
  const ctx = buildOntologyModuleContext(HINT, []);
  const { AstMenuCache, enrichOntologyWithAstMenu } = await import("../src/diagnosis/turn/ontology.js");
  const fakeMenuCall = async ({ relative_paths }: { relative_paths: string[] }) => ({
    files: relative_paths.map((p) => ({
      relative_path: p,
      route_urls: [],
      symbols: p.endsWith("Pay.ets")
        ? [
            { name: "getData", owner: "PayPage", kind: "method", start_line: 124, end_line: 143, lines: 20 },
            { name: "submit", owner: "PayPage", kind: "method", start_line: 250, end_line: 292, lines: 43 },
          ]
        : [],
    })),
  });
  const cache = new AstMenuCache(fakeMenuCall);
  await enrichOntologyWithAstMenu(ctx, cache);

  const mapTool = createOntologyMapTool(() => ctx, makeDeps());
  const mapBrief = await mapTool.execute!({ platform: "harmony" }) as {
    pages: Array<{ name: string; core_methods: string[] }>;
  };
  assert.ok(mapBrief.pages[0]!.core_methods.some((s) => s.startsWith("getData:")));
  const mapOut = await mapTool.execute!({ page: "PayPage" }) as {
    pages: Array<{ name: string; symbols: Array<{ name: string; start_line: number; end_line: number }> }>;
  };
  assert.equal(mapOut.pages[0]!.symbols.length, 2);
  assert.equal(mapOut.pages[0]!.symbols[0]!.start_line, 124);

  const readCalls: Array<{ start_line: number; end_line: number }> = [];
  const readTool = createOntologyReadTool(() => ctx, async (args) => {
    readCalls.push({ start_line: args.start_line, end_line: args.end_line });
    return {
      result: {
        content: `lines ${args.start_line}-${args.end_line}`,
        start_line: args.start_line, end_line: args.end_line, total_lines: 300,
      },
      evidence_refs: [{ id: `ev-${args.start_line}-${args.end_line}` }],
    };
  }, { astCache: cache });

  const out = await readTool.execute!({
    items: [{ page: "PayPage", symbols: ["getData", "submit", "noSuchMethodXYZ"] }],
  }) as {
    items: Array<{ symbol?: string; start_line: number; end_line: number; ev_id: string; ev_ids: string[] }>;
    failed: Array<{ symbol?: string; unmatched_symbol?: boolean }>;
  };
  assert.equal(out.items.length, 2);
  assert.deepEqual(readCalls.map((c) => [c.start_line, c.end_line]), [[124, 143], [250, 292]]);
  assert.equal(out.items[0]!.ev_id, "ev-124-143");
  assert.deepEqual(out.items[0]!.ev_ids, ["ev-124-143"]);
  assert.equal(out.failed.length, 1);
  assert.equal(out.failed[0]!.unmatched_symbol, true);
});

test("ontology_read pages 自动打包：模型只传页面名，后端按 summary 行号映射 AST 方法整段读取并附 ev_id", async () => {
  const ctx = buildOntologyModuleContext(HINT, []);
  const { AstMenuCache } = await import("../src/diagnosis/turn/ontology.js");
  const cache = new AstMenuCache(async () => ({
    files: ["pages/Pay.ets"].map((p) => ({
      relative_path: p, route_urls: [],
      symbols: [
        { name: "getData", owner: "PayPage", kind: "method", start_line: 55, end_line: 90, lines: 36 },
        { name: "pay", owner: "PayPage", kind: "method", start_line: 60, end_line: 75, lines: 16 },
        { name: "payInternal", owner: "PayPage", kind: "method", start_line: 100, end_line: 130, lines: 31 },
      ],
    })),
  }));
  await cache.prefetch(["pages/Pay.ets"]);
  for (const p of ctx.pages) {
    if (p.name === "PayPage") {
      p.symbols = (await cache.get(p.relativePath)).symbols;
      // summary mentions pay(:60) and payInternal(:100)
      p.summary = "pay(:60) 与 payInternal(:100)";
    }
  }
  const readCalls: number[][] = [];
  const tool = createOntologyReadTool(() => ctx, async (args) => {
    readCalls.push([args.start_line, args.end_line]);
    return {
      result: { content: `code ${args.start_line}-${args.end_line}`, start_line: args.start_line, end_line: args.end_line },
      evidence_refs: [{ id: `ev-seg-${args.start_line}` }],
    };
  }, { astCache: cache });

  const out = await tool.execute!({ pages: ["PayPage"] }) as { evidence_text: string; next_pages: string[] };
  assert.ok(readCalls.some(([s, e]) => s <= 60 && e >= 75), "coherent block should cover method 60-75 (merged with nearby method)");
  assert.ok(out.evidence_text.includes("code "));
  assert.ok(out.evidence_text.includes("ev-seg-") || out.evidence_text.includes("[E"));
});

test("autoCoreSpansForPage 覆盖超过 6 个的全部 summary 点名方法并包含字段上下文", async () => {
  const { autoCoreSpansForPage } = await import("../src/diagnosis/turn/ontology.js");
  const lines = Array.from({ length: 12 }, (_, i) => 20 + i * 30); // 12 methods spaced 30 lines apart (no merge at gap 25 if method len 12 -> gap 18 merges; use spacing 50)
  const spaced = Array.from({ length: 12 }, (_, i) => 20 + i * 60);
  const summary = spaced.map((l) => `m${l}(:${l})`).join(" ");
  const page = {
    platform: "harmony", name: "BigPage", relativePath: "pages/Big.ets", anchorLine: spaced[0]!,
    role: "entry", route: "", summary,
    fields: [{ name: "listData", owner: "BigPage", kind: "field", start_line: 5, end_line: 7, lines: 3 }],
    symbols: [
      ...spaced.map((l) => ({ name: `m${l}`, owner: "BigPage", kind: "method", start_line: l, end_line: l + 12, lines: 13 })),
    ],
  } as never;
  void lines;
  const spans = autoCoreSpansForPage(page);
  for (const l of spaced) {
    assert.ok(spans.some((s) => s.start <= l && s.end >= l + 12), `method at ${l} should be included`);
  }
  assert.ok(spans.some((s) => s.start <= 5 && s.end >= 7), "field initializer context should be included");
});

test("ontology_read pages 自动打包：短文件区间超 EOF 时按 next_line=null 正常返回已读页，不丢段也不越界重读", async () => {
  const ctx = buildOntologyModuleContext(HINT, []);
  const page = ctx.pages.find((p) => p.name === "PayPage")!;
  page.relativePath = "pages/Short.ets";
  page.anchorLine = 8;
  page.summary = "提交 pay(:60)";
  page.symbols = [{ name: "pay", owner: "PayPage", kind: "method", start_line: 60, end_line: 92, lines: 33 }];
  const total = 95;
  const calls: Array<[number, number]> = [];
  const tool = createOntologyReadTool(() => ctx, async (args) => {
    calls.push([args.start_line, args.end_line!]);
    if (args.start_line > total) throw new Error(`start_line(${args.start_line}) 超出文件末尾(共 ${total} 行)`);
    const delivered = Math.min(args.end_line!, total);
    const content = Array.from({ length: delivered - args.start_line + 1 }, (_, i) => `${args.start_line + i}: line${args.start_line + i}`).join("\n");
    return {
      result: { content, start_line: args.start_line, end_line: delivered, total_lines: total, next_line: null },
      evidence_refs: [{ id: `ev-${args.start_line}-${delivered}`, source: "mcp:read_project_file", location: `pages/Short.ets:${args.start_line}`, observation_context: { delivered_end_line: delivered } }],
    };
  });
  const out = await tool.execute!({ pages: ["PayPage"] }) as { evidence_text: string };
  assert.ok(out.evidence_text.includes("60: line60"), "短文件核心段必须完整保留，不被后续越界读取异常吞掉");
  assert.ok(calls.every(([s]) => s <= total), "任何 inner read 的 start_line 都不得超过文件总行数");
  assert.equal(calls.some(([s]) => s === 96), false, "next_line=null 后不得再用 start=96 发起第二次读取");
});

test("autoCoreSpansForPage 合并标签去重，不堆叠 line-ref+line-ref", async () => {
  const { autoCoreSpansForPage } = await import("../src/diagnosis/turn/ontology.js");
  const page = {
    platform: "ios", name: "P", relativePath: "P.m", anchorLine: 50, role: "page", route: "",
    summary: "a(:20) b(:30) c(:40) d(:60) e(:70)",
    symbols: [20, 30, 40, 60, 70].map((l) => ({ name: "m" + l, owner: "P", kind: "method", start_line: l, end_line: l + 3, lines: 4 })),
  } as never;
  for (const sp of autoCoreSpansForPage(page)) {
    assert.ok(!sp.tag.includes("line-ref+line-ref"), `tag 不应重复堆叠 line-ref: ${sp.tag}`);
  }
});


test("ontology_read pages 精确同名命中多平台页面时全部读取并在标题标注平台", async () => {
  const hint: SourceRouteModuleHint = {
    id: "audio-dup",
    name: "音频",
    platforms: {
      harmony: {
        pages: [{ name: "SharedPlayer", component: "XesStudy", source: "XesStudy/SharedPlayer.ets:10", role: "list", route: "talxesapp://h", summary: "load(:12)" }],
      },
      ios: {
        pages: [{ name: "SharedPlayer", component: "CloudLearning_English", source: "Pod/SharedPlayer.m:20", role: "list", route: "talxesapp://i", summary: "load(:25)" }],
      },
    },
  };
  const ctx = buildOntologyModuleContext(hint, []);
  for (const p of ctx.pages) {
    p.symbols = [{ name: "load", owner: p.name, kind: "method", start_line: p.anchorLine + 2, end_line: p.anchorLine + 10, lines: 9 }];
  }
  const readPaths: string[] = [];
  const tool = createOntologyReadTool(() => ctx, async (args) => {
    readPaths.push(args.relative_path);
    return {
      result: { content: `body-of-${args.relative_path}`, start_line: args.start_line, end_line: args.end_line },
      evidence_refs: [{ id: `ev-${args.relative_path.replace(/\W/g, "")}-${args.start_line}`, observation_context: { delivered_end_line: args.end_line } }],
    };
  });
  const out = await tool.execute!({ pages: ["SharedPlayer"] }) as { evidence_text: string };
  assert.ok(readPaths.some((p) => p.includes("XesStudy/SharedPlayer.ets")), "鸿蒙同名页被读取");
  assert.ok(readPaths.some((p) => p.includes("Pod/SharedPlayer.m")), "iOS 同名页也被读取");
  assert.ok(out.evidence_text.includes("body-of-XesStudy/SharedPlayer.ets"));
  assert.ok(out.evidence_text.includes("body-of-Pod/SharedPlayer.m"));
  assert.ok(out.evidence_text.includes("SharedPlayer（harmony）"), "同名页标题标注 harmony 平台");
  assert.ok(out.evidence_text.includes("SharedPlayer（ios）"), "同名页标题标注 ios 平台");
});
