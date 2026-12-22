# Agent E2E 来源主张完整性修订报告（v4，2026-12-18）

## 1. 修复目标

修复 v3 审核发现的 P1：来源复核只校验已填写 claim，允许漏记答案中出现的 commit/仓库，从而把错误来源改判为正确。

本轮只修订复核记录结构与评分器完整性校验；**未改 v2 原始运行、未改 v2/v3 文件、未重新调用模型、未改产品代码**。修订写入 `protocol-v4/`。

## 2. 修复内容

### 2.1 显式多文件/全局适用范围

- v4 的 `source_provenance.claims` 每条 claim 使用 `applies_to_files` 显式列出该答案来源片段作用的文件（全局快照句可列出多份文件）。
- 要求每份 `reference_evidence` 文件至少被一条 claim 覆盖，未知文件或超出题目证据文件范围直接拒绝。
- 新/旧复核均保留 `applies_to_files`，不静默忽略全局声明。

### 2.2 从绑定答案自动扫描来源主张，检查是否漏记

`score_agent_e2e_v4.py` 在验证复核时增加完整性校验：

- 从该语言组 provenance 查询所有已知仓库（仓库 ID、仓库名、唯一 requested_ref）与已知 commit（完整 SHA 或至少 7 位短前缀，排除 ev-ID 干扰）；
- 在绑定 `answer_sha256` 的答案原文中自动识别实际出现的仓库/commit 主张；
- 对每份要求文件，适用于该文件的 claim 合集必须完整登记答案中出现的所有仓库和 commit；
- 漏记任何一个（如把 `claimed_commits` 清空并把 `commit_mentioned` 改为 false）直接报错拒绝，不能改变来源结论；
- 保留 v3 的全部校验：引文必须是答案原文子串并命中 `quote_terms`；仓库/commit 必须属于 provenance；引文必须支持声称；`source_provenance.correct` 必须与逐文件一致性一致。

### 2.3 审核反例的回归测试

新增 `tests/test_score_agent_e2e_v4.py`（7 项）：

- 重算 v4 结果与保存 JSON 一致；全局来源句多文件 claim 正常通过；
- 新运行 `kotlin-photo-filechain` 删除 commit 声明并标未提及 → 拒绝（“漏记答案中出现的 commit 主张”）；
- 旧基线 `objcxx-crash-paths` 删除错误 commit 声明并改 `correct=true` → 拒绝，保留原错误结论；
- 删除仓库声明 → 拒绝（“漏记答案中出现的仓库主张”）；
- 文件未覆盖 / 未知文件 → 拒绝；
- 伪造引文、无关引文仍被拒绝；
- 记录错误 commit 却谎报 `correct=true` → 拒绝。

三套旧/新评分测试加 v4 测试合计 **27 passed**。

## 3. 复算结果

v4 重算结果与 v3 保存结论一致，已知失败保留：

| 指标 | 新文本组 | 新索引组 |
|---|---:|---:|
| 语义正确 | 10/10 | **9/10** |
| 来源正确性 | 10/10 | 10/10 |
| 严格引用读取覆盖 | 9/10 | 10/10 |
| 完整工具轨迹有效 | 10/10 | 10/10 |

- 旧基线 v4 复核：语义文本 10/10、索引 9/10；来源两组各 9/10；严格引用覆盖文本 8/10、索引 7/10。
- 新索引组 `swift-setmode-callers` 的“共 13 处 / 9 次 arrow”错误继续为语义失败。
- 旧基线 `objcxx-crash-paths` 的错误主仓 commit `bf792161...` 继续为来源失败。
- 新运行两组来源仍为 10/10；旧基线来源仍为各 9/10。

## 4. 交付物与哈希

- 协议：`experiments/agent_e2e/protocol-v4/PROTOCOL.md`（`09e59485...`）
- 要求：`experiments/agent_e2e/protocol-v4/requirements.json`（`6902ed65...`）
- 来源映射：`experiments/agent_e2e/protocol-v4/source-provenance.json`（`6a80b11c...`）
- 复核记录：
  - `experiments/agent_e2e/protocol-v4/reviews-old-answers-v4-2026-12-18.json`（`8df87eb6...`）
  - `experiments/agent_e2e/protocol-v4/reviews-rerun-v2-v4-2026-12-18.json`（`9577f722...`）
- 评分器与工具：
  - `experiments/agent_e2e/score_agent_e2e_v4.py`（`32860c5d...`）
  - `experiments/agent_e2e/score_legacy_answers_v4.py`
  - `experiments/agent_e2e/tools/build_reviews_v4.py`
  - `experiments/agent_e2e/tests/test_score_agent_e2e_v4.py`
- 评分 JSON：
  - `experiments/agent_e2e/scores-v4-2026-12-18.json`（`156fd26a...`）
  - `experiments/agent_e2e/scores-v4-legacy-review-2026-12-18.json`（`481f433d...`）

## 5. 验证

- `env -u VIRTUAL_ENV python3 -I -m pytest -q experiments/agent_e2e/tests/test_score_agent_e2e.py experiments/agent_e2e/tests/test_score_agent_e2e_v2.py experiments/agent_e2e/tests/test_score_agent_e2e_v3.py experiments/agent_e2e/tests/test_score_agent_e2e_v4.py` → **27 passed**。
- `tsc --noEmit` 通过。
- 旧 65 个受保护文件哈希 0 changed；v2 三份审核记录哈希 0 changed；v3 审核记录的四份文件哈希 0 changed。
- 未修改 v2/v3 交付文件、未重跑模型；未提交 Git commit。
