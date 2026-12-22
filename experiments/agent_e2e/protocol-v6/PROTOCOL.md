# Agent 端到端评分与语义复核协议 v6（2026-12-18）

本协议是 v5 的仓库名称匹配修订版，不覆盖 v2/v3/v4/v5 文件。绑定原冻结题库 `tasks.json`：
`593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`。

## 相对 v5 的新增约束：仓库名称精确/规范化匹配

v5 统一扫描答案中的来源语境名称时使用子串包含匹配，导致 `仓库 XesAppMainCodeFake` 因为包含已知 basename `XesAppMainCode` 而被误认为已知仓库。v6 改为：

1. **仓库 ID 精确匹配**：`registry-*` 标识必须与 provenance 中已知仓库 ID 完全相等，不做子串或规范化包含。
2. **仓库名称规范化后精确匹配**：对提取的仓库名称去除首尾空白、引号与可选 `.git`、去除首尾斜杠后：
   - 等于已知仓库完整名称（`repository_name`）或完整 basename（最后路径段）才算已知；
   - 含路径的名称按完整路径段精确匹配（例如 `peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode`），不允许已知名称作为子串出现在更长的未知名称中；
   - 唯一 `requested_ref` 仍可作为已知来源标识精确匹配；
   - `XesAppMainCodeFake`、`XesAppMainCode-extra`、`prefixXesAppMainCode` 等仿冒名称均判未知。
3. 其余约束保持：未知 registry ID、任意未知 40 位 SHA、commit/source 语境未知短前缀、未知仓库语境名称直接拒绝；已知来源漏记完整性、引文绑定与相关性、来源正确性一致性校验不变。
4. 既有失败保留：新索引组 `swift-setmode-callers` 计数错误仍为语义失败；旧基线 ObjC++ 错误来源仍为来源失败；不重跑模型、不改原始运行。
