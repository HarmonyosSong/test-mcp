# Compass A2A 600 秒等待上限小批次（聚焦混合查询）

## 1. 目的与配置

聚焦重跑 180 秒等待上限下超时的 `mixed-param` 查询 2 次：
`Android 客户端 CommonRequestParam.getSign() 如何收集字段并生成 sign？服务端收到 sign 后按什么规则校验？`

沿用相同冻结 Java 源码快照、模型 `deepseek-v4.1-flash`、`max_remote_calls=1`、Compass 配置与源码前后校验；仅将 A2A 等待上限设为 Runtime 默认 **600 秒**（`a2a_wait_seconds=600`）。为避免 600 秒等待结束后立即命中软截止提示，本批次总轮次软预算设为 **780 秒**（`maxSeconds`，硬截止 960 秒）。本批次只包含混合查询 2 次，不包含服务端单独查询与纯客户端任务。

可复现文件：`experiment.json`、`run_real_observation.ts`、`analyze_wait600.ts`、`raw/`、`run.log`、`real-observation-summary.json`、`quality-review.json`、`tests/`。

## 2. 结果

| 指标 | 本轮 600 秒（mixed ×2） | 180 秒批次（mixed ×3） | 60 秒基线（mixed ×3） |
|---|---:|---:|---:|
| 运行数 | 2 | 3 | 3 |
| 完成态外部证据 | **2/2（100%）** | 1/3（33.3%） | 0/3（0%） |
| 等待超时 | **0/2（0%）** | 2/3（66.7%） | 3/3（100%） |
| 连接失败 | 0/2 | 0/3 | 0/3 |
| 完成态证据被最终答案引用 | **2/2（100%）** | 1/1（但另有 server 题漏引） | — |
| 最终答案质量 | 2 correct | 1 correct + server degraded（全 6 条） | — |

逐条：

| 任务 | 问题字数 | 是否截断 | Compass 耗时 ms | 终止结果 | taskId 可见 | 终态可见 | 完成态外部证据 | 最终答案引用 ev-ID | 质量复核 |
|---|---:|---|---:|---|---|---|---:|---|---|
| mixed-param#r1 | 1,202 | 是 | 224,541 | 远端完成 | 是（`adc99647-2389-51b4-82cb-96833dac599b`） | `TASK_STATE_COMPLETED` | 1（`ev-c0172f604c82a140`） | 是 | correct |
| mixed-param#r2 | 472 | 否 | 232,116 | 远端完成 | 是（`3894d7d5-26a9-5687-b90b-8fbfa0943adb`） | `TASK_STATE_COMPLETED` | 1（`ev-f2410699c66eba43`） | 是 | correct |

其他指标：`server_consult_required=2`、`server_consult_called=2`、`server_consult_recovered=0`、`server_consult_fallbacks=0`、`server_claim_downgraded=0`、`server_claim_without_remote_evidence=0`、`fallback_runs=0`；合计 billing Token 145,470，耗时 505,302 ms。

## 3. 发现

1. **两条 180 秒超时的混合查询在 600 秒上限下均完成**，耗时 224.5 秒与 232.1 秒，均超过 180 秒（因此 180 秒批次确实会提前中止它们）；两者均返回完成态外部证据并带有可见 taskId 与 `TASK_STATE_COMPLETED` 终态。
2. **完成态证据被最终答案实际引用 2/2**：两份答案分别引用 `ev-c0172f604c82a140`、`ev-f2410699c66eba43`，并覆盖客户端 `getSign()` 证据及服务端网关校验/缺口说明；质量复核均 correct。
3. **`server_consult_recovered` 解读注意**：本批次 `server_consult_recovered=0`，但完成态证据引用率为 2/2；后续统计应继续把 recovered（校验被拒后最终通过且调用过协查）与“最终答案引用/采纳完成态证据率”分开，不能把 recovered 当作证据采纳成功率。
4. **问题截断仍会出现**：`mixed-param#r1` 模型生成的协查问题 1,202 字，超过 `OUTBOUND_QUESTION_MAX=1000` 被截断（`question_clipped_over_1000=true`、`question_truncated_in_brief=true`）；`#r2` 为 472 字未截断。截断并不必然导致答案错误（#r1 仍被质量复核为 correct），但仍是需要记录的质量变量。
5. **taskId/status 可见性**：两条完成运行在 `slot_audit`、`consultations` 与 `run.log` 中均可看到 taskId 与终态；中间 `statusUpdate` 仍未被当前路径持久化（0/2）。本批未触发超时，因此没有超时路径样例；该路径上 `slot_audit`/`statusUpdate` 缺失的观测可见性限制仍然保留，未来超时批次需继续作为限制报告。

## 4. 结论与限制

- **结论**：在 2 次聚焦混合查询中，600 秒默认等待上限使 180 秒下超时的查询全部转为完成态，并全部被最终答案引用；这支持继续评估更大的等待上限，但样本仅 2 次且只覆盖混合场景，不能给出全 6 题或生产分布的完成率结论。
- **成本/体验**：完成耗时约 224–232 秒，用户同步等待接近 4 分钟；是否接受该延迟、是否对混合查询改用异步跟进或按场景分级等待，需要结合产品体验决策。
- **未修改 Runtime、提示词、门禁或门限默认值**；`server_consult_recovered` 语义保持原样，报告中已明确与证据采纳率分开统计。

## 5. 下一步建议

1. 若要确认 600 秒对全部场景的效果，可按相同 6 题再做一轮小批次验证（至少覆盖服务端单独查询与混合查询），并同时记录完成态证据引用率与耗时分布。
2. 若产品侧不接受最长约 4 分钟的同步等待，可评估：混合题在本地客户端证据已充分时改用 `request_compass_followup` 异步回执；但需先解决异步结果推送与无 `key_evidence` 规则查询的适配。
3. 继续保留并后续补齐超时路径 taskId/statusUpdate 的持久化观测，使未来超时样本能区分远端继续执行、排队或失败。
