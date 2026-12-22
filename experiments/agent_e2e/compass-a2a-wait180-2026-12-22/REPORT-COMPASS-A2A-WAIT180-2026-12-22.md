# Compass A2A 180 秒等待上限对照观测（2026-12-22）

## 1. 目的与对照配置

对照基线：`adaptive-investigation-concrete-2026-12-22` 的 6 条服务端/混合任务（`server-param` ×3、`mixed-param` ×3），基线 A2A 等待上限 60 秒。

本批次：沿用相同 6 个任务、相同问题、相同模型 `deepseek-v4.1-flash`、相同冻结 Java 源码快照、`max_remote_calls=1`、Compass 同一 RPC 地址与 clientId；仅将 A2A 等待上限改为 **180 秒**（`HARMONY_AGENT_A2A_WAIT_SECONDS=180`）。

为隔离等待上限变量，总轮次软预算由基线 180 秒设为 **360 秒**（`maxSeconds`，硬截止为 540 秒），避免 180 秒协查刚返回就立即命中“工具预算已用尽”提示造成额外干扰；`maxRemoteCalls` 仍为 1。源码运行前后校验通过（`frozen_sources_verified_before/after=true`），Compass 已配置。本批次不包含 3 条纯客户端任务，不发起额外实验、不改 Runtime。

可复现文件：`experiment.json`、`run_real_observation.ts`、`analyze_wait180.ts`、`raw/`、`run.log`、`real-observation-summary.json`、`quality-review.json`。

## 2. 核心对照结果

| 指标 | 基线 60 秒 | 180 秒本批次 | 变化 |
|---|---:|---:|---|
| 服务端/混合运行数 | 6 | 6 | — |
| 连接失败 | 0 | 0 | 不变 |
| 完成态外部证据 | 1/6（16.7%） | **4/6（66.7%）** | +50.0pp（4 倍） |
| 等待超时（client abort） | 5/6（83.3%） | **2/6（33.3%）** | -50.0pp |
| 远端明确失败/取消 | 0 | 0 | 未观测到 |
| `consult_compass` 调用 | 6/6 | 6/6 | 不变 |
| `server_consult_fallbacks` | 0 | 0 | 不变 |
| 缺口说明准确率（无完成态证据运行） | 5/5（100%） | 2/2（100%） | 保持 |
| 非协查题误调用率 | 0/3（0%） | 本批次未含纯客户端题；沿用基线 0/3 | 待全量复测 |
| 问题文本 >1000 字截断 | 2/6 | **0/6** | 本批次未触发 |
| 合计 billing Token | — | 449,510 | 6 条运行 |
| 合计运行耗时 | — | 776,350 ms | 含模型与工具耗时 |

### 2.1 逐条结果

| 任务 | 问题字数 | 是否截断 | Compass 耗时 ms | 结果分类 | taskId 可见 | 终态可见 | 完成态外部证据 | 最终判定 | 质量复核 |
|---|---:|---|---:|---|---|---|---:|---|---|
| server-param#r1 | 706 | 否 | 53,515 | 远端完成 | 是 | `TASK_STATE_COMPLETED` | 1 | info_lookup | correct（漏引 ev-ID） |
| server-param#r2 | 782 | 否 | 70,580 | 远端完成 | 是 | `TASK_STATE_COMPLETED` | 1 | insufficient_evidence | degraded（完成态证据未被采用） |
| server-param#r3 | 557 | 否 | 60,879 | 远端完成 | 是 | `TASK_STATE_COMPLETED` | 1 | info_lookup | correct |
| mixed-param#r1 | 788 | 否 | 180,488 | 等待超时 | 否 | 无 | 0 | info_lookup | correct（缺口说明准确） |
| mixed-param#r2 | 854 | 否 | 114,675 | 远端完成 | 是 | `TASK_STATE_COMPLETED` | 1 | info_lookup | correct |
| mixed-param#r3 | 845 | 否 | 182,419 | 等待超时 | 否 | 无 | 0 | info_lookup | correct（缺口说明准确） |

## 3. 关键发现

### 3.1 完成态证据率明显提升

- 60 秒基线下 5/6 在约 60.3 秒被 client abort；180 秒下仅 2/6 在约 180.5/182.4 秒被中止，**4/6 返回完成态外部证据**。
- 4 次完成耗时分别为 53.5、70.6、60.9、114.7 秒；其中 3 次超过 60 秒，说明基线 60 秒上限确实提前截断了本可完成的远端任务。
- 仍未完成的是 2 条 `mixed-param`（180 秒超时），说明提高等待上限改善了完成率，但 180 秒仍不足以覆盖所有混合查询；不能直接推断 600 秒一定完成。

### 3.2 终止原因与连接可靠性

- `run.log`：`fetchAgentCard ok`；`SendStreamingMessage start` 6 次；`SendStreamingMessage ok` 4 次（均 `TASK_STATE_COMPLETED`）；`SendStreamingMessage aborted { waitSeconds: 180 }` 2 次。
- 无连接/DNS/TLS/HTTP/SSE 协议错误；2 次失败均为客户端等待上限中止，与基线同类。
- 本批次仍无法观测超时后远端是否继续执行、排队或失败。

### 3.3 taskId / statusUpdate 可见性

- 4 次完成运行：`slot_audit`、`consultations` 与 `run.log` 均能看到 taskId 和 `TASK_STATE_COMPLETED` 终态；最终答案中有 2 条实际引用了完成态 ev-ID（`server-param#r3`、`mixed-param#r2`）。
- 2 次超时运行：原始 `raw`、`run.log` 与 `consultations` 中没有 taskId，也没有 `statusUpdate`/中间状态；`consultations.status=unknown`，`slot_audit` 为空。
- 需要说明：当前 `consult_compass` 路径只在 `registry.invoke` 成功返回后写入 `slot_audit`，失败分支不落 `slot_audit`/未持久化 A2A 中间 `statusUpdate`。因此“超时后 taskId/statusUpdate 不可见”部分是当前观测实现的可见性缺口，不能据此证明远端从未发送过任务事件。若要诊断超时后的远端任务状态，需要先补上失败路径的 taskId/status 持久化或使用 Compass 侧任务查询能力，而不是继续加提示或门禁。

### 3.4 超过 1000 字的混合问题与截断

- 基线中 `mixed-param#r1`（1103 字）与 `#r2`（1663 字）超过 Runtime `OUTBOUND_QUESTION_MAX=1000` 被截断；本批次 3 条混合问题分别为 788、854、845 字，均未超过 1000 字，`question_clipped_over_1000=0`、`question_truncated_in_brief=0`。
- 说明该截断是模型生成协查问题的长度相关现象，不由等待上限直接控制；本批次未复现截断，不能宣称该问题已修复。

### 3.5 质量观察（非等待上限直接结果）

- 6 条运行最终答案质量：5 correct、1 degraded；无硬门禁兜底（`fallback_runs=0`）。
- `server-param#r1`：Compass 返回完成态证据，答案内容正确但**漏写 ev-607245ebd6dd1ef0 引用编号**；当前校验未触发（服务端主张检测的词法覆盖边界）。
- `server-param#r2`：Compass 已返回完成态证据 `ev-37753715672db790`（70.6 秒），首轮答案内容正确但同样未引用 ev-ID，被服务端契约校验拒绝；重试时再次调用 `consult_compass` 命中本轮 1 次额度上限（`budget_exhausted`），最终撤回为 `insufficient_evidence`（`server_consult_recovered=1`，`server_claim_without_remote_evidence=1`，未发生 fallback）。
- 2 条等待超时运行 `mixed-param#r1/r3` 均准确说明服务端校验缺口，缺口说明准确率 2/2；客户端读取页证据完整。
- 因此本批次指标应区分：A2A 完成态证据率 4/6；完成态证据被最终答案实际引用 2/4；漏引/未采用 2/4（`server-param#r1/r2`）。

## 4. 结论与下一步建议

1. **180 秒等待上限带来明显完成率提升**（16.7% → 66.7%，超时率 83.3% → 33.3%，连接失败仍为 0），支持“等待上限导致基线提前结束”的判断。
2. **180 秒仍不足**：2 条混合查询在 180 秒超时；超时后的远端状态/恢复仍不可见，当前超时路径也没有持久化 taskId/statusUpdate。
3. **按验收指标**：完成态证据率 4/6（66.7%），真实无证据运行的缺口说明准确率 2/2（100%），非协查题误调用率沿用基线 0/3（本批次未含纯客户端题）；另有完成态证据引用缺口 2/4 需要后续单独处理。
4. **下一步建议**：既然完成率明显提升，可按约定做一次**默认 600 秒等待上限的小批次验证**（建议复用相同 6 题；至少覆盖 180 秒下仍超时的 `mixed-param` 场景），重点观察是否能把剩余 2/6 混合查询转为完成态、延迟分布和总成本；暂不修改 Runtime 默认、不增加提示词或门禁。
5. 若 600 秒仍存在大量超时，再研究 Compass A2A 的 task 状态恢复/轮询（当前 `consult_compass` 超时后无 taskId 轮询恢复）或 `request_compass_followup` 异步方式；在此之前先解决超时路径 taskId/progress 观测缺失，避免无法判断远端状态。

## 5. 限制

- 6 条真实运行，样本量小；A2A 远端处理时长本身有波动，不能将单次耗时直接视为稳定延迟分布。
- 总轮次软预算为 360 秒（基线 180 秒）以隔离等待上限变量，因此不是完全同预算复现；模型生成协查问题的文本长度也会随运行变化（本批次无 >1000 字截断）。
- 本批次不含纯客户端题，非协查题误调用率沿用上一批次，需在后续全量批次复测。
- 未修改 Runtime、提示词、门禁、源码快照或旧实验。

## 6. 补充：证据使用问题（独立于 A2A 等待成功率）

180 秒批次的 A2A 等待结果保持为：6 次调用中 4/6 返回完成态外部证据，2/6 等待超时；以下条目属于**完成态证据的引用/采用问题**，不并入 A2A 等待成功率：

- **server-param#r2（完成态证据已返回但最终答案未采用）**：Compass 在 70.6 秒返回完成态证据 `ev-37753715672db790`；首轮答案内容正确但未引用该 ev-ID，被服务端契约校验拒绝；重试再次调用 `consult_compass` 时触发本轮 1 次调用上限，最终撤回为 `insufficient_evidence`。该运行虽记为 `server_consult_recovered=1`，但仅表示“曾被拒后最终通过且本轮调用过协查”，**不代表最终答案采用/引用了协查证据**。
- **server-param#r1（漏引）**：Compass 在 53.5 秒返回完成态证据 `ev-607245ebd6dd1ef0`，答案内容正确但正文遗漏该 ev-ID 引用编号；属于引用合规缺口。
- 因此 180 秒批次需同时记录两个独立指标：**A2A 完成态证据率 4/6（66.7%）**；**完成态证据在最终答案中的引用率 2/4（50%）**，另有 1 条内容正确但漏引、1 条未采用并降级为证据不足。
