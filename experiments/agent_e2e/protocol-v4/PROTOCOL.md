# Agent 端到端评分与语义复核协议 v4（2026-12-18）

本协议是 v3 的审计完整性修订版，不覆盖 v2/v3 文件。绑定原冻结题库 `tasks.json`：
`593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`。

## 相对 v3 的新增约束：来源主张完整性

v3 的 bug 是只验证已填写的 claim，允许漏记答案中已经出现的 commit/仓库来把错误来源改成正确。v4 增加：

1. **显式适用文件范围**
   - `source_provenance.claims` 每条 claim 用 `applies_to_files` 显式列出该答案片段适用于哪些要求文件；全局快照句可一次列出多份文件，避免静默忽略。
   - 每份要求文件必须至少被一条 claim 覆盖；禁止空覆盖或未知文件。
2. **答案中出现的主张必须完整登记**
   - 评分器从绑定 `answer_sha256` 的答案文本中扫描本语言组 provenance 已知的仓库标识（仓库 ID/仓库名/唯一 requested_ref）以及已知 commit（完整 SHA 或至少 7 位短前缀，排除 ev-ID）。
   - 对每份要求文件，适用于该文件的 claims 必须完整记录所有被答案提及的仓库与完整 commit；漏记任何一项直接拒绝（不能通过删除 claim 把错误来源改成正确）。
   - commit 短前缀在复核记录中展开为完整 40 位 SHA；`commit_quote` 必须为答案原文子串并支持该完整 SHA/短前缀。
3. **原有校验保留**
   - 引文绑定答案原文并命中 `quote_terms`；
   - 仓库/commit 必须在 provenance 已知集合，`source_provenance.correct` 必须与逐文件一致性结果相符；
   - 错误仓库或错误 commit 若被答案明确写出，必须如实记录并判 `correct=false`；不得漏记或谎报。

## 复核结论边界

- 本轮只修来源复核完整性与评分器，不重评所有语义结论、不重新调用模型、不改 v2 原始运行。
- 既有失败继续保留：索引组 `swift-setmode-callers` 的调用计数错误仍为语义失败；旧基线 ObjC++ 错误来源仍为来源失败。
