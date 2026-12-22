# Agent E2E 仓库名称精确匹配修订报告（v6，2026-12-18）

## 1. 修复目标

修复 v5 审核发现的 P1：仓库名称检测使用子串包含匹配，导致 `仓库 XesAppMainCodeFake` 因包含已知 basename `XesAppMainCode` 被误判为已知仓库，来源正确性仍可通过。

本轮只修订来源名称匹配与对应负例，**未修改 v2/v3/v4/v5 文件、原始运行、产品代码，未重新调用模型**。修订写入 `protocol-v6/`。

## 2. 修复内容

`score_agent_e2e_v6.py` 在未知来源扫描中将仓库名称匹配改为：

- 仓库 ID 精确匹配；
- 提取的仓库名称先规范化（去除首尾空白、引号、可选 `.git`、首尾 `/`），再仅按以下精确集合判断：
  - 已知仓库完整名称（`repository_name`）；
  - 已知仓库 basename（最后路径段，如 `XesAppMainCode`）；
  - 仓库 ID；
  - 唯一 `requested_ref`；
- 禁止 `token in name or name in token` 子串包含；仿冒后缀、前缀、数字后缀、连字符后缀及 `registry-*` 前缀仿冒均判未知来源并拒绝；
- 保留 v5 全部规则：未知 40 位 SHA、commit/source 语境未知短前缀、未知 `registry-*`、未知仓库语境名称、已知来源漏记完整性、引文绑定与相关性、旧错误来源保留。

## 3. 新增/保留测试

新增 `tests/test_score_agent_e2e_v6.py`（21 项），包括：
- 审核复现 `XesAppMainCodeFake` → 拒绝（未映射的仓库标识）；
- `PrefixXesAppMainCode`、`XesAppMainCode-extra`、`XesAppMainCode2` → 拒绝；
- 路径片段仿冒 `XesAppMainCode/extra`、`prefix/XesAppMainCode`、`peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCodeFake`、`peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode/extra`、`peiyou_xueersiapp_XesAppModuleiOS/Fake/XesAppMainCode` → 拒绝；
- `registry-<已知ID>fake` → 拒绝；
- 规范化完整名称、basename 与 `.git` 后缀的已知仓库名（`peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode[.git]`、`XesAppMainCode[.git]`）可通过；
- 原有未知 SHA、未知短前缀、未知 registry、已知 commit 漏记、旧 Objective-C++ 错误来源、伪造引文、无关引文等负例继续通过。

六套评分测试合计 **55 passed**。

## 4. 复算结果

v6 复算结果与 v3/v4/v5 一致：

| 指标 | 新文本组 | 新索引组 |
|---|---:|---:|
| 语义正确 | 10/10 | **9/10** |
| 来源正确性 | 10/10 | 10/10 |
| 严格引用读取覆盖 | 9/10 | 10/10 |
| 完整工具轨迹有效 | 10/10 | 10/10 |

- 新索引组 `swift-setmode-callers` 的调用计数错误继续保留为语义失败。
- 旧基线来源结论保持文本 9/10、索引 9/10；旧基线语义/引用覆盖保持 10/10、9/10 与 8/10、7/10。

## 5. 交付物与哈希

- 协议：`experiments/agent_e2e/protocol-v6/PROTOCOL.md`（`c08f89bc...`）
- 要求：`experiments/agent_e2e/protocol-v6/requirements.json`（`896e3f24...`）
- 来源映射：`experiments/agent_e2e/protocol-v6/source-provenance.json`（`6a80b11c...`）
- 复核记录：
  - `experiments/agent_e2e/protocol-v6/reviews-old-answers-v6-2026-12-18.json`（`c21f4a85...`）
  - `experiments/agent_e2e/protocol-v6/reviews-rerun-v2-v6-2026-12-18.json`（`399b9fdd...`）
- 评分器与脚本：
  - `experiments/agent_e2e/score_agent_e2e_v6.py`（`067e23d8...`）
  - `experiments/agent_e2e/score_legacy_answers_v6.py`
  - `experiments/agent_e2e/tests/test_score_agent_e2e_v6.py`
- 评分 JSON：
  - `experiments/agent_e2e/scores-v6-2026-12-18.json`（`88a4707d...`）
  - `experiments/agent_e2e/scores-v6-legacy-review-2026-12-18.json`（`4ec11af1...`）

## 6. 验证

- 六套评分测试：`55 passed`。
- `tsc --noEmit` 通过。
- 旧 65 个受保护文件哈希 0 changed；v2 三份、v3 四份、v4 四份、v5 四份审核记录文件哈希均未变化。
- 未修改 v2/v3/v4/v5 交付文件、未重跑模型；未提交 Git commit。
