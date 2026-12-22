# Agent 端到端评分与语义复核协议 v2（2026-12-18）

本协议绑定原冻结题库 `tasks.json` 的 SHA-256：
`593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`。

## 1. 修复目标

- **多仓库来源**：`source-provenance.json` 明确每个冻结文件属于哪个仓库、commit、角色和挂载路径。Objective-C 组主仓为 shell（`mount_path=""`），`XesAppConfigKitCode` 为 component（`mount_path="components/XesAppConfigKitCode"`）。证据只有同时满足工作区路径、仓库 ID、commit、仓库相对路径和交付行范围才算有效。
- **完整工具轨迹**：运行器记录 `tool_traces`，包含每次工具调用的 `request`（完整参数）和 `response`（完整原始结果或错误、状态、耗时），以 `call_id` 配对；界面用 `steps` 500 字摘要仍保留，但不作为复查原文。
- **语义复核与关键词分离**：`keyword_screen` 只输出关键词命中情况，绝不计入正确率或调用边结论。语义结论只来自逐份、绑定答案哈希的结构化人工复核 `agent_e2e_semantic_review_v2`。
- **可复现性保护**：运行器记录 runner、协议、评分器和相关运行时实现指纹；运行前后核对 35 个冻结文件及五组 manifest；输出目录已有文件时拒绝覆盖；两组关闭生产代码目录索引；评分器校验模型、预算、上下文配置和工具面。

## 2. 结构化语义复核格式

复核文件顶层：
```json
{
  "schema_version": 2,
  "protocol_id": "agent-e2e-semantic-review-v2",
  "dataset_sha256": "<tasks.json sha>",
  "requirements_sha256": "<requirements.json sha>",
  "reviews": []
}
```
每条 `review` 必须包含：
- `task_id`、`group`、`language`、`answer_sha256`（对运行文本 UTF-8 的 SHA-256）；
- `relations`：逐项覆盖 `requirements.json.relations`，状态取自
  `correct | missing | not_mentioned | wrong | wrong_direction | unsupported`，并附答案原文 `quote`；
- `call_sites`：逐项覆盖 `requirements.json.call_sites`，同样状态+引用；
- `branches`：逐项覆盖 `requirements.json.branches`，状态取自
  `correct | missing | not_mentioned | wrong | wrong_branch | unsupported`；
- `uncertainty`：`{required, present, accurate, quote, comment}`；
- `source_provenance`：`{correct, expected_repositories, observed_repositories, observed_commits, comment}`；
- `issues`：`[{severity: none|minor|material, code, description}]`；
- `semantic_summary` 与 `declared_answer_correct`。

自动计算 `semantic_answer_correct` 当且仅当所有必需 relation、call_site、branch 状态均为 `correct`，不确定性要求满足（若 `uncertainty_required=true`，则 `present=true` 且 `accurate=true`），且无 `material` 级问题。`declared_answer_correct` 与计算结果矛盾时评分直接拒绝该复核文件。

## 3. 评分输出分层

- 完成率：`terminal=completed` 与预算退出数。
- 语义正确率：结构化复核计算值。
- 调用关系：relations 的缺失/错误方向/无依据边；call_sites 的漏项/错项。
- 来源正确性：人工复核 `source_provenance.correct` 与自动引文来源校验同时通过才为 true。
- 引用读取覆盖：参考答案每个证据行必须被最终回答实际引用的 `read_project_file` 页覆盖，且来源 context 正确。
- 成本：工具调用次数/导航调用/读取页/Token/耗时；关键词筛查命中只作对照展示。
