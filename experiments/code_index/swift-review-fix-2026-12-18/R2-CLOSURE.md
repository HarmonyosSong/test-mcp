# Swift 第二轮的原始字符串候选修复（2026-12-18）

依据 `experiments/code_index/swift-review-2026-12-18/REVIEW-R2.md` 修复剩余 P1 问题。未改动任何旧配对目录、冻结源码、冻结标签、问题文件与第一轮审核材料。

## 修复

`mcp_server/src/harmony_repo_mcp/swift_index.py` 的 `_strip_swift_comments`：

- 识别 Swift 字符串的原始定界符：前导 `#` 数量 N（任意正整数）加 `"` 或 `"""`。
- 单行/多行分别以 `"` + N 个 `#`、`"""` + N 个 `#` 作为闭合定界，不再因内部普通双引号提前结束。
- 字符串内转义按 `\` + N 个 `#` 识别；注释标记 `/*`、`//` 位于字符串内容时保持原样，不会被当作真实注释删除。
- 保留原有真实行注释、嵌套块注释、普通转义字符串行为与 AST 确认/共享解析预算。
- 没有改变泛型遮蔽、注释候选调度和 `class func` 派发逻辑。

## 失败到通过证据

- 新增回归用例位于 `mcp_server/tests/test_swift_receiver_backend.py`，覆盖：单 `#`、双 `#`、单行原始字符串中的注释标记、多行原始字符串含普通引号/注释标记、多行原始字符串含三引号与 `/*`、普通转义字符串、真实行注释、嵌套块注释。全部夹具均通过 `/usr/bin/swiftc -typecheck`。
- 修复前运行初版 8 个新用例：`2 failed, 6 passed`；失败的正是单 `#` 与双 `#` 原始字符串用例（多行普通引号对照在旧实现中未触发截断）。随后补充含三引号的多行原始字符串用例，覆盖旧实现按无 hash `"""` 提前闭合的同类边界。
- 修复后上述 9 个用例全部通过；每个用例同时断言 `_strip_swift_comments` 保留真实 extension 文本，以及 outbound/inbound 都拒绝误连并返回稳定 `ambiguous_member`，且 `scan.limited=false`。
- 第二轮审核复现脚本输出：`reproduce-r2-before.json` → `reproduce-r2-after.json`：raw_string、raw_string_two_hashes 均从错误确定边变为双向空边且 `ambiguous_member`；ordinary_string_control 与 nested_comment_control 保持 `ambiguous_member`。
- 第一轮审核复现脚本重跑结果保持不变：泛型两组仍为 `unsupported_type_syntax`，注释 extension 仍为 `ambiguous_member`，`class func` 仍为 `virtual_candidate`，concrete/static 对照仍为确定边。

## 验证

- `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q mcp_server/tests experiments/code_index/tests`：**1044 passed**。
- Swift 相关 Ruff：`All checks passed!`；`git diff --check` 无输出。
- 新配对目录：`experiments/code_index/swift-paired-2026-12-18-review-r2-fixed/`。
  - 文本：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 0/4，回读 32/32，39 调用 / 23 页 / 19,196 token。
  - 内置：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 4/4，回读 29/29，48 调用 / 29 页 / 27,307 token。
  - `complete=true`、`source_unchanged=true`，`implementation_sha256` 与当前 `swift_index.py`、`builtin_index.py` 一致。
  - 与上一轮 `swift-paired-2026-12-18-review-fixed` 相比，归一化 snapshot ID 与分页 cursor 哈希后所有目标记录、工具调用请求与响应完全相同；内置 token 27,307 较 26,883 的差异来自随机临时目录派生的快照/游标哈希分词，非实现响应变化。

## 剩余边界

- 固定回归集仍是开发使用的回归集，不是独立 holdout；未改模块模型与旧限制。
- 未 commit。
