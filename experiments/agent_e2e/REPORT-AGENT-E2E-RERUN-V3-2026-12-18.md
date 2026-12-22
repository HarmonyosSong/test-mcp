# Agent E2E 评分审计证据修订报告（v3，2026-12-18）

## 1. 本轮范围

本轮只修订人工语义复核的审计证据与评分器校验，**没有修改 v2 运行产物、没有重新调用模型、没有改动旧交付文件**。

- v2 独立审核指出的两项 P1：
  1. 关系/调用点/分支引文全部为“见答案正文”，未绑定答案原文，也未校验相关性；
  2. 人工来源记录的 `observed_commits` 是语言名，没有可核验的完整 commit SHA，评分器只验证仓库 ID。
- 保留 v2 原文件不覆盖；修订后的协议、复核和评分写入新版本目录 `protocol-v3/`。
- 旧基线 65 个受保护文件、v2 审核记录的三份文件哈希（新旧 reviews、`scores-v2-2026-12-18.json`）复算均未变化。

## 2. 修订内容

### 2.1 引文绑定答案原文并检查相关性

- 新增 `protocol-v3/requirements.json`：为每条 relation / call_site / branch 增加 `quote_terms`，为需要不确定性说明的题增加 `uncertainty_quote_terms`。
- 新增 `score_agent_e2e_v3.py`：
  - 每条 relation / call_site / branch 的 `quote` 必须是对应答案文本中的连续子串（答案由 `answer_sha256` 绑定）；
  - `quote` 必须命中该项 `quote_terms` 中至少一个相关性词，拒绝与条目无关的原文片断；
  - 要求不确定性的题目必须提供原文引文并命中不确定性词。
- 新旧两份 v3 复核共 408 条 relation/call_site/branch 引文全部替换为答案中的真实短摘录：
  - 旧答案复核 204 条，99 个不同引文，最短 19 字符、最长 240 字符，占位引文 0；
  - 新答案复核 204 条，99 个不同引文，最短 19 字符、最长 239 字符，占位引文 0；
  - 已由 v3 评分器逐条校验为答案原文子串且命中 `quote_terms`。

### 2.2 人工来源改为按文件记录仓库与完整 commit

- v3 复核的 `source_provenance.claims` 按该题 `reference_evidence` 的每个文件列出：
  - `claimed_repositories`、`repository_quote`；
  - `claimed_commits`（完整 40 位 SHA）、`commit_mentioned`、`commit_quote`；
  - `comment`。
- 评分器校验：
  - 必须覆盖该题所有证据文件且不可重复；
  - 声称仓库必须属于该语言组 provenance，引文必须支持该仓库（仓库 ID/仓库名/唯一 ref）；
  - 声称 commit 必须是 40 位 SHA，且属于该语言组 provenance；引文必须包含完整 SHA 或至少 7 位可识别前缀；短 SHA 在复核记录中展开为完整 SHA；
  - 答案未提及时记录 `commit_mentioned=false`、`claimed_commits=[]`、空引文，并明确说明“未明确声称”；
  - 逐文件计算一致性与 `source_provenance.correct` 必须一致，谎报正确或伪造引文/commit 直接拒绝。
- 新旧 v3 复核各 42 条文件级来源 claim：
  - 旧答案：11 个文件记录仓库主张、20 个文件记录 commit 主张，其中 `objcxx-crash-paths` 仍保留错误主仓 commit `bf792161...` 为来源不正确（18/20 记录先前的语言名问题已消除）；
  - 新答案：19 个文件记录仓库主张、18 个文件记录 commit 主张，全部与 provenance 一致；
  - v3 评分汇总与 v2 保持相同：新文本组语义 10/10、新索引组语义 9/10（`swift-setmode-callers` 的“13 处 / 9 次 arrow”错误继续保留为失败）；新两组来源 10/10、严格引用覆盖文本 9/10、索引 10/10；旧基线语义文本 10/10、索引 9/10、来源各 9/10、严格引用覆盖文本 8/10、索引 7/10。

### 2.3 负例回归测试

新增 `tests/test_score_agent_e2e_v3.py`，覆盖：
- v3 从真实运行与真实复核重算的 `summary`/`paired` 与保存结果一致；
- 所有交付复核不含占位引文，commit 字段均为完整 SHA；
- 审核同款反例：把全部引文改为答案中不存在的伪造文字、全部 commit 改为无效值 → 拒绝；
- 单独伪造引文 → 拒绝；
- 无关原文引文（“判定：信息查询”不命中条目相关性词）→ 拒绝；
- 未知 commit / provenance 外 commit、引文不支持已声称 commit → 拒绝；
- 未知仓库、旧基线真实错误来源记录可被复核但判 `source_provenance.correct=false`，谎报 `correct=true` → 拒绝。
- 原 v2/旧评分测试保留；三套测试合计 **20 passed**。

## 3. 新版本交付物

- 协议与要求：`experiments/agent_e2e/protocol-v3/PROTOCOL.md`、`protocol-v3/requirements.json`、`protocol-v3/source-provenance.json`
- 复核记录：
  - `experiments/agent_e2e/protocol-v3/reviews-old-answers-v3-2026-12-18.json`
  - `experiments/agent_e2e/protocol-v3/reviews-rerun-v2-v3-2026-12-18.json`
- 评分器：
  - `experiments/agent_e2e/score_agent_e2e_v3.py`
  - `experiments/agent_e2e/score_legacy_answers_v3.py`
  - `experiments/agent_e2e/tools/build_reviews_v3.py`
  - `experiments/agent_e2e/tests/test_score_agent_e2e_v3.py`
- v3 评分 JSON：
  - `experiments/agent_e2e/scores-v3-2026-12-18.json`
  - `experiments/agent_e2e/scores-v3-legacy-review-2026-12-18.json`
- 关键哈希：
  - `protocol-v3/requirements.json`：`dc6b3f453df9a1ba3e47edc14a465bc4a8ac0f4eec5a5feff54b79c8bc2df249`
  - `protocol-v3/reviews-rerun-v2-v3-2026-12-18.json`：`cb47e1a3a2f1c9bc185cc0d494c6b70e4b250dc5e3db7ba0b3d8d400a07e63df`
  - `protocol-v3/reviews-old-answers-v3-2026-12-18.json`：`0a176f0262c1250eb3984a77b5cc67321445423f1cf549dc5d977fe4a20979d9`
  - `scores-v3-2026-12-18.json`：`4661bd0f81d80377195150d4b62428342e1aefb4e58dfd5189baa6dbf8c71769`

## 4. 复现命令

```bash
python3 -I experiments/agent_e2e/score_agent_e2e_v3.py \
  --text experiments/agent_e2e/raw/2026-12-18-rerun-v2/text \
  --index experiments/agent_e2e/raw/2026-12-18-rerun-v2/index \
  --reviews experiments/agent_e2e/protocol-v3/reviews-rerun-v2-v3-2026-12-18.json \
  --output experiments/agent_e2e/scores-v3-2026-12-18.json
python3 -I experiments/agent_e2e/score_legacy_answers_v3.py
env -u VIRTUAL_ENV python3 -I -m pytest -q \
  experiments/agent_e2e/tests/test_score_agent_e2e.py \
  experiments/agent_e2e/tests/test_score_agent_e2e_v2.py \
  experiments/agent_e2e/tests/test_score_agent_e2e_v3.py
```

验证：v3 评分汇总复算一致；`tsc --noEmit` 通过；旧 65 个受保护文件哈希 0 changed；v2 三份审核哈希 0 changed；未改运行时产品代码、未重跑模型；未提交 Git commit。
