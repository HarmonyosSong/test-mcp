import test from "node:test";
import assert from "node:assert/strict";

import { parseFinalEnvelope } from "../src/diagnosis/final-envelope.js";
import { TurnDeps } from "../src/diagnosis/turn/deps.js";
import { ResultCoverage } from "../src/diagnosis/result-coverage.js";
import { ObservationRegistry } from "../src/diagnosis/observations.js";
import { investigationFor } from "../src/diagnosis/investigation.js";
import { ChatMessageSchema } from "../src/domain/schemas.js";

test("parseFinalEnvelope 剥离末尾 diagnosis-meta 块并解析布尔与证据映射，正文保持干净", () => {
  const raw = [
    "判定：信息查询",
    "跨报列表先拉取学期列表再请求跨报记录。",
    "",
    "```diagnosis-meta",
    JSON.stringify({
      consultation_requested: false,
      evidence_ids: ["ev-aaaaaaaaaaaaaaaa"],
      claims: [
        { text: "列表加载顺序", evidence_ids: ["ev-aaaaaaaaaaaaaaaa", "ev-bbbbbbbbbbbbbbbb"] },
        { text: "轮询分支", evidence_ids: ["ev-bbbbbbbbbbbbbbbb"] },
      ],
    }),
    "```",
  ].join("\n");
  const env = parseFinalEnvelope(raw);
  assert.equal(env.hasEnvelope, true);
  assert.equal(env.displayText, "判定：信息查询\n跨报列表先拉取学期列表再请求跨报记录。");
  assert.equal(env.displayText.includes("diagnosis-meta"), false);
  assert.equal(env.consultationRequested, false);
  assert.deepEqual(env.evidenceIds, ["ev-aaaaaaaaaaaaaaaa", "ev-bbbbbbbbbbbbbbbb"]);
  assert.equal(env.claims.length, 2);
});

test("parseFinalEnvelope 不误剥普通 JSON 代码块或非法 JSON，保持容错回退", () => {
  const plainJson = "判定：信息查询\n示例参数如下。\n```json\n{\"foo\": 1, \"bar\": [2]}\n```";
  const plain = parseFinalEnvelope(plainJson);
  assert.equal(plain.hasEnvelope, false);
  assert.equal(plain.displayText, plainJson);

  const broken = "判定：信息查询\n正文。\n```diagnosis-meta\n{not valid json}\n```";
  const bad = parseFinalEnvelope(broken);
  assert.equal(bad.hasEnvelope, false);
  assert.equal(bad.displayText, broken);

  const trailingText = "判定：信息查询\n正文。\n```diagnosis-meta\n{\"consultation_requested\": true}\n```\n后面还有解释";
  assert.equal(parseFinalEnvelope(trailingText).hasEnvelope, false);
});

test("E# 句柄先在原文展开再解析契约块，得到真实 ev-ID", () => {
  const deps = new TurnDeps({
    input: { conversation: { id: "env-expand", messages: [], evidence_state: {} }, content: "测试" },
    runStartedAt: Date.now(),
    maxToolFailures: 5,
    toolCallLimit: 10,
    coverage: new ResultCoverage(),
  });
  const realId = "ev-1234567890abcdef";
  const handle = deps.handleFor(realId);
  const raw = `判定：信息查询\n正文干净。\n\`\`\`diagnosis-meta\n{"consultation_requested": false, "evidence_ids": ["${handle}"]}\n\`\`\``;
  const env = parseFinalEnvelope(deps.expandHandles(raw));
  assert.equal(env.hasEnvelope, true);
  assert.deepEqual(env.evidenceIds, [realId]);
  assert.equal(env.displayText, "判定：信息查询\n正文干净。");
});

test("investigationFor 把结构化 claims 计入 cited 与折叠面板数据，并附完整读页结束行号", () => {
  const commit = "a".repeat(40);
  const evId = "ev-aaaaaaaaaaaaaaaa";
  const entry = {
    id: evId, kind: "source", source: "mcp:read_project_file", location: "src/Order.ets:10",
    source_context: { repository_id: "app", resolved_commit: commit, path: "src/Order.ets" },
    observation_context: { delivered_end_line: 60 },
  };
  const scope = { platform: "harmony", version: "7.107.0", build: null, repository_id: "app", resolved_commit: commit };
  const message = ChatMessageSchema.parse({
    role: "assistant",
    status: "completed",
    content: "判定：信息查询\n订单确认先校验库存再提交。",
    evidence_claims: [{ text: "下单前校验库存", evidence_ids: [evId] }],
  });
  const info = investigationFor({
    questionId: message.id,
    current: { ...scope, evidence_state: { entries: [entry] } },
    original: scope,
    initialIds: new Set(),
    message,
    verdict: "info_lookup",
  });
  assert.deepEqual(info.claims, [{ text: "下单前校验库存", evidence_ids: [evId] }]);
  const found = info.evidence.find((item) => item.id === evId);
  assert.ok(found, "evidence 列表包含结构化引用的读页");
  assert.equal(found.cited, true);
  assert.equal(found.end_line, 60);
  assert.equal(found.location, "src/Order.ets:10");
});

test("截断回执作为唯一观测引用时不能支撑 located/probable 定论，证据不足可如实引用说明缺口", async () => {
  const { validateFinalAnswer } = await import("../src/diagnosis/final-answer-validator.js");
  const entry = {
    id: "ev-cccccccccccccccc", kind: "external", source: "compass:consult_compass", location: null,
    observation_context: { truncated: true, consultation_id: "c-trunc-1" },
  };
  const registry = ObservationRegistry.restore({ entries: [entry] });
  const located = validateFinalAnswer(`判定：已定位\n根因已确认 ${entry.id}`, registry, {});
  assert.equal(located.ok, false);
  const insufficient = validateFinalAnswer(`判定：证据不足\n回执被截断，仅有部分信息 ${entry.id}`, registry, {});
  assert.equal(insufficient.ok, true);
});

test('读页底线不误杀纯日志定位：引用有效现场日志 ID 时即使顺手读过源码也放行；只引搜索命中仍打回', async () => {
  const { validateFinalAnswer } = await import("../src/diagnosis/final-answer-validator.js");
  const registry = new ObservationRegistry();
  const readRes = registry.capture("read_project_file", { relative_path: "src/Player.ts" }, {
    path: "src/Player.ts", start_line: 1, end_line: 10, content: "code",
  }) as { evidence_refs: Array<{ id: string }> };
  const logRes = registry.capture("query", { query: "r-901" }, {
    logs: [{ requestId: "r-901", msg: "NET_DOWN" }],
  }) as { evidence_refs: Array<{ id: string }> };
  const searchRes = registry.capture("search_project_text", { query: "NET_DOWN" }, {
    matches: [{ path: "src/Player.ts", line: 3, excerpt: "NET_DOWN" }],
  }) as { evidence_refs: Array<{ id: string }> };
  const readId = readRes.evidence_refs[0]!.id;
  const logId = logRes.evidence_refs[0]!.id;
  const searchId = searchRes.evidence_refs[0]!.id;

  // 纯日志结论：已引用真实日志 ev-ID，evidence_ids 含日志 ID，读过的源码页未挂引用 -> 放行
  assert.equal(validateFinalAnswer('判定：已定位\n本次因网络超时失败', registry, {
    question: '排查 requestId=r-901 失败原因', targetRequests: [], requireReadPageCitation: true,
    structuredEvidenceIds: [logId],
  }).ok, true);
  // 只引源码搜索命中 -> 仍要求真实读页
  const onlySearch = validateFinalAnswer('判定：已定位\n分支问题', registry, {
    requireReadPageCitation: true, structuredEvidenceIds: [searchId],
  });
  assert.equal(onlySearch.ok, false);
  if (!onlySearch.ok) assert.equal(onlySearch.code, 'source_read_citation');
});
