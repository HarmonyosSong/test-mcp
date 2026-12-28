# 评测、测试与案例复核

## 1. 离线测试入口（不访问真实模型网关）

```bash
npm --prefix runtime test                 # TS 全量单元/集成测试（node:test + tsx）
npm --prefix runtime run typecheck        # runtime TS 类型检查
uv run --project mcp_server pytest -q mcp_server/tests
npm --prefix eval test                    # eval/ promptfoo 评测管线的单元测试（需在 eval/ 装好含 devDependencies 的依赖）
make test                                 # = test-runtime + test-mcp（原 knowledge-validate 已随知识库移除）
python3 scripts/merge_module_ontology.py --check --strict  # 模块 YAML 与 current.yaml 同步只读检查
```

注意：worktree 或新克隆目录里的 `eval/node_modules` 若未安装，`eval/` 测试与 `tsc` 会找不到 `zod`/`tsx`/`typescript`；先 `npm --prefix eval install`（不要用 `--omit=dev`，`promptfoo`/`tsx`/`typescript` 都在 devDependencies）。

## 2. 真实模型评测入口

- **`make live-eval`**：运行 `runtime/src/evaluation/cli.ts`，数据集默认 `runtime/src/evaluation/datasets/live_chat.jsonl`，结果写入 `<dataRoot>/evals/latest.json`（`--output` 可指定）。未配置模型时失败退出，绝不静默跳过；模型供应商明确报额度耗尽时停止后续请求并在产物记 `complete: false` 与停止原因。该路径会产生真实模型费用。
- **`make agent-eval`（`npm --prefix eval run eval`）**：独立 promptfoo 评测系统（`eval/` 包）——先 `tsx src/generate-tests.ts` 从题库生成测试，再 `promptfoo eval -c promptfooconfig.yaml --repeat 10 --no-cache` 跑 gold 集并按成功率/幻觉率等口径出报告（见 `eval/README.md` 与 `eval/promptfooconfig.yaml`）。
  - 当前题库 `eval/datasets/seed.yaml` 的部分 `gold.trace`（给 LLM judge 看的“正确链路参考”，非硬断言）仍保留历史运行中的 `lookup_issue`/`get_knowledge_entry` 等旧工具轨迹——知识检索已下线，正式重跑对比前建议刷新这些参考链路，避免 judge 拿旧链路当参照。
- **eval-lab（Web 题库与线上 run）**：挂载于 `/api/eval-lab`（或带 appPrefix），题库 CRUD、run 管理、日志 fixture 捕获/回放（建题时捕获源会话日志观测，评测时用 mock log-mcp 精确回放，避免线上日志过保留期后题目腐化）。线上部署、`EVAL_SERVICE_TOKEN` 与 preflight 见 [`eval-online-deployment.md`](eval-online-deployment.md)。
  - **批量日志 fixture 留存（2026-12-28 起）**：`seed.yaml` 共 11 题，当前已留存 **8 题 fixture（194 条 `fidelity=full` 观测、0 截断）**到 `eval/datasets/fixtures/`，全部通过 `npm --prefix eval run audit-log-fixtures` 本地回放审计（0 miss、0 mismatch）。其中 7 题由多会话并集留存（每题合并最多 8 个同学员/同问题会话的日志观测、优先保留非空全量条目，提高评测时模型换查询词的命中率）。剩余 3 题（`case-20261209-1d7220e7f7`、`case-20261209-955e7b996a`、`case-20261209-2956fcb6fe`）本机 DB 无源会话 trace，需在生产数据根上补抓（见 [`eval-online-deployment.md`](eval-online-deployment.md) §5.6）。复跑批量留存：`npm --prefix eval run retain-log-fixtures`（默认不覆盖已有 fixture、不访问线上日志，只从本地 trace/offload 提取并在内存回放自检后写盘；加 `-- --overwrite` 才重写）。
  - preflight 默认检查 `仓库镜像目录`、`log-mcp`、`judge 端点（qwen4-max）` 三项；`EVAL_PRODUCTION_PREFLIGHT=1` 追加 `生产能力：镜像内容`、`生产能力：jadx 反编译` 两项（共 5 项），缺项显式报「生产能力缺项」。**不再检查知识库目录或知识 MCP**（已删除）。

## 3. 本地模块/Ontology 实验基准（外部实验目录）

- 本仓库 `experiments/agent_e2e/` 下的实验报告记录了多轮真实模型 A/B 结果（这些目录与原始 JSON 留在实验工作区，不进运行时包）。引用任何分数时必须注明：臂配置（如 `sourceScopeRouting` 开关、模型版本、是否含 fixture 日志/协查）、任务数、每题重复次数与报告文件路径。
- 对 Ontology 模块题，常见客观指标口径：
  - `terminal == 'completed'` 且未降级（`verdict` 非空，硬规则校验通过）；
  - 路由命中：`tool_usage` 的 `source_route_scope_kind == 'module'` 且模块 ID 符合预期；
  - 防暗桩与格式契约：`precheck_steps == 0`、正文无 `diagnosis-meta` 泄漏、用户消息未被拼接 `evidenceNote`（`user_message_exact`）；
  - 事实覆盖：用源码预先核实的真实类名/接口/路由作为 `keywordsAny` 关键词组（每组命中任一关键词即算覆盖），统计关键词组覆盖率与全部覆盖运行比例；
  - 成本：输入/输出 token、工具调用步数与耗时（均值与中位数，不只报均值）。

## 4. 案例归档与复核（知识库删除后保留的闭环）

### 4.1 自动归档

每轮诊断终态（`completed` 或失败终态）由 `run-round.ts` `recordTerminalCase` 调 `archiveDiagnosisCase` 归档到 `caseArchiveDir`（默认 `<dataRoot>/knowledge-cases/`，沿用历史目录名；`HARMONY_AGENT_KNOWLEDGE_CASES_DIR` 环境变量可覆盖）。归档内容包含原问、终态 `message`、`evidence_state`（仅本问关联观测）、`review: null` 以及初始 **`knowledge_entry: null`** 字段，文件名 `<conversationId>-<messageId>.json`，幂等不覆盖（`wx` 独占创建，权限 `0600`）。内网明文策略下归档不修改正文内容。原 `knowledge-queries.jsonl`（`diagnosis_outcome`）遥测已随知识库删除。

### 4.2 人工复核与 `knowledge_entry` 统计字段

命令行入口 `npm --prefix runtime run cases -- <command>`（源码 `runtime/src/evaluation/cases-cli.ts`）：

```bash
cases list [--directory DIR]                                   # 输出 [{id, outcome, knowledge_entry}]
cases quality [--directory DIR]                                # 复核质量统计（reviewQuality）
cases capture --conversation ID --message ID                   # 从 LibSQL 会话手动归档指定消息
cases review CASE --outcome confirmed|rejected|uncertain   --root-cause TEXT --reviewer NAME   [--evidence-id ID ...] [--diagnosis correct|incorrect|unrated]
cases link CASE --name ID                                      # 在已确认案例上写 knowledge_entry 标签
```

字段语义（Stage 2 已用测试锁定）：

- **`cases review`**：确认根因（`confirmed`）必须关联至少一条本案例实际观测的源码或日志 `evidence_id`；`outcome` 与根因/证据一致地重复提交相同 review 时，已有 `knowledge_entry` 与 `linked_at` **保留**；一旦根因变化或改为非 `confirmed`（`rejected`/`uncertain`），自动清空 `knowledge_entry = null` 并删除 `linked_at`。
- **`cases link`**：要求案例 `review.outcome === 'confirmed'` 且 `--name` 符合 kebab-case（`^[a-z0-9][a-z0-9-]*$`）。它**只写入案例 JSON 自身的 `knowledge_entry` 和 `linked_at`**：不再查询本地 `knowledge/` 目录是否存在该条目，也不再生成 `reviewed-links/` 索引文件（该目录与 `updateCaseReference` 已删除）。因此后续可用于任意自定义统计标签。
- **不会回流模型上下文**：`knowledge_entry` 只是案例文件上的统计字段，不会被注入模型提示词，也没有知识检索工具消费它。
- HTTP 案例复核接口 `GET/PUT /conversations/:id/messages/:messageId/case-review`（`runtime/src/http/case-review.ts`）只操作 `review` 字段，不修改 `knowledge_entry`（除 `reviewCase` 在根因变化/非确认时的清空规则外）。
