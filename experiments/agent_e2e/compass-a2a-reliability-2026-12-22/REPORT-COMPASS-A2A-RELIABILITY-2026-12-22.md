# Compass A2A 可靠性诊断（2026-12-22）

## 1. 目的与范围

只复核最终批次 `adaptive-investigation-concrete-2026-12-22` 的 6 条服务端/混合任务原始工具轨迹（`raw/server-param__r*.json`、`raw/mixed-param__r*.json`、`run.log`、`quality-review.json`），区分：

1. 连接失败（DNS/TLS/HTTP/协议错误）；
2. 等待超时（客户端等待上限中止）；
3. 远端任务状态（完成/失败/取消等终态）；
4. 查询范围或长度因素（是否问错服务/接口，或问题被截断）。

本诊断不发起新会话、不修改 Runtime、不增加提示词或硬门禁。可复现分析脚本：`diagnose_a2a.ts`，机器可读结果：`diagnosis.json`。

## 2. 核心指标

| 指标 | 结果 | 说明 |
|---|---:|---|
| 服务端/混合任务数 | 6 | 3 个 server_contract + 3 个 mixed |
| `consult_compass` 调用 | 6/6 | 全部到达 `SendStreamingMessage start` |
| 完成态外部证据率 | **1/6 = 16.7%** | `server-param#r3` 返回 `TASK_STATE_COMPLETED` 并登记 `ev-b6581ff61f9e7967` |
| 等待超时率 | **5/6 = 83.3%** | 全部在约 60 秒被客户端 `waitSeconds=60` 上限中止 |
| 连接失败 | 0/6 | `fetchAgentCard ok`；无 DNS/TLS/HTTP/协议错误日志 |
| 远端明确失败/取消 | 0/6 | 未观测到 `TASK_STATE_FAILED/CANCELED/REJECTED`；5 次超时未收到远端终态 |
| 查询范围错配 | 0 观察 | 6 次问题均指向 `/sign/get_code` 或客户端 `sign` 的服务端校验 |
| 问题文本超 1000 字被截断 | 2/6 | `mixed-param#r1`（1103）、`#r2`（1663）；`r1/r2` 仍在 60 秒超时，非唯一原因 |
| 缺口说明准确率 | **5/5 = 100%** | 5 条未取得完成态证据的回答均准确说明缺口，质量复核正确 |
| 非协查题误调用率 | **0/3 = 0%** | 3 条 `client_source` 均 0 次 Compass 调用、0 次误拦（全批次 9 条质量复核 9/9 正确） |

## 3. 逐条轨迹

| 任务 | 问题字数 | 是否截断 | Compass 耗时 ms | 结果分类 | 完成态外部证据 | 最终判定 |
|---|---:|---|---:|---|---:|---|
| server-param#r1 | 389 | 否 | 60,283 | 等待超时（client abort） | 0 | insufficient_evidence |
| server-param#r2 | 541 | 否 | 60,294 | 等待超时（client abort） | 0 | insufficient_evidence |
| server-param#r3 | 277 | 否 | 49,034 | 远端完成 | 1（`ev-b6581ff61f9e7967`） | info_lookup |
| mixed-param#r1 | 1,103 | 是 | 60,322 | 等待超时（client abort） | 0 | probable |
| mixed-param#r2 | 1,663 | 是 | 60,369 | 等待超时（client abort） | 0 | info_lookup |
| mixed-param#r3 | 860 | 否 | 60,268 | 等待超时（client abort） | 0 | info_lookup |

### 3.1 连接/建连

- `run.log` 中 `fetchAgentCard ok`，`SendStreamingMessage start` 6 次，全部使用同一 `rpcUrl=https://compass.speiyou.com/compass/a2a`。
- 未见 `SendStreamingMessage network error`、HTTP error、非 SSE 响应或 JSON-RPC error。
- 结论：本批次失败不是连接/鉴权/协议建连问题。

### 3.2 等待超时

- 5 次失败均在 `longer than 60s` 附近结束（60,268–60,369 ms），`run.log` 对应 5 条 `SendStreamingMessage aborted { waitSeconds: 60 }`。
- 工具返回 `status=failed`，`limitation="外部协查失败或超时，远端状态待确认：Compass slot timed out after 60000ms"`，`consultation_id` 为本地咨询 ID（如 `consult-fdb692000d5e`）。
- 本批次 `experiment.json` 明确把 `a2a_wait_seconds` 设为 **60**（`HARMONY_AGENT_A2A_WAIT_SECONDS=60`，成本控制）；Runtime 默认 `A2A_CONFIG_DEFAULTS.waitSeconds=600`（`runtime/src/config.ts`），slot 超时也为 `a2aWaitSeconds * 1000`。
- 唯一成功样本 `server-param#r3` 也耗时 **49.0 秒**，已接近 60 秒上限；因此 60 秒上限很可能是本批次完成态证据率低的主要直接原因，但不能仅凭此证明 600 秒一定足够。

### 3.3 远端任务状态

- 唯一成功响应：`run.log` 记录 `state=TASK_STATE_COMPLETED`，`taskId=68a9d3d5-7e77-58bd-bc28-ab9aa8f482b6`，`textLength=1287`；原始工具结果登记完成态外部证据。
- 5 次超时：原始轨迹没有收到 task/status 事件，没有 `taskId`，没有远端终态；`consult_compass` 将本地 consultation 记为 `unknown`，返回“远端状态待确认”。因此本批次无法判断这些任务在 Compass 侧是继续执行、排队还是失败——它们是**客户端等待上限截断**，不是观测到的远端失败。
- 当前 Runtime 的 `consult_compass` 为同步等待；超时后没有轮询/恢复路径（A2A client 没有 `tasks/get` 轮询，只有 `cancelTask`），所以本次超时调用不会在后台自动把结论送回给本轮或下一轮。

### 3.4 查询范围与问题长度

- 6 次问题全部明确包含 `/sign/get_code`、考勤码接口或 `CommonRequestParam.getSign()`/服务端 `sign` 校验上下文，并说明本地客户端无服务端代码；未见问错接口、问错端或无关问题。
- `mixed-param#r1` 原始 `question` 1103 字、`#r2` 1663 字，超过 Runtime `OUTBOUND_QUESTION_MAX=1000`，实际外发问题被截断（`run.log` `textLength=1105`，由用户原文+1000 字问题构成）。这可能影响尾部子问题完整性，但 `server-param#r1/r2` 仅 389/541 字也发生 60 秒超时，且 `mixed-param#r3` 仅 860 字也超时，因此**截断不是 5 次超时的直接原因**，属于次级质量问题。
- `server-param#r3` 获得完成态结论时的问题为 277 字、结构聚焦，但不能据此把短问题当作可靠成功因子——同一接口的 r1/r2 在 60 秒内未返回，且远端处理时间波动未观测。

## 4. 结论

1. **当前主要瓶颈不是路由或证据纪律**：6/6 服务端/混合任务调用 Compass，3/3 客户端任务不调用；缺口说明 5/5 准确，非协查题误调用 0/3。
2. **主要风险是观测配置下的 A2A 等待截断**：5/6 在 60 秒被客户端中止，约 49 秒才完成的成功样本表明部分查询需要接近/超过 60 秒；本批次不能证明远端服务在 600 秒默认上限下不稳定。
3. **当前无法区分超时后的远端任务状态**：5 次超时均未收到 taskId/终态，Runtime 记本地 `unknown` 且无恢复轮询；远端是否继续执行、是否最终失败，需要下一轮观测或 Compass 侧 task 状态能力验证。
4. **查询范围没有明显错配**；2 次混合问题超 1000 字被截断是独立于 60 秒超时的可观测问题，应作为次级指标记录。

## 5. 建议的下一步（先诊断，不先改提示/门禁）

### 建议 1：做一次 A2A 等待上限对照观测

在相同 6 个服务端/混合任务、相同冻结源码与模型下，仅改变等待上限：

- 先跑 `a2a_wait_seconds=180` 的小批次（或直接按 `600` 默认上限的小批次，取决于成本预算）；
- 记录每个任务的完成态证据率、耗时分布、终止原因（client abort / 远端终态）、是否有 taskId/远端状态；
- 与本次 60 秒基线比较后再决定是否调整 Runtime 默认或查询策略。

验收仍沿用三指标：完成态证据率、缺口说明准确率、非协查题误调用率；同时记录 `question_clipped_over_1000` 作为次级质量指标。

### 建议 2：根据对照结果选择同步等待或异步跟进

- 若提高等待上限后完成态证据明显提升（例如从 1/6 提升到多数任务完成），优先保留同步 `consult_compass` 并评估生产默认 `600` 是否已足够，不需要异步改造。
- 若高上限下仍大量超时/无完成态：
  - 需先确认 Compass 是否提供 A2A `tasks/get`/task 状态恢复；当前超时没有 taskId，无法继续等待同一远端任务；
  - 再评估对混合题使用 `request_compass_followup` 异步路径，但该工具当前要求至少 1 条 `key_evidence` 对账凭据，规则查询没有自然的对账键，且异步回执推送链路需要单独验收，不能直接切换。
- 不建议在本节点继续增加提示词或硬门禁；本次失败与分流无关。

### 建议 3：补充可观测字段（待与等待上限实验一起评估）

- 为超时事件记录是否收到过远端 `taskId`/`statusUpdate`（当前 5 次均为空，需确认是 Compass 未在 60 秒内发还是客户端未保留）；
- 记录原始问题长度、是否被 1000 字截断，以及原始/截断后问题摘要，便于判断是否需要调整协查问题构造（不在本节点修改提示）。
