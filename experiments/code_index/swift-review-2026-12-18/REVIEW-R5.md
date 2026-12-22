# Swift 第五轮审核与节点验收

审核日期为 2026-12-18。对象为正则字面量修复、原始源码候选兜底，以及 `swift-paired-2026-12-18-review-r4-fixed/`。

## 验收结论

通过当前约定范围的审核，可以关闭 Swift 同源集合模块模型与显式类型 receiver 导航节点。上一轮正则候选遗漏 P1 已关闭，本轮未发现新增阻断项。

结论覆盖已提交审核的实现、自动化回归、编译检查样例和固定源码配对。现有同源集合假设、模块映射缺失、类型推断及派发边界继续保留，有限测试没有证明完整 Swift 语义正确性。

本轮仅新增本报告、复现脚本及结果、配对核验脚本及结果，未修改产品代码或产品测试，未重写旧审核、配对与冻结文件。未创建 Git commit，HEAD 仍为 `9253bc3`。

## 修复核验

### 正则字面量

`_scan_swift_regex` 在代码扫描中整体跳过扩展正则字面量，避免其中的块注释、行注释和引号改变后续源码扫描状态。

上一轮单井号反例现在保留真实 extension，outbound/inbound 均无边，返回 `ambiguous_member`，`parse_errors=0`、`limited=false`。

双井号反例也保留候选。该形态通过 Swift 编译，但当前 tree-sitter Swift parser 产生解析错误。两方向均为无边、`unknown_receiver_type`、`parse_errors=1`、`limited=false`，遵守现有保守拒绝规则。

行注释标记、含双引号、转义定界符和多行正则对照也已独立复验。

### 原始源码候选兜底

`_build_lexical_index` 从原始文本与掩码文本的并集收集声明和显式 import 候选。候选仍由共享预算内的 AST 解析确认。

除了既有 22 组样例，本轮增加六组审核检查，总计 **28 组**。所有源码夹具均在临时目录通过 `/usr/bin/swiftc -typecheck`。

| 额外检查 | 实测结果 |
| --- | --- |
| 正则里的行注释标记 | 双向无边，`ambiguous_member` |
| 正则里的转义定界符 | 双向无边，`ambiguous_member` |
| 多行正则 | 双向无边，`ambiguous_member` |
| 人为将 Ext.swift 掩码文本全部清空 | 原始源码仍调度真实 extension，双向无边，`ambiguous_member` |
| 注释和字符串中放入假 extension、类型与显式 import | AST 不把它们当成声明或 import，真实唯一方法继续双向命中 |
| 临时将共享解析文件上限设为 2 | 两方向均只解析 2 文件，`limited=true`，无错误调用边 |

故障注入和预算上限调整仅通过审核进程内的 mock 生效，没有修改产品配置或实现文件。

## 独立测试和静态检查

完整测试命令如下。

```bash
uv run --with tiktoken==0.12.0 --project mcp_server pytest -q \
  mcp_server/tests experiments/code_index/tests
```

结果为 **1056 passed in 19.40s**。

Swift 实现、后端、Swift 测试、runner、library、scorer、评分测试与本轮审核脚本的 Ruff 检查全部通过。`git diff --check` 无输出。

原始字符串、插值及嵌套字符串、合法注释、泛型遮蔽、可重写 class 方法派发分类和正常 concrete/static receiver 对照均保持正确。

## 最新配对独立复核

在内存中重新计算评分，结果逐项等于保存的 `scores.json`。没有调用会重写交付文件的 scorer CLI。

| 方法 | 声明 | 确定目标 | 虚方法候选 | 分类错误 | 屏障误连 | 原因命中 | 候选位置回读 | 调用 | 页 | Token |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 文本 | 6/6 | 5/5 | 12/12 | 0 | 0 | 0/4 | 32/32 | 39 | 23 | 19,196 |
| 内置 | 6/6 | 5/5 | 12/12 | 0 | 0 | 4/4 | 29/29 | 48 | 29 | 27,102 |

以下项目全部核验通过。

- 两路完成标志、源码未变标志、逐题完成状态及预算。
- 当前 Swift 实现、后端、runner、library、manifest、labels 和 questions 的哈希。
- 11 个冻结源码及原缓存文件的内容 SHA-256 和行数。
- 全部工具请求与响应按 `o200k_base` 的 Token 重新计数及成本汇总。
- 52 条读取凭据与对应响应的文件路径、行范围和内容 SHA-256。
- 归一化快照标识及分页游标后，与上一轮 `swift-paired-2026-12-18-review-r3-fixed/` 的两路请求、响应与其余目标记录相同，读取凭据完全相同。支持交付说明对 Token 差异的解释。
- Kotlin 冻结标注、26 个历史文件聚合指纹、8 个既有 Swift 历史 JSON 与 Swift 冻结输入指纹均未变。

文本候选位置回读覆盖为 32/32，页面交付为 22/23。一个截断页由后续读取覆盖，保留这两项指标的区别。

## 保留的证据边界和非阻断建议

- 固定 11 文件曾参与开发，属于固定回归集，不能据此宣称独立泛化评测通过。
- 文本的类别命中表示金标调用点检索，未证明派发分类。
- 当前样本的内置路径使用 27,102 Token，文本使用 19,196 Token。此结果没有体现 Token 成本优势，后续应按最终诊断与证据质量评估收益。
- 原始文本兜底会让注释和字符串中的候选也触发有界 AST 检查。当前样例证明它们不会直接变成声明或调用边，较大源码集合上的额外解析成本与预算影响仍需持续测量。
- 建议将本轮的掩码故障注入、假声明 AST 确认和预算检查纳入永久产品回归。它们已经有独立审核证据，本建议不阻断本次验收。

## 本轮材料

- `reproduce-r5.py` 与 `results-r5.json` 保存 28 组编译检查和双向导航结果。
- `audit-r5.py` 与 `audit-r5-results.json` 保存配对、Token、读取凭据、保护指纹和复现断言核验。

以下命令从仓库根目录运行，结果输出到终端，保留已有材料。

```bash
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/reproduce-r5.py
uv run --with tiktoken==0.12.0 --project mcp_server python \
  experiments/code_index/swift-review-2026-12-18/audit-r5.py
```
