# Swift 审核三项修复交付（2026-12-18）

依据 `experiments/code_index/swift-review-2026-12-18/REVIEW.md` 修复三项问题。未改动旧配对目录、冻结源码、冻结标签或问题文件。

## 修复项

1. **P1 泛型参数遮蔽顶层具体类型**（`mcp_server/src/harmony_repo_mcp/swift_index.py`）
   - `_local_type_shadow` 增加有效泛型作用域检查：遍历调用者方法及其外层类型声明的 `type_parameters`，同名泛型参数遮蔽顶层具体类型。
   - 在遮蔽时按既有局部类型遮蔽口径返回稳定原因 `unsupported_type_syntax`，不建边。
   - 新增回归：方法泛型、owner 泛型、两跳 outbound 与 inbound（depth=2）、以及无关泛型参数不阻断具体 receiver 的对照。
2. **P1 声明关键字后合法注释导致漏扫与双向不一致**
   - 新增 `_strip_swift_comments`：词法候选调度前把 `//`、可嵌套 `/* */` 注释替换为空白（保留换行、跳过字符串字面量），覆盖 concrete/protocol/typealias/extension/显式类型 import 的全部候选正则；AST 确认与共享解析预算不变。
   - 新增回归：块注释与换行注释下的 extension 竞争双向 `ambiguous_member`（含无注释对照）、concrete 声明、protocol、typealias、显式 import 无冲突与本地冲突。
3. **P2 可重写 `class func` 派发分类**
   - 新增 `_is_overridable_class_method` 区分 `class func` 与 `static func`；`_is_virtual` 不再将所有 `static` 标记方法判为非虚。
   - `class func`（非 private、非 final 方法、非 final class）的 self 调用输出 `resolution=lexical_candidate`、`dispatch=virtual_candidate`。
   - 新增回归：可重写 `class func` 双向分类；`static func`、`final class func`、`final class` owner 保持确定边对照；`class func` 实例 receiver 仍为 `static_instance_mismatch`。

## 失败到通过证据

- 新增 21 个测试先运行：`15 failed, 6 passed`（6 个通过项为无注释、具体 receiver、不可重写对照）。
- 修复后同组测试：`21 passed`。
- 审核反例脚本 `experiments/code_index/swift-review-2026-12-18/reproduce.py`：
  - 修复前输出保存为 `reproduce-before.json`：comment_extension 误连 Cell.swift write 且 eval 投影 deterministic；generic_method/generic_owner 双向误连；overridable_class_method 无派发标记。
  - 修复后输出保存为 `reproduce-after.json`：comment_extension 双向空边且 `ambiguous_member`；generic_method/generic_owner 双向空边且 `unsupported_type_syntax`；concrete_receiver 与 static_method_control 保持确定边；overridable_class_method 双向 `lexical_candidate`/`virtual_candidate`，评测投影为 `virtual_candidate`。

## 验证

- `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q mcp_server/tests experiments/code_index/tests`：**1035 passed**。
- Swift 相关 Ruff：`All checks passed!`；`git diff --check` 无输出。
- 新配对目录：`experiments/code_index/swift-paired-2026-12-18-review-fixed/`（旧目录只读未变）。
  - 文本：声明 6/6，确定目标 5/5，虚方法候选 12/12，屏障误连 0，未解析原因 0/4，回读 32/32，39 调用 / 23 页 / 19,196 token。
  - 内置：声明 6/6，确定目标 5/5，虚方法候选 12/12，分类错误 0，屏障误连 0，未解析原因 4/4，回读 29/29，48 调用 / 29 页 / 26,883 token。
  - `complete=true`、`source_unchanged=true`，run-config 中 `implementation_sha256` 与当前 `swift_index.py`、`builtin_index.py` 一致。
  - 本次内置 token 26,883 较上一轮 26,676 的 +207 来自临时目录派生的 snapshot_id/cursor 哈希分词差异；归一化快照标识后所有工具响应与调用序列一致，命中与分类指标不变。

## 保持不变的边界

- 同源集假设、双端共享边集合、冻结回归集不是独立 holdout 等限制与上一轮一致。
- 未实现 protocol witness 派发或子类实际实现查找；`class func` 仅从确定边改归虚方法候选。
- 未 commit。
