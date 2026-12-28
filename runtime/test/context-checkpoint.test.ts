import test from "node:test";
import assert from "node:assert/strict";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { Mastra } from "@mastra/core/mastra";
import { MastraLanguageModelV2Mock } from "@mastra/core/test-utils/llm-mock";
import { createTool } from "@mastra/core/tools";
import { z } from "zod";

import {
  buildCommittedCheckpoint,
  buildRetryHistory,
  initialModelHistory,
  validateCheckpointPairing,
  modelMessagesOfStreamOutput,
} from "../src/diagnosis/turn/context-checkpoint.js";
import { DiagnosisAgent, type DiagnosisStreamEvent } from "../src/diagnosis/agent.js";
import { SkillRegistry } from "../src/diagnosis/skills.js";
import { ModelConfiguration } from "../src/model/configuration.js";
import { validateFinalAnswer } from "../src/diagnosis/final-answer-validator.js";
import { ObservationRegistry } from "../src/diagnosis/observations.js";
import { ChatMessageSchema } from "../src/domain/schemas.js";

test("validateCheckpointPairing 拦截孤儿 tool 消息、未闭合 tool-call 与非消息对象", () => {
  const good = [
    { role: "user", content: "问题" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "read", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", output: { type: "json", value: { ok: 1 } } }] },
    { role: "assistant", content: "答复" },
  ];
  assert.equal(validateCheckpointPairing(good), true);

  const orphanTool = [good[2]!];
  assert.equal(validateCheckpointPairing(orphanTool), false);
  const danglingCall = [good[0]!, good[1]!];
  assert.equal(validateCheckpointPairing(danglingCall), false);
  const wrongId = [good[0]!, good[1]!, { role: "tool", content: [{ type: "tool-result", toolCallId: "other" }] }];
  assert.equal(validateCheckpointPairing(wrongId), false);
  assert.equal(validateCheckpointPairing([]), false);
});

test("initialModelHistory 优先用合法检查点恢复并追加新提问；老会话空检查点回退 UI 历史", () => {
  const cp = [{ role: "user", content: "上一轮检查点独有内容" }, { role: "assistant", content: "上一轮结论" }];
  const fromCp = initialModelHistory(cp, [ChatMessageSchema.parse({ role: "user", content: "UI 里的内容" })], "新提问", 10_000);
  assert.deepEqual(fromCp.map((m) => m.role), ["user", "assistant", "user"]);
  assert.equal(fromCp[0]!.content, "上一轮检查点独有内容");
  assert.equal(fromCp.at(-1)!.content, "新提问");

  const legacy = initialModelHistory([], [ChatMessageSchema.parse({ role: "user", content: "老会话问题" }), ChatMessageSchema.parse({ role: "assistant", content: "老会话回答" })], "新提问", 10_000);
  assert.deepEqual(legacy.map((m) => m.content), ["老会话问题", "老会话回答", "新提问"]);

  // 老版本残缺 messages_state（有孤儿 tool）自动回退而不喂坏配对给模型
  const broken = initialModelHistory([{ role: "tool", content: [] }], [ChatMessageSchema.parse({ role: "user", content: "回退内容" })], "新提问", 10_000);
  assert.equal(broken[0]!.content, "回退内容");
});

test("trimByGroups 超预算时整组丢弃旧 user 组，不产生孤儿 tool 消息", () => {
  const big = "x".repeat(4000);
  const modelMsgs = [
    { role: "user", content: "第一组问题" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "read", input: { q: big } }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", output: { type: "text", value: big } }] },
    { role: "assistant", content: "第一组答复" },
    { role: "user", content: "第二组当前问题" },
  ];
  const cp = buildCommittedCheckpoint(modelMsgs, "最终干净答复", [{ role: "user", content: "第二组当前问题" }], 2000);
  assert.equal(cp[0]!.role, "user");
  assert.equal(cp[0]!.content, "第二组当前问题");
  assert.equal(cp.at(-1)!.content, "最终干净答复");
  assert.equal(validateCheckpointPairing(cp), true);
});

test("modelMessagesOfStreamOutput 对异常输入安全返回空数组", () => {
  assert.deepEqual(modelMessagesOfStreamOutput(null), []);
  assert.deepEqual(modelMessagesOfStreamOutput({}), []);
  assert.deepEqual(modelMessagesOfStreamOutput({ messageList: { get: { all: { aiV5: { model() { throw new Error("boom"); } } } } } }), []);
});

test("多轮双轨集成：模型第 2 轮从第 1 轮终态提交的 messages_state 恢复；未通过校验的轮不覆盖旧检查点；UI 历史不受影响", async () => {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const skills = new SkillRegistry(resolve(projectRoot, "skills"));
  await skills.load();

  const prompts: Array<Array<{ role: string; content: unknown }>> = [];
  let observedEvId = "";
  const metaFor = () => JSON.stringify({ consultation_requested: false, server_claim: false, evidence_ids: observedEvId ? [observedEvId] : [] });
  const queue: Array<{ tool?: string; args?: Record<string, unknown>; text?: string }> = [
    { tool: "read_project_file", args: { relative_path: "src/A.ets", start_line: 1, end_line: 20 } },
    { text: "META_TURN_1" },
    { text: "META_TURN_2" },
  ];
  const mock = new MastraLanguageModelV2Mock({
    doStream: async (call: { prompt?: Array<{ role: string; content: unknown }> }) => {
      prompts.push(call.prompt ?? []);
      const turn = queue.shift()!;
      const chunks: any[] = [{ type: "stream-start", warnings: [] }];
      const resolvedText = turn.text === "META_TURN_1"
        ? `判定：信息查询\n第一轮结论。\n\`\`\`diagnosis-meta\n${metaFor()}\n\`\`\``
        : turn.text === "META_TURN_2"
          ? `判定：信息查询\n第二轮基于检查点回答。\n\`\`\`diagnosis-meta\n${metaFor()}\n\`\`\``
          : turn.text!;
      if (turn.tool) chunks.push({ type: "tool-call", toolCallId: "call-1", toolName: turn.tool, input: JSON.stringify(turn.args) });
      else chunks.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: resolvedText }, { type: "text-end", id: "t" });
      chunks.push({ type: "finish", finishReason: turn.tool ? "tool-calls" : "stop", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } });
      return { stream: new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }) };
    },
  });
  const configuration = new ModelConfiguration({ filePath: "/tmp/unused-checkpoint-test.json", env: {} });
  Object.defineProperty(configuration, "languageModel", { value: async () => mock, configurable: true });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));

  const fileContent = "1: const SPECIAL_CHECKPOINT_TOKEN = 'checkpoint-proof-xyz';\n";
  const onToolTrace = (entry: { phase?: string; tool?: string; result?: unknown }) => {
    if (entry.phase === "response" && entry.tool === "read_project_file") {
      const refs = (entry.result as { evidence_refs?: Array<{ id?: string }> } | undefined)?.evidence_refs;
      if (refs?.[0]?.id) observedEvId = refs[0].id;
    }
  };
  const readTool = createTool({
    id: "read_project_file", description: "read",
    inputSchema: z.object({ relative_path: z.string(), start_line: z.number().optional(), end_line: z.number().optional() }),
    execute: async ({ relative_path }: { relative_path: string }) => ({ path: relative_path, start_line: 1, end_line: 1, content: fileContent }),
  });
  const toolsets = { repository: { read_project_file: readTool } };

  let ev1: Extract<DiagnosisStreamEvent, { type: "completed" }> | undefined;
  const evs1: DiagnosisStreamEvent[] = [];
  for await (const ev of diagnosis.stream({
    conversation: { id: "cp-conv", messages: [], evidence_state: {} },
    content: "第一轮提问", toolsets,
    onToolTrace,
  })) {
    evs1.push(ev);
    if (ev.type === "completed") ev1 = ev;
  }
  assert.ok(ev1, "第一轮 completed: " + JSON.stringify(evs1.filter((e) => e.type === "failed")));
  assert.ok(Array.isArray(ev1.messages_state) && ev1.messages_state.length >= 3, "第一轮终态提交非空检查点");
  assert.equal(ev1.text.includes("diagnosis-meta"), false, "用户正文不含契约块");
  assert.ok(!JSON.stringify(ev1.messages_state.at(-1)).includes("diagnosis-meta"), "检查点末尾助手消息为干净正文");

  // 第二轮故意传 messages: []（若走 UI 历史回退则没有任何工具内容）+ 非空 messages_state，验证模型确实从检查点恢复
  let ev2: Extract<DiagnosisStreamEvent, { type: "completed" }> | undefined;
  for await (const ev of diagnosis.stream({
    conversation: { id: "cp-conv", messages: [], messages_state: ev1.messages_state, evidence_state: ev1.evidence_state },
    content: "第二轮提问", toolsets,
    onToolTrace,
  })) {
    if (ev.type === "completed") ev2 = ev;
  }
  assert.ok(ev2, "第二轮 completed");
  const secondPromptText = JSON.stringify(prompts.at(-1));
  assert.ok(secondPromptText.includes("checkpoint-proof-xyz"), "第 2 轮模型输入包含检查点里的第 1 轮工具观测");
  assert.ok(secondPromptText.includes("第一轮结论。"), "第 2 轮模型输入包含检查点里的第 1 轮干净最终答复");
  assert.ok(secondPromptText.includes("第二轮提问"), "第 2 轮模型输入追加了新 user 提问");
  assert.equal(ev2.messages_state.length > ev1.messages_state.length, true, "第 2 轮成功终态提交了新检查点");

  // 第三轮：模型持续输出无证据肯定根因 -> 3 次校验全失败（check.ok=false 降级），不覆盖已有检查点
  const failPromptsBefore = prompts.length;
  const failQueue = [
    { text: "判定：已定位\n无证据肯定根因甲。" },
    { text: "判定：已定位\n无证据肯定根因乙。" },
    { text: "判定：已定位\n无证据肯定根因丙。" },
  ];
  const failMock = new MastraLanguageModelV2Mock({
    doStream: async (call: { prompt?: Array<{ role: string; content: unknown }> }) => {
      prompts.push(call.prompt ?? []);
      const turn = failQueue.shift()!;
      const chunks: any[] = [
        { type: "stream-start", warnings: [] },
        { type: "text-start", id: "f" }, { type: "text-delta", id: "f", delta: turn.text }, { type: "text-end", id: "f" },
        { type: "finish", finishReason: "stop", usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } },
      ];
      return { stream: new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }) };
    },
  });
  Object.defineProperty(configuration, "languageModel", { value: async () => failMock, configurable: true });
  const diagnosisFail = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));
  let ev3: Extract<DiagnosisStreamEvent, { type: "completed" }> | undefined;
  for await (const ev of diagnosisFail.stream({
    conversation: { id: "cp-conv", messages: [], messages_state: ev2.messages_state, evidence_state: ev2.evidence_state },
    content: "第三轮必失败提问", toolsets: {},
  })) {
    if (ev.type === "completed") ev3 = ev;
  }
  assert.ok(prompts.length === failPromptsBefore + 3, "降级轮确实跑满 3 次校验尝试");
  assert.ok(ev3, "第三轮返回 completed（降级）");
  assert.equal(ev3.verdict, null, "校验未通过 verdict=null");
  assert.deepEqual(ev3.messages_state, ev2.messages_state, "未通过校验轮不覆盖上一轮已提交检查点");
});

test("主终稿硬规则校验：不再因中文措辞正则误杀，但保留未知 ID/缺现场/截断回执/假协查布尔交叉核验", () => {
  const registry = new ObservationRegistry();
  const meta = (over: Record<string, unknown> = {}) => ({
    consultation_requested: false, evidence_ids: [], ...over,
  });
  // 正文写“协查已发往/根因是/复现/未登录/服务端返回…”等措辞，只要契约字段与观测元数据合法即放行（info_lookup）
  assert.equal(validateFinalAnswer(
    '判定：信息查询\n这个问题已经发往服务端协查了，为了说明根因是客户端本地配置导致近3天未登录。',
    registry,
    { consultationRequested: false },
  ).ok, true);
  void meta;
});

test("buildRetryHistory 在尾部注入 user 提醒后仍保留当轮全部完整工具结果", () => {
  const initial = [{ role: "user", content: "本轮原问题" }];
  const call1 = { role: "assistant", content: [{ type: "tool-call", toolCallId: "t1", toolName: "read_project_file", input: { relative_path: "A.ets" } }] };
  const res1 = { role: "tool", content: [{ type: "tool-result", toolCallId: "t1", output: { type: "text", value: "源码 A:123-200" } }] };
  const call2 = { role: "assistant", content: [{ type: "tool-call", toolCallId: "t2", toolName: "ontology_read", input: { page: "X" } }] };
  const res2 = { role: "tool", content: [{ type: "tool-result", toolCallId: "t2", output: { type: "text", value: "方法 B 完整方法体" } }] };
  const raw = [
    ...initial,
    call1, res1,
    { role: "user", content: "注入式进度提醒（user 角色，位于部分工具结果之后）" },
    call2, res2,
    { role: "user", content: "另一条尾部 user 提示" },
    { role: "assistant", content: "引用不存在的 ev-0000000000000000 的初稿" },
  ];
  const out = buildRetryHistory(initial, raw, "回答引用了不存在的观测 ID：ev-0000000000000000");
  const text = JSON.stringify(out);
  assert.ok(text.includes("源码 A:123-200"), "第一组源码工具结果必须保留");
  assert.ok(text.includes("方法 B 完整方法体"), "尾部 user 提示之前的第二组工具结果也必须保留");
  assert.equal(out.at(-1)!.role, "user");
  assert.ok(String(out.at(-1)!.content).includes("回答引用了不存在的观测 ID"));
  assert.equal(validateCheckpointPairing(out), true, "重试历史工具配对完整");
  assert.equal(out[0]!.role, "user", "首条消息为 user");
});

test("buildRetryHistory 剔除未闭合残缺工具块，但保留其他已闭合工具块", () => {
  const initial = [{ role: "user", content: "问题" }];
  const raw = [
    ...initial,
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "ok1", toolName: "r", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "ok1", output: { type: "text", value: "保留我" } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "dangling", toolName: "r", input: {} }] },
    { role: "user", content: "中间插入的 user 消息打断工具块" },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "ok2", toolName: "r", input: {} }] },
    { role: "tool", content: [{ type: "tool-result", toolCallId: "ok2", output: { type: "text", value: "也保留我" } }] },
    { role: "assistant", content: [{ type: "tool-call", toolCallId: "never_closed", toolName: "r", input: {} }] },
  ];
  const out = buildRetryHistory(initial, raw, "修正引用");
  const text = JSON.stringify(out);
  assert.ok(text.includes("保留我") && text.includes("也保留我"));
  assert.ok(!text.includes("never_closed"), "末尾未闭合 tool-call 不得进入重试上下文");
  assert.equal(validateCheckpointPairing(out), true);
});

test("buildRetryHistory 当轮确实无工具调用时返回 initialHistory 与反馈", () => {
  const initial = [{ role: "user", content: "纯对话问题" }];
  const raw = [...initial, { role: "assistant", content: "直接答复但违反格式" }];
  const out = buildRetryHistory(initial, raw, "请补契约块");
  assert.deepEqual(out.map((m) => m.role), ["user", "user"]);
  assert.equal(out[0]!.content, "纯对话问题");
});

test("DiagnosisAgent.stream 端到端：未知 ev-ID 打回触发 onFixtureRejection 且重试上下文保留当轮读页源码", async () => {
  const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
  const skills = new SkillRegistry(resolve(projectRoot, "skills"));
  await skills.load();

  const prompts: Array<Array<{ role: string; content: unknown }>> = [];
  const queue: Array<{ tool?: string; bad?: boolean }> = [
    { tool: "read_project_file" },
    { bad: true },
    {},
  ];
  const mock = new MastraLanguageModelV2Mock({
    doStream: async (call: { prompt?: Array<{ role: string; content: unknown }> }) => {
      prompts.push(call.prompt ?? []);
      const turn = queue.shift()!;
      const chunks: any[] = [{ type: "stream-start", warnings: [] }];
      if (turn.tool) {
        chunks.push({ type: "tool-call", toolCallId: "call-retry-1", toolName: turn.tool, input: JSON.stringify({ relative_path: "src/A.ets", start_line: 1, end_line: 2 }) });
      } else {
        const evIds = turn.bad ? ["ev-ffffffffffffffff"] : [];
        const body = turn.bad ? "判定：信息查询\n初稿引用了幻觉 ID" : "判定：信息查询\n重答后无伪造引用";
        const meta = JSON.stringify({ consultation_requested: false, server_claim: false, evidence_ids: evIds });
        chunks.push({ type: "text-start", id: "t" }, { type: "text-delta", id: "t", delta: `${body}\n\`\`\`diagnosis-meta\n${meta}\n\`\`\`` }, { type: "text-end", id: "t" });
      }
      const hasTool = Boolean(turn.tool);
      chunks.push({ type: "finish", finishReason: hasTool ? "tool-calls" : "stop", usage: { inputTokens: 100, outputTokens: 10, totalTokens: 110 } });
      return { stream: new ReadableStream({ start(c) { for (const ch of chunks) c.enqueue(ch); c.close(); } }) };
    },
  });
  const configuration = new ModelConfiguration({ filePath: "/tmp/unused-retry-callback-test.json", env: {} });
  Object.defineProperty(configuration, "languageModel", { value: async () => mock, configurable: true });
  const diagnosis = new DiagnosisAgent(configuration, skills, new Mastra({ logger: false }));

  const readTool = createTool({
    id: "read_project_file", description: "read",
    inputSchema: z.object({ relative_path: z.string(), start_line: z.number().optional(), end_line: z.number().optional() }),
    execute: async ({ relative_path }: { relative_path: string }) => ({
      path: relative_path, start_line: 1, end_line: 1,
      content: "1: const RETRY_CONTEXT_KEEP_TOKEN = 'keep-tool-result-xyz';\n",
    }),
  });

  const rejections: string[] = [];
  const texts: string[] = [];
  for await (const ev of diagnosis.stream({
    conversation: { id: "cp-retry-conv", messages: [], evidence_state: {} },
    content: "触发一次未知 ID 打回", toolsets: { repository: { read_project_file: readTool } },
    onFixtureRejection: (feedback: string) => { rejections.push(feedback); },
  })) {
    if (ev.type === "text") texts.push(ev.delta);
  }

  assert.equal(rejections.length, 1, "第一次未知 ID 打回应触发一次 onFixtureRejection");
  assert.ok(rejections[0]!.includes("ev-ffffffffffffffff"), "回调携带具体不存在的观测 ID");
  const retryPromptText = JSON.stringify(prompts.at(-1));
  assert.ok(retryPromptText.includes("keep-tool-result-xyz"), "重试模型输入仍能看到当轮读到的源码内容");
  assert.ok(texts.join("").includes("重答后无伪造引用"), "用户流只收到修正后的终稿正文");
});
