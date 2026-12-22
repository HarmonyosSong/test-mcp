# Swift 节点验收复核

审核日期为 2026-12-18，工作区 HEAD 为 `9253bc3`。

## 结论

本轮暂不通过。固定回归集的已报告分数能够复算，但新增独立反例仍发现两类错误连边和一类派发分类问题。先修复以下三项，再交回审核。无需扩展完整 Swift 类型推断或真实模块解析。

本轮仅新增审核材料，没有修改产品实现、产品测试、冻结样本、历史评测或 Git commit。

## P1 泛型参数遮蔽具体类型时产生错误确定边

位置在 `mcp_server/src/harmony_repo_mcp/swift_index.py` 的 `_local_type_shadow` 第 802 行，以及调用该检查后进行顶层类型解析的第 1204–1212 行。

以下两个文件可通过 `swiftc -typecheck`。

```swift
// Cell.swift
protocol Writer { func write() }
struct Cell: Writer { func write() {} }

// Page.swift
struct Page {
    func run<Cell: Writer>(_ cell: Cell) { cell.write() }
}
```

`run` 中的 `Cell` 是泛型参数。当前 outbound 却返回到顶层具体 `Cell.write` 的边，inbound 也返回 `Page.run`，且没有未解析原因或虚调用标记。将泛型参数移到 `struct Page<Cell: Writer>` 上，仍能复现。

根因是类型遮蔽检查覆盖嵌套 nominal/typealias 与局部类型，却没有检查方法和所属类型的泛型参数作用域。

修复要求为在有效泛型参数作用域内阻断同名顶层具体类型回退，返回稳定的未解析原因。补方法泛型、owner 泛型、普通具体 receiver 对照，以及 outbound/inbound/depth=2 的对应测试。不要求实现 protocol witness 派发。

## P1 声明关键字后的合法注释导致漏扫竞争成员和双向不一致

位置在 `mcp_server/src/harmony_repo_mcp/swift_index.py` 第 33–41 行的词法候选表达式，以及第 389 行的 `_build_lexical_index`。

以下三个文件同样可通过编译检查。

```swift
// Cell.swift
struct Cell { func write(_ value: Int) {} }
// Ext.swift
extension /* comment */ Cell { func write() {} }
// Page.swift
struct Page { func run(_ cell: Cell) { cell.write() } }
```

当前 outbound 返回 `Cell.swift` 中需要 Int 参数的 `write`，跳过真正提供无参方法的 extension。inbound 查询该错误目标时，另一条候选加载路径会解析 extension，并以 `ambiguous_member` 拒绝连边。移除注释后，双向均按现有名字唯一性规则拒绝。

这既违反目标成员名字唯一性屏障，也让同一源码集合的双向图产生分歧。候选正则要求 `extension` 与名称之间只有空白，合法注释因此被漏掉。

修复要求为使候选调度覆盖声明与 import 关键字间的合法注释，同时保留 AST 确认和共享预算。新增上述双向反例、无注释对照，并检查 concrete/protocol/typealias/显式类型 import 的相同筛选边界。至少覆盖块注释和换行注释，避免只修复此处字符串。

## P2 可重写的 class func 被归入确定边

位置在 `mcp_server/src/harmony_repo_mcp/swift_index.py` 第 86 行的 `_is_static_method`，以及第 782–793 行的 `_is_virtual`。

```swift
class Cell {
    class func write() {}
    class func run() { self.write() }
}
class Child: Cell {
    override class func write() {}
}
```

当前 `run` 到 `write` 的 self 边没有 `resolution` 或 `dispatch`。现有评测投影将其记为 `resolution="deterministic"`。然而 `class func` 允许 override，`Child.run()` 中的调用可以派发到 `Child.write()`。

根因是 `class func` 和 `static func` 共用 `static` 标记，`_is_virtual` 因该标记直接返回 false。

修复要求为区分类型成员调用合法性与是否可重写。可重写的 `class func` 应归虚方法候选，或在当前支持范围内明确保守拒绝。补 outbound/inbound 分类断言，以及 `static func`、`final class func` 和 final owner 的确定性对照。不要求查找子类实际实现。

## 已独立核验的交付结果

- 完整 `mcp_server/tests` 与 `experiments/code_index/tests` 为 **1014 passed**。
- Swift 相关实现、测试、runner/library/scorer 的 Ruff 检查通过，`git diff --check` 通过。
- 在内存中重新评分，结果与 reviewed 目录的 `scores.json` 完全一致，没有改写原始目录。
- 当前实现、runner、library、manifest、标签和问题哈希一致。
- 11 份冻结源码及原缓存源码逐文件 SHA-256 一致。
- 从原始工具请求和响应独立重新分词，逐次 Token 与记录一致。读取回执内容哈希、调用数量及逐题预算均通过检查。
- Kotlin 26 文件聚合指纹、冻结标签和 8 个既有 Swift JSON 指纹不变。

| 方法 | 声明 | 确定目标 | 虚方法候选 | 候选位置回读覆盖 | 工具调用 | 读取页 | Token |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 文本 | 6/6 | 5/5 | 12/12 | 32/32 | 39 | 23 | 19,196 |
| 内置 | 6/6 | 5/5 | 12/12 | 29/29 | 48 | 29 | 26,676 |

文本的成功交付读取页为 22/23，其中一页截断，后续补读已覆盖全部候选位置。因此 32/32 是候选位置覆盖率，不能写成读取页全成功。现有总表使用候选位置覆盖口径，数值成立。

固定集已用于开发，只证明回归行为。文本没有派发分类证明。本次内置索引多用 9 次工具调用、6 页读取、7,480 Token，约增加 39% Token；主要新增收益在结构分类和未解析原因，不能据此宣称更省成本。

`setMode` 原始 trace 的 `scan.limited=true` 与分页有关，runner 已消费两页并记录全部 12 个调用点。本轮未据此判为解析预算耗尽。

## 复现材料和交回要求

同目录 `reproduce.py` 使用实际 `CodeIndexBackend`，将七组反例及合法对照放在临时目录中，先用系统 Swift 编译器检查，再记录双向 trace 和评测分类投影。运行方式如下。

```bash
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/reproduce.py
```

本轮输出保存为同目录 `results.json`。其中临时目录衍生的 qualified name 会随运行变化，应按路径、方法名和调用位置比较。

下一次交付应包含三项修复的失败到通过证据、双向及 depth=2 回归、全量测试，以及新目录内重新运行的固定源码配对结果。保持旧配对目录和冻结输入不变，更新实现指纹后再交回验收。
