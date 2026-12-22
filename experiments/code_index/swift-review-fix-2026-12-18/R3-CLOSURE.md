# Swift 第三轮的插值嵌套字符串修复（2026-12-18）

依据 `experiments/code_index/swift-review-2026-12-18/REVIEW-R3.md` 修复剩余 P1 问题。未改动旧配对目录、冻结源码、冻结标签、问题文件及第一至第三轮审核材料。

## 修复

`mcp_server/src/harmony_repo_mcp/swift_index.py` 重构注释/字符串词法扫描：

- 新增 `_scan_swift_code`、`_scan_swift_string`、`_mask_swift_block_comment`。
- 字符串内识别 `\(...)`（普通字符串）与 `\` + N 个 `#` + `(...)`（原始字符串）插值；插值内部按代码状态扫描直到匹配的 `)`，支持括号深度、嵌套字符串（普通/多行/原始）及其自身插值，并正确跳过或遮蔽插值中的注释。
- 保留原有 `#` 原始字符串定界（任意数量 `#`）、多行字符串、普通转义字符串、真实行注释、嵌套块注释处理；只影响候选调度，AST 确认与共享解析预算不变。
- 未改变 receiver 导航、泛型遮蔽、注释候选调度和 `class func` 派发行为。

## 失败到通过证据

- 在 `mcp_server/tests/test_swift_receiver_backend.py` 新增 6 个插值回归参数化用例，覆盖：
  - 审核反例 `"\(String(" /*"))"` 与无注释标记对照 `"\(String("hello"))"`；
  - 原始字符串插值 `#"\#(String(" /*"))"#`；
  - 普通多行字符串插值与原始多行字符串插值；
  - 双层嵌套插值字符串。
- 全部夹具通过 `/usr/bin/swiftc -typecheck`。
- 修复前运行新增用例：`1 failed, 5 passed`，失败项即审核反例；修复后同组 `6 passed`。原有 9 个字符串/注释边界测试全部继续通过，合计 `15 passed`。
- 每个新增用例断言 `_strip_swift_comments` 保留真实 extension 文本、outbound/inbound 均为空边且返回稳定 `ambiguous_member`、`scan.limited == false`。
- `reproduce-r3.py` 重跑：`interpolated_nested_string` 候选文本保留 extension，双向 `ambiguous_member`；`interpolated_nested_string_control` 及前 11 组用例结果与审核期望一致。输出保存为 `reproduce-r3-after.json`（修复前原始结果仍为审核目录下的 `results-r3.json`）。

## 验证

- `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q mcp_server/tests experiments/code_index/tests`：**1050 passed**。
- Swift 相关 Ruff：`All checks passed!`；`git diff --check` 无输出。
- 新配对目录：`experiments/code_index/swift-paired-2026-12-18-review-r3-fixed/`。
  - 文本：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 0/4，回读 32/32，39 调用 / 23 页 / 19,196 token。
  - 内置：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 4/4，回读 29/29，48 调用 / 29 页 / 27,936 token。
  - `complete=true`、`source_unchanged=true`，`implementation_sha256` 与当前 `swift_index.py`、`builtin_index.py` 一致。
  - 与上一轮 `swift-paired-2026-12-18-review-r2-fixed` 归一化 snapshot ID 与 cursor 哈希后，所有目标记录及工具请求/响应一致；Token 差异仍来自随机临时目录派生的快照/游标哈希分词。

## 剩余边界

- 固定 11 文件仍是开发使用的回归集，不是独立 holdout；本轮插值反例由合成测试覆盖。
- 未实现重载解析、protocol witness 派发或新的模块语义。
- 未 commit。
