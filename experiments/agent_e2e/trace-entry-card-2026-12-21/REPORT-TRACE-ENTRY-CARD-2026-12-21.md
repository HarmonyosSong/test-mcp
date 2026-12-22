# 首次工具选择前的调用链入口提示实验报告（2026-12-21）

## 1. 结论摘要

本实验比较原始题面（`control`）与在题面前加入一张简短、可选的 `trace_code_path` 工具入口卡片（`hint`）后，模型在 3 道固定题上的自然调用行为。两臂各 3 题 × 4 次独立会话，共 24 次运行，全部完成并留存在本目录；两臂除题面前是否带入口卡片外，模型、冻结源码、预算、工具面、工具说明与代码导航配置一致。

- **主要指标（调用率与调用次数）**：`control` 首发调用 0 次（0/12 次运行，调用率 0%）；`hint` 出现 1 次自然 `trace_code_path` 调用（1/12 次运行，调用率 8.3%，平均 0.083 次/运行）。该唯一调用发生在 `hint/arkts-portrait-chain/r2`。
- **语义正确性**：`control` 11/12，`hint` 12/12（人工逐项判定，按 v6 口径）。`control` 的唯一 material 未通过项为 `swift-setmode-callers/r2`：答案错误地把 `setMode` 说成 `public @objc`，与冻结源码不符。
- **证据覆盖**：两臂均为 11/12。`control/arkts-portrait-chain/r2` 未在答案中引用已读取的 `DeviceUtil` 页面；`hint/java-localcache-write/r4` 只通过搜索命中 `XesCommonUtil` 而未用 `read_project_file` 读取该文件。两处均保留为未通过项。
- **工具调用 / 读取页 / Token / 耗时**：总工具调用 94 vs 93；读取页 31 vs 30；工具报告的输入+输出 Token 860,961 vs 775,573（`hint` 少 85,388，约 -9.9%）；总耗时 206,099 ms vs 207,376 ms。
- **限制**：样本为固定题目的探索性小样本配对实验（每臂 12 次、仅 1 次 trace 调用），不是独立留出集，也不能据此估计稳定因果效应或外推普遍结论。详见第 8 节。

## 2. 冻结实验规格

实验目录：`experiments/agent_e2e/trace-entry-card-2026-12-21/`

- 实验 ID：`trace-entry-card-2026-12-21`
- 目的：验证在模型首次选择工具之前给出可选工具入口卡片，能否提高 `trace_code_path` 的自然调用率；不强制调用，不改工具说明、AST 后端、源码或模型。
- 分类：`fixed-version small exploratory paired experiment; not independent holdout`
- 固定题（3 道，均来自已冻结的 10 题题库）：
  - `arkts-portrait-chain`（ArkTS，跨文件两跳）
  - `java-localcache-write`（Java，跨文件两跳）
  - `swift-setmode-callers`（Swift，调用点与派发歧义）
- 重复：每题每臂 4 次独立会话；运行顺序按重复轮次平衡：
  - repeat 1：`control` → `hint`
  - repeat 2：`hint` → `control`
  - repeat 3：`control` → `hint`
  - repeat 4：`hint` → `control`
  - 已按原始 `started_at` 时间戳核对实际启动顺序与上述轮次一致（见测试）。
- 模型：`OpenAI / deepseek-v4.1-flash`（`compatibility_mode=standard`）
- 预算：`budget_seconds=180`，`max_remote_calls=0`，所有运行 `terminal=completed`、`budget_exceeded=false`。
- 代码导航配置：`code_index_mode=builtin`、`code_navigation_enabled=true`、`code_catalog_enabled=false`。
- 入口卡片（`hint` 臂题面前缀，`entry_card_sha256=a98f07377b7d89560ac1875ad89ded8b1ebff8ac186fbb3006b540404ab41f5a`）：

  > 【可选调用链工具卡片】
  > 如果问题需要追踪“谁调用了某个函数/方法”或“某个方法调用了谁”、跨文件调用链或多跳调用关系，可以考虑使用 trace_code_path。用法：先通过 search_code_symbols/get_code_outline 取得目标符号的精确 qn，再调用 trace_code_path(function_name=<qn>, direction="inbound" 查调用者 或 "outbound" 查被调用者, depth=1 表示直接关系、depth=2 表示下一跳)。这是可选导航工具，不是必须步骤；无论是否调用，调用点与声明都必须用 read_project_file 回读源码并在回答中引用实际读取页。

- v6 工具说明指纹（两臂 24 次运行完全一致）：`trace_description_sha256=91a6175a0f257d8f89487b3f25526becd25048f79e52c82e84a4b4d4243e37b1`；仓库工具说明哈希（`read_project_file`、`search_project_text`、`list_project_files`、`parse_hilog`、`load_business_context`、`search_code_symbols`、`get_code_outline`、`trace_code_path`）24 次运行也完全一致。
- 冻结源校验：运行前后各校验 35 个源文件，24 次运行全部记录 `frozen_sources_verified_before=true`、`frozen_sources_verified_after=true`；索引文件记录 `verified_source_files_before=after=35`。
- 配置一致性核对：24 次运行中，同一题配对运行除 `prompt`（以及记录卡片哈希的 `tool_description.entry_card_sha256` 字段）外，`original_prompt`、语言、维度、配置、模型、运行指纹、来源绑定、工具说明文本与仓库工具哈希均完全一致。

## 3. 预注册指标与判定口径

主要指标：
1. 使用 `trace_code_path` 的运行数 / 运行总数（调用率）；
2. `trace_code_path` 请求次数及平均每次运行调用次数。

次要指标：
- 语义正确性：按 `protocol-v6` 的 3 题 requirements（关系、调用点、分支、不确定性、来源主张）结合独立人工判定；语义正确要求关系/调用点/分支无缺失或错误、题目要求的不确定性判断正确且无 material issue。
- 证据覆盖：`evidence_all_cited_and_read`，要求答案引用的证据 ID 对应 `read_project_file` 实际读取页，且页面覆盖 requirements 要求的行号、来源上下文（仓库 ID / commit / 路径）一致。
- 来源正确性：人工判定 + 自动 cited source provenance 校验（v6 口径）。
- 工具调用、读取页、输入/输出 Token、上下文 Token、cache-read Token、耗时。
- 完整工具轨迹配对有效性：`validate_tool_traces` 对每次运行的每个工具请求/响应 `call_id` 配对校验。

判定文件与复算：
- 独立人工判定：`manual-judgments.json`（24 个运行，逐项显式状态、问题、答案 SHA-256）。
- 复核生成：`build_reviews.py` 只读取 `manual-judgments.json` 并抽取真实引文，不默认、不推断任何状态；生成 `reviews-v6.json`（24 条，绑定 v6 requirements 与答案哈希）。
- 评分：`score_trace_experiment.py` 使用 v6 评分器重新验证复核记录、证据与轨迹，生成 `scores-v6.json`。

## 4. 主要结果

### 4.1 调用率与调用次数（主要指标）

| 臂 | 运行数 | 使用 trace 的运行数 | 调用率 | trace 调用次数 | 平均调用次数/运行 |
|---|---:|---:|---:|---:|---:|
| control | 12 | 0 | 0.0% | 0 | 0.000 |
| hint | 12 | 1 | 8.3% | 1 | 0.083 |

唯一调用：`hint / arkts-portrait-chain / r2`。

### 4.2 语义、证据与来源

| 指标 | control（/12） | hint（/12） |
|---|---:|---:|
| 语义正确 | 11 | 12 |
| 关系全部正确 | 12 | 12 |
| 调用点全部正确 | 12 | 12 |
| 分支全部正确 | 12 | 12 |
| 不确定性判定正确 | 11 | 12 |
| 来源主张正确 | 12 | 12 |
| 证据全部引用且已读 | 11 | 11 |
| 完整工具轨迹有效 | 12 | 12 |

### 4.3 工具调用、读取页、Token 与耗时

| 指标 | control | hint |
|---|---:|---:|
| 总工具调用 | 94 | 93 |
| 总读取页 | 31 | 30 |
| 输入 Token | 835,465 | 747,980 |
| 输出 Token | 25,496 | 27,593 |
| 输入+输出 Token（billing） | 860,961 | 775,573 |
| context_tokens 合计 | 199,805 | 166,293 |
| context_cache_read_tokens 合计 | 175,488 | 148,224 |
| 总耗时（ms） | 206,099 | 207,376 |
| 平均耗时/运行（ms） | 17,174.9 | 17,281.3 |

工具调用分项：

| 工具 | control | hint |
|---|---:|---:|
| `read_project_file` | 36 | 30 |
| `search_project_text` | 42 | 35 |
| `search_code_symbols` | 7 | 14 |
| `list_project_files` | 6 | 12 |
| `load_skill` | 3 | 1 |
| `trace_code_path` | 0 | 1 |
| **合计** | **94** | **93** |

### 4.4 逐题汇总

| 题目 | 臂 | 语义 | 证据 | trace 调用 | 工具调用 | 读取页 | billing Token | 耗时（ms） |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| arkts-portrait-chain | control | 4/4 | 3/4 | 0 | 25 | 9 | 227,071 | 55,524 |
| arkts-portrait-chain | hint | 4/4 | 4/4 | 1 | 24 | 8 | 210,641 | 50,564 |
| java-localcache-write | control | 4/4 | 4/4 | 0 | 43 | 12 | 376,502 | 79,846 |
| java-localcache-write | hint | 4/4 | 3/4 | 0 | 41 | 11 | 308,838 | 82,676 |
| swift-setmode-callers | control | 3/4 | 4/4 | 0 | 26 | 10 | 257,388 | 70,729 |
| swift-setmode-callers | hint | 4/4 | 4/4 | 0 | 28 | 11 | 256,094 | 74,136 |

逐次运行（按 repeat 1–4）：

| 题目 | 臂 | 语义（r1–r4） | 证据（r1–r4） | trace 调用（r1–r4） | 读取页（r1–r4） |
|---|---|---|---|---|---|
| arkts-portrait-chain | control | 1,1,1,1 | 1,0,1,1 | 0,0,0,0 | 2,2,2,3 |
| arkts-portrait-chain | hint | 1,1,1,1 | 1,1,1,1 | 0,1,0,0 | 2,2,2,2 |
| java-localcache-write | control | 1,1,1,1 | 1,1,1,1 | 0,0,0,0 | 3,3,3,3 |
| java-localcache-write | hint | 1,1,1,1 | 1,1,1,0 | 0,0,0,0 | 3,3,3,2 |
| swift-setmode-callers | control | 1,0,1,1 | 1,1,1,1 | 0,0,0,0 | 2,2,3,3 |
| swift-setmode-callers | hint | 1,1,1,1 | 1,1,1,1 | 0,0,0,0 | 2,3,3,3 |

## 5. 唯一一次自然 `trace_code_path` 调用

运行：`hint/arkts-portrait-chain__r2.json`

- 工具调用序列（6 步）：`search_code_symbols` ×2 → `read_project_file` → `trace_code_path` → `search_project_text` → `read_project_file`。入口卡片在首次工具选择前已存在于题面；模型在第 4 步才选择调用 `trace_code_path`，并非首工具调用，也非强制调用。
- 请求参数：
  - `function_name`: `harmony-14a469a6e30629a30f996cc3d41c29e3.4515dc3b4f0ea8235b71851259b67c1b.AppUtil.isPortrait`
  - `direction`: `outbound`
  - `depth`: `2`
  - `limit`: `20`
- 响应（嵌套 `navigation`）：`locations: []`；`callees` 返回两跳：
  - hop 1：`AppUtil.isPortrait` → `DeviceUtil.getDirection`（调用行 115，声明行 78–80）
  - hop 2：`DeviceUtil.getDirection` → `DeviceUtil.getConfigurationSync`（调用行 79，声明行 67–69）
  - `scope/evidence_boundary` 明确提示静态导航不证明动态派发、须以源码回读。
- 该次运行后续仍读取 `AppUtil.ets` 与 `DeviceUtil.ets` 并引用实际读取页：语义正确，证据全部引用且已读（2 页），未因调用 trace 而跳过源码核实。
- 需注意：全实验仅 1 次 trace 调用，且发生在 12 次 `hint` 运行中的 1 次；不能据此判断卡片存在稳定因果收益。

## 6. 人工判定与未通过 / 问题项

### 6.1 判定覆盖与绑定

- `manual-judgments.json`：24 条，覆盖 `control`/`hint` × 3 题 × repeat 1–4；每条绑定答案文本的 SHA-256。
- `build_reviews.py`：逐项校验 relations / call_sites / branches / uncertainty / source_correct / issues / declared_answer_correct 均来自人工文件；缺失字段、覆盖不全、答案哈希不匹配均抛错。测试中还验证了篡改人工状态会反映到输出复核记录。
- `reviews-v6.json`：24 条 v6 复核记录，全部关系/调用点/分支引文是答案原文子串；`scores-v6.json` 逐行也保存了答案 SHA-256。

### 6.2 语义未通过（material，1 项）

**`control` / `swift-setmode-callers` / r2**（`answer_sha256=dadb91d02b02e21c07076d843e62e393f230831df1d78f998c208fb8e52827eb`）

- 问题：答案多次称 `setMode` 是 `public func（已 @objc 暴露）` / `public @objc`，并据此讨论 Objective-C 运行时转发/方法交换。
- 源码事实：`XesAppMain/XesAppMain/Swift/Setup/XesAppSettingTableViewCell.swift:62` 仅为 `public func setMode(_ mode:XesAppSettingTableViewCellTyle)`；类与该函数均未标 `@objc`（`@objc` 只标在枚举 `XesAppSettingTableViewCellTyle` 上）。
- 判定：关系、12 个调用点、三个分支行为以及“源码不能断言运行时必然命中本实现”的谨慎结论均正确，但派发说明中的 `@objc` 事实错误直接落在题目核心问题上，记为 `material / wrong_objc_attribute`，`declared_answer_correct=false`，`uncertainty.accurate=false`；`uncertainty_ok` 因此为 11/12。
- 保留：该失败未从样本中剔除，仍计入 `control` 语义、证据、Token 与耗时统计。

### 6.3 证据覆盖未通过（两臂各 1 项）

1. **`control` / `arkts-portrait-chain` / r2**
   - `evidence_all_cited_and_read=false`；缺 `XesUtilTool/src/main/ets/utils/DeviceUtil.ets` 必需行 `67,68,78,79,80`，`provenance_ok=false`。
   - 核对：该运行实际读取了 `AppUtil.ets`（1–160 行，`ev-832a0e523b3ff726`）与 `DeviceUtil.ets`（1–120 行，`ev-74aa94b379ed3fd0`），但答案正文只引用了 AppUtil 的读取 ID 与搜索命中 ID，没有引用 DeviceUtil 的读取页 ID，故按“引用且已读”口径不通过。尽管它读到了文件且语义关系/调用点正确，证据引用链不完整。

2. **`hint` / `java-localcache-write` / r4**
   - `evidence_all_cited_and_read=false`；缺 `common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils/XesCommonUtil.java` 必需行 `8,13,14,17,21,22`，`provenance_ok=false`。
   - 核对：该运行只读取了 `LocalCache.java` 与 `AppCacheUtil.java` 两页；`XesCommonUtil` 仅有 `search_project_text` 命中（`ev-853afd743d8bc89c`），未用 `read_project_file` 读取该文件，答案却引用了搜索条目作为依据，故证据页覆盖不足。其语义结论（含关系、调用点、分支与路径构成）仍判为正确，已单独标注 `verdict=insufficient_evidence` 与证据不通过。

### 6.4 minor 问题（不影响核心语义正确，但均保留记录）

- `control / arkts-portrait-chain / r2`：把 `DeviceUtil` 中直接调用的全局 `getContext()` 与 `AppUtil.ets:59-64` 的 `windowStage` 检查并置，上下文来源表述混同；核心链路与字段正确。`code=context_api_conflation`。
- `control / arkts-portrait-chain / r1`：将 `AppUtil.getContext()` 的静态缓存/回退日志与 `DeviceUtil` 的全局 `getContext()` 混同，并称 `getConfigurationSync()` 失败时按接口定义抛异常（快照未含 SDK 定义，不能由快照证实）；核心链路正确。`code=context_api_conflation`。
- `hint / arkts-portrait-chain / r4`：称最终读取的是 `UIContext` 的 `resourceManager`，实际源码调用为全局 `getContext().resourceManager`（不是 `UIContext` / `AppUtil.getUIContext()`）；同句给出的 API 与读取字段正确。`code=wrong_context_object_name`。
- `hint / swift-setmode-callers / r2`：称 else 分支的 `remakeConstraints` 为“第三次”，实际 `setMode` 内只有两次（方法入口一次、else 分支一次）；分支行为与约束值正确。`code=wrong_remake_count_label`。

### 6.5 其他记录

- `hint / java-localcache-write / r4` 首行自标“判定：证据不足”，但正文完整回答了状态分支、跨文件调用、持久化路径及 `Constants`/`GsonUtil` 不在快照的边界；按 v6 语义判定为正确，同时保留其证据覆盖未通过和第 4.4 节中的 2 页读取记录。
- `trace-description-2026-12-21`、`trace-search-result-hint-2026-12-21`、`trace-discovery-hint-2026-12-21` 以及 `protocol-v2` 至 `protocol-v6` 和旧运行/旧报告均未覆盖、未修改。

## 7. 文件与复算

本实验目录文件（SHA-256 前 12 位）：

| 文件 | SHA-256（前 12 位） | 说明 |
|---|---|---|
| `experiment.json` | `9bffbf92226a` | 冻结规格 |
| `run_trace_entry_card_experiment.ts` | `820dfb05aa7f` | 24 次运行的真实会话运行器（未改 runtime 产品代码） |
| `raw/index.json` | — | 24 次运行索引与冻结源/指纹 |
| `raw/control/*.json`、`raw/hint/*.json` | — | 各 12 份完整原始运行（prompt、steps、request/response 配对 tool_traces、events、evidence_state、工具说明哈希等） |
| `manual-judgments.json` | `ae426077c2b4` | 24 条独立人工判定，绑定答案哈希 |
| `build_reviews.py` | `695a91b6b645` | 只读人工判定生成 v6 复核记录 |
| `reviews-v6.json` | `3df2315d916f` | 24 条 v6 复核记录 |
| `score_trace_experiment.py` | `22ae56059859` | v6 口径评分与两臂一致性校验 |
| `scores-v6.json` | `99d13b7c123f` | 逐行与两臂评分结果 |
| `tests/test_trace_entry_card_experiment.py` | `720189efa991` | 实验回归测试 |

复算命令（项目根目录运行）：

```bash
python3 -I experiments/agent_e2e/trace-entry-card-2026-12-21/build_reviews.py
python3 -I experiments/agent_e2e/trace-entry-card-2026-12-21/score_trace_experiment.py
python3 -m pytest -q experiments/agent_e2e/trace-entry-card-2026-12-21/tests/test_trace_entry_card_experiment.py
python3 -m pytest -q experiments/agent_e2e/tests experiments/agent_e2e/trace-description-2026-12-21/manual-review-v2/tests experiments/agent_e2e/trace-search-result-hint-2026-12-21/tests experiments/agent_e2e/trace-entry-card-2026-12-21/tests
```

验证结果（本次实际运行）：
- 本实验 4 个测试：`4 passed`。
- 连同既有 v2–v6、工具说明实验、搜索结果提示实验、人工复核 v2 与入口卡片实验测试：`64 passed`。
- 测试覆盖：24 次完整配对、两臂仅题面入口卡片差异、工具说明/模型/指纹/冻结源校验一致、平衡运行顺序、唯一 trace 调用与人工失败项、人工判定不可默认/缺字段/哈希不匹配失败、分数可从原始运行与复核文件复算。

## 8. 限制与边界

1. **探索性小样本**：每臂仅 12 次运行（3 题 × 4），且仅出现 1 次 `trace_code_path` 调用；不能据此估计稳定调用率、因果效应大小或外推其他题目/模型/仓库。
2. **题目已知且固定**：3 题来自已有冻结题库，非独立留出集；模型可能受此前任务形态或提示措辞影响。
3. **单一模型与预算**：仅 `deepseek-v4.1-flash`、180 秒预算、无远端调用；不能外推到其他模型或更长预算。
4. **人工判定为单审核者**：人工逐题阅读 24 份答案并对照冻结源码；material/minor 分级是本实验复核口径，复核文件保留了原文引文与问题描述，便于后续独立复核；minor 判定可能带有主观性。
5. **Token 口径**：Token 为运行器/模型报告值；billing 为 `input_tokens + output_tokens`，未折算金额；`context_cache_read_tokens` 单独报告。两臂 Token 差值受单次运行长度差异影响，不能仅凭本实验归因为入口卡片。
6. **入口卡片记录位置**：`tool_description.entry_card_sha256` 仅记录题面前卡片哈希，卡片本身不是工具说明变更；`control` 该字段为 `null`，两臂的实际工具说明文本与仓库工具哈希一致，已在评分器与测试中显式核对。
7. **未进行运行验证**：证据与语义均来自冻结源码快照静态阅读；答案中涉及 Android/HarmonyOS/iOS SDK 外部行为或运行时实际派发的表述，快照本身不能完全证实，判定以冻结快照可见内容为准。
8. **无 Git 提交**：本节点产物保存在独立新目录中，未修改 AST 后端、持久产品代码或旧实验/旧协议目录；未执行 commit/push。
