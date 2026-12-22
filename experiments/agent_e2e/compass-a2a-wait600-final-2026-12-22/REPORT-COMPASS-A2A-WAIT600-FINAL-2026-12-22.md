# Compass A2A 600 秒最终验证与收口报告（2026-12-22）

## 1. 目标与配置

用相同冻结源码和模型，覆盖 3 个后端参数题（`server-param` r1–r3）与 3 个混合题（`mixed-param` r1–r3），统一 600 秒 A2A 等待上限，验证完成态证据率、证据是否被最终答案引用、答案质量、耗时与超时缺口说明；若稳定则冻结配置并停止扩展同类等待实验。

- 模型：`deepseek-v4.1-flash`（`openai` / standard）。
- A2A 等待上限：**600 秒**（`HARMONY_AGENT_A2A_WAIT_SECONDS=600`，Runtime 默认 `A2A_CONFIG_DEFAULTS.waitSeconds=600`）。
- 总轮次软预算：780 秒（硬截止 960 秒），避免 600 秒等待结束后立即触发软截止提示；`max_remote_calls=1`，Compass 已配置，源码运行前后冻结校验通过。
- 不包含纯客户端题（已有观测为非协查题误调用率 0/3）；不追踪 600 秒以外的远端任务；不新增提示词或硬门禁。
- 可复现文件：`experiment.json`、`run_real_observation.ts`、`analyze_wait600_final.ts`、`raw/`、`run.log`、`real-observation-summary.json`、`quality-review.json`、`tests/`。

## 2. 最终批次结果

| 指标 | 600 秒最终批次（server ×3 + mixed ×3） |
|---|---:|
| 运行 / 完成 | 6 / 6 |
| 完成态外部证据 | **6/6（100%）** |
| 等待超时 | **0/6** |
| 连接失败 / 其他失败 | 0 / 0 |
| `server_consult_required / called` | 6 / 6 |
| `server_consult_recovered` | 0 |
| `server_consult_fallbacks` | 0 |
| `server_claim_without_remote_evidence` | 0 |
| 最终兜底运行 | 0 |
| 完成态证据被最终答案引用 | **6/6（100%）** |
| 证据使用问题（完成态证据已返回但未采用/漏引） | **0** |
| 答案质量复核 | **6 correct** |
| 范围匹配 / A2A 需求匹配 | 6/6 / 6/6 |
| taskId / 终态可见 | 6/6 / 6/6 |
| 中间 statusUpdate 持久化可见 | 0/6（当前实现限制） |
| 问题文本 >1000 字被截断 | 1/6 |
| 合计 billing Token | 498,650 |
| 合计运行耗时 ms | 976,197 |

### 2.1 逐条结果

| 任务 | 问题字数 | 截断 | Compass 耗时 ms | 终止结果 | taskId | 完成态外部证据 | 最终答案引用 | 质量复核 |
|---|---:|---|---:|---|---|---|---|---|
| server-param#r1 | 389 | 否 | 61,330 | 远端完成 `TASK_STATE_COMPLETED` | 可见 | `ev-25ff75d1ad4a2797` | 是 | correct |
| server-param#r2 | 271 | 否 | 80,784 | 远端完成 `TASK_STATE_COMPLETED` | 可见 | `ev-bc9e697fad56f0e3` | 是 | correct |
| server-param#r3 | 296 | 否 | 100,656 | 远端完成 `TASK_STATE_COMPLETED` | 可见 | `ev-6b25cf4fa47df32b` | 是 | correct |
| mixed-param#r1 | 339 | 否 | 255,687 | 远端完成 `TASK_STATE_COMPLETED` | 可见 | `ev-d8ae629e79aa3931` | 是 | correct |
| mixed-param#r2 | 560 | 否 | 170,920 | 远端完成 `TASK_STATE_COMPLETED` | 可见 | `ev-3369a15105fd6020` | 是 | correct |
| mixed-param#r3 | 1,386 | 是 | 191,472 | 远端完成 `TASK_STATE_COMPLETED` | 可见 | `ev-e86579e26a595b1c` | 是 | correct |

说明：
- 6/6 最终判定均为 `info_lookup`；未出现兜底或超时；`run.log`：`SendStreamingMessage start` 6 次、`ok` 6 次、`aborted` 0 次，均为 `TASK_STATE_COMPLETED`。
- 6/6 完成态外部证据均在最终答案正文中被引用，质量复核 6/6 正确；服务端题准确给出 `stu_id` Header 必填、无额外格式校验与失败返回码映射；混合题准确区分客户端 `getSign()` 证据与服务端网关校验，并明确列出 `SignValidator` 公共库源码缺口。
- `mixed-param#r3` 协查问题 1,386 字超过 1000 字被截断，但最终答案仍完整正确；截断继续作为质量变量保留。

## 3. 三次等待上限观测汇总

| 批次 | 场景 | 完成态外部证据 | 等待超时 | 完成态证据引用/采用 | 证据使用问题 |
|---|---|---:|---:|---|---|
| 基线 60 秒 | 6 条（server ×3 + mixed ×3） | 1/6（16.7%） | 5/6（83.3%） | 1 条完成且引用 | — |
| 180 秒 | 6 条（server ×3 + mixed ×3） | 4/6（66.7%） | 2/6（33.3%） | 2/4 完成条被引用 | `server-param#r2` 未采用并撤回；`server-param#r1` 漏引 |
| 600 秒聚焦 | 2 条 mixed | 2/2（100%） | 0/2 | 2/2 引用 | 0 |
| **600 秒最终** | **6 条（server ×3 + mixed ×3）** | **6/6（100%）** | **0/6** | **6/6 引用** | **0** |

### 3.1 180 秒批次证据使用问题（独立指标）

该问题不计入 A2A 等待成功率，也不应当用 `server_consult_recovered` 代替证据采纳率：

- **server-param#r2**：Compass 在 70.6 秒已返回完成态证据 `ev-37753715672db790`；首轮答案内容正确但漏引 ev-ID，被服务端契约校验拒绝；重试时再次调用 `consult_compass` 触发本轮 1 次上限，最终撤回为 `insufficient_evidence`。180 秒批次的 `server_consult_recovered=1` 仅表示“被拒后最终通过且本轮调用过协查”，**不代表最终答案采用/引用了完成态证据**。
- **server-param#r1**：Compass 53.5 秒返回 `ev-607245ebd6dd1ef0`，答案内容正确但漏写 ev-ID。
- 因此 180 秒批次分别记录：A2A 完成态证据率 **4/6**；完成态证据被最终答案引用率 **2/4**；证据使用问题 **2 条**（1 漏引、1 未采用并撤回）。该分类已补写进 `REPORT-COMPASS-A2A-WAIT180-2026-12-22.md` 第 6 节。
- 最终 600 秒批次上述两个问题均未出现：完成态证据引用 6/6，`server_consult_recovered=0`，`evidence_use_issue_runs=[]`。

## 4. taskId / statusUpdate 可见性限制

- 最终 600 秒批次 6/6 完成运行在 `slot_audit`、`consultations` 与 `run.log` 中均可见 taskId 和 `TASK_STATE_COMPLETED` 终态。
- 中间 `statusUpdate` 事件在当前 Runtime 观测产物中仍未持久化（`intermediate_status_update_visible_runs=0`）；超时路径也不会落 `slot_audit`。最终批次未触发超时，因此该限制未影响本批结果，但未来若出现超时，仍不能据“不可见”推断远端未发送任务状态。继续保留为已知限制，不在本节点修改观测实现。

## 5. 收口决定

- **冻结 600 秒 A2A 等待配置**：Runtime 默认值 `A2A_CONFIG_DEFAULTS.waitSeconds=600` 在最终 6 条服务端/混合真实会话中稳定完成（完成态证据 6/6、最终答案引用 6/6、0 超时、0 兜底、6/6 质量正确）。后续真实观测/验证不再使用 60/180 秒等待覆盖值，停止扩展同类等待实验。
- **不修改 Runtime 代码、提示词、门禁或默认值**（默认已为 600 秒）；本节点仅完成实验验证与收口。
- 继续分开统计两类指标：A2A 等待/完成态证据率；完成态证据被最终答案引用/采用率。`server_consult_recovered` 仅作校验恢复计数，不作为证据采纳成功率。
- 已知限制：真实样本仅 6 条、单一模型与冻结源码、远端耗时存在波动；`mixed-param#r3` 协查问题超过 1000 字被截断但答案质量正确；超时路径 taskId/中间 statusUpdate 观测缺口继续保留；纯客户端题未重复运行，沿用已有 0/3 误调用基线。

## 6. 验证

- 观测一致性测试：`uv run --with pytest pytest -q experiments/agent_e2e/compass-a2a-wait600-final-2026-12-22/tests` → **1 passed**。
- 未修改 Runtime 源码、旧实验原始数据或源码快照。
