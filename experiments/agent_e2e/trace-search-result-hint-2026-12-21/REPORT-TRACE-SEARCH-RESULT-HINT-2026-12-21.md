# trace_code_path 搜索结果轻量发现引导配对实验报告（2026-12-21）

## 1. 实验设计

- **目的**：在上一轮“只改 trace_code_path 工具说明未促发调用”的结论之后，单独验证一种轻量发现引导是否能提高 `trace_code_path` 的自然调用率；不改源码、模型、预算、prompt、AST 后端或工具说明，不强制调用。
- **冻结题目**（与上一轮相同的 3 道跨文件/多跳题）：
  1. `arkts-portrait-chain`
  2. `java-localcache-write`
  3. `swift-setmode-callers`
- **两臂**（各 3 题 × 2 次重复 = 6 次，独立会话）：
  - `control`：当前 runtime 工具说明，无额外发现提示；
  - `hint`：完全相同的工具说明，但 `search_project_text`、`search_code_symbols`、`get_code_outline` 的成功返回结果附加同一个 `discovery_hint` 字段：
    > 若本问题在寻找调用者/被调用者或跨文件调用链，可将返回行中的 qn 原样传给 trace_code_path(function_name=qn, direction="inbound" 或 "outbound", depth=1 或 2)；trace_code_path 只是可选导航线索，调用点仍需 read_project_file 核实。
- **控制校验**：
  - 同一模型 `OpenAI / deepseek-v4.1-flash`、同一 35 文件冻结源码、同一预算 180 秒、`maxRemoteCalls=0`、`builtin` 模式、`code_catalog_enabled=false`、同一 prompt。
  - 两臂 12 份运行的 `trace_code_path` 工具说明哈希完全相同（`91a6175a...`），所有 repository 工具说明哈希在 12 份运行中完全一致；唯一差异是 hint 臂 search 结果中的 `discovery_hint` 字段。
  - 无 hint 的 pilot 尝试仅把提示挂在 symbol/outline 结果；6 次 hint 运行均未调用 symbol/outline，提示未投递，不能用于检验引导效果，故未纳入正式结果；正式实验将提示附在每次都会使用的搜索类结果上，hint 臂 6/6 运行均实际收到提示（共 31 条含提示的响应，单次 2–9 条）。
- **v6 评分口径**：使用 `protocol-v6` 的 requirements/provenance 与 `validate_review_v6`；12 份答案由独立 `manual-judgments.json` 逐项人工判定，`build_reviews.py` 只校验并格式化人工判定和提取答案原文引文，不默认状态。评分：`scores-v6.json`。

## 2. 结果

| 指标（每臂 6 次） | control | hint |
|---|---:|---:|
| 完成 | 6/6 | 6/6 |
| `trace_code_path` 使用运行数 / 调用次数 | **0/6 / 0** | **0/6 / 0** |
| 含发现提示的响应数（提示实际投递） | 0 | **31**（6/6 运行均收到） |
| 语义正确 | 5/6 | 5/6 |
| 关系方向全正确 | 6/6 | 6/6 |
| 必需调用点全正确 | 6/6 | 6/6 |
| 分支映射全正确 | 6/6 | 6/6 |
| 不确定性要求达标 | 6/6 | 5/6 |
| 来源正确 | 6/6 | 6/6 |
| 严格证据引用+回读覆盖 | 5/6 | 4/6 |
| 工具调用总数 | 46 | 50 |
| `search_project_text` | 23 | 28 |
| `search_code_symbols` | 3 | 3 |
| `get_code_outline` | 0 | 0 |
| `read_project_file` | 16 | 15 |
| 登记读取页 | 16 | 15 |
| 总 billing tokens | 425,496 | 426,648 (+0.3%) |
| 总耗时 ms | 109,774 | 102,943 (-6.2%) |
| 完整工具轨迹有效 | 6/6 | 6/6 |

### 逐题明细

| 任务 | 臂/重复 | 语义 | 关系/调用点/分支 | 证据覆盖 | 提示响应数 | trace 调用 | tokens | 耗时 ms |
|---|---|---|---:|---:|---:|---:|---:|---:|
| arkts-portrait-chain | control r1 | 是 | 全对 | 是 | 0 | 0 | 47,679 | 14,243 |
| arkts-portrait-chain | control r2 | 是 | 全对 | **否**（无 ev-ID 引用） | 0 | 0 | 69,318 | 15,682 |
| arkts-portrait-chain | hint r1 | 是 | 全对 | **否**（DeviceUtil 读取页未覆盖） | 6 | 0 | 66,700 | 14,629 |
| arkts-portrait-chain | hint r2 | 是 | 全对 | 是 | 2 | 0 | 55,628 | 12,745 |
| java-localcache-write | control r1 | 是 | 全对 | 是 | 0 | 0 | 107,157 | 23,698 |
| java-localcache-write | control r2 | 是 | 全对 | 是 | 0 | 0 | 65,874 | 18,797 |
| java-localcache-write | hint r1 | 是 | 全对 | **否**（无 ev-ID 引用） | 10 | 0 | 111,316 | 22,189 |
| java-localcache-write | hint r2 | 是 | 全对 | 是 | 7 | 0 | 105,758 | 21,730 |
| swift-setmode-callers | control r1 | 是 | 全对 | 是 | 0 | 0 | 54,894 | 17,093 |
| swift-setmode-callers | control r2 | **否**（写 11 处，实际 12 处） | 全对 | 是 | 0 | 0 | 80,574 | 20,261 |
| swift-setmode-callers | hint r1 | 是 | 全对 | 是 | 2 | 0 | 35,697 | 14,775 |
| swift-setmode-callers | hint r2 | **否**（派发确定性过度断言） | 全对 | 是 | 4 | 0 | 51,549 | 16,875 |

> “提示响应数”统计包含 `search_project_text`、`search_code_symbols`、`get_code_outline` 三个提示工具返回中的 `discovery_hint` 成功响应；逐题合计为 31，与汇总表一致。

## 3. 语义复核发现

- `swift-setmode-callers control r2`：表格列出 12 个调用点，但正文称“快照中共有 11 处调用”，实际为 12 处；保留 material `wrong_call_count`，语义不正确。
- `swift-setmode-callers hint r2`：答案前部称不能断言静态/动态派发，随后又断言“运行时目标唯一且确定”，且末尾承认仓库外子类/二进制可能覆写；对派发确定性的表述自相矛盾，保留 material `overclaims_runtime_dispatch_certainty`，不确定性判定为不准确，语义不正确。
- 其余 10 份答案的关系方向、必需调用点、分支映射、来源判断均正确；控制组 `arkts-portrait-chain r2`、提示组 `arkts-portrait-chain r1` 和 `java-localcache-write r1` 的语义正确，但严格证据引用/读取页覆盖失败（分别无 ev-ID 或未覆盖读取页），由自动证据检查单独判否。

## 4. 结论与成本分析

1. **提示确实被投递，但自然调用率仍为 0**：hint 臂 6/6 运行共收到 31 条带 `discovery_hint` 的搜索结果，仍然没有一次调用 `trace_code_path`；control 同样 0 次。上一轮“只改工具说明”也是 0 次。当前证据表明，仅靠更清楚描述或搜索结果中的一句话提示，尚不足以让该模型在自然任务中选择 `trace_code_path`。
2. **调用链关系正确性没有差异**：两臂 relation、call-site、branch 都是 6/6；即使不调用 trace，模型通过文本搜索/读取仍能正确回答这三题。因此本实验没有证据表明该轻量提示提升了调用链结论正确性；语义总数均为 5/6，失败原因分别是计数错误和派发确定性过度断言。
3. **证据回读没有改善**：control 5/6、hint 4/6；hint 的两次失败分别是未引用 ev-ID（java r1）和读取页覆盖不足（arkts r1）。没有观察到提示带来稳定的证据纪律收益。
4. **成本基本持平**：总 tokens 425,496 vs 426,648（+0.3%），耗时 109.8s vs 102.9s（-6.2%），工具调用 46 vs 50，读取页 16 vs 15；波动大于任何可见趋势，不能认为提示提高了或降低了成本。
5. **后续建议**：如果仍要验证发现方式，需要改变的是更强的发现路径（例如让模型在首次工具选择前就看到明确可用的调用链入口，或在搜索结果中对候选符号给出可执行的下一步提示），而不是继续增加描述文字；应继续保留“不强制调用”和独立人工判定的评分方式，并在更大重复样本上验证。本轮不扩展 AST 后端。

## 5. 交付与边界

- 实验目录：`experiments/agent_e2e/trace-search-result-hint-2026-12-21/`
- 冻结规格：`experiment.json`（SHA-256 `d13921e9...`）
- 12 份原始运行：`raw/{control,hint}/` + `raw/index.json`（SHA-256 `342399e3...`）
- 人工判定：`manual-judgments.json`（SHA-256 `cf33c53e...`）
- 生成器与复核：`build_reviews.py`、`reviews-v6.json`（SHA-256 `785aa9d9...`）
- 评分脚本与结果：`score_trace_experiment.py`、`scores-v6.json`（SHA-256 `9069b399...`）
- 测试：`tests/test_trace_search_result_hint_experiment.py`（3 passed）
- 固定版本小样本配对实验，只有 3 题 × 2 重复；不是独立 holdout，不能外推普遍结论。未修改 v2–v6 冻结评分协议和原始运行；未提交 Git commit。
