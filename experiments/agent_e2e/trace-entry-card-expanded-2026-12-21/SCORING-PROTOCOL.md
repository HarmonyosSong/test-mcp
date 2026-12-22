# 评分口径：入口卡片扩展配对实验（2026-12-21）

本文件在运行前冻结，绑定目录 `experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/`。除本实验规格外，评分语义、证据与来源校验继续使用已审核的 `experiments/agent_e2e/protocol-v6`（`requirements.json`、`source-provenance.json`、`score_agent_e2e_v6.py`、`score_agent_e2e_v2.py`）；不修改旧协议或旧实验目录。

## 1. 实验与样本

- 实验 ID：`trace-entry-card-expanded-2026-12-21`
- 设计：固定 3 道已有调用链题（`arkts-portrait-chain`、`java-localcache-write`、`swift-setmode-callers`），`control` 与 `hint` 两臂，每题每臂 10 次独立会话，共 60 次。
- 唯一干预：`hint` 臂在原题面前加入 `trace-entry-card-2026-12-21` 已审核的入口卡片；`control` 使用原题面。两臂模型、冻结源码、预算、工具面、工具说明、代码导航配置一致；不强制调用 `trace_code_path`。
- 运行顺序按 repeat 1–10 交替（奇数 repeat：`control` → `hint`；偶数 repeat：`hint` → `control`），每臂按固定任务顺序运行。
- 样本定位：固定题目的重复实验（fixed-version repeated paired experiment），不是独立留出集，不能外推其他题目、模型或仓库。若成本或运行限制导致无法完成 60 次，先交付已冻结规格与预估，再按同一配对设计缩减重复数并在报告中说明原因与缩减后的样本量。

## 2. 主要指标

按臂汇总，并给出逐题与逐次运行明细：

1. 使用 `trace_code_path` 的运行数（`trace_code_path_runs_using`）/ 运行总数与调用率；
2. `trace_code_path` 请求总次数（`trace_code_path_calls`）与平均每次运行调用次数；
3. 逐次运行调用明细（arm、task、repeat、调用次数、调用参数与返回摘要）。

所有 60 次运行全部纳入统计；失败、证据缺口、语义错误与调用 0 次的运行均保留，不得剔除或替换。

## 3. 次要指标

- 语义正确：`semantic_answer_correct`，要求关系、调用点、分支全部正确、题目要求的不确定性判断正确且无 material issue；由独立人工判定并经 v6 校验。
- 分项：`relations_all_correct`、`call_sites_all_correct`、`branches_all_correct`、`uncertainty_ok`。
- 来源正确：人工来源判定与引用来源 provenance 校验均通过。
- 证据覆盖：`evidence_all_cited_and_read`，仅答案引用的证据 ID 对应 `read_project_file` 实际读取页且覆盖 requirements 行号与来源上下文（仓库 ID、commit、路径）才通过；同时记录 `evidence_missing`。
- 工具调用总数与各工具次数；`read_project_file` 的实际读取页数。
- Token：`input_tokens`、`output_tokens`、`billing_tokens = input_tokens + output_tokens`、`context_tokens`、`context_cache_read_tokens`；不折算金额。
- 耗时：`elapsed_ms` 总计、按题汇总及逐次分布。
- 完整工具轨迹：每次运行 `tool_traces` 请求/响应按 `call_id` 配对并通过 `validate_tool_traces`。
- 配置与源码：两臂除题面入口卡片外的配置、模型、工具说明与指纹一致；冻结源码运行前后校验通过。

## 4. 人工判定与复核规则

- 人工判定来源：`manual-judgments.json`，必须逐项覆盖全部 60 次运行的 `relations`、`call_sites`、`branches`、`uncertainty`、`source_correct`、`issues`、`declared_answer_correct`，并绑定答案文本 SHA-256。
- 状态必须显式来自人工判定；生成器 `build_reviews.py` 不得默认、推断或补齐任何状态；覆盖不完整、字段缺失、答案哈希不匹配必须失败。
- 问题分级：`material` 影响题目核心语义或来源事实，会使 `declared_answer_correct=false`；`minor` 旁述/计数标签错误单独记录但不改变核心语义正确性（仍保留在 `issues` 中）。
- 复核记录：`reviews-v6.json` 绑定 `protocol-v6` 的 dataset/requirements 哈希和每份答案哈希；引文必须是答案原文子串并命中 requirements `quote_terms`；来源主张按 `applies_to_files` 完整登记。
- 评分：`score_trace_experiment.py` 从原始运行、`reviews-v6.json`、`protocol-v6` 重新计算 `scores-v6.json`；评分结果必须可由同一输入确定性复算，并保留全部未通过项。

## 5. 报告与交付

报告需列出：调用运行数、调用次数、语义正确、证据覆盖、工具调用、读取页、Token 与耗时，逐题/逐臂汇总，失败与证据缺口明细，唯一/全部 trace 调用详情，配置与冻结源一致性核对，限制与不可外推边界。交付还包括完整原始轨迹、人工判定、复核记录、评分、测试结果、报告及哈希清单；新建独立目录，不覆盖旧实验、不修改 AST 后端或持久产品代码。
