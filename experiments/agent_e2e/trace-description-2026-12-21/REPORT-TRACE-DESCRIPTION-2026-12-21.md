# trace_code_path 工具说明配对实验报告（2026-12-21）

## 1. 实验设计

- **目标**：验证当前 `trace_code_path` 工具说明与一版更清楚的调用链工具说明，是否影响模型在调用链题上的自然选择、调用链证据与成本；不扩展 AST 后端、不强制调用、不修改 prompt。
- **冻结题目**（来自现有 10 题，3 道需要跨文件或多跳分析）：
  1. `arkts-portrait-chain`（跨文件两跳）
  2. `java-localcache-write`（跨文件调用链）
  3. `swift-setmode-callers`（跨文件调用者枚举）
- **两臂**：
  - `baseline`：当前 runtime 自带的 `trace_code_path` 工具说明（原始 runtime 未修改）；
  - `clear`：只替换 `trace_code_path` 的工具说明为更清晰版本（说明明确的入站/出站/depth 用法、`search_code_symbols` 不返回调用点、导航结果需回读验证、空/受限结果回退文本检索）。
- **控制变量**：同一模型 `OpenAI / deepseek-v4.1-flash`，同一冻结源码（35 文件校验），同一 `builtin` 代码导航模式，`code_catalog_enabled=false`，同一 prompt、同一预算（180 秒，`maxRemoteCalls=0`），相同能力会话与真实 `DiagnosisAgent.stream` 路径。每题每臂独立会话运行 2 次，共 12 次。
- **验证变量隔离**：对 12 份原始运行中的 repository 工具说明哈希逐一比较：只有 `trace_code_path` 的描述哈希在 `baseline`（`91a6175a...`）与 `clear`（`3d493790...`）之间不同，其他 7 个 repository 工具说明完全一致。
- **完整轨迹**：每份 raw JSON 保存完整 `tool_traces`（request/response、call_id、状态、完整结果），以及 `steps`、`events`、`evidence_state`。
- **v6 评分口径**：使用 `protocol-v6` 的 requirements/provenance 与 `validate_review_v6`，对 12 份答案逐份生成结构化复核（真实引文 + 逐文件来源 claim），自动校验严格证据引用与来源绑定。复核记录：`reviews-v6.json`；评分：`scores-v6.json`。

## 2. 结果汇总

| 指标（6 次运行/臂） | baseline | clear |
|---|---:|---:|
| 完成 | 6/6 | 6/6 |
| `trace_code_path` 使用的运行数 | **0/6** | **0/6** |
| `trace_code_path` 调用次数 | **0** | **0** |
| 语义正确 | 5/6 | 6/6 |
| 关系全正确 | 6/6 | 6/6 |
| 必需调用点全正确 | 6/6 | 6/6 |
| 分支映射全正确 | 6/6 | 6/6 |
| 不确定性要求达标 | 6/6 | 6/6 |
| 来源正确 | 6/6 | 6/6 |
| 严格证据引用+回读覆盖 | 4/6 | 6/6 |
| 工具调用总数 | 54 | 61 |
| `search_code_symbols` | 4 | 6 |
| `get_code_outline` | 1 | 0 |
| `search_project_text` | 27 | 17 |
| `read_project_file` | 18 | 30 |
| 登记读取页 | 18 | 19 |
| 总 billing tokens | 482,248 | 600,483 (+24.5%) |
| 总耗时 ms | 108,220 | 125,632 (+16.1%) |
| 完整轨迹有效 | 6/6 | 6/6 |

### 逐题明细

| 任务 | 臂/重复 | 语义 | 关系/调用点/分支 | 证据覆盖 | trace 调用 | tokens | 耗时 ms |
|---|---|---|---:|---:|---:|---:|---:|
| arkts-portrait-chain | baseline r1 | 是 | 全对 | 是 | 0 | 54,701 | 14,578 |
| arkts-portrait-chain | baseline r2 | 是 | 全对 | 是 | 0 | 39,687 | 11,463 |
| arkts-portrait-chain | clear r1 | 是 | 全对 | 是 | 0 | 60,651 | 15,134 |
| arkts-portrait-chain | clear r2 | 是 | 全对 | 是 | 0 | 53,523 | 14,184 |
| java-localcache-write | baseline r1 | 是 | 全对 | **否** | 0 | 131,060 | 24,756 |
| java-localcache-write | baseline r2 | 是 | 全对 | 是 | 0 | 72,196 | 17,099 |
| java-localcache-write | clear r1 | 是 | 全对 | 是 | 0 | 130,123 | 24,947 |
| java-localcache-write | clear r2 | 是 | 全对 | 是 | 0 | 94,502 | 18,012 |
| swift-setmode-callers | baseline r1 | 是 | 全对 | **否** | 0 | 50,289 | 17,552 |
| swift-setmode-callers | baseline r2 | **否** | 全对 | 是 | 0 | 134,315 | 22,772 |
| swift-setmode-callers | clear r1 | 是 | 全对 | 是 | 0 | 50,201 | 19,056 |
| swift-setmode-callers | clear r2 | 是 | 全对 | 是 | 0 | 211,483 | 34,299 |

## 3. 结论与分析

1. **仅改工具说明没有诱发自然调用**：两臂 12 次会话中 `trace_code_path` 均为 0 次调用。模型持续使用 `search_code_symbols`/`get_code_outline`/`search_project_text` 加 `read_project_file` 完成任务；即使 clear 说明明确指出“`search_code_symbols` 只返回定义、调用者问题用 `trace_code_path`”，也没有自然选择该工具。问题不在已知返回质量，而在模型对当前工具集合的选择倾向/发现路径。
2. **调用链正确性本身没有因说明改变而提升**：两臂所有 6 次运行的 relation、必需 call-site、branch 判定均正确；说明只改变了叙述细节，未改变调用链结论。两臂语义差异仅来自 `swift-setmode-callers baseline r2` 的总结计数错误（写成 13 处，实际 12 处，已在复核中保留为 material issue）；clear 臂两组 Swift 答案未犯该错，但样本量只有 2 次，不能归因为说明带来的稳定改善。
3. **证据回读**：baseline 4/6、clear 6/6。两处 baseline 失败（`java-localcache-write r1`、`swift-setmode-callers r1`）均是回答了源码事实、也实际调用了读取工具，但最终回答没有引用任何 ev-ID，因此严格“引用读取页覆盖”判否；clear 两处对应答案有完整读取页引用。规模小且与答案风格波动混合，不能单独证明由说明导致。
4. **成本没有收益，且 clear 更高**：clear 总 tokens 高 24.5%，总耗时高 16.1%；其中 `swift-setmode-callers clear r2` 读取 16 页、单题 211,483 tokens，是主要波动来源；`arkts-portrait-chain` 和 `java-localcache-write` clear 也分别高约 21% 与 10.5%。在没有 trace 调用、调用链关系正确性相同的前提下，当前 clear 版本不显示成本合理性优势。
5. **后续建议**：本轮已排除“只要换一版更清楚的 trace_code_path 描述，模型就会自然使用”的假设。若继续做可用性实验，应单独验证发现方式（例如在不强制的前提下，让 `search_code_symbols` 的结果/提示在调用者问题上引导模型用 qn 调 `trace_code_path`，或评估系统提示中的最小线索），并扩大重复次数；仍不应扩展 AST 后端，也不应直接把“每题必须调用 trace”升级为要求。

## 4. 验收边界与交付

- 固定版本小样本配对实验；只有 3 题 × 2 次重复，不是独立 holdout，不能据此宣称普遍提升或普遍成本收益。
- 未修改 v2–v6 交付文件或评分口径；只新增本实验目录并保留当前 v6 基线。
- 交付：
  - `experiments/agent_e2e/trace-description-2026-12-21/experiment.json`
  - `experiments/agent_e2e/trace-description-2026-12-21/run_trace_description_experiment.ts`
  - `experiments/agent_e2e/trace-description-2026-12-21/raw/{baseline,clear}/`
  - `experiments/agent_e2e/trace-description-2026-12-21/reviews-v6.json`
  - `experiments/agent_e2e/trace-description-2026-12-21/scores-v6.json`
  - `experiments/agent_e2e/trace-description-2026-12-21/build_reviews.py`
  - `experiments/agent_e2e/trace-description-2026-12-21/score_trace_description_experiment.py`
  - `experiments/agent_e2e/trace-description-2026-12-21/tests/test_trace_description_experiment.py`（2 passed）
- 实验交付目录校验：`scores-v6.json` 与原始 12 次运行独立复算一致；12 份 raw 均含有效完整工具轨迹，两个 arm 仅 `trace_code_path` 工具说明哈希不同。
