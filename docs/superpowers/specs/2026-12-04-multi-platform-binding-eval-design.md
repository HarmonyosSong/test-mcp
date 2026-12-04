# 多端绑定校验 + gold.trace 设计

> 2026-12-04 用户拍板（「先把前两个定型 加上」）：方案即本文，直接 TDD 实施，不走完整 plan 流程（改动为两包字段级新增，边界清晰）。

## 背景与动机

用户高频提问「对比三端/iOS鸿蒙安卓」类问题，被测 agent 常见失败：**只绑两端**、**误报「没找到快照/没找到组件」**（人工让它再试一次就好）——一次通过率正是评测要量的。另：人工已确认的正确排查链路（trace）应可传给 judge 作参考，不必只靠 root_cause/key_facts。

## 功能 1：多端绑定校验

**事实基础**（2026-12-04 调查钉死）：

- 三端对比走 `prepare_source` 的 platform 参数：首端 bindExplicitSlot（`status:'bound'`），其余端走对照槽 `bindCompareSlot`（`status:'bound_compare'`）；失败返回 `unresolved`/`unavailable`（工具不抛错，ToolEvent.status 仍是 completed，**绑定成败只能看 result_summary 的 status 字段**）。
- 会话终态只保留主绑定 + 最后一个对照端——终态判不了「三端都绑过」；但终稿消息 `steps[]` 持久化每次 `prepare_source` 调用的 `arguments_summary`（含 platform）与 `result_summary`（status 是返回对象首字段，500 字符截断不影响）。
- 文本解析路径的主绑定（args 无 platform）以会话终态 `platform` + `workspace_path` 非空兜底计入。

**数据集**（runtime/src/eval-lab/dataset.ts，schema 单一事实源）：

```yaml
expected_scope:
  platforms: [harmony, android, ios]   # 新增可选，enum 词表，min(2)；与单端 platform 各自独立校验
```

**harness**：新增 `boundPlatformsOf(conversation)`——扫终稿 steps 中 `prepare_source` 事件，regex 取 args 的 platform 与 result 的 status（`bound`/`bound_compare` 记成功，同一端多次调用有一次成功即算）；并入主绑定兜底；结果进 `metadata.bound_platforms`。

**rules**：`platforms` 非空时校验成功绑定集合覆盖；缺端 → `scope_mismatch=true` + failure `多端绑定缺失：…缺=ios`（绑定问题归范围桶，与诊断错分开统计——沿用 scope_mismatch 既有语义）。

## 功能 2：gold.trace 正确链路参考

**数据集**：`gold.trace: string[]`（可选，≤200 条，每条一步描述）。写回字段序：verdict → root_cause → key_facts → trace。

**judge**：gold.trace 存在时 prompt 加「正确链路参考（人工确认）」段 + 口径第 5 条：参考链路供比对关键环节（如源码核对），非唯一正确路径；关键环节缺失且结论受其影响时从严。

**eval-lab「存为 gold」**：

- runtime：report.ts 新增 `extractAttempts(reportJson)` → 每遍 `{case_id, success, verdict, judge_status, steps, elapsed_ms}`；GET /runs/:id 响应加 `attempts`。
- web：run 结果每题可展开每遍明细（步骤序列），每遍一个「存为 gold.trace」按钮 → 该遍成功步骤的工具序列写为该题 gold.trace（PUT 复用现有 CRUD；题目所属文件经 GET /datasets 扫描定位）。题目编辑表单加 trace 文本域（按行拆分，同 key_facts）。

## 不做（本期）

- 「绑了且真读过该端源码」的严口径（read_project_file target=compare 命中校验）——v1 绑定校验 + judge key_facts 兜底，不够再加。
- gold.trace 与 verdict/证据的交叉一致性自动校验（judge 提示词里让人工复核即可）。

## 测试锚点

- schema：platforms 词表/min(2)/trace 上限；CRUD 写回字段保留（runtime eval-lab-datasets）。
- harness：boundPlatformsOf——bound/bound_compare/unresolved 归类、同端先败后成、无 platform 参数走主绑定兜底。
- rules：缺端/齐端/单端题不受影响。
- judge：buildJudgePrompt 有/无 trace 两种快照。
- report：extractAttempts 从报告行提取步骤序列。
- web：caseFormToEvalCase 的 trace 行拆分。
