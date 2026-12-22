# Agent 端到端评分与语义复核协议 v3（2026-12-18）

本协议是 v2 的审计证据修订版，不覆盖 v2 文件。绑定原冻结题库 `tasks.json`：
`593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`。

## 相对 v2 的新增约束

1. **引文必须来自答案原文并具有条目相关性**
   - 每条 relation、call_site、branch 的 `quote` 必须是绑定 `answer_sha256` 答案文本中的连续子串。
   - 每条 requirement 在 `requirements.json` 中声明 `quote_terms`；`quote` 必须命中其中至少一个相关性词，拒绝无关引文。
   - `uncertainty` 在要求不确定性时同样提供答案原文短摘录，并命中 `uncertainty_quote_terms`。
2. **来源复核按文件记录仓库与完整 commit**
   - `source_provenance.claims` 必须覆盖该题 `reference_evidence` 的每个文件。
   - 每个文件条目：
     - `claimed_repositories`：答案明确声称的仓库 ID（可为空）；
     - `repository_quote`：支持该仓库声称的答案原文短摘录；无声称时为空；
     - `claimed_commits`：答案声称的完整 40 位 commit SHA（可为空）；
     - `commit_mentioned`：是否提及 commit；
     - `commit_quote`：支持 commit 声称的答案原文短摘录；无提及时为空；
     - `comment`：人工判断说明。
   - 若答案只给出可唯一展开的短 SHA，复核记录填写其完整 SHA，并在 `commit_quote` 保留答案原短 SHA；评分器接受答案中的短 SHA 前缀（至少 7 位）作为支持。
   - 评分器交叉校验：声称的仓库/commit 必须是该语言组 provenance 已知值；引文必须出现在答案原文；commit 声称必须与短前缀一致；错误仓库或错误 commit 会使该文件来源判错；`source_provenance.correct` 必须与逐文件计算结果一致。
3. **拒绝伪造与自相矛盾**
   - 伪造引文（不在答案中）、无关引文（未命中 quote_terms）、无效 commit（不在 provenance 已知集合或引文不支持）、错误来源却声明 correct=true 均直接报错。
4. **保留既有失败**
   - 新旧复核中的语义问题（尤其索引组 `swift-setmode-callers` 调用计数 13/9 写成错误值）原样保留为失败，不因本轮修订而修正结论。

自动读取证据校验（工作区路径、仓库 ID、commit、仓库相对路径、交付行范围）仍与 v2 相同。
