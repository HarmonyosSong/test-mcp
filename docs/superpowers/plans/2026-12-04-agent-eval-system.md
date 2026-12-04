# 独立评测系统（Promptfoo + custom provider）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在独立顶层 `eval/` 目录建一套 Promptfoo 评测：gold 问题集 ×每题 10 遍×成功率/幻觉率指标，`make agent-eval` 一键出报告。

**Architecture:** Promptfoo 编排（repeat/断言/HTML 报告）+ 自写 custom provider（进程内 `app.request()` 驱动 runtime HTTP 路由跑全链路诊断，含范围推断）+ 两层判定（规则硬门槛 + qwen4-max judge 结构化评分）。

**Tech Stack:** TypeScript（tsx 执行）、node:test、Promptfoo（npm）、zod、OpenAI 兼容 fetch（judge）、Hono `app.request()`。

**Spec:** `docs/superpowers/specs/2026-12-04-agent-eval-system-design.md`

## Global Constraints

- 独立顶层目录 `eval/`；**不改 `runtime/` 任何文件**；对 runtime 只读依赖（import app 代码）。
- judge = 现有内网网关（`OPENAI_BASE_URL`/`OPENAI_API_KEY`）model 切 `qwen4-max`；judge 调用 `max_tokens ≥ 1000`（推理模型余量）。
- 全中文文案与代码注释；内网全明文不脱敏；命令输出与日志不打印 API key。
- question 上限 20,000 字符（SendMessageRequestSchema），数据集加载即校验。
- verdict 词表五词：`已定位|可能定位|证据不足|工具异常|信息查询`。
- 评测在开发机跑（依赖 `.data` 镜像、log-mcp 127.0.0.1:8766、知识 MCP）；v1 纯 CLI。
- 测试不触网：judge/SSE/preflight 全部注入替身；真实模型 smoke 仅手动步骤。
- commit 结尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`。

## Review Focus

1. **judge 返回非法 JSON / content 为空**（推理模型 max_tokens 耗尽）→ 重试 1 次后记 `judge_error`，不得崩掉整套评测（Task 3 测试钉住）。
2. **SSE 流中途断开或只有 RUN_ERROR**（模型限流/超时）→ 该遍记 failed 且 metadata 带 error，provider 不抛异常（Task 4 测试钉住）。
3. **question 超 20,000 字符的题**→ 数据集加载即拒绝，不允许流到运行时才 422（Task 1 测试钉住）。
4. **`evidence_valid_until` 过期题**→ 默认跳过并显式出现在 skipped 清单，不是静默照跑（Task 1 测试钉住）。
5. **多遍并发触发同版本首次物化**→ provider 信号量限制并发，单遍物化失败记 failed 不拖垮其他遍（Task 4 测试钉住信号量；物化竞态本身由 runtime mirror 的 mkdtemp+rename 原子性兜底，不加锁）。

---

### Task 1: eval 脚手架 + 数据集加载与前置自检

**Files:**
- Create: `eval/package.json`、`eval/tsconfig.json`、`eval/src/dataset.ts`、`eval/src/preflight.ts`
- Create: `.gitignore` 追加 `eval/node_modules/`、`eval/reports/`（Modify 根 `.gitignore`）
- Test: `eval/test/dataset.test.ts`、`eval/test/preflight.test.ts`

**Interfaces:**
- Produces（后续任务消费）:
  - `EvalCase = { id: string; question: string; expected_scope?: { platform?: string; version?: string }; gold: { verdict?: string; root_cause: string; key_facts: string[] }; evidence_valid_until?: string }`
  - `parseEvalDataset(raw: string, now?: Date): { cases: EvalCase[]; skipped: Array<{ id: string; reason: string }> }`（YAML→zod；id 唯一；question 非空且 ≤20000 字符；gold.root_cause 非空；过期题进 skipped 不进 cases）
  - `PreflightCheck = { name: string; run: () => Promise<string | null> }`（返回 null=通过，string=错误描述）
  - `runPreflight(checks: PreflightCheck[]): Promise<void>`（任一非 null 聚合抛错）
  - `defaultPreflightChecks(env: NodeJS.ProcessEnv, projectRoot: string): PreflightCheck[]`（`.data` 镜像目录存在、log-mcp 可达、judge 端点 1-token 调用、知识 MCP 目录存在；全部注入 http/spawn 替身可测）

- [ ] **Step 1: 写失败测试——数据集解析**

`eval/test/dataset.test.ts`：`parseEvalDataset` 对合法 YAML 返回 cases；id 重复抛错；question 超 20000 字符抛错（错误信息含「20000」）；`evidence_valid_until` 早于 now 的题进 `skipped`（reason 含「过期」）不进 cases；gold.verdict 不在五词表抛错。

- [ ] **Step 2: 跑测试确认红**

Run: `cd eval && npx tsx --test test/dataset.test.ts`
Expected: FAIL（`../src/dataset.js` 不存在）

- [ ] **Step 3: 实现 `parseEvalDataset`**

zod schema 按上方 EvalCase 形状；用 `yaml` 包解析；过期判定 `Date.parse(evidence_valid_until) < now.getTime()`。

- [ ] **Step 4: 写失败测试——preflight**

`eval/test/preflight.test.ts`：`runPreflight` 全 null 时 resolve；任一返回字符串时 reject 且错误聚合全部失败项名称。

- [ ] **Step 5: 跑测试确认红，然后实现 `runPreflight` + `defaultPreflightChecks`**

Run: `cd eval && npx tsx --test test/preflight.test.ts`（先红后绿）

- [ ] **Step 6: 脚手架落盘**

`eval/package.json`（`"type": "module"`，scripts：`test: tsx --test test/*.test.ts`、`eval: promptfoo eval -c promptfooconfig.yaml --repeat 10`；devDeps：`tsx`、`typescript`、`@types/node`、`promptfoo`；deps：`yaml`、`zod`）、`eval/tsconfig.json`（继承 runtime 同款严格配置，module nodenext）、根 `.gitignore` 追加两行、`npm --prefix eval install`。

- [ ] **Step 7: 全量绿 + 提交**

Run: `cd eval && npm test`
Expected: 全绿
Commit: `feat(eval): 评测脚手架——数据集加载校验与前置自检`

---

### Task 2: 规则判定层（硬门槛 + scope 归因）

**Files:**
- Create: `eval/src/rules.ts`
- Test: `eval/test/rules.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `EvalCase`（仅类型）。
- Produces:
  - `VERDICT_TERMS = ['已定位','可能定位','证据不足','工具异常','信息查询'] as const`
  - `RuleGateInput = { run: { completed: boolean; verdict: string | null; error: string | null }; goldVerdict?: string; expectedScope?: { platform?: string; version?: string }; actualBinding: { platform: string | null; version: string | null } }`
  - `RuleGate = { passed: boolean; failures: string[]; scope_mismatch: boolean }`
  - `evaluateRuleGate(input: RuleGateInput): RuleGate`（未完成→failures 含「未完成」；verdict 不可解析或不在词表→「verdict 不可解析」；goldVerdict 提供且不等→「verdict 不一致」；expectedScope 与实际绑定逐项不等→scope_mismatch=true 且 failures 含「范围绑定不符」）

- [ ] **Step 1: 写失败测试**

`eval/test/rules.test.ts`：completed+verdict 命中 gold→passed；未完成→passed=false；verdict 词表外→passed=false；gold 不符→passed=false；expectedScope platform 不符→scope_mismatch=true；expectedScope 缺省时 scope_mismatch=false。

- [ ] **Step 2: 跑测试确认红**

Run: `cd eval && npx tsx --test test/rules.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `evaluateRuleGate` + 跑绿**

纯函数，无 IO。

- [ ] **Step 4: 全量绿 + 提交**

Run: `cd eval && npm test`
Commit: `feat(eval): 规则判定层——verdict 硬门槛与范围归因比对`

---

### Task 3: judge（qwen4-max 结构化评分）

**Files:**
- Create: `eval/src/judge.ts`
- Test: `eval/test/judge.test.ts`

**Interfaces:**
- Consumes: 无（独立）。
- Produces:
  - `JudgeDeps = { baseUrl: string; apiKey: string; model?: string; maxTokens?: number; fetcher?: typeof fetch }`（导出类型，Task 4 消费）
  - `StepSummary = { tool: string; ok: boolean }`（供 judge 输入的紧凑步骤摘要）
  - `JudgeInput = { question: string; gold: { root_cause: string; key_facts: string[] }; report: string; evidence: Array<{ id: string; summary: string }>; binding: { platform: string | null; version: string | null }; steps_summary: StepSummary[] }`
  - `JudgeOutcome = { status: 'ok'; success: boolean; success_reason: string; unsupported_claims: Array<{ claim: string; why: string }>; notes: string } | { status: 'judge_error'; error: string }`
  - `judgeReport(input: JudgeInput, deps: { baseUrl: string; apiKey: string; model?: string; maxTokens?: number; fetcher?: typeof fetch }): Promise<JudgeOutcome>`（model 默认 `qwen4-max`，maxTokens 默认 1000；OpenAI 兼容 `POST {baseUrl}/chat/completions`；zod 校验 content JSON；解析失败重试 1 次；HTTP 错误/二次失败→`judge_error`）
  - `buildJudgePrompt(input: JudgeInput): string`（纯函数，含成功/幻觉口径全文，可快照测）

- [ ] **Step 1: 写失败测试**

`eval/test/judge.test.ts`（fetcher 注入 stub）：合法 JSON→status ok 且字段透传；content 含 markdown 围栏（```json）也能解析；首次返回垃圾→重试后合法→ok；两次都垃圾→status judge_error；HTTP 500→judge_error 且不重试到成功假象；幻觉口径提示词包含「既不在 gold 中、也无引用证据支撑」；提示词包含 steps_summary 内容与「工具失败仍自信下结论」的红旗判定指引。

- [ ] **Step 2: 跑测试确认红**

Run: `cd eval && npx tsx --test test/judge.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 `judgeReport` + `buildJudgePrompt`**

提示词要点：输入四要素（question/gold/报告/证据清单+binding）；输出 JSON schema 写入提示词；成功口径=结论方向与 root_cause 一致且 key_facts 无重大遗漏矛盾；幻觉口径按 spec §6.3 原文；只输出 JSON。content 提取时剥离 ```json 围栏；用 `max_tokens` 默认 1000。

- [ ] **Step 4: 跑测试确认绿 + 全量**

Run: `cd eval && npm test`
Expected: 全绿

- [ ] **Step 5: 提交**

Commit: `feat(eval): qwen4-max judge——结构化成功/幻觉评分与重试`

---

### Task 4: provider 核心 harness（隔离 runtime + SSE 驱动 + 限流）

**Files:**
- Create: `eval/src/harness.ts`
- Test: `eval/test/harness.test.ts`

**Interfaces:**
- Consumes: Task 1 `EvalCase`、Task 2 `evaluateRuleGate`、Task 3 `judgeReport`；runtime 的 `createRuntimeApp`（`../runtime/src/app.js`）与 `loadRuntimeConfig`（`../runtime/src/config.js`）。
- Produces:
  - `RunOutcome = { case_id: string; completed: boolean; error: string | null; report: string; verdict: string | null; evidence: Array<{ id: string; summary: string }>; binding: { platform: string | null; version: string | null }; tokens: { input: number | null; output: number | null; cache_read: number | null }; elapsed_ms: number }`
  - `parseSseEvents(raw: string): Array<{ event: string; data: Record<string, unknown> }>`（按 runtime `sse()` 助手实际格式解析；实现时先读 `runtime/src/http/` 的 sse 定义再写解析，测试用真实样例串）
  - `buildRunConfig(base: RuntimeConfig, scratch: string): RuntimeConfig`——覆盖且仅覆盖会话态目录（`dataDir`、`databaseUrl=file:`、`knowledgeQueryLog`、`caseArchiveDir`、`mastraObservabilityDir`）；**不覆盖** `snapshotDir`/`gitMirrorDir`/`modelConfigFile`（快照共享 + 模型配置可用）
  - `Semaphore = { acquire(): Promise<() => void> }`；`createSemaphore(max: number): Semaphore`
  - `extractRunOutcome(caseId: string, conversation: Record<string, unknown>, elapsedMs: number): RunOutcome`（从 RUN_FINISHED 的 conversation 载荷提取：终态 assistant 消息 content/report、verdict 解析、evidence_state、绑定字段、token 汇总、steps）
  - `summarizeSteps(steps: unknown[]): StepSummary[]`（Task 3 类型；从 steps 提取工具名+成败，供 judge 输入）
  - `runSingleDiagnosis(evalCase: EvalCase, env: { config: RuntimeConfig; judge: JudgeDeps; semaphore: Semaphore }): Promise<RunOutcome & { metadata: EvalMetadata }>`——mkdtemp→buildRunConfig→createRuntimeApp→`app.request()`（POST /conversations 再 POST /conversations/:id/messages，Host loopback + `Origin: config.publicBaseUrl`，SSE 读到 RUN_FINISHED/RUN_ERROR）→规则门槛→（门槛过才调）judge→**trace 全量写 `eval/reports/traces/<case_id>-<时间戳>.json`**→组装 metadata→grace 后清理 scratch；任何步骤异常→completed=false + error，不抛出
  - `EvalMetadata = { run_completed: boolean; verdict: string | null; rule_passed: boolean; rule_failures: string[]; scope_mismatch: boolean; judge_status: 'ok' | 'judge_error' | 'skipped'; success: boolean; unsupported_claims: Array<{ claim: string; why: string }>; consultation_initiated: boolean; steps_summary: StepSummary[]; trace_file: string | null; binding: { platform: string | null; version: string | null }; tokens: { input: number | null; output: number | null; cache_read: number | null }; elapsed_ms: number; error: string | null }`（`consultation_initiated` 从终态会话 consultations 非空推出，记协查发起情况，不等 settle——spec §6.6；`trace_file` 为 traces/ 相对路径，写失败置 null 不阻断）

- [ ] **Step 1: 写失败测试——SSE 解析与 config 覆盖**

`eval/test/harness.test.ts`：`parseSseEvents` 对样例串（含 RUN_FINISHED 与多行 data）解析出事件名+JSON；`buildRunConfig` 覆盖五个会话态字段且 snapshotDir/modelConfigFile 与 base 相同；`extractRunOutcome` 对 fixture conversation（终态 assistant 消息 + evidence_state + 绑定字段）提取正确；`summarizeSteps` 从 steps 提取工具名与成败标记；`createSemaphore(1)` 下第二个 acquire 在第一个释放前不通过。

- [ ] **Step 2: 跑测试确认红**

Run: `cd eval && npx tsx --test test/harness.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现四个纯/小函数 + 跑绿**

extractRunOutcome 的 fixture 形状参照 `runtime/src/http/conversations.ts` 的 `publicView()` 输出（实现时先读该函数）。

- [ ] **Step 4: 写失败测试——runSingleDiagnosis 异常不抛出**

用假 `appFactory`（返回抛 RUN_ERROR 的 SSE 的 stub app）注入：`runSingleDiagnosis` 返回 completed=false、error 含信息、metadata.judge_status='skipped'，不 throw。注入点：`runSingleDiagnosis(evalCase, env, appFactory?)` 第三参可选，默认 createRuntimeApp。

- [ ] **Step 5: 跑测试确认红 → 实现 runSingleDiagnosis → 绿**

- [ ] **Step 6: 全量绿 + 提交**

Run: `cd eval && npm test`
Commit: `feat(eval): provider harness——隔离 runtime、SSE 驱动、信号量限流`

---

### Task 5: Promptfoo 接线（provider 入口 + 配置 + 断言 + 报告）

**Files:**
- Create: `eval/promptfoo-provider.ts`、`eval/assertions.js`、`eval/promptfooconfig.yaml`
- Modify: 根 `Makefile`（追加 `agent-eval` target）
- Test: 本任务以 smoke 步骤替代单测（验证 promptfoo 集成行为）

**Interfaces:**
- Consumes: Task 4 `runSingleDiagnosis`/`EvalMetadata`、Task 1 `parseEvalDataset`/`defaultPreflightChecks`。
- Produces:
  - promptfoo provider：`eval/promptfoo-provider.ts` 默认导出 class，`id()` 返回 `'harmony-agent'`；`callApi(prompt, context)` 按 `context.vars` 取 case 字段 → `runSingleDiagnosis` → 返回 `{ output: report 文本, tokenUsage: { total, prompt, completion }, metadata: EvalMetadata }`；首次调用前跑 `runPreflight`
  - 断言：`eval/assertions.js` 默认导出 `(output, context) => boolean`——读取 provider metadata（context 上的实际访问路径由 Step 1 smoke 钉死）判 `success===true`；幻觉断言另出 `assertions-hallucination.js` 判 `unsupported_claims.length===0 && judge_status!=='judge_error'`
  - `promptfooconfig.yaml`：`providers: [{ id: 'file://promptfoo-provider.ts' }]`、`tests: file://datasets/seed.yaml`、`prompts: ['{{question}}']`、每题两条 assert（success / hallucination）

- [ ] **Step 1: smoke——钉死 metadata 在断言 context 的访问路径与 repeat 行为**

写一个 10 行假 provider（返回固定 metadata `{success:true}`）+ 假断言打印 context 结构，跑 `npx promptfoo eval -c smoke-config.yaml --repeat 3`；确认：每题跑 3 行、断言能读到 metadata（记录确切访问路径，如 `context.providerResponse.metadata` 或 `context.metadata`）。把结论写进 `eval/README.md`「promptfoo 集成事实」一节。smoke 文件用完即删。
Expected: 报告中每题 3 条结果、断言按 metadata 判分。

- [ ] **Step 2: 实现 promptfoo-provider.ts / assertions.js / assertions-hallucination.js / promptfooconfig.yaml**

断言访问路径按 Step 1 钉死的事实写；judge_status==='judge_error' 时两条断言都 fail 且 reason 注明。

- [ ] **Step 3: 根 Makefile 追加**

```make
agent-eval:
	npm --prefix eval run eval
```

- [ ] **Step 4: 假数据 smoke——端到端验证编排**

数据集放一道假题 + 假 provider（不调真模型，返回固定 metadata 且 success/hallucination 各一真一假两种 case），跑 `npm --prefix eval run eval`，确认 HTML/JSON 报告生成、两题按预期一过一挂、`--repeat 10` 生效。
Expected: 报告含 2 题 × 10 行，通过率符合假 metadata。

- [ ] **Step 5: 真机 smoke（手动，耗 token）——1 题 × 1 遍**

用 `--filter` 或临时单行数据集跑一道真题一遍（真 runtime + 真 judge），人工看报告：终稿文本、judge 判定、token 成本、绑定归因是否合理。结果记入 `eval/README.md` 首次基线一节。
Expected: 单遍完成，metadata 各字段非空且数值合理。

- [ ] **Step 6: 提交**

Commit: `feat(eval): Promptfoo 接线——provider 入口、断言、报告与 make agent-eval`

---

### Task 6: 种子数据集 + README（加题规范）

**Files:**
- Create: `eval/datasets/seed.yaml`（2 道占位真题骨架，gold 留「待人工确认」标注且默认跳过：`evidence_valid_until` 置昨天）、`eval/README.md`

**Interfaces:**
- Consumes: Task 1 数据集格式（skipped 机制保证占位题不跑）。

- [ ] **Step 1: 写 README**

内容：系统形态一段话；运行（`make agent-eval`、`--filter`）；**加题规范**（question 自含平台/版本线索与关键日志摘要、≤20000 字符、gold 人工确认、五词表、evidence_valid_until 填写规则）；指标口径（成功率/幻觉率/归因/judge_error）；promptfoo 集成事实（Task 5 Step 1 结论）；已知限制（v1 单轮、开发机、协查不等 settle）。

- [ ] **Step 2: 写 seed.yaml 两道骨架题**

按 spec §6.1 格式；`evidence_valid_until` 填过去日期使其默认 skipped（等用户填真实 gold 后改日期启用）。

- [ ] **Step 3: 跑数据集解析测试确认骨架题被正确加载并跳过**

Run: `cd eval && npx tsx --test test/dataset.test.ts` + 手动 `npx tsx -e "…parseEvalDataset(readFileSync('datasets/seed.yaml','utf8'))"` 打印 cases/skipped
Expected: 两题在 skipped 且 reason 含「过期」

- [ ] **Step 4: 全量绿 + 提交**

Run: `cd eval && npm test`
Commit: `docs(eval): 种子数据集骨架与加题规范 README`

---

## 收尾

全部任务完成后：`cd eval && npm test` 全绿、`npx tsc -p eval/tsconfig.json --noEmit` 干净、整支 code review（fresh reviewer 最 capable 模型），确认后推送双远端（推送需用户明确授权）。
