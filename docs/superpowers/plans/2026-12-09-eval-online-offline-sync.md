# 评测线上线下一体化（v2 单副本）实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 题库单副本落线上卷，两端经现成 eval-lab API GET/PUT（服务令牌直连），线上可评测，eval-mcp 打通本地 agent 与线上 badcase 闭环。

**Architecture:** 生产容器持久卷存唯一题库副本（镜像内软链），eval-lab API 加服务 bearer 与 ETag/If-Match 乐观锁；评测子进程强制 local 模式、run 期间推迟 GC、对账加 PID 身份守卫；eval-mcp（本地 stdio MCP）薄包远端 API。

**Tech Stack:** Hono + zod（runtime）、node:test + tsx、@modelcontextprotocol/sdk（eval-mcp 新包）、promptfoo（既有）。

**Spec:** `docs/superpowers/specs/2026-12-09-eval-online-offline-sync-design.md`（含 §10 实施裁决）

## Global Constraints

- 分支 `feat/eval-online-offline-sync`；全中文文案注释；令牌/凭证不进 git（.env 管理）
- typecheck 用各包 `./node_modules/.bin/tsc --noEmit`（npx tsc 假绿）
- 测试：`npm --prefix runtime test`、`npm --prefix eval test`、`npm --prefix eval-mcp test`（Task 9 建包后）
- 评测判定/指标/采样口径一字不动；归档/草稿护栏（「（待人工补」跳过）沿用
- 未配置 `EVAL_SERVICE_TOKEN` 时行为与现状完全一致（bearer 通道关闭）
- 提交信息结尾：`Co-Authored-By: Claude Code <noreply@anthropic.com>`

## Review Focus

1. 无令牌/错令牌请求 eval-lab 必须 401，不得借道既有豁免 → Task 1 测试
2. If-Match 不匹配必须 409 且文件逐字节不变；不带 If-Match 完全向后兼容 → Task 2 测试
3. 容器重启后 PID 复用不得误杀生产进程组（starttime 不一致只记 interrupted）→ Task 6 测试
4. 有 running run 时 GC 必须推迟（长 run 快照不被清）→ Task 5 测试
5. 自动草稿必须带「（待人工补」占位（不参评护栏生效）→ Task 10 测试

---

### Task 1: eval-lab 服务令牌鉴权

**Files:**
- Modify: `runtime/src/auth/middleware.ts`（requireIdentity）、`runtime/src/app.ts:374`（传参）、`runtime/src/config.ts`（evalServiceToken）
- Test: `runtime/test/auth-service-token.test.ts`（新建）

**Interfaces:**
- Produces: `requireIdentity(provider, serviceAuth?: { pathPrefix: string; token: string })`；命中 pathPrefix 且 `Authorization: Bearer <token>` 恒时比较通过 → 设 service identity（subject `'eval-service'`，displayName `'评测服务令牌'`，其余字段按 UserIdentity 类型补齐）并 next()；token 空/不匹配 → 走原 SSO/local 流程（不直接 401，保持网页可用）
- config：`evalServiceToken: env.EVAL_SERVICE_TOKEN ?? ''`；app.ts 仅当非空时传 `{ pathPrefix: '/api/eval-lab', token }`（注意 appPrefix 挂载变体：path 判定用 endsWith 段匹配 `/api/eval-lab` 前缀，参考 middleware 既有 path 处理）

- [ ] **Step 1: 写失败测试**（Hono app 挂 requireIdentity + 假 provider，注入 serviceAuth）

```ts
// 1) Bearer 正确 → 200 且 identity.subject==='eval-service'
// 2) Bearer 错误 → 走原流程（假 provider 抛 401）→ 401
// 3) 无 Authorization → 原流程
// 4) Bearer 正确但路径非 eval-lab → 原流程（不越权放行其他 API）
// 5) serviceAuth 缺省 → 一切如旧
// 6) 恒时比较：长度不同/内容不同都拒绝（不测时序，测行为）
```

- [ ] **Step 2: 跑测试确认失败** — `npm --prefix runtime test`，新文件 FAIL
- [ ] **Step 3: 实现**（middleware bearer 短路 + config 字段 + app.ts 接线；timingSafeEqual 参考 sso.ts safeEqual）
- [ ] **Step 4: 跑测试确认通过** — 全套 PASS（既有 auth 测试不回归）
- [ ] **Step 5: typecheck + 提交** — `feat(auth): eval-lab 服务令牌通道（EVAL_SERVICE_TOKEN，未配置即关闭）`

---

### Task 2: ETag/If-Match 乐观锁

**Files:**
- Modify: `runtime/src/eval-lab/dataset-store.ts`（fileContentHash）、`runtime/src/eval-lab/routes.ts:71-114`
- Test: `runtime/test/eval-lab-datasets.test.ts`

**Interfaces:**
- Produces: `fileContentHash(dir, file): Promise<string|null>`（原始文件字节 sha256 hex，文件不存在 null）；GET `/datasets/:file/cases` 响应带 `ETag: "<hash>"`；PUT/DELETE 读 `If-Match` 头（去引号比对），不匹配 → 409 `{error:'题目已被他人修改，请重取再改'}`；无 If-Match → 现行为

- [ ] **Step 1: 写失败测试**

```ts
// 1) GET cases 响应 ETag == 文件字节 sha256
// 2) PUT 带正确 If-Match → 200；带过期 If-Match → 409 且文件逐字节不变
// 3) DELETE 带过期 If-Match → 409 且文件不变
// 4) 不带 If-Match 的 PUT/DELETE → 现行为（既有测试已覆盖，回归即证）
```

- [ ] **Step 2: RED** — 新测试 FAIL
- [ ] **Step 3: 实现**（hash 函数 + 路由 ETag/If-Match；检查在 upsert/delete 调用前）
- [ ] **Step 4: GREEN** — 全套 PASS
- [ ] **Step 5: typecheck + 提交** — `feat(eval-lab): ETag/If-Match 乐观锁防两端覆盖`

---

### Task 3: 题库卷化播种

**Files:**
- Modify: `runtime/src/eval-lab/index.ts`（createEvalLabModule）
- Test: `runtime/test/eval-lab-seed.test.ts`（新建）

**Interfaces:**
- Produces: `createEvalLabModule(options & { seedDir?: string })`；初始化时 datasetsDir 不存在或无 .yaml → 从 seedDir 复制全部 .yaml（仅空目录触发，非空不动）；seedDir 缺省/不存在 → no-op。返回前 await 播种完成
- 布局契约（文档，Task 11）：镜像内 `eval/datasets`、`eval/reports` 软链到数据根卷；seedDir=镜像内置播种层

- [ ] **Step 1: 写失败测试**（mkdtemp 三组：空目录+seedDir→复制；非空→不动；无 seedDir→no-op）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(eval-lab): 题库空目录播种（卷化布局支撑）`

---

### Task 4: 评测子进程强制 local 模式

**Files:**
- Modify: `runtime/src/eval-lab/run-manager.ts`（defaultSpawn/SpawnContext）、`runtime/src/eval-lab/index.ts`
- Test: `runtime/test/eval-lab-runs.test.ts`

**Interfaces:**
- Produces: `SpawnContext` 加 `env?: Record<string,string>`；defaultSpawn 用 `{...process.env, ...context.env}`；createRunManager 透传 `spawnEnv` 选项；createEvalLabModule 固定传 `{ HARMONY_AGENT_RUN_MODE: 'local' }`

- [ ] **Step 1: 写失败测试**（注入 spawnFn 捕获 context.env，断言含 RUN_MODE=local；start 后记录正常）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(eval-lab): 评测子进程强制 RUN_MODE=local（生产 SSO 下进程内驱动可跑）`

---

### Task 5: run 期间推迟快照 GC

**Files:**
- Modify: `runtime/src/server.ts:30-48`（runGc 包装）
- Create: `runtime/src/capabilities/snapshot-gc.ts` 加纯函数 `shouldDeferGcForEval(runs: ReadonlyArray<{status:string}>): boolean`
- Test: `runtime/test/snapshot-gc.test.ts`（既有文件追加）

**Interfaces:**
- Produces: `shouldDeferGcForEval` = runs.some(status==='running')；server.ts runGc 开头命中即 log「评测 run 在途，推迟本轮快照 GC」并 return

- [ ] **Step 1: 写失败测试**（running→true；done/failed/cancelled/interrupted/空→false）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**（纯函数 + server.ts 接线；接线靠 typecheck 与手工验收，server 入口不进单测）
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(runtime): 评测 run 期间推迟快照 GC（防长 run 误清）`

---

### Task 6: 孤儿对账 PID 身份守卫

**Files:**
- Modify: `runtime/src/eval-lab/run-manager.ts`（EvalRunRecord、spawn 记录、reconcileOnBoot）
- Test: `runtime/test/eval-lab-runs.test.ts`

**Interfaces:**
- Produces: `EvalRunRecord` 加 `pid_starttime?: number|null`；`RunManagerOptions` 加 `readStarttimeFn?: (pid:number)=>number|null`（默认 Linux 读 /proc/<pid>/stat 第 22 字段，非 Linux/失败 null）；spawn 后记录；reconcileOnBoot：probe 活且（双方 starttime 非 null 且相等）才 kill；starttime 任一 null → 现行为（开发机兼容）；记录 starttime 与当前不一致 → 不杀，记 interrupted

- [ ] **Step 1: 写失败测试**（注入 readStarttimeFn/probeFn/killFn：同 PID 同 starttime→kill；同 PID 异 starttime→不 kill 记 interrupted；null→现行为）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `fix(eval-lab): 对账加 PID starttime 身份守卫（容器重启防误杀生产进程组）`

---

### Task 7: 生产 preflight 能力验证

**Files:**
- Modify: `eval/src/preflight.ts`
- Test: `eval/test/preflight.test.ts`

**Interfaces:**
- Produces: `defaultPreflightChecks(env, projectRoot, io)` 当 `env.EVAL_PRODUCTION_PREFLIGHT==='1'` 追加：mirrorDir 非空目录（有内容）、`HARMONY_AGENT_DECOMPILE_COMMAND`（或既有反编译配置名，实现时核对 config.ts）指向的可执行存在；缺项报错文案含「生产能力缺项」；io.exists 注入可测

- [ ] **Step 1: 写失败测试**（生产开关开+mirror 空→失败；能力齐→通过；开关关→不追加）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN** — `npm --prefix eval test`
- [ ] **Step 5: typecheck + 提交** — `feat(eval): 生产 preflight 能力验证（分数可比基线）`

---

### Task 8: badcase_fetch 端点

**Files:**
- Modify: `runtime/src/eval-lab/badcases.ts`（badcaseDetailOf）、`runtime/src/eval-lab/routes.ts`
- Test: `runtime/test/eval-lab-badcases.test.ts`

**Interfaces:**
- Produces: `badcaseDetailOf(conversations: unknown[], conversationId: string): { conversation_id, question, verdict, feedback_at, trace: string[] } | null`；question 复用 firstUserQuestion；trace=各 assistant 终稿（排除协查消息）completed steps 的 `tool(arguments_summary 关键参数)` 序列，多轮插【第 N 轮】（口径对齐 web extractTraceFromAiEntries，实现为独立纯函数）；路由 GET `/badcases/:conversationId` → 200 detail / 404

- [ ] **Step 1: 写失败测试**（构造含 feedback 的会话 raw：提取 question/trace；多轮分隔；无此会话 null；路由 404/200）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(eval-lab): badcase_fetch 端点（会话+链路一次取回）`

---

### Task 9: eval-mcp 包骨架 + 题库/run/报告工具

**Files:**
- Create: `eval-mcp/package.json`（type:module，deps: @modelcontextprotocol/sdk、zod；dev: tsx、typescript、@types/node；scripts: test/build/start）、`eval-mcp/tsconfig.json`、`eval-mcp/src/client.ts`、`eval-mcp/src/server.ts`、`eval-mcp/src/tools.ts`
- Test: `eval-mcp/test/tools.test.ts`

**Interfaces:**
- Produces:
  - `createEvalClient(config: { baseUrl: string; token: string; fetcher?: typeof fetch })` → `listDatasets()/listCases(file)/getCase(file,id)/upsertCase(file,caseBody,ifMatch?)/deleteCase(file,id,ifMatch?)/startRun(input)/getRun(id)/cancelRun(id)/getReport(id)`（薄包 HTTP，带 Bearer；409/401 透传错误消息）
  - `buildTools(client)` → MCP 工具定义数组：`cases_list/cases_get/cases_upsert/cases_delete/run_start/run_status/run_cancel/report_get`（zod 入参；返回 JSON 文本）
  - server.ts：stdio transport，env `EVAL_REMOTE_BASE_URL`/`EVAL_SERVICE_TOKEN`，缺配置启动即报错
- 依赖安装：`npm --prefix eval-mcp install`（本任务内执行）

- [ ] **Step 1: 写失败测试**（注入 fetcher 假响应：各工具调对路径/方法/头；409 透传；缺 token 报错）
- [ ] **Step 2: RED** — `npm --prefix eval-mcp test`
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(eval-mcp): MCP 包骨架与题库/run/报告工具`

---

### Task 10: sync_pull + badcase 工具 + 自动草稿

**Files:**
- Modify: `eval-mcp/src/tools.ts`、`eval-mcp/src/client.ts`
- Create: `eval-mcp/src/draft.ts`
- Test: `eval-mcp/test/draft.test.ts`、`eval-mcp/test/tools.test.ts` 追加

**Interfaces:**
- Produces:
  - client 加 `listBadcases()/getBadcase(id)`；工具 `badcases_list/badcase_fetch`
  - `sync_pull` 工具：入参 `{ targetDir: string }`；GET 全部文件内容写 targetDir/*.yaml（原子写），返回文件清单；git commit 由调用方 agent 做
  - `planDrafts(badcases, existingCaseIds, watermark: string|null): { drafts: EvalCasePayload[]; nextWatermark: string }`（纯函数：feedback_at > watermark 且 id 未导入 → 草稿，root_cause 固定「（待人工补）线上 badcase <id>」，id=`badcase-<日期>-<短码>` 复用现有建议规则）
  - 工具 `badcase_auto_draft`：入参 `{ watermarkFile: string }`；读水位→listBadcases→planDrafts→逐个 upsertCase 到远端（占位草稿）→写新水位；返回草稿清单
- 护栏依赖：远端 parseEvalDataset 既有「（待人工补」跳过（不参评）

- [ ] **Step 1: 写失败测试**（planDrafts：水位过滤/去重/占位文案/日期 id；auto_draft 注入 client：只 PUT 新 badcase、水位前进；sync_pull 写文件原子性）
- [ ] **Step 2: RED**
- [ ] **Step 3: 实现**
- [ ] **Step 4: GREEN**
- [ ] **Step 5: typecheck + 提交** — `feat(eval-mcp): sync_pull/badcase 工具与自动草稿（占位不参评）`

---

### Task 11: 文档与部署清单

**Files:**
- Modify: `eval/README.md`（一体化架构节）、`README.md`（env 表加 EVAL_SERVICE_TOKEN/EVAL_PRODUCTION_PREFLIGHT）
- Create: `docs/eval-online-deployment.md`

- [ ] **Step 1: 写部署清单**：Dockerfile 追加项（eval/ 源码+node_modules、datasets/reports 软链到数据根、播种层目录、mcp_server 运行环境确认）；.env-prd 追加项（EVAL_SERVICE_TOKEN、EVAL_PRODUCTION_PREFLIGHT=1）；部署确认项（卷容量、生产域名/证书、mcp_server 环境）；本地 eval-mcp 配置示例（.env 两变量）与 Claude Code mcp.json 接法
- [ ] **Step 2: README 更新**（单副本架构图、GET/PUT 用法、乐观锁约定、审计导出流程）
- [ ] **Step 3: 验收清单**（P1/P2/P3 各自验收步骤，照 spec §7）
- [ ] **Step 4: 提交** — `docs(eval): 线上线下一体化部署清单与使用文档`

---

## 自查记录

- Spec 覆盖：§6.1→T2/T3，§6.2→T1，§6.3→T9/T10，§6.4→T4/T5/T6/T7/T11，§6.5→T10，§7 验收→T11；§10 三裁决→T5/T3/T6
- 类型一致：SpawnContext.env（T4）与 pid_starttime/readStarttimeFn（T6）同改 run-manager 不冲突；client 方法名 T9 定义 T10 扩展一致
- Review Focus 五条各有归属测试；生产入口接线（server.ts/app.ts）无单测处由 typecheck+验收清单兜底，已注明
