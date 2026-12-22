# Swift 第四轮审核

审核日期为 2026-12-18，对象为插值/嵌套字符串修复，以及 `swift-paired-2026-12-18-review-r3-fixed/`。

## 结论

上一轮插值 P1 已修复并通过独立复验。Swift 节点暂不整体验收，候选筛选仍有一项 P1，涉及 Swift 正则字面量中的注释标记。

本轮只新增审核脚本、结果和报告，未修改产品代码、产品测试、冻结文件或旧审核与配对记录。未创建 Git commit，HEAD 仍为 `9253bc3`。

## P1 正则字面量中的块注释标记会吞掉真实 extension

问题位于 `mcp_server/src/harmony_repo_mcp/swift_index.py` 第 116 至 120 行。

`_scan_swift_code` 没有识别扩展正则字面量 `#/ ... /#`。处理下面可编译源码时，正则内容里的 `/*` 被交给块注释扫描器，随后真实 extension 被清空。

```swift
// Cell.swift
struct Cell { func write(_ value: Int) {} }
```

```swift
// Ext.swift
let pattern = #/ /* /#
extension Cell { func write() {} }
```

```swift
// Page.swift
struct Page { func run(_ cell: Cell) { cell.write() } }
```

独立实测结果如下。

- 三文件经 `/usr/bin/swiftc -typecheck` 编译检查，退出码为 0，无诊断。
- 项目使用的 tree-sitter Swift parser 可完整解析 `Ext.swift`，`root.has_error=false`，树中包含 `regex_literal` 与真实 extension。
- `_strip_swift_comments` 的输出丢失 `extension Cell`，该文件没有进入调用导航的 AST 检查。
- outbound 错把无参数调用 `cell.write()` 连到 `Cell.swift` 内的 `write(_ value: Int)`。
- inbound 查询该错误目标也返回 `Page.run`。
- 双向均为 `parsed_files=2`、`parse_errors=0`、`limited=false`，无未解析诊断。评分投影把错误边记为 `deterministic`。

按现有重载屏障，正确结果应为双向无边，并返回 `ambiguous_member`。

补充的双井号形态 `##/ /* /##` 同样通过 Swift 编译检查并产生双向错误边。当前 tree-sitter 对该形态含解析错误，因此候选被保留后应按既有 AST 错误规则保守拒绝。单井号反例已经足以证明问题，不依赖该解析器限制。

正则包含双引号的对照 `#/ " /* /#` 保留 extension，双向返回 `ambiguous_member`。

## 下一任务的边界

修复范围限于词法候选枚举的完整性，保留现有共享预算、AST 确认和重载屏障。

推荐让原始源码中的声明候选也进入保守筛选，或对无法可靠识别的字面量使用有界 AST 回退。这样可以减少手写词法器遗漏某一种字面量后静默跳过真实声明的风险。该建议是实现选择，由开发者评估预算影响。

验收条件如下。

1. 加入上述单井号反例，断言 extension 保留、双向无边、稳定 `ambiguous_member` 且预算未耗尽。
2. 双井号形态遵守 AST 错误拒绝规则，确保不再静默漏掉候选后连错目标。
3. 原始字符串、六项插值边界、真实注释、泛型屏障与正常 receiver 对照继续通过。
4. 重跑完整回归，在新目录生成与实现哈希一致的配对结果，保留冻结与历史材料。

## 独立运行结果

- 完整测试命令 `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q mcp_server/tests experiments/code_index/tests`，结果为 **1050 passed in 20.51s**。
- 22 组真实后端复现均通过 Swift 编译检查。上一轮 13 组中的插值反例现已双向返回 `ambiguous_member`，其余修复行为保持正确。
- 额外复验了原始插值、多行插值、原始多行插值、双层嵌套插值、插值内块注释和嵌套原始插值，均保留 extension 并保守拒绝重载连边。
- Swift 实现、后端、Swift 测试、runner、library、scorer、评分测试与本轮脚本的 Ruff 检查通过。
- `git diff --check` 无输出。

## 最新配对和历史保护

在内存重算评分，逐项等于保存的 `scores.json`。未运行会改写交付文件的评分 CLI。

| 方法 | 声明 | 确定目标 | 虚方法候选 | 分类错误 | 屏障误连 | 原因命中 | 候选位置回读 | 调用 | 页 | Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 文本 | 6/6 | 5/5 | 12/12 | 0 | 0 | 0/4 | 32/32 | 39 | 23 | 19,196 |
| 内置 | 6/6 | 5/5 | 12/12 | 0 | 0 | 4/4 | 29/29 | 48 | 29 | 27,936 |

以下检查全部通过。

- 两路 `complete`、`source_unchanged`，六题完成状态和逐题预算。
- 当前实现、runner、library、manifest、labels 和 questions 哈希。
- 11 个冻结文件及对应原缓存文件的逐文件内容哈希和行数。
- 全部工具请求与响应的 Token 重新计数、逐题成本汇总和 52 条读取凭据的范围及内容哈希。
- 归一化快照标识与分页游标后，与上一轮两路请求、响应及其余目标记录全部一致，读取凭据也一致。支持交付说明对 Token 差异的解释。
- Kotlin 冻结标注、26 个历史文件聚合指纹、8 个既有 Swift 历史 JSON 和 Swift 冻结输入指纹均未变。

文本的候选位置覆盖为 32/32，页面交付为 22/23，截断页由补充读取覆盖。固定 11 文件是已参与开发的回归集，本轮正则反例没有进入该集。文本类别命中表示金标调用点检索，保留既有评测边界。

## 本轮材料

- `reproduce-r4.py` 与 `results-r4.json` 保存 22 组编译检查、真实双向导航及 extension 文件的 AST 检查。
- `audit-r4.py` 与 `audit-r4-results.json` 保存最新配对、Token、读取凭据、保护指纹和复现断言核验。

复跑命令将结果输出到终端，保留已落盘材料。

```bash
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/reproduce-r4.py
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/audit-r4.py
```
