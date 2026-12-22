# Swift 第四轮的正则字面量候选修复（2026-12-18）

依据 `experiments/code_index/swift-review-2026-12-18/REVIEW-R4.md` 修复剩余 P1 问题。未改动旧配对目录、冻结源码、冻结标签、问题文件及第一至第四轮审核材料。

## 修复

`mcp_server/src/harmony_repo_mcp/swift_index.py`：

- 新增 `_scan_swift_regex`：识别 Swift 扩展正则字面量 `#/.../#`（支持任意数量 `#` 前缀与对应 `/#...` 闭合，支持反斜杠转义），在 `_scan_swift_code` 中跳过正则内容；正则里的 `/*`、`//`、引号与换行不再被误判为注释或字符串。
- `_build_lexical_index` 同时从掩码文本与原始源码收集声明/显式 import 候选：掩码文本减少注释噪声，原始源码作为保守兜底，避免未来词法遗漏 silently 跳过真实声明候选；声明仍必须通过 AST 确认，共享解析预算不变。
- 未改变字符串插值、原始字符串、真实注释、泛型遮蔽、`class func` 派发与 receiver 导航逻辑。

## 失败到通过证据

- 在 `mcp_server/tests/test_swift_receiver_backend.py` 新增 6 个正则字面量回归参数化用例：
  - 单井号反例 `#/ /* /#`、`#/ // /#`、含双引号对照 `#/ " /* /#`、含转义 `#/ \/# /* /#`、多行扩展正则 `#/\n /*\n/#`；
  - 双井号形态 `##/ /* /##`：断言候选文本保留 extension，遵守 AST 解析错误拒绝，不误连。
- 夹具均通过 `/usr/bin/swiftc -typecheck`。
- 修复前新增用例 `4 failed, 2 passed`；修复后 `6 passed`。每个单/多 `#` 成功解析用例断言 extension 保留、outbound/inbound 无边、`ambiguous_member`、`scan.limited=false`；双井号断言无边、`unknown_receiver_type` 且 `parse_errors>=1`。
- 第四轮复现 `reproduce-r4.py` 重跑全部 22 组用例：`extended_regex_block_marker` 候选保留 extension，双向 `ambiguous_member`、`limited=false`、`parse_errors=0`；`extended_regex_two_hashes` 候选保留并由 AST 错误保守拒绝（`unknown_receiver_type`、`parse_errors=1`）；`extended_regex_quote_control` 为 `ambiguous_member`；其余既有反例与对照全部保持期望结果。输出保存为 `reproduce-r4-after.json`（修复前原始结果仍为审核目录下的 `results-r4.json`）。

## 验证

- `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q mcp_server/tests experiments/code_index/tests`：**1056 passed**。
- Swift 相关 Ruff：`All checks passed!`；`git diff --check` 无输出。
- 新配对目录：`experiments/code_index/swift-paired-2026-12-18-review-r4-fixed/`。
  - 文本：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 0/4，回读 32/32，39 调用 / 23 页 / 19,196 token。
  - 内置：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 4/4，回读 29/29，48 调用 / 29 页 / 27,102 token。
  - `complete=true`、`source_unchanged=true`，`implementation_sha256` 与当前 `swift_index.py`、`builtin_index.py` 一致。
  - 与上一轮 `swift-paired-2026-12-18-review-r3-fixed` 归一化 snapshot ID 与 cursor 哈希后，所有目标记录及工具请求/响应一致；Token 差异仍来自随机临时目录派生的快照/游标哈希分词。

## 剩余边界

- 固定 11 文件仍是开发使用的回归集，不是独立 holdout；本轮正则反例由合成测试与审核复现脚本覆盖。
- 未实现重载解析、protocol witness 派发或新的模块语义。
- 未 commit。
