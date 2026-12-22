# Swift 第三轮审核

日期为 2026-12-18。审核对象为原始字符串修复和 `swift-paired-2026-12-18-review-r2-fixed/`。本轮只增加审核脚本、复现结果和本报告，未修改产品代码、产品测试、既有审核材料或配对记录，未创建 Git commit。

## 结论

暂不通过，保留一项 P1。上一轮原始字符串反例已通过，本轮发现普通字符串插值中嵌套字符串仍会使候选筛选漏掉真实 extension，随后产生双向错误调用边。

本轮独立运行 13 组真实后端复现，全部通过 `/usr/bin/swiftc -typecheck`。前 11 组验证旧修复，另两组为新反例及无注释标记的合法对照。

## P1 字符串插值中的嵌套字符串使真实 extension 被清空

位置位于 `mcp_server/src/harmony_repo_mcp/swift_index.py` 第 92 至 101 行。

下面三个文件构成可编译的最小复现。

```swift
// Cell.swift
struct Cell { func write(_ value: Int) {} }
```

```swift
// Ext.swift
let text = "\(String(" /*"))"
extension Cell { func write() {} }
```

```swift
// Page.swift
struct Page { func run(_ cell: Cell) { cell.write() } }
```

扫描器把 `\(` 当作普通转义跨过，随后将插值表达式内字符串的起始引号当成外层字符串结束。内部的 `/*` 被误当作源码块注释，其后的真实 extension 全被替换为空白。

实测行为如下。

- 编译检查退出码为 0，无编译诊断。
- `_strip_swift_comments` 的输出没有真实 `extension Cell`。
- outbound 将 `Page.run` 内无参数的 `cell.write()` 连到 `Cell.swift` 内需要 Int 参数的 `Cell.write(_:)`。
- inbound 查询该错误目标也返回 `Page.run`。
- 两个方向均为 `parsed_files=2`、`parse_errors=0`、`limited=false`，未产生未解析诊断。漏掉的 `Ext.swift` 没有进入 AST 检查。
- 评分投影将该错误边归为 `deterministic`。

将插值中的 `" /*"` 改为 `"hello"` 后，真实 extension 被保留，两个方向均无边且返回 `ambiguous_member`。

按现有不解析重载的约定，原反例也应保留 extension，并以 `ambiguous_member` 拒绝连边。这项修复不要求新增重载解析或完整模块语义。

## 下一次修复的范围

1. 修正字符串插值与嵌套字符串的状态处理，避免嵌套字符串内的注释标记影响后续真实声明。可以采用可靠的状态跟踪，或对无法确认的词法形态采用共享预算内的保守 AST 检查。
2. 将本反例和无注释标记对照加入产品回归，断言真实 extension 保留、outbound/inbound 无误连、原因稳定且未耗尽预算。补充同类原始字符串或多行插值边界，保留现有九个原始字符串测试。
3. 重跑本轮复现和完整回归。在新配对目录记录新实现哈希，保留已有冻结文件及历史记录。

不要用关闭整个 receiver 导航或增加样本特判来消除该反例。正常明确类型调用对照应继续成立。

## 独立验证结果

- 完整 `mcp_server/tests` 与 `experiments/code_index/tests` 为 **1044 passed in 19.63s**。
- Swift 实现、后端、Swift 测试、runner、library、scorer 与评测测试的 Ruff 检查通过。
- `git diff --check` 无输出。
- 旧审核的注释 extension、泛型遮蔽、可重写 class 方法分类和 concrete/static 对照均保持正确。
- 上一轮单井号、双井号原始字符串反例均为双向 `ambiguous_member`。

## 最新配对的独立复核

在内存重算评分，结果逐项等于保存的 `scores.json`，没有调用会改写交付文件的 scorer CLI。

| 方法 | 声明 | 确定目标 | 虚方法候选 | 屏障误连 | 未解析原因 | 候选位置回读 | 调用 | 页 | Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 文本 | 6/6 | 5/5 | 12/12 | 0 | 0/4 | 32/32 | 39 | 23 | 19,196 |
| 内置 | 6/6 | 5/5 | 12/12 | 0 | 4/4 | 29/29 | 48 | 29 | 27,307 |

两路完成标志、逐题状态、预算及实现/runner/library/manifest 哈希均通过核验。逐个工具请求与响应的 Token 已用 `o200k_base` 重新计算，52 条读取凭据已与对应响应、范围和内容哈希对照。

归一化 `harmony-` 快照标识与 `next_cursor`/`caller_cursor` 后，与上一轮 `swift-paired-2026-12-18-review-fixed/` 的两路所有工具请求、响应及其余目标记录相同。读取凭据也完全一致，支持交付说明对 Token 差异的解释。

文本的 32/32 指候选位置回读覆盖。页面交付为 22/23，其中一个截断页由后续读取补足，不能将两种指标合并。

固定 11 文件仍为开发使用过的回归集。文本类别命中只表示金标调用点检索。当前固定样本未覆盖本轮插值反例。

## 冻结保护核验

- 11 个冻结源码和原缓存源码逐文件 SHA-256 及行数全部一致。
- manifest、labels、questions 指纹均与节点保护记录一致。
- Kotlin 冻结标注和 26 个历史文件聚合指纹未变。
- 8 个既有 Swift 历史 JSON 指纹未变。

Kotlin 聚合按既有报告的算法计算，以 `experiments/code_index` 为相对路径根，将按路径排序的文件逐项编码为路径、NUL、SHA-256、LF，再对 UTF-8 字节取 SHA-256。

## 本轮材料与复跑

- `reproduce-r3.py` 和 `results-r3.json` 保存 13 组编译检查及真实双向导航结果。
- `audit-r3.py` 和 `audit-r3-results.json` 保存配对、Token、读取凭据、历史保护和复现断言的独立复核。

从仓库根目录运行以下命令，结果输出到终端，不改写既有结果。

```bash
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/reproduce-r3.py
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/audit-r3.py
```
