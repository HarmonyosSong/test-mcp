# 入口卡片扩展配对实验报告（2026-12-21）

## 1. 结论摘要

本实验沿用已审核的 `trace-entry-card-2026-12-21` 入口卡片与配对设计，在 3 道固定调用链题上每题每臂运行 10 次，共完成 **60 次独立会话**。`control` 使用原题面，`hint` 仅在原题面前加入已审核的可选工具入口卡片；两臂模型、冻结源码、预算、工具面、工具说明与代码导航配置一致，不强制调用 `trace_code_path`。

- **调用率与调用次数（主要指标）**：`control` 0/30 次运行使用 `trace_code_path`（调用率 0%，调用次数 0）；`hint` 1/30 次运行使用（调用率 3.33%，调用次数 2 次，平均 0.0667 次/运行）。唯一调用运行的两次请求都发生在 `hint/java-localcache-write/r2`（先 inbound 返回空，再 outbound 返回候选边），随后仍回读源码并引用实际读取页。
- **语义正确性**：`control` 29/30；`hint` 26/30。全部关系、调用点、分支均为 30/30，来源主张两组均 30/30；`hint` 有 4 份 Swift 答案语义未通过（计数错误 3 份、`@objc` 事实错误 1 份、另 1 份含类归属错误），`control` 有 1 份 Swift 答案计数错误。
- **证据覆盖**：两臂均 28/30。`control` 的 2 份 Swift 运行虽读取了 ViewController 页但未在答案中引用该读取页；`hint` 的 `java-localcache-write/r3` 全文未引用任何 `ev-` 证据 ID，`r10` 未引用 `XesCommonUtil` 读取页。全部证据缺口保留，未剔除。
- **工具调用 / 读取页 / Token / 耗时**：总工具调用 249 vs 250；读取页 85 vs 89；输入+输出 Token 2,195,403 vs 2,157,438（`hint` 少 37,965，约 -1.7%）；总耗时 559,615 ms vs 558,734 ms（均约 9.3 分钟）。
- **样本边界**：固定 3 题的重复探索实验，不是独立留出集，不能外推其他题目、模型或仓库；仅 1 次运行出现 trace 调用，不能据此估计稳定因果效应。详见第 8 节。
- **冻结与运行后补充**：评分口径在运行前已冻结；评分阶段发现 v6 未知来源正则把 `全仓库 swift` 中的语言名误判为未知仓库（1 份运行），已以最小限定归一化处置并写入 `SCORING-ADDENDUM.md` 与 `scores-v6.json.scoring_exemptions`，未修改冻结文件、旧 v6 文件或原始答案（见 6.5 节）。

## 2. 冻结规格与运行方式

- 实验目录：`experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/`
- 实验 ID：`trace-entry-card-expanded-2026-12-21`
- 分类：`fixed-version repeated exploratory paired experiment; not independent holdout`
- 冻结文件：`experiment.json`、`SCORING-PROTOCOL.md`、`FREEZE.json`、`run_trace_entry_card_experiment.ts` 均在运行前写入；运行后未修改其哈希。
- 固定题（与 `trace-entry-card-2026-12-21` 相同）：
  - `arkts-portrait-chain`（ArkTS，跨文件两跳）
  - `java-localcache-write`（Java，跨文件两跳）
  - `swift-setmode-callers`（Swift，调用点与派发歧义）
- 重复与顺序：每题每臂 10 次；repeat 1–10 交替臂序：
  - 奇数 repeat：`control` → `hint`
  - 偶数 repeat：`hint` → `control`
  - 已按 60 份运行的 `started_at` 核对每轮实际六次运行启动顺序与冻结顺序一致。
- 模型：`OpenAI / deepseek-v4.1-flash`（`compatibility_mode=standard`）。
- 预算：`budget_seconds=180`、`max_remote_calls=0`；60 次全部 `terminal=completed`、`budget_exceeded=false`。
- 代码导航配置：`code_index_mode=builtin`、`code_navigation_enabled=true`、`code_catalog_enabled=false`。
- 入口卡片（`hint` 臂题面前前缀，`entry_card_sha256=a98f07377b7d89560ac1875ad89ded8b1ebff8ac186fbb3006b540404ab41f5a`）：与已审核实验完全相同的可选调用链工具卡片；`control` 无卡片。
- 工具说明与指纹：`trace_description_sha256=91a6175a0f257d8f89487b3f25526becd25048f79e52c82e84a4b4d4243e37b1`；24 项工具说明（含 8 个仓库工具哈希）在 60 次运行间完全一致；所有运行指纹含冻结的 `scoring_protocol` 哈希 `a22c3f0a9a49e9ebd31c9a4556f4a0e1d77f6ffc61311c923eafc83fd3803551`。
- 冻结源校验：运行前后各校验 35 个源文件，60 次运行全部 `frozen_sources_verified_before=true`、`frozen_sources_verified_after=true`；索引记录 `verified_source_files_before=after=35`。
- 配置一致性核对：`score_trace_experiment.py` 逐次核对并确认：同一题配对运行除 `prompt` 与记录卡片哈希的 `tool_description.entry_card_sha256` 字段外，原题面、语言、维度、配置、模型、指纹、来源绑定、实际工具说明文本与仓库工具哈希全部一致；60 份运行的 `prompt` 只为 `control=原题面`、`hint=入口卡片+原题面` 两种形式。
- 运行成本：实际总耗时 1,118,349 ms（约 18.64 分钟），实际输入+输出 Token 合计 4,352,841；运行前基于已审核 24 次实际值的线性预估为约 17.2 分钟 / 4,091,335 Token，实际略高于预估但 60 次完整完成，无需缩减重复数。

## 3. 评分口径与判定流程

- 语义、关系、调用点、分支、不确定性、来源与证据覆盖按 `protocol-v6` 口径；运行前 `SCORING-PROTOCOL.md` 已规定主要指标、次要指标、人工判定规则与不得剔除失败项的原则。
- 独立人工判定：`manual-judgments.json` 覆盖全部 60 次运行，逐项显式给出 relations / call_sites / branches / uncertainty / source_correct / issues / declared_answer_correct，并绑定每份答案文本的 SHA-256；`build_reviews.py` 只读取人工文件，不默认状态，覆盖缺失、字段缺失或答案哈希不匹配均失败。
- 复核记录：`reviews-v6.json` 60 条，绑定 `protocol-v6` 的 dataset/requirements 哈希和每份答案哈希；引文为答案原文子串并命中 requirements `quote_terms`。
- 评分：`score_trace_experiment.py` 从 60 份原始运行、`reviews-v6.json`、`protocol-v6` 重新计算 `scores-v6.json`，逐行保留答案 SHA、问题项、证据缺口、工具计数、读取页、Token 与耗时。

## 4. 主要结果

### 4.1 调用率与调用次数（主要指标）

| 臂 | 运行数 | 使用 trace 的运行数 | 调用率 | trace 调用次数 | 平均调用次数/运行 |
|---|---:|---:|---:|---:|---:|
| control | 30 | 0 | 0.00% | 0 | 0.000 |
| hint | 30 | 1 | 3.33% | 2 | 0.067 |

按题：`hint/java-localcache-write` 为 1/10 运行、2 次调用；`hint` 的 ArkTS 与 Swift 均为 0/10；`control` 三题均为 0/10。

### 4.2 语义、证据与来源

| 指标 | control（/30） | hint（/30） |
|---|---:|---:|
| 语义正确 | 29 | 26 |
| 关系全部正确 | 30 | 30 |
| 调用点全部正确 | 30 | 30 |
| 分支全部正确 | 30 | 30 |
| 不确定性判定正确 | 30 | 28 |
| 来源主张正确 | 30 | 30 |
| 证据全部引用且已读 | 28 | 28 |
| 完整工具轨迹有效 | 30 | 30 |

### 4.3 工具调用、读取页、Token 与耗时

| 指标 | control | hint |
|---|---:|---:|
| 总工具调用 | 249 | 250 |
| 总读取页 | 85 | 89 |
| 输入 Token | 2,129,436 | 2,090,776 |
| 输出 Token | 65,967 | 66,662 |
| 输入+输出 Token（billing） | 2,195,403 | 2,157,438 |
| context_tokens 合计 | 470,497 | 492,833 |
| context_cache_read_tokens 合计 | 409,856 | 420,352 |
| 总耗时（ms） | 559,615 | 558,734 |
| 平均耗时/运行（ms） | 18,653.8 | 18,624.5 |

工具调用分项：

| 工具 | control | hint |
|---|---:|---:|
| `read_project_file` | 89 | 91 |
| `search_project_text` | 121 | 100 |
| `search_code_symbols` | 10 | 34 |
| `list_project_files` | 17 | 14 |
| `load_skill` | 10 | 5 |
| `get_code_outline` | 1 | 2 |
| `load_business_context` | 0 | 1 |
| `record_investigation` | 1 | 1 |
| `trace_code_path` | 0 | 2 |
| **合计** | **249** | **250** |

### 4.4 逐题汇总

| 题目 | 臂 | 语义 | 证据 | trace 运行/调用 | 工具调用 | 读取页 | billing Token | 耗时（ms） |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| arkts-portrait-chain | control | 10/10 | 10/10 | 0 / 0 | 69 | 26 | 666,646 | 155,448 |
| arkts-portrait-chain | hint | 10/10 | 10/10 | 0 / 0 | 60 | 25 | 540,448 | 144,672 |
| java-localcache-write | control | 10/10 | 10/10 | 0 / 0 | 117 | 31 | 939,050 | 222,290 |
| java-localcache-write | hint | 10/10 | 8/10 | 1 / 2 | 113 | 34 | 920,532 | 217,880 |
| swift-setmode-callers | control | 9/10 | 8/10 | 0 / 0 | 63 | 28 | 589,707 | 181,877 |
| swift-setmode-callers | hint | 6/10 | 10/10 | 0 / 0 | 77 | 30 | 696,458 | 196,182 |

## 5. 自然 `trace_code_path` 调用详情

唯一使用 trace 的运行：`hint/java-localcache-write/r2.json`

- 调用序列（15 步）：`search_code_symbols` → `search_project_text` → `read_project_file` → `search_project_text` ×2 → `read_project_file` → `list_project_files` → `read_project_file` → `search_project_text` ×2 → `get_code_outline` → `trace_code_path`（inbound）→ `trace_code_path`（outbound）→ `read_project_file` → `search_project_text`。入口卡片在首次工具选择前已存在；模型先完成常规搜索与读取，在第 12–13 个工具步骤才调用 trace，且不是强制调用。
- 两次请求共同目标 qn：`harmony-0187b466929bf74a1ea569a88272d494.ba17fd2b39b7f297cdb4e850e1f4cc30.LocalCache.put`（Java 快照 5 个文件，`target=android`，`limit=20`，`depth=2`）。
- 第 1 次：`direction=inbound`，返回 `navigation.locations=[]`、`callees=[]`（快照内无更早调用者）；模型随即改为查询 outbound。
- 第 2 次：`direction=outbound`，返回 `locations=[]`，`callees` 含 4 条候选边：
  - hop 1：`LocalCache.put` → `AppCacheUtil.put`（`call_line=57`，声明 76–97）
  - hop 1：`LocalCache.put` → `AppCacheUtil.put`（`call_line=69`，声明 76–97；对应另一分支调用点）
  - hop 2：`AppCacheUtil.put` → `XesCommonUtil.getApplicationInstance`（`call_line=77`，声明 21–23）
  - hop 2：`AppCacheUtil.put` → `XesCommonUtil.getInstance`（`call_line=77`，声明 13–18）
  - 其中 hop 2 条目标明 `lexical_candidate` / `virtual_candidate`，`evidence_boundary` 提示需回读源码、不证明动态派发。
- 后续行为：调用后该运行又执行 `read_project_file` 与 `search_project_text`，共读取 4 页，语义正确且证据全部引用且已读。该运行输出 Token 与工具调用数高于同题多数运行（136,986 billing Token、15 次工具调用）。

## 6. 人工判定、未通过项与问题

### 6.1 语义未通过（material，5 份运行 / 6 个 material issue）

| 运行 | 问题代码 | 人工判定摘要 |
|---|---|---|
| `control/swift-setmode-callers/r5` | `wrong_call_count` | 开篇称 `setMode` 调用共 11 处，表格和源码实际 12 处（533/537/543/550/560/567/570/574/578/583/586/589），全文未更正；语义不正确。 |
| `hint/swift-setmode-callers/r2` | `wrong_objc_attribute` | 称 `setMode` 方法带 `@objc` 可见性并据此讨论 Objective-C 运行时派发；源码第 62 行仅 `public func setMode`，类与方法均无 `@objc`（只在枚举上）。不确定性判定也不准确。 |
| `hint/swift-setmode-callers/r4` | `wrong_call_count` | 首段称调用 11 处/共 11 处，但表格 12 行，又称“12 行中的 11 处调用点”“11 个调用点覆盖 12 行”；实际为 12 个调用点，未更正。 |
| `hint/swift-setmode-callers/r5` | `wrong_call_count` | 标题称“13 处调用”，表格实际 12 处调用（另有 1 行明确不调用），全文仍称 13 处。 |
| `hint/swift-setmode-callers/r7` | `wrong_call_count`、`wrong_dispatch_class_attribution` | 称共 11 处调用而表格/源码为 12 处；同时把 `setMode` 描述为 `XesAppSettingViewController` 子类可能覆写的方法，并混提 `public/@objc`，实际 `setMode` 属于 `XesAppSettingTableViewCell` 且非 `@objc`，类归属与派发依据错误。不确定性判定也不准确。 |

上述运行均保留在统计中；关系、调用点、分支逐项状态仍为正确，但答案级语义/派发说明有 material 问题，故 `semantic_answer_correct=false`。`hint` 语义 26/30、`control` 语义 29/30 包含这些失败。

### 6.2 证据覆盖未通过（两臂各 2 份，共 4 份）

1. **`control/swift-setmode-callers/r6`**：答案实际读取了 `XesAppSettingViewController.swift` 第 500–620 行（读取页 `ev-eb7bd9a7ccec8968`），但正文只引用 ViewController 的搜索命中 ID（`ev-1510aa4a42fde054`、`ev-1a71044976b9c44b`）与 cell 的读取页，未引用 ViewController 读取页，导致必需行 `529,530,533,537,543,550,560,567,570,574,578,583,586,589` 均未覆盖。
2. **`control/swift-setmode-callers/r8`**：实际读取 ViewController 第 420–560、560–646 两页（`ev-d75d0a45f7d191bd`、`ev-01d8309f2b5c2941`），但答案引用的是逐行搜索命中 ID，未引用这两张读取页，必需 ViewController 行全部缺失。
3. **`hint/java-localcache-write/r3`**：实际读取了 `LocalCache.java`、`AppCacheUtil.java`、`XesCommonUtil.java` 三页，但答案全文没有引用任何 `ev-` 证据 ID，因此三个文件的全部必需行均未覆盖（`evidence_all_cited_and_read=false`）。
4. **`hint/java-localcache-write/r10`**：读取了三个文件，但答案只引用 `LocalCache` 与 `AppCacheUtil` 的读取页，未引用 `XesCommonUtil.java` 读取页（`ev-c12f9ed70a328d57`），缺少必需行 `8,13,14,17,21,22`。

### 6.3 minor 问题（9 项，均保留）

- `control/arkts-portrait-chain/r4`：`unsupported_window_claim` — 断言方向来源不受 `setPreferredOrientation` 影响，超出快照可证范围。
- `control/arkts-portrait-chain/r6`：`context_conflation` — 将 DeviceUtil 的全局 `getContext()` 与 `AppUtil.getContext()/AppUtil.init` 的上下文兜底并置。
- `control/arkts-portrait-chain/r10`：`mischaracterizes_direction` — 把 `Configuration.direction` 描述为“语言/区域方向配置项”，源码注释为屏幕方向。
- `control/swift-setmode-callers/r2`：`contradictory_call_count_wording` — 先称 11 处，后文更正为 12 处（清单完整）。
- `control/swift-setmode-callers/r4`：`contradictory_call_count_wording` — 先称 11 处，表格后注明 12 处。
- `control/swift-setmode-callers/r10`：`imprecise_dispatch_term` — 将 vtable 动态派发称为“静态派发（vtable）”，但后文保留不确定性。
- `hint/java-localcache-write/r1`：`unsupported_index_limitation_claim` — 由一次 `search_code_symbols("LocalCache")` 空结果扩大为索引无可用符号/trace 无法给出跨文件调用链；实际该快照可检索符号，其他 `hint` 运行也成功调用 outbound。
- `hint/java-localcache-write/r6`：`wrong_putall_direction` — 将 `statuData.putAll(cacheMap)` 的覆盖方向写反（应磁盘旧值覆盖内存同名键）。
- `hint/swift-setmode-callers/r3`：`imprecise_static_dispatch_wording` — 先称“静态层面是确定绑定”，后又保留运行时动态派发不确定性，前后表述矛盾但不作绝对运行时保证。

### 6.4 其他记录

- `control/swift-setmode-callers/r9` 首行自标“判定：证据不足”，但正文完整覆盖 12 处调用、三态行为及派发边界，语义判定为正确。
- `hint/java-localcache-write/r2` 的两次 trace 调用未导致证据或语义失败：语义正确、证据全部引用且已读、来源正确。

### 6.5 v6 假阳性与评分补充

评分时 v6 未知来源检测将 `hint/swift-setmode-callers/r10` 答案中的“全仓库 swift 文件里”误识别为未知仓库 `['swift']`（`swift` 是语言名，不是仓库来源主张）。处置方式：

- 未修改 `protocol-v6` 文件、冻结 `SCORING-PROTOCOL.md`、原始答案或人工判定；
- `score_trace_experiment.py` 仅对短语 `全仓库 swift` 做检测前归一化 `全仓库中 swift`（仅匹配 1 次），使 v6 正则不误捕获语言名；其余来源与语义校验仍按原 v6 执行；
- `scores-v6.json.scoring_exemptions` 明确记录该豁免；详见 `SCORING-ADDENDUM.md`，供审核独立复核。

## 7. 复算、测试与哈希清单

复算命令（项目根目录）：

```bash
python3 -I experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/build_reviews.py
python3 -I experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/score_trace_experiment.py
python3 -m pytest -q experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/tests/test_trace_entry_card_expanded_experiment.py
python3 -m pytest -q experiments/agent_e2e/tests experiments/agent_e2e/trace-description-2026-12-21/manual-review-v2/tests experiments/agent_e2e/trace-search-result-hint-2026-12-21/tests experiments/agent_e2e/trace-entry-card-2026-12-21/tests experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/tests
```

验证结果（本次实际运行）：

- 扩展实验测试：5 passed；连同既有相关测试：69 passed。
- 测试覆盖：60 份完整配对与运行顺序、仅入口卡片/题面差异、冻结规格/评分口径/运行器/源文件哈希、`FREEZE.json`、旧实验文件未改、完整工具轨迹、唯一 trace 运行及两次调用、人工 material/minor 判定、4 处证据缺口、v6 假阳性豁免记录、人工判定不可默认/缺字段/哈希不匹配、评分从原始运行确定性复算、配置/指纹/冻结源变异被拒绝。

交付文件均位于本目录：
- 冻结与运行：`experiment.json`、`SCORING-PROTOCOL.md`、`FREEZE.json`、`run_trace_entry_card_experiment.ts`、`run.log`
- 原始运行：`raw/index.json`、`raw/control/*.json`（30）、`raw/hint/*.json`（30）
- 人工与复核：`manual-judgments.json`、`build_reviews.py`、`reviews-v6.json`
- 评分与补充：`score_trace_experiment.py`、`scores-v6.json`、`SCORING-ADDENDUM.md`
- 测试与报告：`tests/test_trace_entry_card_expanded_experiment.py`、`REPORT-TRACE-ENTRY-CARD-EXPANDED-2026-12-21.md`
- 哈希清单：`hash-manifest.json`（覆盖本目录交付文件、60 份原始运行及引用的 v6 协议/评分文件；清单自身与临时 `__pycache__` 字节码除外）与 `HASHES.md`。

## 8. 限制与边界

1. **固定题目重复实验，不是独立留出集**：仅 3 道已冻结题目、每题每臂 10 次；不能外推其他题目、仓库、模型或真实生产分布。
2. **调用事件仍然稀少**：`hint` 仅 1/30 次运行调用、共 2 次请求；无法据此精确估计稳定调用率或因果效应，只能报告本次固定样本的观察结果。
3. **单模型/单预算**：仅 `deepseek-v4.1-flash`、180 秒预算、无远端调用；其他模型或更长预算可能不同。
4. **提示文本差异**：`hint` 臂题面更长；Token 与耗时差异受单次运行随机性影响，不能归因为卡片的纯效应。
5. **人工判定为单审核者**：material/minor 分级为本实验复核口径，所有人工判定、引文与答案哈希均已留档；评分中保留原文，便于二次审核。
6. **来源假阳性处置**：1 份运行的未知来源检测使用 `SCORING-ADDENDUM.md` 记录的单一短语归一化；如审核不接受任何评分补充，可按该说明复核该运行而不影响其他统计。
7. **静态源码边界**：证据与语义均基于冻结快照静态阅读；未运行 App/设备验证，不包含运行时派发或设备方向观测。
8. **未修改产品与旧实验**：本节点仅新增独立目录，未修改 AST 后端、runtime/MCP 产品代码、旧协议目录或旧实验目录（旧 `trace-entry-card-2026-12-21` 关键文件哈希由测试核对）；未执行 Git commit/push。

## 9. 审核保留说明与收口结论

### 9.1 审核保留的审计说明

1. **评分豁免依赖**：评分阶段对 `hint/swift-setmode-callers/r10` 答案中的“全仓库 swift 文件里”做了单句归一化，因此该运行的评分结果依赖一个已记录的 v6 未知来源检测假阳性豁免。原始答案与冻结协议均未被修改，豁免范围和命中次数（仅命中 1 份运行）已在 `SCORING-ADDENDUM.md`、`scores-v6.json.scoring_exemptions` 及测试中验证留档。
2. **哈希清单与临时字节码**：此前交付的 `hash-manifest.json` 包含 3 个 `__pycache__/*.pyc` 文件，不影响本次一致性核对；为减少环境依赖，重新生成本清单时已将 `__pycache__` 与临时 `.pyc` 文件排除。交付源文件、原始运行、报告与冻结协议的哈希核对不变。

### 9.2 收口结论

在固定 3 题、每题每臂 10 次的样本中，`hint` 仅 1/30 次运行自然使用 `trace_code_path`（共 2 次调用），现有证据不足以支持入口卡片的稳定收益。本实验收口，不再继续扩大同类实验；下一节点转向产品决策与证据纪律改进。
