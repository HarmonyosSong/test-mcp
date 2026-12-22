# Swift 同源集模块模型与显式实例 receiver 导航（2026-12-18）

## 交付范围

方案 1 保持：在同一次请求的 Swift 文件集合内建立保守模块模型，只解析唯一顶层具体 `class`/`struct`/`enum`/`actor` 与简单同 owner extension；不读取 Xcode/SPM/CocoaPods 配置，不解析 import 模块映射、外部 SDK 或模块限定类型。所有 Swift 边与未解析诊断带 `module_scope="same_source_set_assumption"`。

- 显式类型证据 receiver：参数、局部 `let`/`var`、owner 属性、`as!` 强制转换、一层可选包装；支持简单 identifier 与 `?.`/`!.`，不扩展到 `self.field`、链式返回、下标或类型名静态 receiver。
- 词法遮蔽：`let`/`var`、for-in、catch/switch 模式绑定、闭包捕获列表（含 `[cell = other]`、`[cell]`、`[weak cell]`、`[unowned cell]`、捕获初始化器 `as! Cell`）均先作为最近绑定；不支持推断时阻断并禁止回退外层带类型绑定。
- 有效可见性：成员显式访问级别优先，成员未标注时使用直接所属 extension 的默认级别（顶层 `private extension` 默认按 `fileprivate`），再检查目标具体类型可见性；类型/extension/成员实际拒绝统一记录 `inaccessible_member`。
- 成员与派发：重载 caller 方法体仍被扫描，重载 callee 继续保守拒绝；property 冲突、未知/继承成员、static/instance 不匹配、条件编译、解析失败和预算耗尽均不建边并记录稳定原因。非 final class 实例方法为 `virtual_candidate`；`struct`/`enum`/`actor`、`final` class、`final`/`private` 方法为确定边。
- 后端：新增 `mcp_server/src/harmony_repo_mcp/swift_index.py`；`builtin_index.py` 只做 Symbol 适配，outbound/inbound/depth=2 共用同一 AST 边集合。
- 既有 Java、Objective-C（已验收修复）、Kotlin 与 Swift `self` 测试未回退。

## 自动化测试

- Task 1 新后端测试初始运行观察 RED（receiver 边、诊断与语义屏障缺失），实现后 63 passed；随后补充遮蔽/可见性矩阵测试，全部转绿。
- Swift 新旧 + native focused：118 passed。
- 完整 `mcp_server/tests` + `experiments/code_index/tests`：**1014 passed**。
- Ruff：`All checks passed!`。
- `git diff --check`：无输出。
- 保护复核：既有 8 个 Swift 历史 JSON 哈希未变；Kotlin 26 文件聚合指纹 `8f83c9f61879d73aa0e55ed5effc4d0f861ba64aa7279416eade6f319de22434`、冻结标注 `d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7` 均未变。

## 固定 Swift 回归集

冻结目录：`experiments/code_index/swift-regression-2026-12-18/`

- 仓库：`peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode`；完整 commit：`fb589b1ed0086f9cf06e3febe4b1e79d061b042f`；原始 ref：`0.4.91`；快照来源：`gitlab-api-archive`。
- 11 个 `.swift` 文件全部冻结，逐文件 SHA-256 与行数记录在 `manifest.json`；`manifest.json` SHA-256：`69c510e221eed8af0bcdc77c7ab7eaddd1c8382226c32ab9ede26caa5bd3def7`。
- 标签 SHA-256：`94a2d913969b091d79c3932a44204a0119a5602cbc1b993d9346e6e0219c83d9`；问题文件 SHA-256：`d62b299d6c4dad598f8ba35013d906f58c0c83eb3638a88b374285f6e08e6d07`（规范问题哈希 `5b4f9acc866fdc9ab3c0c89839b391eea81dbbec3bd53f31267d627816e293b2`）。
- 所有 11 文件均标记 `used_in_development=true`，已用于 2026-12-16 Swift snapshot audit 和 2026-12-17 Swift extension navigation audit；因此这里只是**固定版本回归集，不是独立 holdout**。
- 标签包含 6 个问题；真实 `cell.setMode(...)` 12 处（行 533、537、543、550、560、567、570、574、578、583、586、589）全部纳入虚方法候选，无确定目标。

## 最终配对结果

最终配对目录：`experiments/code_index/swift-paired-2026-12-18-reviewed/`（保留早期 `swift-paired-2026-12-18/` 与 `swift-paired-2026-12-18-final/`；reviewed 目录使用审查修复后的代码哈希）。

文本与内置使用同一 11 文件临时副本、相同问题、direction/depth 和预算（32 次工具调用、20 页读取、60,000 canonical-JSON token、90 秒，`tiktoken==0.12.0` / `o200k_base`）。两路均 `complete=true`、`source_unchanged=true`，全部问题 `completed`，无工具失败。

| 方法 | 声明命中 | 确定目标 | 虚方法候选 | 分类错误 | 屏障误连 | 未解析原因命中 | 回读覆盖 | 工具调用 | 读取页 | 总 token | 耗时和 (ms) |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 文本检索（金标调用点检索） | 6/6 | 5/5 | 12/12 | 0 | 0 | 0/4 | 32/32 | 39 | 23 | 19,196 | 89.930 |
| 内置索引（派发分类一致） | 6/6 | 5/5 | 12/12 | 0 | 0 | 4/4 | 29/29 | 48 | 29 | 26,676 | 773.717 |

口径说明：

- 内置索引只有金标分类与返回分类一致时才计命中；`cell.setMode` 12 处均为 `resolution=lexical_candidate`、`dispatch=virtual_candidate`，没有计入确定目标；`classification_mismatch` 和 `false_deterministic` 均为 0。
- 文本检索没有派发分类；其确定/虚方法列仅表示金标类别调用点检索，不代表文本已经证明派发。文本保留 25 个调用候选，其中 5 个未标注词法候选；含尾随闭包的 `makeConstraints` 文本词法投影未返回，故该屏障项为 `not_returned`，不计误连。
- 内置索引 17 个调用候选全部被金标覆盖（未标注 0）；未解析诊断覆盖：裸 `prepareData()`（行 74，`unsupported_bare_call`）、`self.push`（243，`unknown_or_inherited_member`）、`view.addSubview`（92，`unknown_receiver`）、`tableView.snp.makeConstraints`（93，`unsupported_receiver_shape`）；均未进入 `callees`/`locations`。
- 所有返回的声明、调用点与 caller declaration 位置都有源码回读回执；token 是 canonical JSON 工具请求/响应计量，不是模型计费 token。

## 固定快照限制与未覆盖能力

- 固定 11 文件真实集没有模块限定类型、explicit import 冲突或 module conflict 正例；这些形态由 `test_swift_receiver_backend.py` 合成 fixture 测试覆盖，报告不外推真实样本覆盖。
- 不解析 Xcode/SPM/CocoaPods 配置、import 模块到源码的映射、SDK/外部模块、protocol witness/动态派发或继承成员；`Foo.Cell` 等模块限定类型和 import 冲突按设计保守拒绝。
- 不做初始化表达式推断、`as?`/`if let`/`guard let` 类型收窄、泛型、tuple、闭包类型、typealias 或 `self.field` receiver；重载/属性冲突继续阻断。
- 词法候选调度可能因注释/字符串产生额外候选或保守拒绝；解析失败、预算耗尽显示 `scan.parse_errors`/`scan.limited`，不当作无竞争证明。
- 本结果仅说明固定回归集与合成矩阵内的行为，不代表全仓召回、运行时派发或独立 holdout 泛化能力。

## 审查状态

独立只读审查发现 7 项问题，均已按 RED→GREEN 修复并重新验证：

1. 复合模式（tuple for/let/catch/switch、多绑定 `let a=1, cell=2`）未识别导致回退外层类型；已修正模式绑定名提取并阻断，禁止多绑定任意取名。
2. `while let`/`while case let` 遮蔽缺失；已按 `if let`/`guard let` 同规则阻断。
3. 外层类型内嵌套类型及局部类型遮蔽：补充外层类型 body 嵌套类型检测；局部类型仅按调用前可见范围阻断，调用之后声明的局部类型不再误阻断合法调用。
4. 跨文件显式 import 类型与本地类型冲突：汇总同源集合显式 import 候选并在 AST 确认后返回 `module_conflict`。
5. 多层 optional（如 `Cell??`）：只允许一层可选包装，多层按 `unsupported_type_syntax` 拒绝。
6. 嵌套 lambda 参数错误阻断外层闭包调用：只读取当前 lambda 的参数，不扫描嵌套 lambda。
7. 配对完整性与哈希校验：评分器校验 runner/library/实现/manifest/labels/questions 哈希，拒绝非 `completed` 或存在 failures 的题目；runner 仅在全部题目完成时标记 `complete=true`。审查前旧目录保留，当前 `swift-paired-2026-12-18-reviewed/` 与审查修复后代码哈希一致。

本轮修复后的验证：Swift 新旧测试 131 passed；完整测试 1014 passed；Ruff 与 `git diff --check` 通过；最终 reviewed 配对两路 `complete=true`、`source_unchanged=true`、无 failures、回读全覆盖。审查修复后未做第二轮独立复审，不以作者验证替代用户验收。
