# Agent E2E 未知来源检测修订报告（v5，2026-12-18）

## 1. 修复目标

修复 v4 审核发现的 P1：答案中如果出现 provenance 之外的仓库/commit，而复核没有登记，v4 扫描器只查已知值会忽略它并判来源正确。

本轮只修订评分器来源扫描与对应负例，**未修改 v2/v3/v4 文件、原始运行数据、产品代码，未重新调用模型**。修订写入 `protocol-v5/`。

## 2. 修复内容

### 2.1 答案侧未知来源检测

新增于 `score_agent_e2e_v5.py`：

- **任意 40 位 hex SHA**：在答案中扫描 40 位十六进制 token（排除 ev-ID/长 token 片段）；不在该语言组 provenance commit 集合中直接拒绝。
- **commit/source 语境中的 7–39 位十六进制前缀**：扫描 `commit`、`提交`、`snapshot`、`快照`、`@` 等上下文中的短 SHA；不能前缀匹配 provenance 已知 commit 的视为未映射来源，直接拒绝。
- **通用仓库标识**：扫描 `registry-*` 仓库 ID，不在 provenance 已知仓库集合中直接拒绝。
- **显式仓库/来源语境名称**：扫描“仓库/repository/repo + ASCII 名称”语境，名称不匹配 provenance 已知仓库 ID/名称/ref 的视为未映射来源，直接拒绝。
- 执行顺序：先保留 v4 的已知仓库/commit 完整性、`applies_to_files` 覆盖、引文原文绑定、来源一致性校验；再执行未知来源扫描；任何未映射项直接报错，不能通过不写 claim 被忽略。

### 2.2 负例测试

新增 `tests/test_score_agent_e2e_v5.py`（7 项）：

- 审核复现：给 `kotlin-photo-filechain` 绑定答案追加“仓库 `registry-unknown`，commit `000...000`”且不改来源 claim → 拒绝（未映射的仓库标识）；
- 答案只追加未知 40 位 commit → 拒绝；
- 答案 commit 语境出现未知短前缀（如 `commit deadbeef123`）→ 拒绝；
- 答案仓库语境出现未知名称（`仓库 UnknownSourceRepo`）→ 拒绝；
- 已知 commit 漏记仍被 v4 完整性校验拒绝；
- 旧 Objective-C++ 错误 commit 仍保留错误结论，谎报 `correct=true` 被拒绝；
- 伪造引文、无关引文仍被拒绝。

五套评分测试合计 **34 passed**。

## 3. 复算结果

v5 复算结论与 v3/v4 一致：

| 指标 | 新文本组 | 新索引组 |
|---|---:|---:|
| 语义正确 | 10/10 | **9/10** |
| 来源正确性 | 10/10 | 10/10 |
| 严格引用读取覆盖 | 9/10 | 10/10 |
| 完整工具轨迹有效 | 10/10 | 10/10 |

- 新索引组 `swift-setmode-callers` 的“13 处 / 9 次 arrow”错误继续为语义失败。
- 旧基线来源结论保持文本 9/10、索引 9/10（`objcxx-crash-paths` 错误主仓 commit 保留为来源错误）。
- 旧基线语义/引用覆盖保持文本 10/10、索引 9/10，引用覆盖 8/10 与 7/10。

## 4. 交付物与哈希

- 协议：`experiments/agent_e2e/protocol-v5/PROTOCOL.md`（`5d94d54c...`）
- 要求：`experiments/agent_e2e/protocol-v5/requirements.json`（`10066cea...`）
- 来源映射：`experiments/agent_e2e/protocol-v5/source-provenance.json`（`6a80b11c...`）
- 复核记录：
  - `experiments/agent_e2e/protocol-v5/reviews-old-answers-v5-2026-12-18.json`（`205f8595...`）
  - `experiments/agent_e2e/protocol-v5/reviews-rerun-v2-v5-2026-12-18.json`（`0bfeefea...`）
- 评分器与测试：
  - `experiments/agent_e2e/score_agent_e2e_v5.py`（`cc311c08...`）
  - `experiments/agent_e2e/score_legacy_answers_v5.py`
  - `experiments/agent_e2e/tests/test_score_agent_e2e_v5.py`
- 评分 JSON：
  - `experiments/agent_e2e/scores-v5-2026-12-18.json`（`c3e33d82...`）
  - `experiments/agent_e2e/scores-v5-legacy-review-2026-12-18.json`（`ba6677c7...`）

## 5. 验证

- 五套评分测试：`34 passed`。
- `tsc --noEmit` 通过。
- 旧 65 个受保护文件哈希 0 changed；v2 三份、v3 四份、v4 四份审核记录文件哈希均未变化。
- 未修改 v2/v3/v4 交付文件、未重跑模型；未提交 Git commit。
