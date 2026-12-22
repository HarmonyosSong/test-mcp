# Swift 三项修复的第二轮验收

日期为 2026-12-18，HEAD 为 `9253bc3`。

## 结论

原审核中的七组反例及对照已独立重跑。方法泛型、owner 泛型现在双向拒绝并返回 `unsupported_type_syntax`，普通注释下的 extension 竞争双向返回 `ambiguous_member`，可重写 `class func` 双向归为虚方法候选，具体 receiver 与 static 对照保留确定边。

本轮仍暂不通过，剩余一个 P1 问题。注释候选修复尚不能安全跳过 Swift 原始字符串，合法源码仍会产生错误确定边。其余两项原审核问题本轮通过复核。

本轮只新增审核文档、反例脚本和结果。没有修改产品代码、产品测试、原审核结果、旧配对目录或冻结输入，没有创建 commit。

## P1 原始字符串被误判为注释，真实 extension 被删除出候选文本

位置在 `mcp_server/src/harmony_repo_mcp/swift_index.py` 的 `_strip_swift_comments` 第 81–103 行。单行字符串遇到任意双引号就结束，未按 Swift 扩展分隔符匹配 `#"..."#` 或 `##"..."##`。因此原始字符串内部的双引号会提前结束字符串状态，后续字符串内容中的 `/*` 被当成真实块注释。

三个源码文件如下，已用 `/usr/bin/swiftc -typecheck` 确认合法。

```swift
// Cell.swift
struct Cell { func write(_ value: Int) {} }

// Ext.swift
let text = #" " /* "#
extension Cell { func write() {} }

// Page.swift
struct Page { func run(_ cell: Cell) { cell.write() } }
```

当前候选文本中，`/*` 之后的原始字符串尾部和下一行的整个 extension 都被替换为空格。实际 AST 若被调度可正确识别 extension，但候选筛选已经跳过该文件。

独立复现结果如下。

- outbound 将无参调用错误连接到 `Cell.swift` 中需要 Int 参数的 `write`。
- inbound 查询该错误目标也返回 `Page.run`。由于调用候选也改用清理后的文本，本轮两个方向都会漏掉 extension。
- 没有 `resolution`/`dispatch`，现有评测投影为 `deterministic`。
- `scan.parsed_files=2`、`parse_errors=0`、`limited=false`，没有不完整扫描警示。
- 双 `#` 原始字符串复现相同行为。
- 普通转义字符串及嵌套块注释对照均按既有唯一性规则拒绝，并返回 `ambiguous_member`。

这仍属于原候选漏扫问题。声明本身是受支持的简单 extension，不涉及外部模块或通用类型推断。

## 本轮已核验的测试与配对结果

- 全量测试独立运行得到 **1035 passed in 19.44s**。
- Swift 实现、适配、相关测试及评测工具的 Ruff 检查通过，`git diff --check` 通过。
- 原七组反例及对照全部经过编译检查，并验证修复后的双向边与分类。
- 新配对目录 `swift-paired-2026-12-18-review-fixed` 的分数在内存中重新计算，与落盘 `scores.json` 完全一致。
- 当前实现、runner、library、manifest、标签和问题指纹一致，11 份冻结及原缓存源码哈希一致。
- 逐次请求与响应 Token、读取回执内容哈希、工具数量与逐题预算均独立核对通过。
- 文本仍为 39 次调用、23 页、19,196 Token，候选位置覆盖 32/32。内置为 48 次调用、29 页、26,883 Token，候选位置覆盖 29/29。
- 内置新旧配对的工具调用序列相同。将 snapshot ID 与分页 cursor 哈希归一化后，请求和响应完全一致，增加 207 Token 的解释成立。
- Kotlin 26 文件聚合指纹、冻结标注与 8 个历史 Swift JSON 指纹保持保护值。

固定真实源码仍是开发回归集。原回读口径也保持不变，文本交付页为 22/23，全候选位置覆盖 32/32。

## 下一任务

只修复本条候选漏扫问题，保持此前两项修复及共享解析预算。

1. 候选词法处理应正确识别 Swift 原始字符串分隔符，或在不能可靠识别字符串边界时采用保守候选调度。不能因删除文本而将未解析的竞争声明当作不存在。
2. 补充单 `#`、多 `#`、多行原始字符串中包含引号及注释标记的测试，并保留普通字符串、真实行注释、嵌套块注释对照。对真实 extension 的保留须做断言，同时检查 outbound/inbound 和稳定未解析原因。
3. 新反例先验证失败，再修复。重跑原审核反例、全量测试，并在新目录重跑固定配对，保留现有所有配对和冻结记录。

复现脚本位于同目录 `reproduce-r2.py`，输出另存为 `results-r2.json`，不会覆盖第一轮材料。

```bash
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/reproduce-r2.py
```
