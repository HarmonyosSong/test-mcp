# 评测实验室（eval-lab）Web 入口设计

> 2026-12-04。状态：待批准。
> 前置：[2026-12-04-agent-eval-system-design.md](2026-12-04-agent-eval-system-design.md)（独立评测系统，已落地）。

## 意图与 why

独立评测系统（eval/）已上线，但加题要手写 YAML、跑评测要敲 CLI、看结果要翻 JSON——排查同学（非全在终端里干活）用不起来。在诊断助手 Web 里新加一个「评测实验室」入口：评测集录入管理 + 一键触发评测 + 页面看成功率/幻觉率。

## 拍板项（用户，2026-12-04）

- **范围一次做完**：评测集管理 + 触发评测 + 看结果。
- **题库写回 YAML 文件**：`eval/datasets/*.yaml` 保持单一事实源，git 可追溯每次改题，评测结果能对齐题库版本。不入 DB。
- **版本口径**：题目统一 C端安卓 7.106 / HD 5.106（沿用评测系统拍板）。

## Goals / Non-goals / Anti-goals

**Goals**
- Web 页面对 `eval/datasets/*.yaml` 题目做增删改查，字段校验复用 eval 的 zod schema（id 词表/20000 字符上限/五词表/有效期）。
- 页面一键触发评测（全量或单题），跑完自动出结果；进行中可见状态。
- 结果页：每题成功率、幻觉率、verdict 分布、scope_mismatch；每遍明细（断言、judge、tokens、耗时、trace 文件路径）；历史 run 列表。

**Non-goals**
- 多用户协作/权限分级（内网本地工具，沿用现有 local auth）。
- CI 集成、定时评测。
- 过程性 trace judge（v2，评测系统 spec 已留档）。

**Anti-goals**
- 做成通用评测平台；只服务本 agent 的 gold 题库评测。
- 并发跑多个评测 run（互斥，见下）。

## 架构

```
web/src/eval-lab/（新页面，路由 /xesapp-agent/eval-lab，侧边栏加 nav）
    │ fetch
    ▼
runtime API：app.route('/api/eval-lab', …)（新模块 runtime/src/eval-lab/）
    ├── 数据集 CRUD ── 读写 eval/datasets/*.yaml（复用 eval/src/dataset.ts 的 schema）
    └── 触发/查询 run ── spawn 子进程跑现有 CLI 管线，读 eval/reports/*.json
```

### 数据集 CRUD（写回 YAML）

- runtime 新增 `eval-lab` 模块路由：`GET /api/eval-lab/datasets`（列题库文件）+ 题目级 `GET/POST/PUT/DELETE /api/eval-lab/datasets/<file>/cases`。
- **只做题目级 CRUD，不做题库文件级新建/删除**（builder check 裁决，用户确认 ~20 文件规模下仍维持）：新题库文件手进 git，符合「题库 git 可追溯」拍板；文件创建是一次性建设非高频操作，文件管理 UI 不划算。
- **多文件全量**：`generate-tests.ts` 改为支持读整个 `datasets/` 目录（合并全部 `.yaml`，跨文件 id 查重），`make agent-eval` 与页面「全量评测」默认跑全目录；单文件/单题仍可按路径+filter 定位。（~20 个题库文件场景下，逐文件跑评测不可接受）
- 校验逻辑直接 `import { parseEvalDataset } from '../../../eval/src/dataset.js'`——runtime 服务本身就是 tsx 跑的，跨目录 import 无障碍（与 eval harness import runtime 源码同模式）；schema 单一事实源，不复制。
- 写文件：**串行写队列**（模块内 promise 链）防并发写撕裂；写入用「临时文件 + rename」原子替换；写前重读全量 YAML、合并改动、整体序列化（yaml 库保留注释能力差——接受注释丢失，题目字段是事实主体）。
- 每次成功写入在响应里回显 skipped 清单（过期题），前端展示。

### 触发评测（spawn 子进程，复用全部现有管线）

- `POST /api/eval-lab/runs` `{ dataset?, case_id?, repeat? }` → spawn：
  `npx tsx src/generate-tests.ts <dataset> [--filter <case_id>]` 然后 `npx promptfoo eval -c promptfooconfig.yaml --repeat <n> --no-cache --output reports/<runId>.json`，cwd=eval/。
- **选 spawn 而非进程内嵌**：现有管线（preflight/semaphore/trace/断言聚合）零改动；子进程崩溃不拖垮主服务；代价是双份内存（子进程内再起一套 runtime app），开发机可接受。这是本设计的架构裁决。
- **互斥**：模块级单 run 锁，已有 run 在跑则 409；`repeat` 默认 10、上限 50。
- **取消**：`POST /api/eval-lab/runs/<id>/cancel`——一个稍大的 run 以小时计（10 题×10 遍÷并发 4 ≈ 1 小时），卡死或参数选错时不能只能靠重启服务解脱。取消 = kill 子进程进程组，run 记 `cancelled`，前端有按钮。（builder check 裁决：取消能力纳入，成本小、必要性明确）
- **进程生命周期**：runs.json 记录子进程 PID。runtime 正常退出钩子里先 kill 在途子进程；启动对账时按 PID 探活——活着直接补杀（防孤儿续跑烧配额、防与新 run 并发破坏互斥），再统一记 `interrupted`。（builder check 裁决：kill -9/崩溃场景下「父亡子随」不成立，必须主动管）
- run 记录：`eval/reports/runs.json`（追加式 JSON 数组：runId/状态/开始结束时间/参数/报告路径/子进程 PID），runtime 重启后历史不丢；进行中 run 的 stdout 尾部驻留内存（环形缓冲 ~200 行）供进度查询。
- 报告文件名从 `latest.json` 固定名改为 `reports/<runId>.json`（runId=时间戳），eval/package.json 的 eval script 同步改——顺带消掉「latest.json 覆盖无历史」的 deferred minor。
- **环境前提**：preflight 在子进程内照常跑；镜像/快照目录与主服务共享（物化竞态由既有 mkdtemp+rename 原子性兜底，评测系统设计已评估）。

### 查询与结果

- `GET /api/eval-lab/runs` / `GET /api/eval-lab/runs/<id>`（含状态、日志尾、报告聚合）。
- 聚合在 runtime 侧算好：读 `reports/<runId>.json`，按题聚合——success_rate（`run_completed && rule_passed && judge_status==='ok' && success`）、hallucination_rate（unsupported_claims 非空占比，judge skipped 不进分子）、verdict 分布、scope_mismatch 计数、平均 tokens/耗时；口径与 README「指标口径」一字不差。
- 每遍明细直接透传 metadata（含 trace_file 路径）；trace 内容不进球页面（太大），给路径。

### 前端页面

参照 `web/src/evaluation/`（EvaluationPage）的挂法：`route.ts`（路径判定）+ 页面组件 + `api.ts` + Sidebar 加 nav。三个区块：

1. **评测集**：题库文件下拉切换（~20 文件规模，tab 摆不下）；题目表格（id/题干摘要/gold.verdict/有效期/状态）；点开行内编辑表单（全部字段，verdict 下拉五词表，key_facts 逐条编辑）；新增/删除按钮；过期题灰显标注。
2. **触发**：数据集选择、单题 filter 可选、repeat 次数（默认 10）、「开始评测」按钮；进行中显示状态 + 日志尾滚动。
3. **结果**：run 历史列表（时间/参数/聚合指标）；点开看每题聚合 + 每遍明细行（断言通过、verdict、judge、tokens、耗时、trace 路径）。

样式沿用现有 evaluation/styles.css 的设计语言。

## 错误与边界

- 子进程非零退出 → run 记 failed，日志尾保留；报告 JSON 缺失时聚合返回空而非报错。
- 写 YAML 时题目字段非法 → 400 带 zod 错误明细，不落盘。
- 跑 run 期间改题：允许（生成 tests.json 是 run 启动时的快照），结果页注明题库文件 mtime。
- 评测中服务重启：子进程随父进程死掉 → 重启后把 running 状态的 run 对账为 interrupted（参照 repairInterruptedConversations 模式）。

## 测试策略

- runtime：eval-lab 路由集成测试（临时 datasets 目录注入；CRUD 往返、非法字段 400、并发写串行化、run 互斥 409、runs.json 对账）。
- 触发链路：spawn 以假脚本替身（写死输出 + 假报告 JSON），验证状态机与聚合；真 promptfoo 不进单测。
- 聚合函数纯函数单测（各种 metadata 组合 → 指标）。
- web：页面组件测试参照 web/src 现有测试模式。

## 风险

| 风险 | 缓解 |
|---|---|
| 子进程与主服务共享 snapshotDir 物化竞态 | 既有 mkdtemp+rename 原子性（评测系统设计已评估） |
| 网关抖动致整 run 失败 | preflight 在子进程内拦；run 记 failed 留日志 |
| 大题库 ×repeat 长跑占资源 | 单 run 互斥 + repeat 上限 50 + EVAL_CONCURRENCY 默认 4 |
| YAML 注释丢失 | 接受（字段是事实主体；README 规范在 git） |
