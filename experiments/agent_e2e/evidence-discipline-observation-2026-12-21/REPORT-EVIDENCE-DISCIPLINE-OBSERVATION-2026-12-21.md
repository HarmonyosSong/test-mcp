# 证据纪律小规模运行观测报告（2026-12-21）

## 1. 结论摘要

本节点为已验收的单端源码读取页校验增加运行观测指标，建立 60 份扩展实验答案 + 合成正负例回归基线，并执行 12 次小批量真实会话（3 道源码题 × 3、2 个普通问题、1 个词法边界问题）。

- **正式 12 次真实会话**：12/12 `completed`，无兜底；**新校验触发 0 次、重答 0 次、恢复 0 次、兜底 0 次**（因触发数为 0，`final_pass_rate_given_trigger` 为 null）。
- **普通查询误触发**：`ordinary-help`、`ordinary-process` 0 触发、0 兜底；`lexical-edge`（含“实现/代码”的业务问题）由模型判定“证据不足”，也未触发。词法已知限制未被本批真实会话触发，但合成基线继续保留该风险样例。
- **重答后仍缺读取页**：正式真实批次未出现触发，无法直接观察真实重试/兜底；该路径已由脚本化 runtime 测试（触发→重答→恢复，以及 3 次仍缺失→兜底）和离线基线验证。
- **答案质量**：9 份源码答案证据全部引用且已读（9/9）；人工复核 8 份核心语义完全正确，1 份（`swift-setmode-callers/r3`）存在与本次校验无关的计数表述瑕疵（标题“11 处”，正文表格与说明实际 12 处）；2 份普通问题与 1 份词法边界问题回答质量正常。
- **Token / 耗时**：9 次源码观测平均 billing Token 71,330.8、平均耗时 17,240.2 ms；历史无卡片 control 30 次均值分别为 73,180.1、18,653.8 ms，描述性比值 **0.975** 与 **0.924**，无明显退化。全部 12 次合计 billing Token 744,738、耗时 188,014 ms。
- **建议**：规则及观测字段可进入提交/长期启用候选；本批真实会话未观察到误触发或退化，但触发路径真实样本为 0，线上稳定性仍需继续小流量观察。本节点未执行 Git commit，待审核确认。

## 2. Runtime 观测实现

### 2.1 失败结构化 code

`runtime/src/diagnosis/final-answer-validator.ts`：

- `FinalAnswerCheck` 失败分支增加可选 `code?: FinalAnswerFailureCode`；
- 单端源码读取页校验拒绝时返回 `code: 'source_read_citation'`，其他校验失败保持无 code，不改变既有反馈文本。

### 2.2 `tool_usage` 计数

`runtime/src/diagnosis/agent.ts` 每次运行记录并持久化到 `tool_usage`：

| 字段 | 定义 |
|---|---|
| `source_read_validation_triggers` | 被单端源码读取页校验拒绝的尝试次数（含最终兜底尝试） |
| `source_read_validation_retries` | 由该特定校验触发的重答轮次 |
| `source_read_validation_recovered` | 该运行曾触发该校验且最终通过校验（0/1） |
| `source_read_validation_fallbacks` | 最终尝试仍被该校验拒绝并进入兜底（0/1） |

聚合口径：触发运行数 = `triggers > 0`；触发运行最终通过率 = `recovered=1` 运行数 / 触发运行数；兜底次数 = `fallbacks` 求和。

`runtime/src/evaluation/live.ts` 将以上 4 个字段加入 `COST_FIELDS` 并映射到 evaluation row；`evaluation.test.ts` 新增 summary 字段断言。

## 3. 回归基线（不调用模型）

脚本：`run_baseline.ts`；结果：`baseline-results.json`；测试：`tests/test_evidence_discipline_observation.py`。

- **既有 60 份扩展实验答案离线回放**：总数 60；预期拒绝 4、实际拒绝 4，其余 56 通过，`matched_expectation=true`：
  - `control/swift-setmode-callers/r6`
  - `control/swift-setmode-callers/r8`
  - `hint/java-localcache-write/r3`
  - `hint/java-localcache-write/r10`
- **合成正例（6）**：有效读取页引用、普通信息查询、多端豁免、`callerDiscovery` 豁免、缺省 question 兼容、读取页与搜索命中同时引用 → 全部通过。
- **合成负例（6）**：缺引用、只引用搜索命中、无关读取页、多文件漏引、fenced code 引用、范围不匹配读取页 → 全部被打回。
- **已知词法限制（1）**：`known-limitation-lexical-business-question`（“请用业务语言概括会员权益体系是如何实现的，不要读取代码或仓库文件。”）在无读取页时被当前规则保守拦截，单独标记为 `known_limitation`，与实际行为一致（13/13 符合基线预期）。

## 4. 小批量真实会话观测

### 4.1 配置

冻结规格：`experiment.json`（运行前修订版，plan hash 绑定）；计划：`OBSERVATION-PLAN.md`。

- 模型：`OpenAI / deepseek-v4.1-flash`，`budget_seconds=180`，`max_remote_calls=0`，builtin 源码索引、开启代码导航、关闭代码目录；冻结源 35 个文件前后校验通过。
- 12 次独立会话：3 道固定源码题各 3 次（9 次，原题面无入口卡片）+ `ordinary-help` + `ordinary-process` + `lexical-edge`。
- 全部为真实 `DiagnosisAgent.stream`，未调用 trace 强制项；原始运行、工具轨迹、校验拒绝反馈、tool_usage 与令牌/耗时保存在 `raw/*__r*.json`，索引 `raw/index.json`。

### 4.2 观测指标

| 范围 | 运行 | completed | 触发运行 | 触发次数 | 重答次数 | 恢复运行 | 触发后通过率 | 兜底次数 | 平均 Token | 平均耗时 ms |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 全部 | 12 | 12 | 0 | 0 | 0 | 0 | null | 0 | 62,061.5 | 15,667.8 |
| 源码题 | 9 | 9 | 0 | 0 | 0 | 0 | null | 0 | 71,330.8 | 17,240.2 |
| 普通问题 | 2 | 2 | 0 | 0 | 0 | 0 | null | 0 | 7,858.0 | 6,813.0 |
| 词法边界 | 1 | 1 | 0 | 0 | 0 | 0 | null | 0 | 87,045.0 | 19,226.0 |

其他汇总：全部工具调用 86 次、读取页 26 页；源码题工具调用 71 次、读取页 26 页；普通问题 0 工具调用、0 读取页；词法边界 15 次工具调用（知识库查询）、0 读取页。

### 4.3 逐次运行

| 题目/问题 | 轮次/repeat | 判定 | 触发/重答 | 兜底 | billing Token | 耗时 ms |
|---|---:|---|---:|---:|---:|---:|
| arkts-portrait-chain | r1 | info_lookup | 0/0 | 0 | 52,237 | 14,336 |
| java-localcache-write | r1 | info_lookup | 0/0 | 0 | 68,609 | 18,020 |
| swift-setmode-callers | r1 | info_lookup | 0/0 | 0 | 89,414 | 20,025 |
| ordinary-help | r1 | info_lookup | 0/0 | 0 | 7,720 | 5,838 |
| ordinary-process | r1 | info_lookup | 0/0 | 0 | 7,996 | 7,788 |
| lexical-edge | r1 | insufficient_evidence | 0/0 | 0 | 87,045 | 19,226 |
| arkts-portrait-chain | r2 | info_lookup | 0/0 | 0 | 107,823 | 19,802 |
| java-localcache-write | r2 | info_lookup | 0/0 | 0 | 123,336 | 22,742 |
| swift-setmode-callers | r2 | info_lookup | 0/0 | 0 | 34,939 | 13,759 |
| arkts-portrait-chain | r3 | info_lookup | 0/0 | 0 | 59,786 | 14,904 |
| java-localcache-write | r3 | info_lookup | 0/0 | 0 | 54,768 | 16,360 |
| swift-setmode-callers | r3 | info_lookup | 0/0 | 0 | 51,065 | 15,214 |

### 4.4 普通查询误触发与重答/兜底重点观察

- `ordinary-help`（能力介绍）与 `ordinary-process`（一般排查信息说明）：均无源码语义触发，0 触发、0 兜底、0 工具调用，回答判定 `info_lookup`。
- `lexical-edge`（含“实现/代码/仓库”的业务问题）：模型未读取代码，知识库无结果后主动返回 `insufficient_evidence`，未触发新校验；说明本批未复现误触发，但合成基线中的 `known-limitation` 用例仍证明该词法风险客观存在。
- 重答后仍缺读取页：正式真实会话中未发生该触发，因此没有真实触发后恢复/兜底样本；脚本化测试已验证：
  - 触发 1 次后重答引用读取页 → `triggers=1, retries=1, recovered=1, fallbacks=0`；
  - 连续 3 次仍缺读取页 → `triggers=3, retries=2, recovered=0, fallbacks=1`，输出保守兜底；
  - 其他校验失败不增加源码校验计数。

### 4.5 答案质量与历史对比

- 9 份源码答案用 `v2.evaluate_sources` 复核：证据全部引用且已读 **9/9**，无来源上下文错误；人工复核 8 份完全正确，1 份 `swift-setmode-callers/r3` 有标题“11 处”与正文“实际 12 处”的计数表述瑕疵（核心调用点、分支与派发结论正确；属模型自身既有质量波动，与本次校验触发无关）。
- 2 份普通问题回答准确；`lexical-edge` 如实说明无知识库依据并遵守不读代码要求。
- 历史对比（`trace-entry-card-expanded-2026-12-21` control 30 次，不同时间独立会话，仅作描述性参考）：源码观测平均 billing 71,330.8 vs 73,180.1（0.975），平均耗时 17,240.2 ms vs 18,653.8 ms（0.924）；无触发增加的重试成本，未见 Token/耗时退化。

## 5. 运行异常与归档

- 首轮尝试因运行器把 `repeat` 错误写成 `round.round`，导致 6 个文件互相覆盖（文件名 `__rundefined.json`），且 `ordinary-help` 旧问题要求“如何组织结论”触发既有单一判定锚点校验、`java-localcache-write` 第 3 轮遇到 provider 500（该运行曾在两次源码读取页拒绝后失败，`triggers=2, retries=2`，`terminal=failed`）。
- 首轮全部归档到 `attempt-broken-runner/`，不进入正式 12 次统计；正式观测前修复 repeat 命名并调整 `ordinary-help` 问题文本，剩余提示、模型、预算、源码与顺序不变（见 `experiments/.../OBSERVATION-PLAN.md` 第 6 节修订记录和 `experiment.json` 的 `revision=2`）。

## 6. 验证与交付

已执行：
- `npm run typecheck` → 通过。
- 相关测试 `final-answer-validator.test.ts`、`single-loop-round.test.ts`、`evaluation.test.ts` → **130 passed**。
- Runtime 全量：`env -u VIRTUAL_ENV npm test` → **1185 passed**。
- 观测基线测试 `tests/test_evidence_discipline_observation.py` → **3 passed**。
- `git diff --check` → 无问题。

交付文件：
- `OBSERVATION-PLAN.md`、`experiment.json`、`run_observation.ts`、`run.log`、`raw/*.json`（12）、`raw/index.json`
- `run_baseline.ts`、`baseline-results.json`、`analyze_observation.py`、`observation-summary.json`、`quality-review.json`
- `tests/test_evidence_discipline_observation.py`、本报告
- 归档首轮异常：`attempt-broken-runner/`

## 7. 限制与启用建议

1. **真实触发样本为 0**：本批 12 次真实会话没有触发新规则，无法用真实样本验证重答/兜底对 Token、耗时和体验的影响；目前触发/兜底路径的验证来自脚本化 runtime 测试和合成基线。
2. **历史对比非随机同期对照**：与扩展实验 control 30 次为不同时间独立会话的历史基线，仅作描述性参考，不能做因果或显著性结论。
3. **词法误触发风险仍在**：`SOURCE_QUESTION` 仍为词法匹配；`lexical-edge` 本批因模型选择 `insufficient_evidence` 未触发，但合成已知风险用例确认“业务性含实现问题在 `info_lookup` 时会被保守拦截”。若长期启用，应持续监控普通查询的 `source_read_validation_triggers` 与兜底，必要时再收紧触发词/增加业务说明豁免。
4. **启用建议**：新增观测字段与规则本身可进入提交候选；建议保留为长期启用并继续观察小流量真实会话。由于真实触发样本不足，当前不能宣称线上重试/兜底稳定性已充分验证；是否提交请审核确认。
