# trace 工具说明实验人工复核修订（manual-review-v2，2026-12-21）

## 1. 修复审核阻断点

原审核指出顶层 `build_reviews.py` 把 relation/call-site/branch 的 `status` 全部硬编码为 `correct`，把不确定性硬编码为准确、来源硬编码为正确，只从答案中按关键词抽取引文，缺少可审计的人工判定依据。

本轮新增 `trace-description-2026-12-21/manual-review-v2/`，不覆盖顶层实验产物：

- `manual-judgments.json`：独立人工判定来源，覆盖 12 份答案的每个：
  - relation、call-site、branch 的 `status` 与逐项 `comment`；
  - `uncertainty` 的 `present` / `accurate` / `comment`；
  - `source_correct` 与 `source_comment`；
  - `issues`、`declared_answer_correct`、`semantic_summary`；
  - 绑定每份答案的 `answer_sha256`。
- `build_reviews.py`（v2）：只做格式化、校验人工判定完整性、绑定答案哈希、从答案中提取真实引文和来源 claim：
  - **不生成、不推断、不默认任何语义状态**；
  - 缺失任一 relation/call-site/branch 判定、缺失 uncertainty/source/issues/declared 字段、答案哈希不匹配时直接失败；
  - 状态值完全来自 `manual-judgments.json`。
- 生成的新复核：`manual-review-v2/reviews-v6.json`。
- 用 v6 评分口径重新计算：`manual-review-v2/scores-v6.json`。

## 2. 人工复核结论

12 份答案均已逐项人工阅读并对照冻结源码：

- 关系方向、调用点行号、分支映射全部正确（12/12）。
- 不确定性要求：`swift-setmode-callers` 两臂 4 份答案均说明非 final 类动态派发/子类覆写边界，准确；其余题不要求不确定性。
- 来源判断：12 份答案中出现的仓库/commit/版本主张均与冻结 provenance 一致（12/12）；未提及时按未提及处理。
- 语义问题保留：
  - `swift-setmode-callers baseline r2` 称 setMode 调用“共 13 处”，实际源码与表格为 12 处（500/533 等 12 个调用行；第 591–600 行不调用），保留为 material `wrong_call_count`，该运行时语义为不正确；
  - `java-localcache-write baseline r1` 与 `swift-setmode-callers baseline r1` 语义正确，但最终回答没有引用 ev-ID；严格“引用读取页覆盖”由自动证据检查单独判否，人工语义判定不混入引用分。
  - 其余 9 份答案语义正确。

因此基于显式人工判定的结果仍为：

| 指标（每臂 6 次） | baseline | clear |
|---|---:|---:|
| 语义正确 | 5/6 | 6/6 |
| 关系/必需调用点/分支全正确 | 6/6 | 6/6 |
| 严格证据引用+回读覆盖 | 4/6 | 6/6 |
| 来源正确 | 6/6 | 6/6 |
| `trace_code_path` 调用次数 | 0 | 0 |
| 总 billing tokens | 482,248 | 600,483 |
| 总耗时 ms | 108,220 | 125,632 |

人工判定生成的 `manual-review-v2/scores-v6.json` 与顶层原 `scores-v6.json` 的 `summary`、`pairs`、`rows` 完全一致，且 SHA-256 相同（`dde3eb6106f592b491c86e1d3a3f417cc67d61de4c75e55735ea444fc6d5e5cc`）。本轮没有重新调用模型，也没有修改 12 份原始运行、工具轨迹、题面或顶层实验交付文件。

## 3. 验证与哈希

- 新增 `manual-review-v2/tests/test_manual_review_v2.py`（2 passed）：
  - 修改人工判定中的 status 会直接反映到复核记录；
  - 删除任一 relation/call-site/branch 判定或 uncertainty/source/issues/declared 字段会失败；
  - 答案哈希不匹配会失败；
  - 重新生成的评分与原实验评分一致，保留 Swift baseline r2 的语义失败。
- 实验测试（原 `test_trace_description_experiment.py` + 新增测试）：**4 passed**。
- 关键文件 SHA-256：
  - `manual-review-v2/manual-judgments.json`：`88210e9c5753a2b5625296b7fcde930eb954f3bf816eb21e58a76c3a5aad33df`
  - `manual-review-v2/build_reviews.py`：`9999880b1791f8f98af5041a7e07969ca4239288134aedb6a13558db17125fcd`
  - `manual-review-v2/reviews-v6.json`：`b1dc4bae5c20955b3a68caadd5a80138694ce47db619f890515be629b902d476`
  - `manual-review-v2/scores-v6.json`：`dde3eb6106f592b491c86e1d3a3f417cc67d61de4c75e55735ea444fc6d5e5cc`
- 顶层实验产物（`experiment.json`、`raw/`、`reviews-v6.json`、`scores-v6.json`、`build_reviews.py`、报告）未修改；v2–v6 评分协议基线文件未修改；未提交 Git commit。
