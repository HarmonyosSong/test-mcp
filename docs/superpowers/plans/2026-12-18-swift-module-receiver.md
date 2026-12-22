# Swift 同源集模块模型与显式实例 receiver 导航实施计划

> 设计与实施计划已经主审核通过。执行者按任务顺序推进并记录测试证据，按当前会话可用工具完成工作。

**Goal:** 在同源集合假设下为 Swift 后端增加保守的跨文件显式实例 receiver 双向导航、稳定未解析原因、类型/extension 有效可见性和词法遮蔽保护，并完成固定源码同预算配对验证。

**Architecture:** 新建 `swift_index.py` 集中做有界项目级 Swift AST 解析；`builtin_index.py` 只做符号适配并复用现有双向/depth=2 图遍历。文本和内置索引使用独立冻结副本、问题投影和预算，在固定 Swift 回归集上保存原始记录和分类评分。

**Tech Stack:** Python、tree-sitter-swift、pytest、现有 `CodeIndexBackend`/`snapshot_parser`、JSON/SHA-256 评测记录、`tiktoken==0.12.0`。

**Spec:** `docs/superpowers/specs/2026-12-18-swift-module-receiver-design.md`

## Global Constraints

- 新行为和修复先写失败测试并观察 RED，再实现；本节点不提交 Git commit。
- 方案 1 保持不变：只解析同源集合内唯一顶层具体类型；不解析 import/module 文件映射、SDK、Xcode/SPM/Podfile 配置，不做完整类型推断或动态派发分析。
- 所有 Swift 边和未解析诊断带 `module_scope="same_source_set_assumption"`；未解析项不得进入 `callees`/`locations`，统一记录稳定 reason。
- 确定目标与虚方法候选分开：非 final class 实例方法为 `resolution=lexical_candidate`、`dispatch=virtual_candidate`；虚方法候选不得计入确定命中，内置分类不一致必须单列。
- 词法遮蔽必须覆盖 for-in、catch/switch 模式绑定和闭包捕获列表；即使不支持其类型推断也必须阻断，禁止回退外层带类型绑定。
- 成员显式访问级别优先，否则使用 extension 默认访问级别，再检查目标类型可见性。顶层 `private extension` 默认成员允许同文件其他 owner 调用，显式成员修饰符可覆盖默认值。实际可见性拒绝统一 `inaccessible_member`，双向执行。
- 复用共享 `snapshot_parser` 的文件/字节预算、parse cache、`parse_errors` 和 `limited`；解析失败或预算耗尽不得当作不存在竞争。
- 固定回归集只能称固定版本回归集，不是独立 holdout；所有 11 文件必须保留使用历史。
- 不修改已有 Swift/Java/Kotlin 历史原始 JSON、旧评分或冻结交付；不提交代码，完成验证后一次性交回审核。

## Review Focus

- **词法遮蔽**：`for cell in others`、`catch`/`switch` 模式绑定、`{ [cell = other] in ... }` 在外层 `cell: Cell` 存在时，outbound/inbound 都不得建边；不能因不支持推断而回退外层类型，作用域结束后合法外层调用仍应命中。
- **有效可见性**。成员显式修饰符或 extension 默认级别与目标类型可见性共同决定访问范围。顶层 `private extension` 默认成员的同文件非 owner 调用允许，显式 `private` 成员仍受 owner 限制。成员显式写更宽级别的合法调用需覆盖；实际拒绝原因统一 `inaccessible_member`，双向一致。
- **重载 caller/callee 分离**：重载方法名的方法体仍被扫描；同名 callee 仍因重载歧义拒绝；真实 `tableView(_:cellForRowAt:)` 中 12 处 `cell.setMode` 不得漏扫。
- **模块与 import 边界**：`Module.Type`、显式 import 冲突、重复顶层类型和未知外部类型均保守拒绝并记录原因；预算不能只验证首个候选。
- **派发评分与固定样本**：真实 `cell.setMode` 12 处均为虚方法候选，不能误记确定命中；文本检索无派发分类时只报告金标调用点检索；文本和内置索引同范围同预算，旧 raw/scores 保留。

---

## 实施前准备

- [ ] 在 Task 1 产品实现前冻结固定 commit 的 11 个 Swift 文件、manifest、无答案问题和标签，记录逐文件哈希、历史使用、6 个问题与全部 12 处 `cell.setMode` 虚方法候选。冻结可用标准文件工具完成，不依赖尚未编写的配对运行器。
- [ ] 保存现有 Swift/Java/Kotlin 历史产物的保护指纹。冻结后若人工标注需要修正，记录原因与新旧哈希并保留旧版本，禁止依据索引结果静默调整答案。Task 3 只复核冻结产物并运行配对。

### Task 1: Swift 同源项目级索引、显式 receiver 与共享图闭环

**Files:**
- Create: `mcp_server/src/harmony_repo_mcp/swift_index.py`
- Modify: `mcp_server/src/harmony_repo_mcp/builtin_index.py`
- Create: `mcp_server/tests/test_swift_receiver_backend.py`
- Modify: `mcp_server/tests/test_swift_backend.py`（仅在需要补充新的派发分类断言时）
- Test helpers: reuse `ProjectInspector`/`CodeIndexBackend` fixture style from `test_swift_backend.py`

**Interfaces:**
- `swift_index.swift_members(root, path, project)`：返回可转换为 `Symbol` 的定义字典与 AST 节点；定义字段至少包含 `path`、`owner`、`name`、`start`、`end`、`qn`、`static`，保留现有 qn 与 outline 语义。
- `swift_index.swift_project_calls(contents, parse, project, target, direction, depth)`：返回 `(edges, definitions, unresolved)`；`edges` 为 `(caller_dict, callee_dict, call_line, details)`；`definitions` 为本次实际解析出的 `(symbol_dict, node)`；`unresolved` 为设计文档 5.3 的稳定诊断字典列表。
- `builtin_index._swift_symbol(symbol_dict) -> Symbol`：适配为现有 `Symbol`，保持 `swift_self_candidate` binding 与 qn 兼容；`builtin_index` 将同一份项目边集合喂给现有 inbound/outbound/depth=2 遍历。
- 边 details：`binding`（`swift_self_candidate`/`swift_instance_receiver`）、`module_scope`、`receiver`、`receiver_type`、`call_byte_column`；虚方法候选额外写 `resolution=lexical_candidate`、`dispatch=virtual_candidate`；确定边不写 `resolution`/`dispatch`。
- 未解析诊断字段：`caller_path`、`call_line`、`caller_qn`、`callee_name`、`reason`、`binding`、`receiver`、`receiver_type`、`module_scope`、`scan_incomplete`；导航结果附带 `unresolved_limited`。

**Implementation notes:**
- 建立同源集顶层具体类型（`class`/`struct`/`enum`/`actor`）、简单 extension、成员方法、属性、`import`、directive 和符号索引；原始文本只调度候选文件，连边必须以成功 AST 为准。
- 实现第 4.1/4.2/4.4/4.5 节：简单标识符/可选链 receiver、参数/局部/属性显式类型、`as!`、一层 optional；同名方法重载 caller 仍扫描方法体，但重载 callee 保守拒绝。
- 实现 import 边界：外部 import 不映射源码；`Module.Type`、显式 import 冲突、本地重复类型、未知外部类型、protocol、泛型/元组/typealias、`as?`/`if let`/`guard let` 等记录设计文档中的 reason；不新增类型名静态 receiver。
- 实现既有 self 边与实例 receiver 边的统一派发分类；保留现有 `_swift_definitions`/outline 行为和既有 Swift 测试。
- 解析失败/预算失败的候选竞争必须阻断并保留 `scan.parse_errors`/`scan.limited`；先用精确预算测试验证失败后再修实现。

- [ ] 在 `test_swift_receiver_backend.py` 写同源集、import 边界、显式 receiver、重载 caller/callee、派发分类、共享 depth=2、诊断字段和预算/解析失败测试；使用设计矩阵 SW-MOD-01..12、SW-REC-01..16、SW-MEM-01..15、SW-GR-01..08 中不依赖 Task 2 修订的项。运行 focused pytest，确认当前后端因缺少项目级 receiver 能力而失败（记录 RED 输出）。
- [ ] 实现 `swift_index.py` 的类型/成员/import 项目索引、有界候选调度和共享边构建；在 `builtin_index.py` 增加符号适配、`_swift_calls` 桥接与 `navigation.unresolved` 输出。
- [ ] 运行 `uv run --project mcp_server pytest -q mcp_server/tests/test_swift_receiver_backend.py mcp_server/tests/test_swift_backend.py mcp_server/tests/test_native_index_review.py`，确认 focused 全绿；再运行现有 Java/Kotlin/Objective-C focused 回归。
- [ ] 核对旧 `swift_self_candidate`/qn/outline 行为不变；若新增分类字段改变旧断言，只修改必要测试，不降低原有断言。

### Task 2: 词法遮蔽与类型/extension 有效可见性补充

**Files:**
- Modify: `mcp_server/src/harmony_repo_mcp/swift_index.py`
- Modify: `mcp_server/tests/test_swift_receiver_backend.py`

**Interfaces:**
- 复用 Task 1 的 `swift_project_calls(...)` 返回结构；不新增第二套解析入口。
- 词法绑定解析需区分可提供显式类型证据的声明（参数、显式局部变量/属性、受支持 `as!` 绑定）与只负责遮蔽的绑定（for-in 变量、catch/switch 模式绑定、闭包捕获列表）；后者阻断且不回退。
- 有效可见性函数先读取成员显式修饰符或直接所属 extension 默认级别，再检查目标具体类型；顶层 `private extension` 默认成员按 `fileprivate` 处理，实际拒绝返回统一 `inaccessible_member`。

- [ ] 先新增 SW-REC-17..22 测试：`for cell in others`、裸/带 `as` 的 `catch`/`switch` 模式绑定、`{ [cell = other] in ... }`/`[cell]`/`[weak cell]`/捕获初始化器 `as! Cell`；每个反例同时断言 outbound 与 inbound 无边、reason 正确且不回退外层；作用域结束后的合法外层调用作为对照断言双向建边。运行并观察 RED。
- [ ] 再新增 SW-VIS-01..06 测试，覆盖受限 type、extension 默认访问级别、成员显式修饰符和类型可见性组合。实际拒绝项双向断言无边和 `inaccessible_member`；合法项覆盖顶层 `private extension` 默认成员的同文件非 owner 调用，以及其中显式 `internal` 成员的跨文件调用，并验证确定/虚方法分类。私有参数类型的合法 caller 使用相应受限访问级别。运行并观察 RED。
- [ ] 在 `swift_index.py` 的词法作用域扫描中加入 for-in、catch、switch pattern 和 closure capture binding 识别；最近绑定如果属于这些形式直接阻断并记录 reason，禁止回退外层参数/属性/类型名。
- [ ] 在 `swift_index.py` 实现成员显式访问级别、extension 默认级别与目标类型可见性检查；extension 默认级别不能充当成员显式级别的上限。覆盖合法调用与实际拒绝项，所有拒绝统一写入 `inaccessible_member`。
- [ ] 运行 SW-REC-17..22、SW-VIS-01..06 及 Task 1 focused 测试，确认全绿且 old self 行为未回退。

### Task 3: 固定 Swift 回归集、配对运行器与评分

**Files:**
- Create: `experiments/code_index/swift-regression-2026-12-18/manifest.json`
- Create: `experiments/code_index/swift-regression-2026-12-18/swift-regression-labels.json`
- Create: `experiments/code_index/swift-regression-2026-12-18/questions.json`
- Create: `experiments/code_index/swift-regression-2026-12-18/sources/...`（11 个固定 Swift 文件）
- Create: `experiments/code_index/swift_r2_eval_lib.py`
- Create: `experiments/code_index/run_swift_r2_eval.py`
- Create: `experiments/code_index/score_swift_r2_eval.py`
- Create: `experiments/code_index/tests/test_swift_r2_eval.py`
- Output when executed after approval: `experiments/code_index/swift-paired-2026-12-18/`

**Interfaces:**
- `swift_r2_eval_lib.py` 提供与 Java 协议同构的预算账本、`canonical_json`、token 计数（`tiktoken 0.12.0`/`o200k_base`）、trace 调用候选投影、金标分类/未解析原因评分、回读覆盖和报告渲染；文本候选固定 `resolution=lexical_candidate` 且无 dispatch。
- `run_swift_r2_eval.py run --labels <path> --output-dir <new-dir>`：仅创建新目录，交替运行文本/内置策略，运行前后校验冻结副本、临时副本和 manifest 哈希，输出 `questions.json`、`run-config.json`、`raw-text.json`、`raw-builtin.json`。
- `score_swift_r2_eval.py score --labels <path> --run-dir <dir>`：校验标签/问题/raw/config 哈希后写 `scores.json`、`REPORT.md`；重复运行不得覆盖既有 raw。
- 固定标签：commit `fb589b1ed0086f9cf06e3febe4b1e79d061b042f`，11 文件、完整哈希、历史使用标记；12 处 `cell.setMode` 全为 `virtual_candidate`（行 533、537、543、550、560、567、570、574、578、583、586、589）；其余 5 个问题按设计文档 7.3；所有未解析项带 `expected_reason`。

**Implementation notes:**
- 必须复用 Java 配对协议：单题单方法预算 32 次工具调用、20 页读取、60,000 canonical-JSON token、90 秒；同一 11 文件临时范围、同一无答案问题、同一 direction/depth；token 不是模型账单 token。
- 文本策略只能使用文件名/源码搜索与读页，不调用内置符号/trace；outbound 做有界词法 receiver 调用候选提取，所有候选点与声明点回读；不得把文本候选伪装成派发分类。
- 内置策略通过真实 `CodeIndexBackend` outline/trace，记录 `navigation.unresolved` 和原因；评分严格按设计文档 5.4：内置确定命中需无 dispatch 且分类一致；虚方法需 `dispatch=virtual_candidate`；`classification_mismatch`/`false_deterministic` 不计命中；屏障 `resolved_despite_barrier`/`reason_hit`/`reason_mismatch` 单列；文本列标注金标类别调用点检索。
- 所有文件标为开发已使用（2026-12-16/17 Swift audits），明确非独立 holdout；不修改旧 `swift-*.json`。

- [ ] 先在 `test_swift_r2_eval.py` 写协议失败测试：冻结 manifest 哈希/11 文件范围、问题不含答案、标签绑定、同预算/同 tokenizer、文本无 dispatch 候选、确定/虚方法/错误分类/屏障分账、回读覆盖、重复运行不覆盖旧 raw；运行并观察 RED。
- [ ] 实现 `swift_r2_eval_lib.py`、runner 和 scorer 的最小完整版本，保持与 Java 评分口径一致但不修改 Java/Kotlin 文件。
- [ ] 复核实施前已冻结的 11 个 Swift 文件及 manifest/questions/labels，校验完整 commit、逐文件 SHA-256、历史使用及标签/问题哈希一致，不按实现结果重新生成标签。
- [ ] 在新目录运行完整配对（12 处 setMode 等 6 问题），先检查两路 `complete=true`、`source_unchanged=true`、无工具失败、所有候选回读覆盖，再评分并生成报告；旧目录和旧 raw 不覆盖。
- [ ] 用独立 scorer 重算 raw 验证与 `scores.json` 一致；检查未标注候选数、确定/虚方法/屏障指标和文本词法候选限制已写入报告。

### Task 4: 全量验证、报告与交付审核

**Files:**
- Create: `experiments/code_index/SWIFT-MODULE-RECEIVER-EVAL-2026-12-18.md`
- Modify: `experiments/code_index/MULTILANGUAGE-INDEX-AUDIT-2026-12-18.md`
- Inspect: existing Swift/Java/Kotlin historical JSON not modified

**Interfaces:**
- Consumes Task 1/2 测试结果、Task 3 冻结 manifest/raw/scores/REPORT。
- 不新增生产接口；只记录验证命令、审查结论、限制和交付边界。

- [ ] 运行 Swift + native focused、完整 `mcp_server/tests` 与 `experiments/code_index/tests`、Ruff、`git diff --check`，记录真实命令输出和通过数量。
- [ ] 复算既有 Swift 历史文件哈希确认未被修改，并复算 Kotlin 冻结标注/26 文件聚合保护指纹（以及任务相关的已有历史保护指纹）确认不变。
- [ ] 更新 `MULTILANGUAGE-INDEX-AUDIT-2026-12-18.md` 的 Swift 能力/限制，创建本节点总结报告，明确：固定 11 文件回归集不是 holdout；12 处 cell.setMode 是虚方法候选；词法遮蔽和有效可见性测试覆盖；真实快照未覆盖的模块限定类型由合成测试覆盖。
- [ ] 请求独立只读代码审查；按其 Critical/Important findings 先写失败测试再修复、重跑受影响验证和必要配对，保留旧原始记录。未获得有效独立审查时如实记录限制，不得宣称独立审查通过，交由主审核判断最终验收。
- [ ] 最终确认未提交 Git commit，一次性交回用户审核设计/实现/测试/原始记录/总结；不修改 Objective-C 已验收修复和 Kotlin 历史交付。

## Execution Handoff

计划先完成实施前冻结，再按 TDD、内联执行四个任务并记录测试证据。Task 1/2 完成后确认所有设计矩阵新增项 RED→GREEN，已有保护测试保留原本已通过的事实；Task 3 复核冻结产物并进行配对。冻结标签的修正必须记录历史并保留旧产物；Task 4 完成审查记录和全量验证后交付，不提交 Git commit。
