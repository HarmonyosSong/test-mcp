# Agent 端到端评分与语义复核协议 v5（2026-12-18）

本协议是 v4 的未知来源检测修订版，不覆盖 v2/v3/v4 文件。绑定原冻结题库 `tasks.json`：
`593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`。

## 相对 v4 的新增约束：答案侧未知来源检测

v4 只扫描 provenance 内已知的仓库与 commit，允许答案写出未知来源而复核不登记。v5 增加：

1. **通用未知 commit 检测**
   - 扫描答案中任意 40 位十六进制 SHA（排除 ev-ID 等带前缀/更长十六进制片段）；若不在该语言组 provenance 的 commit 集合中，直接拒绝。
   - 扫描 commit/source 语境中的 7–39 位十六进制前缀（`commit`、`提交`、`snapshot`、`快照`、`@` 等上下文）；若不能前缀匹配 provenance 已知 commit，直接拒绝。
2. **未知仓库检测**
   - 扫描任意 `registry-*` 形式仓库 ID；若不在 provenance 已知仓库 ID 中，直接拒绝。
   - 扫描显式“仓库/repository/repo + ASCII 名称”语境；名称不匹配已知仓库名/ID/ref，直接拒绝。
3. **完整性处理顺序**
   - 保留 v4 的已知仓库/commit 完整性校验、`applies_to_files` 覆盖校验、引文绑定和 `source_provenance.correct` 一致性；
   - 未知来源检测在已知 completeness 校验之后执行，任何未映射项直接报错，不能通过漏记 claim 变成来源正确。
4. **既有失败保留**
   - 新索引组 `swift-setmode-callers` 调用计数错误继续为语义失败；
   - 旧基线 ObjC++ 错误来源继续为来源失败；不重跑模型、不改 v2 原始运行。
