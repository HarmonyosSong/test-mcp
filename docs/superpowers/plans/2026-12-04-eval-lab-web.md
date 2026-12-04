# 评测实验室（eval-lab）Web 入口实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在诊断助手 Web 里新增「评测实验室」页面：评测集题目管理（写回 YAML）+ 一键触发评测 + 页面看成功率/幻觉率。

**Architecture:** web 新页面（/xesapp-agent/eval-lab）→ runtime 新模块 `/api/eval-lab`（题目 CRUD 写回 `eval/datasets/*.yaml`；触发 = spawn 子进程跑现有 promptfoo 管线，单 run 互斥 + 取消 + PID 对账）→ 报告按 runId 落盘可读。`generate-tests.ts` 升级为支持整个 datasets/ 目录合并。

**Tech Stack:** runtime（Hono + tsx）、web（React + vite）、eval（promptfoo + tsx）；跨包 import 复用 eval/src/dataset.ts 的 zod schema（runtime 服务同为 tsx 运行，模式与 eval harness import runtime 源码对称）。

**Spec:** docs/superpowers/specs/2026-12-04-eval-lab-web-design.md

## Global Constraints

- 全中文注释；提交信息中文 + `Co-Authored-By: Claude Code <noreply@anthropic.com>`。
- **不 push**（用户拍板：评测未开测前不提交远端）；main 直推本地。
- 不修改现有 `web/src/evaluation/`（其他团队的 bug 评测）与 `runtime/src/bug-evaluation/`。
- 题库写回 YAML 保字段序：id → question → expected_scope → gold → evidence_valid_until。
- 每个改动包跑对应测试：runtime `npm test`（runtime/）、eval `npm test`（eval/）、web `npm test`（web/）；runtime 改动收尾必跑 `npx tsc -p runtime/tsconfig.json --noEmit`，eval 跑 `npx tsc -p eval/tsconfig.json --noEmit`，web 跑 `npx tsc -p web/tsconfig.json --noEmit`（web build 脚本即 tsc --noEmit）。
- spawn 子进程 cwd=eval/，env 继承 process.env（config.ts 已灌 .env）。
- 版本口径文档层面沿用：C端 7.106 / HD 5.106。

## Review Focus

1. **两个浏览器同时改同一题库文件** → 串行写队列 + 写前重读合并，不得互相覆盖（Task 2 测试钉住）。
2. **run 进行中 runtime 被 kill -9** → 启动对账按 PID 探活：活着补杀、记 interrupted，互斥不变量不破坏（Task 3 测试钉住）。
3. **取消进行中的 run** → 进程组被杀、状态 cancelled、互斥锁释放可再起新 run（Task 3 测试钉住）。
4. **提交非法题目字段** → 400 + zod 明细，文件不落盘不损坏（Task 2 测试钉住）。
5. **datasets/ 目录含跨文件重复 id** → generate-tests 报错指明冲突文件，不静默合并（Task 1 测试钉住）。

---

### Task 1: generate-tests 支持 datasets/ 目录合并加载

**Files:**
- Modify: `eval/src/dataset.ts`（追加目录加载与跨文件查重）
- Modify: `eval/src/generate-tests.ts`（file-or-dir 分派 + 默认路径改目录 + 0 题护栏）
- Test: `eval/test/dataset.test.ts`

**Interfaces:**
- Produces（Task 2 消费）:
  - `export { EvalCaseSchema }`（从 dataset.ts 导出既有 schema，供 runtime CRUD 校验单题）
  - `export async function loadEvalDatasetDir(dir: string, now?: Date): Promise<ParseEvalDatasetResult>`——合并目录下全部 `.yaml/.yml`（文件名排序稳定），逐文件 `parseEvalDataset`；单文件校验失败错误前缀带文件名；跨文件 id 重复抛 `数据集存在跨文件重复 id：<id>（<fileA>, <fileB>）`。
  - `export async function resolveEvalCases(pathOrDir: string, now?: Date): Promise<ParseEvalDatasetResult>`——file 走 parseEvalDataset、dir 走 loadEvalDatasetDir；cases 为空抛 `0 题可跑（跳过 N 题）`。

- [ ] **Step 1: 写失败测试**（eval/test/dataset.test.ts 追加）

```ts
// loadEvalDatasetDir：两文件合并 + skipped 合并；跨文件重复 id 报错含两个文件名；
// 单文件校验失败错误含文件名；resolveEvalCases 对 0 题（全过期）抛「0 题可跑」。
// 用 mkdtemp 真目录真文件，不 mock fs。
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd eval && npx tsx --test test/dataset.test.ts`
Expected: FAIL（loadEvalDatasetDir/resolveEvalCases/EvalCaseSchema 未导出）

- [ ] **Step 3: 实现**

dataset.ts 导出 EvalCaseSchema；追加 loadEvalDatasetDir/resolveEvalCases。generate-tests.ts 改调 `resolveEvalCases(positional[0] ?? 'datasets')`（默认从 seed.yaml 改为整个 datasets/ 目录）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd eval && npm test && npx tsc -p tsconfig.json --noEmit`
Expected: 全绿 + TSC 干净

- [ ] **Step 5: 提交**

```bash
git add eval/src/dataset.ts eval/src/generate-tests.ts eval/test/dataset.test.ts
git commit -m "feat(eval): generate-tests 支持 datasets/ 目录合并加载与 0 题护栏"
```

---

### Task 2: runtime eval-lab 题目 CRUD API（写回 YAML）

**Files:**
- Create: `runtime/src/eval-lab/dataset-store.ts`（文件级读写 + 串行写队列 + 原子替换）
- Create: `runtime/src/eval-lab/routes.ts`（Hono 路由）
- Create: `runtime/src/eval-lab/index.ts`（`createEvalLabModule` 工厂 + `EVAL_LAB_API_MOUNT = '/api/eval-lab'`）
- Modify: `runtime/src/app.ts`（import + `app.route(EVAL_LAB_API_MOUNT, evalLabModule.routes)`，参照 line 439-450 bugEvaluationModule 挂法；返回值挂上模块）
- Test: `runtime/test/eval-lab-datasets.test.ts`

**Interfaces:**
- Consumes: `parseEvalDataset`、`EvalCaseSchema`（`eval/src/dataset.js`，Task 1 已导出）；runtime 相对 import 路径 `../../eval/src/dataset.js`。
- Produces（Task 4 前端消费，响应 JSON 形状）:
  - `GET /datasets` → `{ datasets: [{ file: string, case_count: number, skipped_count: number }] }`
  - `GET /datasets/:file/cases` → `{ cases: EvalCase[], skipped: [{ id, reason }] }`
  - `POST /datasets/:file/cases` body=EvalCase → 201 `{ case }`；校验失败 400 `{ error: 聚合明细 }`
  - `PUT /datasets/:file/cases/:id` body=EvalCase → `{ case }`；id 不存在 404
  - `DELETE /datasets/:file/cases/:id` → `{ ok: true }`；不存在 404
  - `:file` 只允许 basename `*.yaml`（拒绝含 `/`、`..` 的 400）
- 模块内函数签名：
  - `createEvalLabModule(options: { config: RuntimeConfig; datasetsDir?: string }): EvalLabModule`
  - `EvalLabModule = { routes: Hono }`；datasetsDir 默认 `resolve(config.projectRoot, 'eval/datasets')`，测试注入临时目录。
  - dataset-store：`listDatasets(dir)`、`readCases(dir, file)`、`upsertCase(dir, file, evalCase, originalId?)`、`deleteCase(dir, file, id)`；写操作经模块级 promise 链串行；写入 = 读全量 → 合并 → `yaml.stringify`（保字段序：构造对象按 id/question/expected_scope/gold/evidence_valid_until 顺序）→ 同目录 `.tmp-` 文件 → rename。

- [ ] **Step 1: 写失败测试**

```ts
// runtime/test/eval-lab-datasets.test.ts（node --import tsx --test 模式，注入临时 datasets 目录）
// 1. CRUD 往返：POST 建题 → GET 读回字段全等 → PUT 改 verdict → DELETE 后 404
// 2. 非法题（question 空 / verdict 词表外 / id 非法）→ 400 且文件内容不变
// 3. 并发写：Promise.all 两个 POST 不同题 → 两题都在（串行队列生效）
// 4. :file 路径穿越（'..%2F..%2F.env'）→ 400
// 5. 过期题在 GET 响应的 skipped 里
// 路由测试用 createEvalLabModule(...).routes.request(...)（Hono app.request 模式）
```

- [ ] **Step 2: 跑测试确认失败**

Run: `cd runtime && npx tsx --test test/eval-lab-datasets.test.ts`
Expected: FAIL（模块不存在）

- [ ] **Step 3: 实现 dataset-store.ts + routes.ts + index.ts，app.ts 挂载**

routes 用 zod 校验单题（`EvalCaseSchema.safeParse`），写后重读验证再响应。app.ts 在 bugEvaluationModule 挂载后追加 evalLabModule 挂载（无需 store/client——纯文件 + 内存态）。

- [ ] **Step 4: 跑测试确认通过**

Run: `cd runtime && npx tsx --test test/eval-lab-datasets.test.ts && npm test && npx tsc -p tsconfig.json --noEmit`
Expected: 新测试全绿 + runtime 全量绿 + tsc 干净（若 `../../eval/src/dataset.js` 跨包 import 触发 TS6059，把 `../eval/src` 加进 runtime tsconfig include 并保持 noEmit）

- [ ] **Step 5: 提交**

```bash
git add runtime/src/eval-lab/ runtime/test/eval-lab-datasets.test.ts runtime/src/app.ts
git commit -m "feat(runtime): eval-lab 题目 CRUD API——写回 YAML（串行队列+原子替换）"
```

---

### Task 3: runtime eval-lab run 管理（spawn/互斥/取消/PID 对账/聚合）

**Files:**
- Create: `runtime/src/eval-lab/run-manager.ts`
- Create: `runtime/src/eval-lab/report.ts`（聚合纯函数）
- Modify: `runtime/src/eval-lab/routes.ts` + `index.ts`（追加 run 路由）
- Modify: `runtime/src/app.ts`（shutdown 钩子调 `evalLabModule.runManager.shutdown()`；initialize 后调 `reconcileOnBoot()`，参照 repairInterruptedConversations 挂点）
- Test: `runtime/test/eval-lab-runs.test.ts`、`runtime/test/eval-lab-report.test.ts`

**Interfaces:**
- Produces（Task 4 消费）:
  - `POST /runs` body `{ dataset?: string, case_id?: string, repeat?: number }`（dataset 缺省=整个 datasets 目录；repeat 默认 10 上限 50）→ 201 `{ run: EvalRunRecord }`；互斥冲突 409
  - `GET /runs` → `{ runs: EvalRunRecord[] }`（新→旧）
  - `GET /runs/:id` → `{ run: EvalRunRecord & { log_tail: string[] }, aggregate: RunAggregate | null }`
  - `POST /runs/:id/cancel` → `{ run }`；非 running 409
  - `EvalRunRecord = { id: string, status: 'running'|'done'|'failed'|'cancelled'|'interrupted', dataset: string, case_id: string|null, repeat: number, started_at: string, ended_at: string|null, pid: number|null, report_path: string|null, error: string|null }`
  - `RunAggregate = { total_cases: number, total_runs: number, success_rate: number, hallucination_rate: number, verdict_dist: Record<string, number>, scope_mismatch: number, cases: CaseAggregate[] }`；`CaseAggregate = { case_id, runs, success, hallucination, verdicts: Record<string, number>, avg_elapsed_ms, avg_tokens }`
  - 聚合口径与 eval/README「指标口径」一致：success=`run_completed && rule_passed && judge_status==='ok' && success`；幻觉=judge_status==='ok' 的遍进分母，skipped/error 不进分子也不进分母（终审 Ruling 钉死）。
- 模块内：
  - `createRunManager(options: { evalDir: string; runsFile: string; spawnFn?: SpawnFn; nowFn?: () => Date; killFn?: (pid: number) => void; probeFn?: (pid: number) => boolean }): RunManager`
  - `RunManager = { start(input): Promise<EvalRunRecord>; cancel(id): EvalRunRecord; list(): EvalRunRecord[]; get(id): (record & log_tail) | null; reconcileOnBoot(): Promise<void>; shutdown(): Promise<void> }`
  - `SpawnFn = (cmd: string, args: string[]) => ChildProcessLike`（`{ pid, stdout: Readable-ish, on('exit'|'error'), kill }`）；生产实现 spawn `npx tsx src/generate-tests.ts … && npx promptfoo eval …`（`shell: true` 串两条；`detached: true` 以便 `process.kill(-pid)` 杀进程组），cwd=evalDir。
  - report 聚合：`aggregateReport(reportJson: unknown): RunAggregate`（纯函数；坏 JSON/缺字段 → null 由调用方兜）。

- [ ] **Step 1: 写失败测试（run-manager）**

```ts
// 假 SpawnFn（EventEmitter 模拟 stdout/exit）+ 临时 runsFile：
// 1. start→running；再 start→409；子进程 exit 0 + 写假报告→done
// 2. cancel→killFn 收到 -pid、状态 cancelled、可再起新 run
// 3. 重启对账：runsFile 里 running + pid 活（probeFn true）→ killFn 补杀 + interrupted；pid 死→直接 interrupted
// 4. 子进程 exit 非 0→failed + error 带日志尾
// 5. 报告缺失→done 但 aggregate 为 null 不崩
```

- [ ] **Step 2: 跑确认失败** → `cd runtime && npx tsx --test test/eval-lab-runs.test.ts` FAIL（模块不存在）

- [ ] **Step 3: 写失败测试（report 聚合）**

```ts
// 各种 metadata 组合：success/judge_error/skipped/unsupported_claims/verdict 分布/scope_mismatch；
// 空 results → total 0 各率 0
```

- [ ] **Step 4: 跑确认失败 → 实现 run-manager.ts + report.ts + 路由 + app.ts 钩子**

- [ ] **Step 5: 全量验证**

Run: `cd runtime && npm test && npx tsc -p tsconfig.json --noEmit`
Expected: 全绿 + 干净

- [ ] **Step 6: 提交**

```bash
git add runtime/src/eval-lab/ runtime/test/eval-lab-*.test.ts runtime/src/app.ts
git commit -m "feat(runtime): eval-lab run 管理——spawn 管线、互斥取消、PID 对账与报告聚合"
```

---

### Task 4: web eval-lab 页面

**Files:**
- Create: `web/src/eval-lab/route.ts`（`EVAL_LAB_PAGE_PATH = '/eval-lab'`，is/navigate 函数，照 evaluation/route.ts 模式）
- Create: `web/src/eval-lab/api.ts`（fetch 封装，类型与 Task 2/3 响应一致）
- Create: `web/src/eval-lab/EvalLabPage.tsx`（三区块：评测集管理 / 触发面板 / 结果）
- Create: `web/src/eval-lab/index.ts`、`web/src/eval-lab/styles.css`（沿用 evaluation/styles.css 设计语言）
- Modify: `web/src/App.tsx`（route 判定 + nav 状态，参照 isEvaluationRoute 模式）、`web/src/components/Sidebar.tsx`（加 nav 项「评测实验室」，图标 lucide `FlaskConical`）
- Test: `web/test/eval-lab.test.mjs`（node --experimental-strip-types 模式，纯函数：表单对象→EvalCase 序列化、aggregate 展示格式化）

**Interfaces:**
- Consumes: Task 2/3 的 API 形状（上方 Produces）。
- 页面行为：
  - 评测集：题库下拉（GET /datasets）→ 题目表格（GET cases）；行内编辑弹层（全字段表单，verdict 下拉五词表，key_facts 动态行）；新增/删除；过期题灰显 + reason tooltip
  - 触发：数据集范围（全目录/当前文件）、题 id 可选、repeat（默认 10）；进行中 run 状态条 + 日志尾滚动（轮询 GET /runs/:id，2s）；取消按钮
  - 结果：run 历史表（GET /runs）；展开看 CaseAggregate 表 + 每遍明细（从 runtime 聚合响应透传）；trace 路径文本展示

- [ ] **Step 1: 写失败测试**（纯函数部分：case 表单校验前序列化、success_rate 百分比格式化）

- [ ] **Step 2: 跑确认失败** → `cd web && npm test` FAIL

- [ ] **Step 3: 实现页面与接线**

- [ ] **Step 4: 验证** → `cd web && npm test && npx tsc -p tsconfig.json --noEmit` 全绿干净

- [ ] **Step 5: 提交**

```bash
git add web/src/eval-lab/ web/src/App.tsx web/src/components/Sidebar.tsx web/test/eval-lab.test.mjs
git commit -m "feat(web): 评测实验室页面——评测集管理、触发面板与结果视图"
```

---

### Task 5: 端到端验收 + 文档

**Files:**
- Modify: `eval/README.md`（Web 入口说明：页面路径、与 CLI 的关系）
- 无测试任务——人工/脚本验收

- [ ] **Step 1: 起服务**（`pkill -f "tsx src/server.ts"` 后 nohup 重启 runtime 8000；vite dev 5174 按需）

- [ ] **Step 2: API 冒烟**：`curl` 走一遍 `GET /xesapp-agent/api/eval-lab/datasets` → 建一道临时题 → `POST /runs {case_id, repeat:1}` → 轮询到 done → `GET /runs/:id` 聚合非空 → DELETE 临时题。预期全程状态码正确、runs.json 落盘、reports/<id>.json 存在。

- [ ] **Step 3: 页面冒烟**：浏览器开 `/xesapp-agent/eval-lab`，三区块可见可用（截图或口头确认）。

- [ ] **Step 4: 清理临时题 + 提交文档**

```bash
git add eval/README.md
git commit -m "docs(eval): 评测实验室 Web 入口说明"
```

- [ ] **Step 5: 收尾**——`cd runtime && npm test && npx tsc -p tsconfig.json --noEmit` 终验；review-package 整支 fresh reviewer；修复 Critical/Important；最终消息列全部 Ruling 与 Deferred minors；**不 push**（等用户开测拍板）。

---

## 终审结果（2026-12-04，fresh opus reviewer，range 181e455..e9259fc）

Critical×1 / Important×4 已全部修复（d20f98e）：defaultKill 双重取负（真进程组测试+真机 cancel 冒烟零残留）、finalize await 竞态、损坏文件防静默覆盖、tmp 文件去 .yaml 后缀。全部 RED→GREEN，runtime 617/617、eval 39/39、web 31/31，三包 tsc 干净。

**Ruling**：幻觉率分母=judge_status==='ok' 的遍（无测量的遍不稀释指标），README/本文档口径已对齐代码（原表述「不进分子」作废）。

**Deferred minors**（未修，后续按需捡）：
1. POST 到不存在的题库文件会隐式新建（spec 裁决文件级新建走 git，实现未拦）
2. eval/package.json CLI 仍写 reports/latest.json（spec 要求 runId.json；README 已注明现状）
3. 结果页未展示题库文件 mtime（spec §错误与边界）
4. 计划写明「写后重读验证」，实现以「写前校验序列化产物」替代（原子 rename 下风险极低）
5. runs.json 解析失败被静默吞（历史丢失+对账失效无告警）
6. logTails 跨 run 常驻内存无 TTL（每 run ≤200 行）
7. 既有题手工改坏（schema 层）时 ZodError 透出 500，且该文件无法经 UI 修复
