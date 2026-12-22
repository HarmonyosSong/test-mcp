# 多语言内置源码索引与导航检查（2026-12-18）

## 范围与保护约束

语言：ArkTS、Java、Kotlin、Swift、Objective-C / Objective-C++。

能力口径：内置索引的声明定位（outline）、调用边（outbound / inbound）、跨文件解析与负例。文本检索结果不作为内置 AST 能力证据。调用边是保守的源码候选，不等于运行时 dispatch 证明。

保护约束：不修改 Kotlin r2 冻结样本，不覆盖任何评测原始记录，不按样本路径或行号添加实现特判，不提交代码。

- 检查前冻结标注 SHA-256：`d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`。
- 检查前 26 个 Kotlin r2 原始及交付文件的聚合保护指纹：`8f83c9f61879d73aa0e55ed5effc4d0f861ba64aa7279416eade6f319de22434`。

## 现有测试基线与最终规模

- 检查前完整 MCP 与代码索引评测：840 passed。
- 检查前语言关键字筛选（`arkts or java or kotlin or swift or objc or objective`）：126 passed，688 deselected。
- 检查前核心索引测试文件：472 passed。
- 新增 12 项测试后，核心索引及原生审查测试：492 passed。
- 五个直接改动的语言测试文件（`test_import_callers.py`、`test_java_backend.py`、`test_kotlin_backend.py`、`test_swift_backend.py`、`test_objc_backend.py`）：190 passed。
- 首轮交付完整 MCP 与代码索引评测：852 passed。
- 用户审核提出两类 Objective-C 反例后，新增 10 个测试用例（原 1 个竞争实现用例扩展为 8 个，另增参数、实例变量遮蔽各 1 个，净增 9 个）。
- 第一轮审核修复后完整 MCP 与代码索引评测：861 passed。
- 第二轮审核修正 1 个无效实例变量夹具，并新增父类、导入头文件 2 个双向反例。
- 第二轮审核修复后完整 MCP 与代码索引评测：863 passed。
- 第三轮审核新增 include guard、条件编译、声明注释、解析失败、预算耗尽 5 个双向用例，并补充“父类声明未命中”1 个保守阻断用例。
- 第三轮审核修复后完整 MCP 与代码索引评测：869 passed。
- 第四轮审核新增条件编译内全局变量、头文件 `extern`、caller/callee 条件编译内竞争 category 共 4 个双向反例。
- **第四轮审核修复后完整 MCP 与代码索引评测：873 passed**。
- 第四轮审核修复后 Ruff：All checks passed。
- Java 跨文件节点新增项目级解析、双向两跳、真实源码配对及协议测试后，focused Java + native：64 passed。
- **Java 跨文件节点完整 MCP 与代码索引评测：911 passed**；相关实现、测试和配对脚本 Ruff：All checks passed。
- Swift 同源集模块模型与显式 receiver 节点新增项目解析、遮蔽/可见性、真实固定源码配对及协议测试后，完整 MCP 与代码索引评测：**1014 passed**；相关实现、测试和配对脚本 Ruff：All checks passed。

> 测试数量只说明执行规模；具体能力以下述测试名称和行为断言为准。

## 语言覆盖矩阵

| 语言 | 声明定位 / outline | outbound / inbound 调用边 | 跨文件解析 | 负例与阻断 |
| --- | --- | --- | --- | --- |
| ArkTS / TS | 函数、class/struct 方法、static、namespace、arrow 字段、字段初始化器、ArkUI component | 本地与跨文件双向、两跳、receiver、factory、component bridge | 相对路径、显式扩展名、目录 `index.ts` / **`index.ets`**、named/default/alias、`.js`→`.ts` 提示、OHPM named/star re-export、subpath | 遮蔽、间接调用、错误导出/模块、重复 alias、非 public namespace、union receiver、optional receiver、工厂签名、回调作用域、错误 parse、并存目录索引歧义 |
| Java | class/interface/enum/record、constructor、匿名类方法 | 同文件 `this`/unqualified、匿名类词法外层候选；同 package、显式/static import、明确类型 receiver 的双向两跳；确定目标与 virtual candidate 分账 | 词法声明索引定位候选、AST 按需解析；单类型 import、单成员/星号 static import、参数/局部/字段类型、`new Type()`、一层 singleton 返回类型；复用共享 parse cache/budget | 同名全限定类型、import 冲突、变量/字段/未知继承遮蔽、不可见成员、overload/arity/varargs、继承、lambda、错误 parse、预算耗尽；未知继承不当作无竞争 |
| Kotlin | 顶层函数、class/object、companion、interface、enum、`.kt` / `.kts`、重载调用者 | 本地、同类、object/companion、跨文件双向及两跳 | 同 package、显式 import/alias、star import、对象成员、companion instance chain、`.kts` 同包调用 | 私有声明、扩展函数、重载歧义、重复 alias、package/classifier/property/参数遮蔽、继承屏障、错误 receiver、lambda/object scope、未解析声明屏障 |
| Swift | 顶层函数、class/struct、**actor/enum**、static、简单 extension、重载 caller 仍扫描；protocol 不进入 callable outline | 同 owner `self`、同/跨文件 extension、**显式类型实例 receiver 双向两跳**；确定目标与 virtual candidate 分账 | **同源集合内唯一顶层具体类型 + 简单 extension**；不解析 import/SDK/module 图，模块限定类型和 import 冲突保守拒绝 | for-in/catch/switch/捕获列表遮蔽、显式类型证据、module conflict/无模块限定类型、未知/继承成员、overload、property 冲突、static/instance、private/fileprivate 类型/extension/member 有效可见性、条件编译、错误 parse、预算耗尽 |
| Objective-C | `@implementation` 中实例/类方法，完整 selector（含 unnamed component） | 同文件 `[self ...]`；**AST 证明唯一实现的 `[Class ...]`，双向**；类/实例 method kind 区分 | 不做头文件 import 语义解析；其他 `.m/.mm` 用于唯一实现调度、竞争阻断及类消息 caller 查找；同 owner `.h/.m/.mm` 声明与已知父类链用于实例变量遮蔽检查，递归处理预处理包装；头文件文件作用域变量作为保守遮蔽候选 | 同/跨文件及预处理内重复 implementation/category、self 重赋值、局部/方法参数/同类及父类实例变量/导入头文件/include guard/条件编译/声明注释/条件编译全局变量/头文件 extern/文件级 receiver 遮蔽、声明未命中、解析失败、预算耗尽、错误 parse |
| Objective-C++ | `.mm` outline；含 C++ 错误恢复时保留 outline-only | **干净 `.mm` 的跨文件类消息双向边已有正例** | 同 Objective-C；有界 AST parse，不由词法匹配直接建边 | self 重赋值、同名局部 receiver、竞争 implementation；C++ 错误恢复不升级为调用边 |

## 各语言测试依据、发现与修复

### ArkTS / TypeScript

现有依据：

- `test_import_callers.py`：named import、真实调用位置、两跳、导出唯一性、遮蔽/假调用、ArkUI callback、参数上下文和 parse budget。
- `test_receiver_callers.py`：bound field、lexical this、factory return、组件事件桥和双向 receiver 导航。
- `test_package_routes.py`：OHPM 显式路由、named/star re-export、subpath、缓存失效和歧义。
- `test_builtin_index.py`：本地/静态/默认导出/namespace/继承、初始化器、组件回调、分页与容量。

新增：

- `test_relative_ets_index_resolves_two_hops`：目录 `index.ets` 的两跳 inbound。
- `test_relative_ets_index_competing_typescript_index_is_ambiguous`：`index.ets` 与 `index.ts` 并存时不返回调用边。

发现：两项均直接通过，锁定已有行为；无需实现修复。

### Java

现有依据：`test_java_backend.py` 覆盖 class/interface/enum/record、constructor、匿名类、this/unqualified、virtual candidate、overload/inheritance/lambda/parse 等；`test_native_index_review.py` 另有后端 outline 与双向集成。

新增：

- `test_constructor_is_a_callable_caller`：构造器中的 `this.target()` 连到唯一 static target。
- `test_static_callers_reject_this_and_instance_targets`：static caller 的 `this.target()` 及对实例方法的裸调用均不连边。

发现：两项均直接通过。此前 Java 跨文件调用不是“测试遗漏”，而是当时适配层明确不支持的架构边界；未用样本特判伪装跨文件能力。

后续 Java 跨文件节点（详细证据见 `JAVA-CROSSFILE-EVAL-2026-12-18.md`）：

- 核心同 package、显式/static import、明确 receiver 和两跳正例实现前 9 failed，完成后建立统一 `java_project_calls` 项目边，后端双向与 depth=2 共用该边集合。
- 增加同名类型、遮蔽、可见性、重载/arity/varargs、继承、parse failure、精确预算耗尽及无关文件不耗预算测试；额外以 RED→GREEN 修复星号 static import 忽略未解析竞争 owner、接口隐式 public 成员两点。
- 固定 9 文件真实回归集，7 题同预算配对。最终内置索引声明 7/7、确定目标 11/11、虚方法候选 7/7、候选位置回读 41/41；真实跨文件 depth=2 四条边全部命中，两个未知继承屏障均未误连。
- 文本策略调用候选同样 18/18，但保留 73 个未标注词法候选，不计算整体精确率；其声明 6/7 仅因 `@SuppressLint` 节点行与方法签名行的口径差异。
- 独立只读审查发现 catch/增强 for receiver 和嵌套/局部类型 import 遮蔽两个 Important，以及 trace 非虚 lexical candidate 误标 deterministic；均完成 RED→GREEN，并在新目录重新配对。次要延期项及未做第二轮独立复审的事实见 Java 总结。
- 完整回归 911 passed，Kotlin 26 文件及冻结标注指纹不变。独立代码审查和用户验收分别记录，不以测试数量替代审核。

### Kotlin

现有依据：`test_builtin_index.py` 的 `test_kotlin_ast_*`、大快照与候选排序；`test_kotlin_backend.py` 的 object、显式/star import、同类/companion、双向 trace 和负例；`test_kotlin_r2_eval.py` 只作固定样本配对证据，未修改其原始记录。

新增：

- `test_kotlin_script_cross_file_calls_and_shadowed_negative`：`.kts` 声明、跨文件双向调用及参数遮蔽负例。
- `test_kotlin_interface_and_enum_sibling_calls`（两个参数变体）：interface/enum outline 与同类裸调用。

发现：`.kts` 直接通过。interface/enum 初次失败由 fixture 在同一行结束最后成员触发 grammar `MISSING _class_member_semi`；改为合法换行后通过，未修改产品实现，未把语法 fixture 问题误报为索引缺陷。

### Swift

现有依据：`test_swift_backend.py` 覆盖顶层函数、class/struct、static、closure、overload、extension 跨文件双向、同模块竞争、private/fileprivate 和 parse；`test_native_index_review.py` 覆盖 callable property 与重载冲突。

新增节点依据（详见 `docs/superpowers/specs/2026-12-18-swift-module-receiver-design.md` 与 `experiments/code_index/SWIFT-MODULE-RECEIVER-EVAL-2026-12-18.md`）：

- `test_swift_receiver_backend.py` 覆盖 72 项设计矩阵：同源集/import 边界、显式类型 receiver（参数/局部/属性/`as!`/一层 optional）、双向共享图、诊断字段与预算，以及本轮审核新增的 for-in/catch/switch/捕获列表遮蔽（禁止回退）和 `private`/`fileprivate` 类型、extension、成员有效可见性（显式成员级别优先、private extension 默认成员按 fileprivate 处理）。
- 修复重载 caller 方法体漏扫；真实 `cell.setMode` 12 处全部作为虚方法候选命中，不误记确定目标。
- 固定 commit `fb589b1ed0086f9cf06e3febe4b1e79d061b042f` 的 11 个 Swift 文件、6 个问题冻结；所有文件已用于 2026-12-16/17 Swift 审计，只作为固定版本回归集，不是独立 holdout。文本/内置同范围同预算：内置声明 6/6、确定目标 5/5、虚方法候选 12/12、分类错误 0、屏障误连 0、未解析原因命中 4/4、候选回读 29/29。
- 完整回归 1014 passed；Ruff 与 `git diff --check` 通过；Kotlin 冻结标注/26 文件聚合指纹和既有 Swift 历史 JSON 未变。独立审查 7 项 Critical/Important 已按 RED→GREEN 修复并重跑配对；未做第二轮独立复审。
- 剩余边界：不解析 Swift module/import 源码映射、SDK/外部模块、protocol dispatch、通用类型推断或继承成员；条件编译和语法/预算不足保守拒绝。

### Objective-C / Objective-C++

现有依据：完整 selector 与 method kind、预处理器、重复 implementation、self 重赋值、`.mm` C++ 语法 outline 恢复。

首轮新增与修复：

- `test_objcpp_cross_file_class_message_resolves_class_selector`：`.mm` 中 `[Sink write]` 从 `Page.+refresh` 连到唯一 `Sink.+write`，inbound 反向命中；同名实例方法不被误选；`id Sink = self` 的局部遮蔽不连边。该正例在实现前为 RED（outbound 为空），修复后转 GREEN；本轮修复后仍保留并通过。
- `test_objc_class_message_rejects_file_scope_receiver_shadow`：文件级 `id Sink` 遮蔽不得误连类方法。该反例在作者自审中复现，补充文件作用域检查后转 GREEN。
- 强化既有 `test_objcxx_implementation_survives_cpp_syntax`：含 C++ 错误恢复的 `.mm` 保留 outline，但 `[self send]` 不生成调用边。

原始根因：旧 `_objc_calls` 只解析目标文件，且 receiver 仅接受 `self`，所以声明可定位而跨文件类消息必为空。首轮实现用词法匹配调度 AST parse，保留 self 调用规则，并增加唯一实现和 receiver 遮蔽检查。

#### 用户审核暂不通过后的修复

用户独立复现并指出：

1. **P1：方法参数、实例变量遮蔽仍误连。** `+ (void)refresh:(id)Sink { [Sink write]; }` 和 `@interface Page ... { id Sink; }` 中的 `Sink` 都可能是值而非类，旧检查遗漏 AST `method_parameter` 与 `instance_variable`，导致 outbound、inbound 各产生一条错误边。
2. **P2：“唯一实现”误用文件数证明。** 同一文件内普通 `@implementation Page` 加 `@implementation Page (Extras)`（以及普通重复 implementation）仍被当成唯一实现；caller、callee 两侧都可复现。

新增反例与正例保护：

- `test_objc_class_message_rejects_parameter_receiver_shadow`：方法参数 `Sink` 同时断言 outbound、inbound 均为空。
- `test_objc_class_message_rejects_instance_variable_receiver_shadow`：同类实例变量 `Sink` 同时断言 outbound、inbound 均为空。
- `test_objc_class_message_rejects_competing_ast_implementations`：按 `caller/callee × same_file/cross_file × category/duplicate` 参数化为 8 项，每项同时断言 outbound、inbound 均为空。
- 新增辅助 `_class_message_edges` 统一取得双向结果，避免只检查单一方向；正常 `.mm` 跨文件类消息正例继续验证双向边及 method kind。

RED 证据：上述 10 项审核反例在修复前执行为 **6 failed、4 passed**。失败的是 4 个同文件竞争实现组合、方法参数和实例变量；再次针对这 6 项运行，均明确出现 `assert (1, 1) == (0, 0)`，即双向各一条错误边。4 个跨文件竞争组合被旧的文件数检查偶然挡住，因此修复前通过，但仍纳入 AST 唯一性回归。

实现修复：`mcp_server/src/harmony_repo_mcp/builtin_index.py`

- 将“匹配文件数为 1”替换为 AST 证明：候选文件解析后，统计根节点下同 owner 的 `class_implementation`；只有无解析阻断且总数恰为 1 时才返回 `(path, implementation node)`。
- caller 方法必须实际属于这个唯一 AST implementation 节点，callee 使用同一唯一性证明提取目标定义；category 与普通重复 implementation 都会使数量不为 1，从而放弃连边。
- 词法匹配只排除不可能包含 owner 的文件并调度有界 parse，不直接建边；parse 失败、预算耗尽或 `root.has_error` 均不能证明唯一性，保守放弃。
- receiver 遮蔽检查新增 Objective-C `method_parameter`，以及同类 `class_interface` / `class_implementation` / `class_extension` 内的 `instance_variable`；无法确认 receiver 是类名时不连边。
- 保留 declaration、C 风格 parameter、文件级 declaration 等已有遮蔽检查，以及 `.mm` 含 parse error 时 outline-only 的边界。

GREEN 证据：竞争实现 8 项、参数/实例变量 2 项及正常类消息正例共同运行为 **11 passed, 4 deselected**；完整 Objective-C 与原生索引测试为 **23 passed**；该轮完整 MCP 与代码索引评测为 **861 passed**。

#### 第二轮审核：父类与头文件实例变量

用户再次审核后确认参数遮蔽和 implementation 唯一性修复已通过，但仍暂不通过本轮交付，并指出：

1. **P1：父类及导入头文件中的实例变量仍误连。** 旧实现只检查 caller 当前文件、同一 owner 的实例变量。父类声明 `@protected id Sink` 的子类实例方法，以及 `Page.m` 导入声明了 `id Sink` 的 `Page.h` 后执行 `[Sink write]`，都会产生错误的 `objc_class` outbound 和 inbound。
2. **P2：原实例变量回归夹具无效。** `+refresh` 是类方法，Clang 会报 `instance variable 'Sink' accessed in class method`，不能作为有效实例变量访问反例。

测试修正与新增：

- 将 `test_objc_class_message_rejects_instance_variable_receiver_shadow` 的 caller 改为 **`-refresh`**，双向断言保持不变。
- 新增 `test_objc_class_message_rejects_superclass_instance_variable_receiver_shadow`：`Base` 声明 `@protected id Sink`，`Page : Base` 的 `-refresh` 执行 `[Sink write]`，同时断言 outbound、inbound 为空。
- 新增 `test_objc_class_message_rejects_imported_header_instance_variable_receiver_shadow`：`Page.h` 声明 `id Sink`，`Page.m` 导入后在 `-refresh` 中发送消息，同时断言双向为空。
- 保留 `test_objcpp_cross_file_class_message_resolves_class_selector` 正常类消息正例。

RED 证据：只修改测试后运行上述 3 个实例变量反例，结果为 **2 failed、1 passed**。修正后的同文件反例通过；父类、导入头文件两项均明确出现 `assert (1, 1) == (0, 0)`，复现双向误连。

实现修复：

- `mcp_server/src/harmony_repo_mcp/import_callers.py`：共享快照解析器对 `.h` 使用 Objective-C grammar，使头文件检查仍受同一 AST parse cache、budget 和 parse error 约束；不把 C/C++ 错误恢复当作类消息证据。
- `mcp_server/src/harmony_repo_mcp/builtin_index.py`：新增按 owner 缓存的可见实例变量收集。对快照内同 owner 的 `.h/.m/.mm` 声明进行有界 AST 检查，并沿已声明的 `class_interface` 父类链继续检查。
- 不实现完整 import 解析：Objective-C 类名全局可见，因此同 owner 头文件统一作为“可能可见”的保守候选，而非猜测某条 import 是否命中。候选 parse 失败、预算耗尽或 `root.has_error` 时返回未知并放弃类消息边。
- 保留局部 declaration、方法参数、文件级 declaration、AST 唯一 implementation 和唯一 selector 检查；正常类消息正例不变。

GREEN 证据：3 个实例变量反例与正常类消息正例共同运行为 **4 passed, 13 deselected**；Objective-C 与原生索引测试为 **25 passed**；该轮完整 MCP 与代码索引评测为 **863 passed**。

#### 第三轮审核：预处理包装、注释与未知声明

用户第三轮审核确认普通父类、普通头文件反例已通过，但继续暂不通过，并独立复现：

1. include guard 将 `@interface Page { id Sink; }` 包在 `preproc_ifdef` 内，旧实现只遍历根节点直接子节点，漏掉声明。
2. `@interface /* declaration */ Page` 在关键字与 owner 之间有合法注释，旧词法筛选要求空白直接连接类名，整个头文件未进入 AST 检查。
3. 两种有效源码都在 `-refresh` 中产生一条错误 outbound 和一条错误 inbound。用户同时要求：未命中声明不能作为“不存在遮蔽”的证明，解析失败、预算耗尽也必须双向阻断。

测试补充：

- `test_objc_class_message_rejects_header_declaration_forms` 参数化为 `include_guard`、`conditional_compilation`、`declaration_comment` 3 项；每项均断言 outbound、inbound 为空。条件编译夹具使用 `#if 1` 的实例变量分支及 `#else` 的无实例变量分支，检查所有 AST 包装分支。
- `test_objc_class_message_rejects_header_parse_failure`：无效头文件双向均无边，并分别断言 `parse_errors == 1`。
- `test_objc_class_message_rejects_header_parse_budget_exhaustion`：outbound 在已解析 `Page.m` 后将 `MAX_FILES` 设为 1，inbound 在已解析 `Sink.m`、`Page.m` 后设为 2，确保预算恰好卡到头文件；除双向无边外，分别断言 `parsed_files == 1/2` 和 `limited`，避免因 caller/callee 未解析而假通过。
- `test_objc_class_message_rejects_unresolved_superclass_declaration`：`Page : ExternalBase` 的父类声明不在快照中，不能把未命中当作无遮蔽，双向均不得连边。
- 保留既有父类、普通头文件、同文件实例变量反例和正常 `.mm` 类消息正例。

RED 证据：首轮执行用户要求的 5 个用例为 **3 failed、2 passed**。include guard、条件编译、声明注释 3 项均明确出现 `assert (1, 1) == (0, 0)`；解析失败和预算耗尽 2 项在修复前已通过，属于对既有保守行为的锁定，未伪报为新增 RED。未知父类用例另外通过临时移除“声明未命中即阻断”分支观察到 `(1, 1)` 失败，恢复分支后转绿。

实现修复：`mcp_server/src/harmony_repo_mcp/builtin_index.py`

- 词法候选分别匹配 `@interface/@implementation` 关键字与 owner 词边界，不再要求二者之间只能是空白，因此合法注释不会绕过候选调度。词法命中仍只用于调度，不直接建边。
- 用递归 `_nodes(candidate_root)` 替代根节点直接子节点遍历，处理 `preproc_ifdef`、`preproc_if` 等包装内的类声明。
- 每个 owner/父类都记录是否实际找到 AST 声明；未找到时返回未知并放弃类消息边。`NSObject`、`NSProxy` 作为无快照声明时的已知根类例外；若快照中存在其声明，仍正常解析检查。
- parse 失败、`root.has_error`、文件数或字节预算耗尽均返回未知；缓存同时保存成功结果与阻断结果，避免同一请求重复扫描。

GREEN 证据：本轮反例、既有实例变量反例及正常正例共同运行为 **10 passed, 13 deselected**；Objective-C 与原生索引测试为 **31 passed**；该轮完整 MCP 与代码索引评测为 **869 passed**。

#### 第四轮审核：文件作用域变量与预处理内竞争实现

用户第四轮审核确认第三轮指定反例已修复，但继续暂不通过，并独立复现两类遗漏：

1. **P1：全局变量遮蔽检查不完整。** 当前文件 `#if 1 ... id Sink; ... #endif` 中的全局声明因只检查根节点直接子节点而漏掉；导入头文件中的 `extern id Sink;` 也完全未进入检查。两种有效源码均产生一条错误 outbound 和一条错误 inbound。
2. **P2：唯一实现检查仍漏预处理包装。** `unique_implementation` 仍使用 `candidate_root.named_children`，caller 或 callee 的竞争 category 放进 `#if 1` 后未被计数，违反“竞争实现即放弃连边”的既有规则。

新增双向测试：

- `test_objc_class_message_rejects_conditional_global_receiver_shadow`：caller 当前文件的条件编译分支声明 `id Sink`，outbound、inbound 均为空。
- `test_objc_class_message_rejects_imported_header_extern_receiver_shadow`：`Globals.h` 声明 `extern id Sink;`，`Page.m` 导入后在 `-refresh` 中发送消息，双向均为空。
- `test_objc_class_message_rejects_conditional_competing_implementation`：参数化 caller/callee 两侧，将竞争 category 包在 `#if 1` 中，双向均为空。
- 保留正常 `.mm` 类消息正例、既有 header parse failure 和精确的 header parse budget 断言。

RED 证据：上述 4 项在修复前为 **4 failed, 23 deselected**，每项均明确出现 `assert (1, 1) == (0, 0)`，证明双向误连。

实现修复：`mcp_server/src/harmony_repo_mcp/builtin_index.py`

- `unique_implementation` 改用递归 `_nodes(candidate_root)`，与实例变量收集一致，预处理包装内的普通 implementation/category 都计入唯一性证明。
- 新增 `has_file_scope_declaration`：递归查找预处理包装内的 `declaration`，同时向祖先节点确认其位于 `translation_unit`，排除方法、函数、类、block 内的局部声明，避免把其他方法的同名局部变量误当全局遮蔽。
- 新增按 receiver 缓存的 `header_global_shadow`：所有含 receiver 词边界的 `.h` 都作为可能经 import 可见的保守候选，不要求实现完整 import 图；AST 中的文件作用域同名声明形成阻断。
- 当前 caller 文件和头文件使用相同的文件作用域判定；头文件候选 parse 失败、`has_error` 或预算耗尽时按未知处理并放弃边。
- 不求值预处理条件：任一可解析分支中的竞争实现或同名全局声明都保守阻断，不把 `#if 1` 特判为产品逻辑。

GREEN 证据：4 个新反例、正常正例及解析失败/预算耗尽保护共同运行为 **7 passed, 20 deselected**；Objective-C 与原生索引测试为 **35 passed**；最终完整 MCP 与代码索引评测为 **873 passed**。

## 最终验证命令

```bash
uv run --project mcp_server pytest -q \
  mcp_server/tests/test_builtin_index.py \
  mcp_server/tests/test_import_callers.py \
  mcp_server/tests/test_receiver_callers.py \
  mcp_server/tests/test_java_backend.py \
  mcp_server/tests/test_kotlin_backend.py \
  mcp_server/tests/test_swift_backend.py \
  mcp_server/tests/test_objc_backend.py \
  mcp_server/tests/test_native_index_review.py
# 首轮核心索引及原生审查测试：492 passed（审核新增反例前）

uv run --project mcp_server pytest -q \
  mcp_server/tests/test_objc_backend.py \
  -k 'competing_ast_implementations or parameter_receiver_shadow or instance_variable_receiver_shadow or objcpp_cross_file_class_message_resolves_class_selector'
# 第一轮审核修复后：11 passed, 4 deselected

uv run --project mcp_server pytest -q \
  mcp_server/tests/test_objc_backend.py \
  -k 'instance_variable_receiver_shadow or objcpp_cross_file_class_message_resolves_class_selector'
# 第二轮审核修复后：4 passed, 13 deselected

uv run --project mcp_server pytest -q \
  mcp_server/tests/test_objc_backend.py \
  -k 'header_declaration_forms or header_parse_failure or header_parse_budget_exhaustion or unresolved_superclass_declaration or instance_variable_receiver_shadow or objcpp_cross_file_class_message_resolves_class_selector'
# 第三轮审核修复后：10 passed, 13 deselected

uv run --project mcp_server pytest -q \
  mcp_server/tests/test_objc_backend.py \
  -k 'conditional_global_receiver_shadow or imported_header_extern_receiver_shadow or conditional_competing_implementation or header_parse_failure or header_parse_budget_exhaustion or objcpp_cross_file_class_message_resolves_class_selector'
# 第四轮审核修复后：7 passed, 20 deselected

uv run --project mcp_server pytest -q \
  mcp_server/tests/test_objc_backend.py \
  mcp_server/tests/test_native_index_review.py
# 第四轮审核修复后：35 passed

uv run --with tiktoken==0.12.0 --project mcp_server \
  pytest -q mcp_server/tests experiments/code_index/tests
# 第四轮审核修复后：873 passed

uv run --project mcp_server ruff check \
  mcp_server/src/harmony_repo_mcp/builtin_index.py \
  mcp_server/src/harmony_repo_mcp/import_callers.py \
  mcp_server/tests/test_objc_backend.py \
  mcp_server/tests/test_java_backend.py \
  mcp_server/tests/test_kotlin_backend.py \
  mcp_server/tests/test_swift_backend.py \
  mcp_server/tests/test_import_callers.py \
  mcp_server/tests/test_native_index_review.py
# All checks passed

uv run --project mcp_server pytest -q \
  mcp_server/tests/test_java_backend.py \
  mcp_server/tests/test_native_index_review.py
# Java 跨文件节点：64 passed

uv run --with tiktoken==0.12.0 --project mcp_server \
  pytest -q mcp_server/tests experiments/code_index/tests
# Java 跨文件节点：911 passed

uv run --with tiktoken==0.12.0 --project mcp_server \
  python -I experiments/code_index/run_java_r2_eval.py run \
  --labels experiments/code_index/java-regression-2026-12-18/java-regression-labels.json \
  --output-dir experiments/code_index/java-paired-2026-12-18-review-fixed

uv run --with tiktoken==0.12.0 --project mcp_server \
  python -I experiments/code_index/score_java_r2_eval.py score \
  --labels experiments/code_index/java-regression-2026-12-18/java-regression-labels.json \
  --run-dir experiments/code_index/java-paired-2026-12-18-review-fixed
# 最终目录已存在；复核时读取 raw/scores，不覆盖重跑
```

审查说明：首轮独立只读审查任务运行约十分钟仍未形成实质结论，只返回准备语句，已停止，**不能记作独立审查通过**。随后作者按完整 diff 自审，额外复现并修复文件级 `id Sink` 误连，但该自审不完整。用户第一轮审核给出“暂不通过”，独立复现方法参数/实例变量遮蔽及同文件竞争实现；第一轮修复完成 RED→GREEN、双向断言、AST 唯一性和完整回归。用户第二轮审核确认上述两项修复通过，同时再次给出“暂不通过”，发现父类/导入头文件实例变量双向误连及无效类方法夹具。第二轮按有效实例方法反例完成修复。用户第三轮审核确认普通父类和普通头文件已通过，又发现 include guard、条件包装及声明注释遗漏，并要求声明未命中、解析失败和预算耗尽均不得作为安全证明。第三轮完成对应修复。用户第四轮审核确认指定反例已通过，又发现条件编译内全局变量、头文件 `extern` 及预处理内竞争 implementation 遗漏。本轮完成第四轮 RED→GREEN，并复核正常正例和预算保护。所有结果仍只是实现与自动化测试证据，**不宣称已获独立审核通过**，继续等待用户审核。

## Kotlin r2 冻结与历史文件保护复核

冻结标注 SHA-256：`d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`。

26 个历史文件的聚合指纹：`8f83c9f61879d73aa0e55ed5effc4d0f861ba64aa7279416eade6f319de22434`。聚合算法为：

1. 以 `experiments/code_index` 为 root，递归匹配 `kotlin-r2-paired-2026-12-17*/**/*`，只保留文件并按完整相对路径排序。
2. 每个文件计算原始字节的 SHA-256；逐文件记录编码为 `相对 POSIX 路径 + NUL + 64 位小写十六进制 digest + LF`。
3. 按排序顺序拼接 26 条记录，对拼接结果的 UTF-8 字节再计算 SHA-256，得到聚合指纹。冻结标注文件不参与该聚合，单独计算哈希。

可用以下命令同时打印逐文件清单、文件数、聚合指纹和冻结标注哈希：

```bash
uv run --project mcp_server python -I - <<'PY'
import hashlib
from pathlib import Path

root = Path('experiments/code_index')
paths = sorted(
    p for p in root.glob('kotlin-r2-paired-2026-12-17*/**/*') if p.is_file()
)
rows = [
    (p.relative_to(root).as_posix(), hashlib.sha256(p.read_bytes()).hexdigest())
    for p in paths
]
manifest = ''.join(f'{path}\0{digest}\n' for path, digest in rows)
for path, digest in rows:
    print(f'{digest}  {path}')
print('files=', len(rows))
print('aggregate_sha256=', hashlib.sha256(manifest.encode()).hexdigest())
print(
    'frozen_label_sha256=',
    hashlib.sha256(
        (root / 'kotlin-sample-labels-2026-12-17-r2.json').read_bytes()
    ).hexdigest(),
)
PY
```

本轮实际输出为 `files= 26`，两个最终哈希均与上述保护值一致。逐文件清单：

```text
11263918fb15ee5e29d4714fd1621944c5a5d8ea00cf895605b3faf023fbc7fa  kotlin-r2-paired-2026-12-17/REPORT.md
abdceae567fe288aca9cf763668ab792e0b24dab6f2680a78a253d2bc27dd8f4  kotlin-r2-paired-2026-12-17/SELF-REVIEW.md
2b40d7cc853f2c2c790bfdd83134fcf10287c69ac278934b997e593c73cc9d77  kotlin-r2-paired-2026-12-17/questions.json
a125efbdaf44e93d5828daa33a56aef9735acdc579fdfad58832c97ed386ac81  kotlin-r2-paired-2026-12-17/raw-builtin.json
b3fa1a753f2588bb92d5e9c89457571b80dc9d82d7e4db3200b2ce2965e849a1  kotlin-r2-paired-2026-12-17/raw-text.json
bf741a4de405b526bfab135e9abc1d3fe4f6d50ec7b17488cb8229987ae325d7  kotlin-r2-paired-2026-12-17/run-config.json
a9b71141ba9ecf80601aba1380048340eaca47a689a66e83a0bdf6e49443f85e  kotlin-r2-paired-2026-12-17/scores.json
77d587665e4afeb2a7cd33cd12954139df9ed10be8bcf4fcee1237dfe1262667  kotlin-r2-paired-2026-12-17-fixed-runner-baseline/REPORT.md
2b40d7cc853f2c2c790bfdd83134fcf10287c69ac278934b997e593c73cc9d77  kotlin-r2-paired-2026-12-17-fixed-runner-baseline/questions.json
07a98d5a381eb20b7866e8b0ea76da718410c90a414756a6988eb4b7375253b4  kotlin-r2-paired-2026-12-17-fixed-runner-baseline/raw-builtin.json
5795023c5e30267f9bcb6dd9e817871672f2c7ab4434f0b7c2ac2f4e39492fb6  kotlin-r2-paired-2026-12-17-fixed-runner-baseline/raw-text.json
455b00e6d9416a8ef3a4dc5c32695aa77a426e5d033235c4da7f1f8325177adc  kotlin-r2-paired-2026-12-17-fixed-runner-baseline/run-config.json
32471d1817c8aadc1e1e7fd2a60d3e057529e37106a7e007c902dcfd50f049ee  kotlin-r2-paired-2026-12-17-fixed-runner-baseline/scores.json
619288fde8122d532ad34b339025a7eb5fb576683c7a4e0a220297a510e49f24  kotlin-r2-paired-2026-12-17-index-fix/REPORT.md
2b40d7cc853f2c2c790bfdd83134fcf10287c69ac278934b997e593c73cc9d77  kotlin-r2-paired-2026-12-17-index-fix/questions.json
9f85021b4bf87f202ff43234152db35f71c8a5db7912826266dd57878e9a2b6b  kotlin-r2-paired-2026-12-17-index-fix/raw-builtin.json
c526cb1146373fbd267d638636c10fef3b264e943cde5a01e769c8b31a71417f  kotlin-r2-paired-2026-12-17-index-fix/raw-text.json
bb0c8ca41434970e3badf86a00b49d99ef3689027c1c6e846e0cb1b8a7fa6226  kotlin-r2-paired-2026-12-17-index-fix/run-config.json
ee7c2e54c7014025e6fa0688e8af080f1329209ab8d525eb18493944d1839a6e  kotlin-r2-paired-2026-12-17-index-fix/scores.json
02200d68824194217d228fa9cf480b01cea30ab7da877a27ef96be7d8927ab43  kotlin-r2-paired-2026-12-17-index-fix-final/INDEX-FIX-CLOSURE.md
9074989e3a590ad3e192315534baeda04cd654fd5f75f3d5336c056c62b1190b  kotlin-r2-paired-2026-12-17-index-fix-final/REPORT.md
2b40d7cc853f2c2c790bfdd83134fcf10287c69ac278934b997e593c73cc9d77  kotlin-r2-paired-2026-12-17-index-fix-final/questions.json
1a3e009ff36483c9511677cbf1acbf4c613a2404c94e28dc7dd70e82b5e4ea87  kotlin-r2-paired-2026-12-17-index-fix-final/raw-builtin.json
71da9d509c5317d18c59f6fca4cf35cc061c9aacc4ecd74daa765b71c7296dab  kotlin-r2-paired-2026-12-17-index-fix-final/raw-text.json
c788c74b5086822b595d730aed4069be01baf8e4ab53c90730ecc7fb9419d916  kotlin-r2-paired-2026-12-17-index-fix-final/run-config.json
b90849a743b3e0a5e744cc33c3bfc418a8ff2e38d27cb372f07dd866a46c2850  kotlin-r2-paired-2026-12-17-index-fix-final/scores.json
```

`git diff --check` 无输出。

## 未覆盖边界与待办清单

### P1：需要单独设计，不能用局部样本补丁替代

- **Objective-C 实例消息与 C++ caller**：除 `self` 外的实例 receiver 需要类型证据；C++ free function 不在 callable owner 模型中。不能仅按 receiver 文本连边。
- Swift 模块/import 图、跨模块源码解析和 protocol/动态派发仍不在当前节点范围，见 P2。

### P2：保守解析仍可能漏召

- Java：不做完整重载、varargs、泛型、外部 SDK/JDK 或运行时 dispatch；未知继承方法/字段遮蔽会继续阻断 static import 和类型 receiver。通配类型 import、lambda 新解析和多段返回类型链未覆盖。词法候选可能保守拒绝，预算不完整必须看 `scan.limited`。
- ArkTS：目录模块候选只列小写 `index.ets`；大写 `Index.ets` 目录导入、更多 OHPM 出口形状及跨模块类型 receiver 仍需单独验证。
- Kotlin：类型推断、更多段 receiver、通配符导入提供的 companion instance chain、重载选择仍保守；`.kts` 当前新增证据是同包顶层函数，不覆盖脚本全部语义。
- Swift：采用同源集合假设，不解析 Xcode/SPM/Podfile、外部模块或 import 模块映射；`Foo.Cell` 等模块限定类型和 import 冲突保守拒绝。实例 receiver 仅支持显式类型证据（参数/局部/属性/`as!`/一层 optional），不推断初始化表达式、`as?`/`if let` 分支、泛型、tuple、protocol dispatch 或继承成员；重载/属性冲突继续阻断。未知父类成员、条件编译、预算耗尽和语法错误只保守不建边；模块限定类型与 module conflict 目前仅由合成测试覆盖，固定真实快照没有该类正例。
- Objective-C：类消息要求唯一实现和唯一 selector；注释穿插等未命中调用词法调度的形式可能漏召。实例变量检查覆盖快照内可解析的同 owner 声明及父类链，递归处理预处理包装；已知父类声明未命中、候选无法解析或预算耗尽都会放弃边。但它仍不等价完整 Clang 语义，宏生成的声明、完全未进入快照的同 owner 头文件及外部 SDK 实例变量仍是未覆盖边界。跨文件类消息多跳仍受首跳 caller/callee 候选扫描范围限制，不能宣称完整跨文件两跳图。保守的同名声明遮蔽检查也可能放弃合法边。
- 各语言共享 AST parse budget；超大仓库中的候选排序、预算耗尽和分页仍应以对应语言的大快照测试继续扩展，不能由小 fixture 推断全仓完整性。

### 本次明确不做

- 不重写 Kotlin r2 历史结果，不重新评分冻结样本。
- 不提交代码，不进入最终提交准备，等待用户审核。
