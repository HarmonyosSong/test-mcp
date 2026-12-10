# 评测日志 Fixture 精确回放实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 建题时捕获原会话日志工具观测为 fixture，评测时 mock log-mcp 精确回放（A 方案：只回放原会话查过的，未命中返回真实查空）。

**Architecture:** trace 为捕获主源（args+result 基本完整），offload 唯一 join 补超大结果；fixture 随题库 git 走（含 inputSchema 快照）；harness 每遍起停 mock（官方 MCP SDK 服务端），子进程 LOG_MCP_URL 指向 mock；hits/misses 进 metadata。

**Tech Stack:** Hono + zod（runtime）、@modelcontextprotocol/sdk（eval 新增依赖，mock 服务端）、node:test + tsx。

**Spec:** `docs/superpowers/specs/2026-12-10-eval-log-fixture-replay-design.md`（含 §8 审查裁决，binding）

## Global Constraints

- A 精确匹配（tool+规范化 args JSON），**无池子、无关键词过滤、不代理真实 log-mcp**
- 完整 args 恢复不了的调用丢弃不降级；fidelity=truncated 条目不参与回放匹配
- mock tools/list 返回全量 LOG_MCP_TOOL_NAMES（14 个，runtime/src/model/metadata.ts:57），inputSchema 用 fixture.tool_schemas
- 无 fixture 的题行为零变化（打真 log-mcp）；判定/指标口径不动
- 全中文文案注释；typecheck 用各包 ./node_modules/.bin/tsc --noEmit（禁 npx tsc）
- 测试：npm --prefix runtime test / npm --prefix eval test；fixture 文件进 git
- 提交信息结尾：`Co-Authored-By: Claude Code <noreply@anthropic.com>`

## Review Focus

1. args 不完整（JSON.parse 失败/截断标记）的调用必须 dropped 计数，不得进匹配键 → Task 1 测试
2. 截断 result（preview 以「…」结尾）标 truncated 且不参与回放 → Task 1/3 测试
3. mock 工具面必须全量 14 个（收窄=改变行为空间）→ Task 3 测试
4. 无 fixture 题零行为变化（logMcpUrl 不被覆盖）→ Task 4 测试
5. 未命中返回真实空结果形状，不编造数据 → Task 3 测试（形状对真 server 校准）

---

### Task 1: Fixture schema + 捕获纯函数

**Files:**
- Create: `runtime/src/eval-lab/log-fixtures.ts`
- Test: `runtime/test/eval-lab-log-fixtures.test.ts`

**Interfaces:**
- Produces:
```ts
export type LogFixtureEntry = { tool: string; args: Record<string, unknown>; result_text: string; fidelity: 'full' | 'truncated' };
export type LogFixtureFile = { case_id: string; source_conversation: string; captured_at: string; tool_schemas: Record<string, unknown>; entries: LogFixtureEntry[]; dropped: Array<{ tool: string; reason: string }> };
export function captureLogFixtures(input: {
  traceTools: Array<{ name: string; input_preview?: string; output_preview?: string; started_at?: string }>;
  offloadEntries: Array<{ tool: string; args_summary: string; result_text: string; stored_at: string }>;
  logToolNames: readonly string[];
}): { entries: LogFixtureEntry[]; dropped: Array<{ tool: string; reason: string }> };
export function fixtureMatchKey(tool: string, args: Record<string, unknown>): string; // tool + '\n' + 键排序稳定 JSON
export const FIXTURES_DIRNAME = 'fixtures';
```
- 捕获规则（spec §4.2/§8）：只收 logToolNames 内工具；args=JSON.parse(input_preview)，失败/缺 preview → dropped{reason:'args 不完整'}；result=output_preview，以「…」结尾 → fidelity='truncated'（preview 函数截断标记，conversation-span-file-exporter.ts:373）；offload 补充：同 tool 且 args_summary（80 字符中截摘要）与 args JSON 前缀相容、stored_at 与 started_at 邻近（±5min）、**唯一**命中 → result_text 换 offload 全量、fidelity='full'；歧义/无匹配 → 保持 trace 版；去重键=fixtureMatchKey

- [ ] **Step 1: 写失败测试**：正常捕获（args/result 完整→full）；input_preview 坏 JSON→dropped；result 带「…」→truncated；offload 唯一 join 补全量；offload 歧义（两条同前缀）不补；非日志工具过滤；同键去重
- [ ] **Step 2: RED** — `npm --prefix runtime test` 新文件 FAIL
- [ ] **Step 3: 实现**（纯函数无 IO；稳定 JSON 用键排序递归 stringify）
- [ ] **Step 4: GREEN** — 全套 PASS
- [ ] **Step 5: typecheck + 提交** — `feat(eval-lab): 日志 fixture schema 与捕获纯函数（trace 主源/offload 唯一 join/截断降级）`

---

### Task 2: 捕获端点 + fixture 读取

**Files:**
- Modify: `runtime/src/eval-lab/routes.ts`、`runtime/src/eval-lab/index.ts`、`runtime/src/app.ts`（传 observabilityDir/offloadDir/logMcpUrl）
- Test: `runtime/test/eval-lab-log-fixtures.test.ts` 追加

**Interfaces:**
- Consumes: Task 1 captureLogFixtures/LogFixtureFile/FIXTURES_DIRNAME；现有 findConversationObservabilityDir（observability/conversation-span-file-exporter.ts）与 trace manifest 读法（http/conversations.ts:352-440 同款）；MCPClient（@mastra/mcp，现有依赖）拉真 log-mcp tools/list 取 inputSchema
- Produces:
  - `POST /datasets/:file/cases/:id/capture-log-fixtures` body `{conversation_id}` → 200 `{fixtures:{entries,full_count,truncated_count,dropped_count}}`；题不存在 404；observabilityDir/offloadDir 未注入 503；写 `datasetsDir/fixtures/<case-id>.json`
  - `GET /datasets/:file/cases/:id/log-fixtures` → 200 `{fixtures:{full_count,truncated_count,dropped_count,captured_at}|null}`
  - `readFixtureFile(datasetsDir, caseId): LogFixtureFile|null`（导出，Task 4 用）
  - createEvalLabModule options 加 `observabilityDir?: string; offloadDir?: string; logMcpUrl?: string`；app.ts 从 config 传（observabilityDir=config.mastraObservabilityDir、offloadDir=resolve(config.dataDir,'evidence-offload')、logMcpUrl=config.logMcpUrl）

- [ ] **Step 1: 写失败测试**（mkdtemp 造 trace 目录/offload 文件 + 假 MCP schema 抓取注入：捕获写盘/读回统计；题不存在 404；未注入 503；GET null）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**（trace 读取走 manifest→文件；schema 抓取用 MCPClient listToolsets 或等价 tools/list，fetcher/client 可注入；fixtures 目录 mkdir recursive）
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(eval-lab): fixture 捕获端点与读取（含 inputSchema 快照）`

---

### Task 3: Mock log-mcp（精确回放）

**Files:**
- Create: `eval/src/log-mock.ts`
- Modify: `eval/package.json`（deps 加 @modelcontextprotocol/sdk）
- Test: `eval/test/log-mock.test.ts`

**Interfaces:**
- Consumes: Task 1 LogFixtureFile/fixtureMatchKey（runtime 导出，eval 跨包 import 既有方向）；LOG_MCP_TOOL_NAMES（runtime/src/model/metadata.ts）
- Produces:
```ts
export function startLogMock(fixture: LogFixtureFile, options?: { port?: number }): Promise<{
  url: string;                    // http://127.0.0.1:<port>/mcp
  close(): Promise<void>;
  stats(): { hits: number; misses: number };
}>;
```
- 行为：McpServer + StreamableHTTPServerTransport（官方 SDK，node http 承载，ephemeral 端口）；tools/list=全量 LOG_MCP_TOOL_NAMES，inputSchema 取 fixture.tool_schemas（缺省宽松 object）；tools/call：fixtureMatchKey 精确命中 **fidelity=full** 条目 → 返回 result_text 文本内容；未命中/truncated/未记录工具 → 该工具真实空结果形状；hits/misses 计数
- **空结果形状校准（实现前置步骤）**：对本机真 log-mcp（127.0.0.1:8766/mcp）用 nonsense 查询抓 search_both_logs/cloud_search/cloud_count/cloud_topics 等空/元数据响应形状，固化常量 map；抓不到的工具用通用空文本「无命中」并在报告注记

- [ ] **Step 1: 校准空形状**（脚本/手动 MCP 调用真 server，记录形状进测试夹具）
- [ ] **Step 2: 写失败测试**（用 SDK Client+StreamableHTTPClientTransport 真握手：tools/list 恰 14 个且 schema 来自 fixture；命中返回原文；miss 返回空形状不编造；truncated 条目不命中；stats 计数）
- [ ] **Step 3: RED** — `npm --prefix eval test`
- [ ] **Step 4: 实现**
- [ ] **Step 5: GREEN + typecheck + 提交** — `feat(eval): mock log-mcp 精确回放（全量工具面/schema 快照/空形状校准）`

---

### Task 4: Harness 接线 + metadata

**Files:**
- Modify: `eval/src/harness.ts`（buildRunConfig/runSingleDiagnosis/EvalMetadata）
- Test: `eval/test/harness.test.ts` 追加

**Interfaces:**
- Consumes: Task 2 readFixtureFile；Task 3 startLogMock；现有 buildRunConfig（eval/src/harness.ts:117）
- Produces: EvalMetadata 加 `log_fixtures: { hits: number; misses: number; entries: number } | null`；fixture 存在 → 起 mock、config.logMcpUrl=mock.url、finally 停 mock（grace 后随 scratch 清理）；无 fixture → log_fixtures=null、logMcpUrl 不动
- buildRunConfig 加可选参 `logMcpUrlOverride?: string`（测试可断言）

- [ ] **Step 1: 写失败测试**（注入 mock 工厂：有 fixture → logMcpUrl 被覆盖+metadata 计数+close 被调；无 fixture → 覆盖不发生、log_fixtures=null；mock 启动失败 → 该遍 failed 不抛出）
- [ ] **Step 2: RED** — `npm --prefix eval test`
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: 集成验证**（真 createRuntimeApp + startLogMock 走一遍 runSingleDiagnosis，fixture 用临时构造；确认子进程日志工具打到 mock）+ typecheck + 提交 — `feat(eval): harness fixture 回放接线（mock 起停/logMcpUrl 覆盖/hits-misses metadata）`

---

### Task 5: 建题自动捕获集成（P2）

**Files:**
- Modify: `web/src/eval-lab/EvalLabPage.tsx`（importBadcase 保存后）、`web/src/components/chat/ChatThread.tsx`（submitSaveCase 成功后）、`web/src/eval-lab/api.ts`
- Modify: `eval-mcp/src/client.ts`、`eval-mcp/src/tools.ts`
- Test: `eval-mcp/test/tools.test.ts` 追加

**Interfaces:**
- Consumes: Task 2 两端点
- Produces: web api `captureLogFixtures(file, id, conversationId)` / `fetchFixtureSummary(file, id)`；eval-mcp 工具 `capture_log_fixtures`（入参 file/case_id/conversation_id）；badcase 导入与存为评测题保存成功后 fire-and-forget 捕获（失败仅提示不阻塞保存）；题目列表行显示 fixture 徽标（full/truncated 计数，GET summary）

- [ ] **Step 1: 写失败测试**（eval-mcp 工具注入 fetcher：路径/方法/body；web api 层 stub fetch 同风格）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**（页面接线 fire-and-forget + notice；徽标渲染）
- [ ] **Step 4: GREEN + 双包 typecheck**
- [ ] **Step 5: 提交** — `feat(eval): 建题自动捕获 fixture（badcase 导入/存为评测题/MCP 工具/列表徽标）`

---

### Task 6: 端到端验收 + 文档

**Files:**
- Modify: `eval/README.md`（fixture 回放节）、`docs/eval-online-deployment.md`（fixture 随题库同步说明）

- [ ] **Step 1: 微信支付题实测**：对 badcase-20261126-87363f9a0e 调捕获端点（conversation_id=conv-87363f9a0e）→ 检查 fixture 统计（full/truncated/dropped）→ ×10 重跑（走 mock）→ 对比嵌入证据版基线（成功 1/10），记录 hits/misses 分布
- [ ] **Step 2: 无 fixture 回归**：three_0001 ×1 遍确认 log_fixtures=null、行为如旧
- [ ] **Step 3: 文档**（捕获/回放用法、A 方案 miss 语义、fidelity 口径、fixtures 随 git/同步走）
- [ ] **Step 4: 提交** — `docs(eval): fixture 精确回放使用文档与验收记录`

---

## 自查记录

- Spec 覆盖：§4.1→T1/T2，§4.2→T1/T2，§4.3→T3，§4.4→T4，§4.5→T5，§5 验收→T6；§8 六裁决全部落任务（trace 主源/丢弃/全量工具面/schema 快照/truncated 不回放/形状以 trace 为准+集成测试兜底）
- 类型一致：LogFixtureFile/fixtureMatchKey T1 定义 T2/T3/T4 消费一致；readFixtureFile T2 产出 T4 消费；startLogMock 签名 T3 产出 T4 消费
- Review Focus 五条各有归属测试；空形状校准为 T3 前置步骤（对真 server，不猜）

---

### Task 7: args 默认值规范化（用户批准的设计变更，2026-12-10）

**背景:** T6 验收 hits 全 0——跨模型 args 形态差异（源模型稀疏 vs 评测模型写满 schema 默认值），语义相同查询被字节级匹配击穿。用户批准：匹配前按 fixture.tool_schemas 默认值规范化两边 args（仍是 A：只回放原会话查过的，不引入新数据，显式非默认值照样 miss）。

**Files:**
- Modify: `runtime/src/eval-lab/log-fixtures.ts`（新增 normalizeArgsWithDefaults 导出）、`eval/src/log-mock.ts`（匹配两侧规范化）
- Modify: `eval/README.md`（T6 三处文档 Minor 顺路：捕获响应 {fixtures} 外层包装；offload 尺寸单位「字符」；「工具面内未记录的工具」措辞）
- Test: `runtime/test/eval-lab-log-fixtures.test.ts`、`eval/test/log-mock.test.ts` 追加

**Interfaces:**
- Produces: `normalizeArgsWithDefaults(args: Record<string,unknown>, schema: unknown): Record<string,unknown>`——按 schema.properties 的 default 递归补齐**缺失键**（显式值含显式 null 不覆盖；无 schema/无 properties 原样返回）；fixture 条目 args 存储保持原样（审计），匹配键用规范化后 args 计算
- mock handleCall：incoming args 与 entries 两侧都经 normalizeArgsWithDefaults（schema=fixture.tool_schemas[tool]）后再 fixtureMatchKey；capture 去重键同口径

- [ ] **Step 1: 写失败测试**：稀疏 vs 写满默认值→同键命中；显式非默认值→miss；显式 null 不被默认值覆盖；嵌套 default；无 schema 原样；mock 端到端（稀疏 fixture 条目 + 写满默认值的调用→命中返回原文）
- [ ] **Step 2: RED** — runtime + eval 两套
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN + 双包 tsc**
- [ ] **Step 5: 提交** — `feat(eval): fixture 匹配 args 默认值规范化（跨模型形态差异，用户批准设计变更）+ T6 文档三处修正`

---

### Task 8: 干净重跑验收（停主树 runtime 排除快照冲突）

**前置（控制器执行）:** 停主树 8000 runtime（用户已批准），T8 完成后控制器拉起。

- [ ] **Step 1:** 起 worktree runtime 8001 → 确认 fixture 在位（T6 已捕获，无需重捕）
- [ ] **Step 2:** ×10 重跑（run_in_background）→ 解析：hits/misses 分布（期望 hits>0）、成功率/幻觉率（干净无 snapshot_conflict）、对照基线 1/10
- [ ] **Step 3:** 验收数字更新 eval/README.md 验收节 + 报告；提交 — `docs(eval): fixture 规范化后干净验收记录`
- [ ] **Step 4:** 停 8001；报告关键数字
