# 多语言原生索引验证报告

更新于 2026 年 12 月 17 日。该报告记录内置 Tree-sitter 索引的边界验证，不能作为全仓召回率或诊断正确率评估。

## 实现范围

- Kotlin 使用 pinned `tree-sitter-kotlin`。
- Swift 使用 pinned `tree-sitter-swift`。outline 覆盖顶层函数、class、struct、enum、actor 和简单 extension 成员。对同一可见 owner 中唯一的显式 `self.method()` 建立导航候选，支持同文件及跨文件 extension、闭包中的显式 self、双向查询和有限两跳导航。属性与方法同名、重载、同名具体类型、条件编译、无法确认的限定 extension，以及跨文件 `private`/`fileprivate` 均会保守跳过。继承查找、协议动态派发、运行时派发、模块成员关系和裸调用仍不完整，候选须回读源码。
- Java 使用 pinned `tree-sitter-java`，为顶层 class、interface、enum、record 建立方法符号，也为顶层类成员中的匿名类方法建立稳定的 `Outer$AnonymousN` 符号。能保守确认的同 owner 调用建立边，可能发生虚分派的目标标记 `dispatch=virtual_candidate`。匿名回调到外围类的方法保留为 `lexical_candidate`。若匿名类父类型或其继承层次无法在同一文件中完整确认，附加 `supertype_resolution=unknown`。显式复杂接收者、lambda、命名嵌套类及无法消歧的重载仍跳过。
- Objective-C 使用 pinned `tree-sitter-objc`。当前索引实现文件中的唯一完整 selector，并处理同文件 `[self selector]` 候选。`#import`、`#define` 等常见预处理节点不会再阻止同文件边匹配。动态派发、category、继承和复杂 selector 仍需查证。
- `.mm` 使用 Objective-C grammar。若 C++ 语法造成根节点错误，只有完整无错误的 `class_implementation` 会保留为 outline 候选。该路径报告恢复与解析错误，不能宣称完整 Objective-C++ 支持。

## 真实源码抽查

脚本 [`scripts/verify_native_navigation.py`](../../scripts/verify_native_navigation.py) 在三个缓存组件根目录独立从源码选择单行 Java 调用和无参数 Objective-C `self` 消息，再查询 outline 和双向 trace。每个组件最多均匀抽取 12 个候选。首轮抽查错误地把所有 Objective-C 预处理节点视作不安全条件，导致有正常 `#import` 的文件虽然 outline 可见，却没有任何边。移除该过度抑制后增加了带 `#import` 和 `#define` 的回归测试，并重跑真实样本。Swift extension 验证由 [`scripts/verify_swift_navigation.py`](../../scripts/verify_swift_navigation.py) 单独执行，记录见 [`swift-extension-navigation-2026-12-17-final.json`](swift-extension-navigation-2026-12-17-final.json)。

| 组件 | 源码候选总量 | 抽查数 | outline 符号 | 入边匹配 | 出边匹配 | 读取页 | 读取是否交付 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| xeslive | 17 | 12 | 33 | 8 | 10 | 49 | 是 |
| XesAppSocial | 15 | 12 | 45 | 7 | 5 | 58 | 是 |
| XesAppConfigKit | 64 | 12 | 43 | 3 | 3 | 64 | 是 |

Objective-C 修复结果见 [`native-navigation-2026-12-17-fixed.json`](native-navigation-2026-12-17-fixed.json)。加入候选标记修正和 Java 类型覆盖后的复查见 [`native-navigation-2026-12-17-java-types-reviewed.json`](native-navigation-2026-12-17-java-types-reviewed.json)。两个 iOS 组件中抽取的 24 个 Objective-C/Objective-C++ 词法候选有 8 个出边、10 个入边在 trace 中命中，所有命中都按导航候选统计，其中含 1 个 `.mm` 候选。`xeslive` 的 12 个 Java 候选中有 8 个入边、10 个出边命中。这 18 条也全部带有未解析候选标记，包含外围类词法目标及可能发生运行时覆盖的虚方法。计数表示导航覆盖，不代表精确绑定或运行时派发命中。`.mm` 混合语法造成 outline parse error 的情况也被记录。该结果仅验证有限同文件样本。

## 解释与限制

抽查器只选择单行声明和无参数消息，注释、字符串及最近声明提示可能造成词法误选。它没有抽取带参数 Objective-C selector。Java 外围调用只对源码中可见的同文件超类型名称执行冲突检查，外部依赖的接口方法仍可能影响词法候选。非 final 类上的虚方法也只显示编译期声明候选，运行时可分派到覆盖版本。所有这些情况均带有 `lexical_candidate` 标记并须回读源码。动态派发、完整继承与接口绑定、Swift 扩展和 Objective-C category 仍未完整建模。缺少 outline 目标时会记录 `no_outline_target`，不会把源码已读当成图匹配。每个返回位置和声明位置都单独登记读取回执。

这些结果支持继续修复和边界披露，不能证明索引在真实仓库中有零召回，也不能证明实现正确率。内置索引仍默认关闭且尚未部署。

Swift 单独抽查中，`XesAppMain` 有 5 个独立词法候选，4 个入边和 4 个出边命中，49 个源码回读页均交付。未命中项是 `String.localized()`，同一可见 owner 存在重载，索引按歧义规则抑制该边。`XesAppOrder` 找到 2 个 outline 符号，没有符合抽样规则的调用候选，2 个回读页均交付。该验证来自本地 7.106 快照，不代表仓库级召回率。只读审核还发现嵌套类型 `Other.Screen` 会错误抑制根级 `Screen` 的唯一调用，现已修复并增加回归测试。定向测试和全量索引测试结果需以本报告对应验证记录为准。
