# Agent E2E v3 独立复核

复核日期为 2026-12-18。

## 结论

**v3 审计修订仍未通过最终验收。** 引文现在绑定到答案原文，并按 `quote_terms` 做了最低相关性检查。v3 评分复算与保存结果一致，20 项评分测试通过。v2 中发现的调用计数错误仍保留为失败。

本轮发现一项来源复核完整性漏洞。评分器验证已记录的 commit 声称，却不验证答案中出现的 commit 是否全部登记。把答案确实包含的 commit 从 `claimed_commits` 删除，将 `commit_mentioned` 改为 `false` 并清空 `commit_quote`，新运行 20 行评分仍被接受，来源正确率仍为 10/10。对旧答案中已标记错误的 Objective-C++ 来源做相同修改，并将 `source_provenance.correct` 改为 `true`，评分器也接受，来源结论从错误变成正确。

因此，v3 能拒绝伪造或不匹配的已填写 commit，却无法发现遗漏登记的错误来源主张。来源正确率 10/10 及旧基线 9/10 仍可通过复核数据漏项被改变。该缺口阻断本节点最终验收。

## 已独立确认

- v3 重新计算的 `summary`、`paired`、`rows` 与 `scores-v3-2026-12-18.json` 一致。
- `uv run --project mcp_server pytest -q experiments/agent_e2e/tests/test_score_agent_e2e.py experiments/agent_e2e/tests/test_score_agent_e2e_v2.py experiments/agent_e2e/tests/test_score_agent_e2e_v3.py` 通过，结果为 20 passed。
- 上轮审核记录的 65 个受保护文件哈希未变化，v2 新旧复核和评分文件哈希也未变化。
- 当前新运行来源摘录、commit 及自动读取来源校验按现有复核记录均通过；发现针对的是复核记录未登记答案中已经存在的来源主张。
- 本轮未修改 v3 交付物、运行数据、原始评分或产品代码，也未重跑模型。

## P1：来源 claim 可通过漏记绕过

复现方式已写入 `audit.py` 和 `audit-results.json`。

新运行反例使用 `kotlin-photo-filechain`。答案中写明该快照 commit `1dca7be0552d53847473e157df84dd8ca928a3e4`。复核记录原本将它正确登记。将该条改为 `claimed_commits=[]`、`commit_mentioned=false`、`commit_quote=""` 后，v3 仍接受全部 20 条答案且总评分不变。

旧基线反例使用 `objcxx-crash-paths`。答案明确写了错误主仓 commit `bf792161f46ad05b189f2f7588614be1d6080fe0`。原复核把它记作来源错误。清空该 commit 声称并标为未提及，再把 `source_provenance.correct` 改为 `true`，`validate_review_v3()` 返回来源正确。

根因位于 `_validate_source_claims()`。`commit_mentioned` 只需和 `claimed_commits` 是否为空一致。空值路径不会搜索绑定答案中是否出现了 provenance 已知 commit 或其短前缀。因此，协议允许复核者漏记来源主张来掩盖错误来源。

### 修复建议

- 对每个要求来源文件，明确界定答案中哪些片段属于该文件的来源主张，并要求完整记录这些片段及对应仓库、commit。
- 若答案摘录出现完整 commit 或可识别短前缀，检查对应 claim 是否记录了它。对无法自动关联文件的全局来源句，应使用显式的多文件 claim 或“全局适用”字段，避免静默忽略。
- 新增回归测试，删除一个已出现的正确 commit claim，以及删除旧 Objective-C++ 错误 commit claim，评分都应拒绝或保留错误结论。
- 修复后重算 v3 来源结果，保留旧错误结论；无需重新运行模型。

## 范围说明

本轮审计确认交付引文均通过评分器的答案子串与词项检查，但没有逐题重新判断全部语义结论。结论集中于 v3 来源复核记录及评分逻辑的完整性。
