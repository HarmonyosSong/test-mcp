# Java 跨文件调用导航设计

## 目标与边界

在现有内置索引中补齐 Java 项目级直接调用导航：同 package 类型、显式 import、static import，以及具有源码类型证据的 receiver；outbound、inbound 和 depth=2 共用一份边集合。static/private/final 等不会被覆盖的目标计为确定编译期目标，可覆盖实例方法只计为 `virtual_candidate`，不计入确定命中。

本节点不实现完整 Java 语义：不解析外部 SDK/JDK 字节码，不做泛型类型推断、自动装箱、varargs 匹配、完整重载选择或运行时分派证明。lambda 调用、匿名类既有规则保持原有保守行为。重载仍不进入唯一定义表；参数个数不匹配、继承或遮蔽证据不足时不建边。

## 已选方案与取舍

采用方案 1：`java_index.py` 统一项目级解析，`builtin_index.py` 只负责 Symbol 适配和图遍历。候选文件先由原始文本的 package、类型声明和调用名索引定位，再通过共享 `snapshot_parser` 按需做 AST 解析。与全仓 AST 扫描相比，它避免无关文件耗尽预算；与同文件补丁相比，它能让双向和两跳使用完全相同的解析结果。

解析失败、候选声明竞争或预算耗尽均不能解释为“不存在竞争”。词法索引只用于扩大候选集和发现潜在竞争，不作为命中证据；最终边必须来自成功解析的 AST。

## 解析规则

1. **类型定位**：同 package 的简单类型名、显式单类型 import 可以定位顶层类型。相同全限定名重复、显式 import 冲突或候选类型无法解析时不建边。调用点可见的嵌套/局部类型与 import 同名时同样保守阻断，不把 import 目标误当真实类型。通配类型 import 不作为本节点的新增确定能力。
2. **static import**：支持单成员和 `.*` 的裸静态调用；目标必须唯一、可见、静态且参数个数一致。caller 有未知继承链时保留继承优先级屏障，不假设 static import 一定优先。
3. **receiver**：支持类型名静态调用、参数/catch 参数/局部变量/增强 for 变量/字段的显式声明类型、`new Type()`，以及一层具有显式返回类型的 singleton 方法调用链。变量、参数或字段遮蔽类型名时不按类型调用建边；未知继承字段可能遮蔽时同样保守跳过。
4. **成员检查**：目标名称重载、参数个数不一致、varargs、静态/实例上下文不匹配均不建边。private 仅限同一顶层源码作用域，package-private/protected 跨 package 不做无证据放行；owner 不可见时也不建边。
5. **派发分类**：确定边不添加 `dispatch`；可能被覆盖的实例目标添加 `resolution=lexical_candidate` 和 `dispatch=virtual_candidate`。真实评测分别统计确定目标、虚方法候选和人工标注的未解析调用。
6. **继承**：本节点不把未知父类中的方法解析成确定目标，也不枚举子类覆盖。显式 receiver 只在声明类型和遮蔽均可证明时定位编译期目标。

## 有界项目扫描

原始文本建立保守的类型声明索引；调用方候选按目标方法名定位。解析统一调用 `snapshot_parser` 的 `parse(path)`，共享文件数、字节数、缓存、`parse_errors` 和 `limited`。depth=2 的第二轮只扩展第一跳相邻符号的调用名候选；outbound 依赖在解析边时按需加载。

预算内未解析的重复声明会阻断对应目标；因预算未读取的调用点可以缺失，但响应必须标记 `scan.limited`。无关文件不参与 AST 解析，避免把“仓库大”直接变成“Java 不可用”。

## 后端闭环

新增项目级 Java 边入口，保留现有 `java_calls(root, definitions)` 同文件 API 以维持既有单元契约。适配层把边两端所有文件的定义转换为后端 `Symbol`，构建正向和反向索引；现有 depth=2 遍历不再另写 Java 分支。导航 scope 文案改为描述上述有限跨文件能力。

## 测试

先写并观察失败，再实现：

- 同 package、显式 import、单成员/通配 static import 的双向命中。
- 类型名、显式变量类型、对象创建和 singleton 返回类型 receiver。
- outbound/inbound/depth=2 使用同一边集合。
- 同名全限定类型、import 冲突、参数/局部变量/字段/未知继承遮蔽。
- private/package/protected/public 可见性、静态/实例不匹配、重载、arity、varargs 和继承派发。
- caller/callee 解析失败、无关文件不耗预算、精确预算耗尽时 `scan.limited`。
- 既有 Java、Objective-C、Kotlin、Swift 和完整 MCP 回归。

## 真实固定版本回归集

源码固定为 `peiyou_xueersiapp_XesApp/XesApp_Business_Modules` 的 commit `595d4758c34fd5aafc915f384aeda9a095f9761a`。manifest 记录每个文件的来源、SHA-256 和开发使用历史；该快照已参与 Java 开发，因此只称固定版本回归集，不称独立 holdout。

文本检索和内置索引使用同一临时源码副本、问题、工具/读取页/token/时间上限。原始问题、运行配置、两路响应、候选源码回读、评分分开保存；所有返回候选必须有回读回执。单元测试负责证明两跳，真实报告单独说明是否存在可证明的真实两跳链，不用合成链冒充。

## 交付与保护

交付设计、计划、实现、测试、冻结源码与哈希、配对原始记录、评分和剩余限制；更新多语言审核报告。运行 focused、完整 MCP 与 `experiments/code_index/tests`、Ruff、`git diff --check`，复算 Kotlin 冻结标注和 26 文件聚合指纹。本节点不提交 Git commit，不修改 Kotlin r2 冻结交付。
