# Kotlin r2 文本检索与内置索引配对评测

## 基准与口径

- 标注 SHA-256：`d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`
- 问题 SHA-256：`d771f2b550249c2b4581cdf8c4330bdf5c7b254a83d2ff3e419204537b4b4394`
- 固定 commit：`f604488268683e40fbed8d25c697969d6f8af3a2`；范围仅为 15 个 Kotlin 文件。
- 项目源码调用边召回率分母为 4；21 条外部声明未核实项单独统计，不计误报。
- 不计算整体精确率，不将本样本结果外推为全仓召回率或线上诊断质量。
- Token 使用固定 `o200k_base` 计算规范化工具请求与响应，不是模型计费 Token。

- 单题单方法预算：16 次工具调用、12 页读取、30000 Token、60 秒。
- 原始运行完成：`True`；源码未变：`True`。

## 汇总

| 方法 | 声明命中 | 项目源码边召回 | 外部未解析 / 未返回 / 有候选 | 读取页成功 | 候选位置覆盖 | 工具调用 | 读取页 | 请求 Token | 响应 Token | 总 Token | 逐题耗时和 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 文本检索 | 6/6 | 4/4 (100.00%) | 16 / 5 / 0 | 9/9 (100.00%) | 30/30 (100.00%) | 35 | 9 | 1179 | 10295 | 11474 | 161.570 |
| 内置 AST / 调用索引 | 5/6 | 1/4 (25.00%) | 0 / 21 / 0 | 7/7 (100.00%) | 8/8 (100.00%) | 24 | 7 | 1177 | 8961 | 10138 | 184.960 |

## 四条已确认项目源码调用边

| call_id | 文本检索 | 内置索引 |
| --- | --- | --- |
| `kotlin-utils-004-call-001` | hit | not_returned |
| `kotlin-utils-005-call-001` | hit | not_returned |
| `kotlin-utils-005-call-002` | hit | not_returned |
| `kotlin-utils-006-call-002` | hit | hit |

## 逐题结果与成本

| 目标 | 方法 | 声明命中 | 正例命中 | 外部状态 | 未解析候选 | 读取页成功 | 候选位置覆盖 | 工具调用 | 读取页 | 总 Token | 耗时 (ms) | 停止原因 |
| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `kotlin-utils-001` | 文本检索 | True | 0/0 | unresolved_candidate=1 | 1 | 1/1 | 2/2 (100.00%) | 3 | 1 | 747 | 13.861 | completed |
| `kotlin-utils-001` | 内置 AST / 调用索引 | True | 0/0 | not_returned=1 | 0 | 1/1 | 1/1 (100.00%) | 4 | 1 | 1723 | 58.823 | completed |
| `kotlin-utils-002` | 文本检索 | True | 0/0 | unresolved_candidate=1 | 1 | 1/1 | 2/2 (100.00%) | 3 | 1 | 672 | 11.766 | completed |
| `kotlin-utils-002` | 内置 AST / 调用索引 | True | 0/0 | not_returned=1 | 0 | 1/1 | 1/1 (100.00%) | 4 | 1 | 1652 | 22.959 | completed |
| `kotlin-utils-003` | 文本检索 | True | 0/0 | not_returned=1, unresolved_candidate=4 | 5 | 1/1 | 6/6 (100.00%) | 7 | 1 | 1417 | 33.515 | completed |
| `kotlin-utils-003` | 内置 AST / 调用索引 | True | 0/0 | not_returned=5 | 0 | 1/1 | 1/1 (100.00%) | 4 | 1 | 1544 | 41.542 | completed |
| `kotlin-utils-004` | 文本检索 | True | 1/1 | — | 0 | 2/2 | 3/3 (100.00%) | 4 | 2 | 942 | 13.038 | completed |
| `kotlin-utils-004` | 内置 AST / 调用索引 | True | 0/1 | — | 0 | 1/1 | 1/1 (100.00%) | 4 | 1 | 1920 | 23.827 | completed |
| `kotlin-utils-005` | 文本检索 | True | 2/2 | not_returned=3, unresolved_candidate=4 | 8 | 2/2 | 10/10 (100.00%) | 9 | 2 | 2672 | 42.217 | completed |
| `kotlin-utils-005` | 内置 AST / 调用索引 | False | 0/2 | not_returned=7 | 0 | 1/1 | 1/1 (100.00%) | 3 | 1 | 1057 | 10.046 | target_qn_not_found |
| `kotlin-utils-006` | 文本检索 | True | 1/1 | not_returned=1, unresolved_candidate=6 | 8 | 2/2 | 7/7 (100.00%) | 9 | 2 | 5024 | 47.173 | completed |
| `kotlin-utils-006` | 内置 AST / 调用索引 | True | 1/1 | not_returned=7 | 0 | 2/2 | 3/3 (100.00%) | 5 | 2 | 2242 | 27.763 | completed |

## 失败、截断与待复核项

- **文本检索**：7 个候选不在冻结标注中，保留为待复核，不直接计误报。
- **内置 AST / 调用索引 / `kotlin-utils-005`**：target_qn_not_found — question declaration was not present in outline（get_code_outline）
- **内置 AST / 调用索引**：项目源码正例 `kotlin-utils-004-call-001` 未命中，状态为 `not_returned`；仅记录，不修复。
- **内置 AST / 调用索引**：项目源码正例 `kotlin-utils-005-call-001` 未命中，状态为 `not_returned`；仅记录，不修复。
- **内置 AST / 调用索引**：项目源码正例 `kotlin-utils-005-call-002` 未命中，状态为 `not_returned`；仅记录，不修复。

## 证据边界

本报告只描述上述冻结样本和预算内的导航结果。外部声明未核实项未算误报；未计算整体精确率。所有失败保留在原始 JSON 中，索引实现与评测样本均未修改。
