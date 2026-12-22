# Java 跨文件调用导航与真实源码配对验证（2026-12-18）

## 交付范围

本节点在 `java_index.py` 统一实现有界项目级 Java 调用解析，`builtin_index.py` 只负责跨文件 `Symbol` 适配和既有图遍历。支持：

- 同 package 和显式 import 的类型名静态调用；
- 单成员及 `.*` static import 的裸静态调用；
- 参数、局部变量、字段显式类型，`new Type()`，以及一层显式返回类型的 singleton receiver；
- outbound、inbound 和 depth=2 使用同一份 AST 边；
- 不可覆盖目标作为确定编译期目标，可覆盖实例目标标记 `dispatch=virtual_candidate`；
- 同名全限定类型、import 冲突、变量/字段/未知继承遮蔽、不可见成员、重载、arity、varargs 和未知继承屏障保守不连边；
- 词法声明索引定位候选，AST 按需解析并复用 `snapshot_parser` 缓存、文件/字节预算、`parse_errors` 和 `limited`。

既有同文件 `java_calls(root, definitions)` API 保留。Objective-C 已验收修复和 Kotlin 历史交付未回滚。

## 自动化证据

核心跨文件正例在实现前为 9 failed，失败原因均为当前后端没有跨文件边。实现后补齐负例、真实语义自查和预算测试：

- Java + native focused：64 passed；
- 完整 `mcp_server/tests` + `experiments/code_index/tests`：911 passed；
- 相关实现、测试及 Java 配对脚本 Ruff：All checks passed；
- `git diff --check`：无输出。

额外 RED→GREEN 固定了两个自查问题：通配 static import 不得忽略重复/无法解析的竞争 owner；`public interface` 静态成员省略 `public` 时仍为公开成员。解析失败和精确预算耗尽测试同时断言 `scan` 标记，避免把空结果当作安全证明。

## 固定版本真实回归集

仓库：`peiyou_xueersiapp_XesApp/XesApp_Business_Modules`；完整 commit：`595d4758c34fd5aafc915f384aeda9a095f9761a`；原始 ref：`apphome-V7.105.0.5-2771`。

- 冻结目录：`java-regression-2026-12-18/sources/`；共 9 个 Java 文件。
- manifest SHA-256：`46de186bea24814b37420b03f9eaf87c98a1d831f64ff3d10abe27081a36ef70`。
- 最终标签 SHA-256：`dfc6481c05e8d3608b34653b530bff60993c273a3ea69093eaea72e95037bce2`。
- 最终无答案问题 SHA-256：`608c99e2ffe275150e36f1d1e8fa52b2316d0f6a6b686cf3a04e008c44725c4e`。
- 每份源码的 SHA-256、行数、是否参与开发调研及使用历史均见 `manifest.json` 和最终标签。

该快照此前已用于 Java 类型、回调和 dispatch 审核，因此这里只是**固定版本回归集，不是独立 holdout**。`xeslive` 和 static import 文件参与过实现前调研；其余补充文件来自同一已使用快照，也不因此获得独立样本性质。

## 配对协议与最终结果

最终原始目录：`java-paired-2026-12-18-review-fixed/`（独立审查修复后重跑）。

文本检索与内置索引使用相同 9 文件临时副本、7 个无答案问题和单题单方法预算：32 次工具调用、20 页读取、60,000 canonical-JSON token、90 秒。tokenizer 固定为 `tiktoken==0.12.0` / `o200k_base`；token 不是模型账单 token。运行前后核验原始缓存、冻结副本和临时副本哈希，两路均 `complete=true`、`source_unchanged=true`，全部目标 `completed`，无工具失败。

| 方法 | 声明命中 | 确定目标 | 虚方法候选 | 屏障误连 | 候选位置回读 | 工具调用 | 读取页 | 总 token | 逐题耗时和 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 文本检索 | 6/7 | 11/11 | 7/7 | 0 | 88/88 | 81 | 46 | 30,251 | 343.689 ms |
| 内置索引 | 7/7 | 11/11 | 7/7 | 0 | 41/41 | 56 | 35 | 21,957 | 580.916 ms |

确定目标和虚方法候选分别统计，候选未计入确定命中。文本策略保留 73 个未标注词法候选，主要用于观察外部调用和同名干扰；未据此计算整体精确率。内置索引未标注候选为 0。

### 真实能力覆盖

- 同 package：`LocalCache.put` 两处调用 `AppCacheUtil.put`，双向命中。
- 显式 import 和 singleton 返回类型：`AppCacheUtil` 中 5 处 `XesCommonUtil.getInstance().getApplicationInstance()`；静态 factory 为确定目标，实例方法为虚方法候选。
- 明确参数类型：`RuXueUtils.getParamsMap` 中 `data.getUid()` 命中 `EvauationInfo.getUid`，只计虚方法候选。
- 真实跨文件两跳：`LocalCache.put` outbound depth=2 的两条 `AppCacheUtil.put` 第一跳，以及 `AppCacheUtil.java:77` 的 `getInstance` / `getApplicationInstance` 第二跳均命中，共 4/4。
- static import：真实 `CommonRequestParam.java:77` 因 `BaseBean` 不在范围内、无法排除继承成员优先级而未连边；`RequestParamUtils.java:48` 的同文件静态调用正常命中。跨文件 static import 正例由单元测试覆盖，真实集没有伪装出无继承证据的正例。
- `xeslive`：`XesLivePushFragment.java:43` 的 `configPlayer` 因外部 `Fragment` 父类可能带来 receiver 遮蔽而未连边，未为追求真实命中率放宽屏障。

文本声明命中 6/7 的唯一差异来自 `LocalCache.put`：标签和 AST outline 以 `@SuppressLint` 所在行 46 为声明节点起点，而文本声明搜索识别方法签名行 47。其 4 条预期调用边均命中；该口径差异不计为产品漏边。

### 初次标签修正记录

保留 `java-paired-2026-12-18/` 作为初次原始记录。初次标签把 `LocalCache.put` 写成签名行 47，内置 runner 按 outline 精确行查找 qn，导致 `target_qn_not_found`，表现为 8/11 确定目标和 6/7 虚方法候选。根因确认后只把标签声明行改为 AST 节点起点 46，更新标签/问题哈希并在新目录重跑；未修改产品代码，旧 raw/scores 未覆盖。

## 独立审查与修复

第一次独立审查因 API 429 中止，只返回准备语句，未形成结论。替换的独立只读审查随后完成实现、测试、配对协议和原始记录核查，未发现 Critical，提出两个 Important 及一个影响分类口径的问题：

1. catch/增强 for 变量未进入 receiver 作用域，可能把变量名当成类型名误连确定静态边，同时漏掉真实虚调用。新增双向真实后端测试，实测误连和漏边后修复；catch、增强 for 现按显式类型连接，multi-catch 仍保守不连边。
2. 嵌套/局部类型遮蔽 single-type-import 时仍连到 import 类型。新增类型名、typed/new/singleton receiver 五个反例，均先复现误连，再统一加遮蔽屏障；不尝试把嵌套/局部类型成员伪装成已解析能力。
3. 内置 trace 投影把无 dispatch 的 `resolution=lexical_candidate` 错标为 deterministic。新增协议反例后保留原分类。评分仍按金标类别统计召回，不把文本词法检索描述成编译期派发证明。

上述后端反例 6 项和配对协议 8 项均已转绿；修复后在 `java-paired-2026-12-18-review-fixed/` 重新运行完整配对，未覆盖审查前记录。本节点没有做第二轮独立复审，修复证据是新增失败测试、完整回归和重新配对，不替代用户验收。

审查另列的次要项本轮延期：不可编译的 static 方法经实例字段建边；同一行重复调用按行去重；同文件 varargs 在参数个数相等时与跨文件全拒不对称；`this.field` receiver 不支持；部分屏障参数化测试只断言 outbound、两跳测试未逐项锁 call line；文本 runner 的 inbound depth=2 尚未实现且当前题库未覆盖。这些项目不进入本次确定能力声明。

## Kotlin 保护复核

- 冻结标注 SHA-256：`d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`。
- 26 个 Kotlin 历史文件聚合指纹：`8f83c9f61879d73aa0e55ed5effc4d0f861ba64aa7279416eade6f319de22434`。
- 复算结果与保护值一致，文件数仍为 26。

## 剩余限制

1. 不是完整 Java 编译器：不做泛型推断、自动装箱、完整重载选择、varargs 匹配、外部 SDK/JDK 解析或运行时分派证明；重载仍不进入唯一定义表。
2. 未知父类可能提供方法或遮蔽字段时，static import 和类型 receiver 会保守未解析；真实 Android `Fragment` 场景因此仍有漏导航。
3. 不支持通配类型 import、`this.field` receiver；singleton 返回类型仅展开一层；lambda 调用继续跳过，匿名类沿用既有保守规则。
4. 词法声明索引只用于候选调度和竞争屏障，可能因注释、嵌套类型等产生额外候选或保守拒绝；最终连边仍要求成功 AST 解析。
5. 预算内未读取的调用点可以缺失，但响应必须标记不完整；本结果不外推全仓召回率、线上诊断效果或独立泛化能力。
6. 独立审查发现项及延期次要项见上节；测试、修复和重新配对均不冒充用户验收。

## 用户验收

2026-12-18 用户审核结论：**通过**。验收依据为本节点实现、自动化测试、配对记录和用户核查；修复后没有第二轮独立复审，因此不把该结论外推为完整 Java 语义或独立泛化证明。延期项继续保留在能力说明中，包括 `this.field` receiver、文本检索 inbound depth=2、同行重复调用去重及部分屏障测试覆盖不足。

本节点未提交 Git commit，验收时 HEAD 为 `9253bc3`。
