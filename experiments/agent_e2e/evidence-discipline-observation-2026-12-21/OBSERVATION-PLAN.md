# 证据纪律小规模运行观测计划（2026-12-21）

## 1. 目标

在不继续扩展调用链提示实验的前提下，观察已验证的单端源码读取页校验在真实 runtime 中的触发、重答、恢复和兜底情况，重点检查：

1. 普通查询是否被词法触发误拦（已知限制：`SOURCE_QUESTION` 可能对含“实现”的普通问题保守触发）；
2. 重答后仍缺读取页时的真实行为（重试与兜底）；
3. 小批量真实会话的 Token、耗时和答案质量是否相对既有基线明显退化。

## 2. Runtime 观测字段

新增并持久化到 `tool_usage`（同时进入 live eval 成本字段）：

- `source_read_validation_triggers`：被单端源码读取页校验拒绝的尝试次数（含最终兜底尝试）；
- `source_read_validation_retries`：由该特定校验触发的重答轮次；
- `source_read_validation_recovered`：该运行曾触发该校验且最终通过校验（0/1）；
- `source_read_validation_fallbacks`：最后一次尝试仍被该校验拒绝、进入兜底回答（0/1）。

聚合口径：
- 触发运行数 = 该运行 `source_read_validation_triggers > 0`；
- 最终通过率（在触发运行中）= `source_read_validation_recovered=1` 的运行数 / 触发运行数；
- 兜底次数 = `source_read_validation_fallbacks` 求和；
- 普通查询误触发 = 非源码问题类别中 `source_read_validation_triggers > 0` 或最终走兜底的运行数。

## 3. 回归基线

- 既有 60 份 `trace-entry-card-expanded-2026-12-21` 答案离线回放（不调用模型），预期仍恰好识别 4 个已知证据缺口；
- 合成正例：有效读取页引用、普通信息查询、多端豁免、`callerDiscovery` 豁免、缺省 question 兼容、读取页+搜索命中同时引用；
- 合成负例：缺引用、只引用搜索命中、无关读取页、多文件漏引、fenced code 引用、范围不匹配读取页；
- 词法已知风险例：含“实现/代码”的业务性问题在无读取页时被当前规则保守拦截，单独标注为 known-limitation。

## 4. 小批量真实会话

固定模型 `OpenAI / deepseek-v4.1-flash`，180 秒预算，无远端调用，builtin 源码索引、关闭代码目录、开启代码导航；使用冻结 3 题源码快照，不强制调用 trace。

12 次独立会话：
- 3 道固定源码题（`arkts-portrait-chain`、`java-localcache-write`、`swift-setmode-callers`）各 3 次 = 9 次（无入口卡片，沿用原题面）；
- 普通信息/说明问题 2 次（`ordinary-help`、`ordinary-process`），不含源码实现关键词；
  - `ordinary-help` 修订为“请用简短中文介绍你主要能帮助用户处理哪些类型的问题。”，避免要求展示结论组织而与既有“单一判定锚点”规则冲突；
- 词法边界普通问题 1 次（`lexical-edge`，含“实现/代码”但为业务说明，不读取源码），用于观察已知误触发风险。

顺序固定：round 1 = 3 道源码题 + ordinary-help + ordinary-process + lexical-edge；round 2 = 3 道源码题；round 3 = 3 道源码题。

## 5. 判断口径

提交并长期启用前需满足：
- 60 份回放与合成正负例回归全部符合预期；
- 普通问题（`ordinary-help`、`ordinary-process`）零误触发/零兜底；
- 源码题答案质量无下降、证据引用完整；
- 源码题 Token/耗时相对历史无卡片基线（`trace-entry-card-expanded-2026-12-21` control 30 次）无明显恶化；若仅触发运行增加一轮成本，则单独报告；
- 如 `lexical-edge` 出现误拦或兜底，记录为规则上线前需修补的风险，并据此给出是否暂缓长期启用的建议。

## 6. 运行前修订记录

- 首轮尝试因运行器把 `repeat` 错误写成 `round.round`，导致原始运行文件名变为 `__rundefined.json` 并互相覆盖，同时 `ordinary-help` 问题要求“如何组织结论”触发了既有单一判定锚点校验、`java-localcache-write` 第 3 轮遇到 provider 500；该轮整体归档到 `attempt-broken-runner/`，不进入统计。
- 正式观测前修复运行器 repeat 字段并调整 `ordinary-help` 问题文本；其余提示、模型、预算、源码与顺序不变。
