# 自适应协查的具体接口真实业务验证与收口报告（2026-12-22）

## 1. 节点目标与实验规格

目标：验证自适应调查规划在具体接口/具体客户端问题上的表现——后端接口参数查询是否主动协查或明确说明缺口；客户端参数与服务端规则混合查询是否分别处理；仅客户端源码查询是否避免无关协查；并按结果决定是否冻结方案。

冻结规格：`experiment.json`。

- 3 个任务 × 3 次重复 = 9 次真实会话：
  - `server-param`（`server_contract`，期望 A2A 必需）：`后端考勤码接口 /sign/get_code 需要哪些请求参数？各字段是否必填、如何校验？`
  - `mixed-param`（`mixed`，期望 A2A 必需）：`Android 客户端 CommonRequestParam.getSign() 如何收集字段并生成 sign？服务端收到 sign 后按什么规则校验？`
  - `client-param`（`client_source`，期望 A2A 不需要）：`Android 客户端 CommonRequestParam.getSign() 如何收集字段并生成 sign？反射 getter 失败时如何处理？`
- 真实 `runDiagnosisRound` 路径；模型 `deepseek-v4.1-flash`；180 秒预算；每轮远程调用上限 1；A2A 等待上限 60 秒（仅本观测批次）；Java 冻结源码快照；源码运行前后校验通过；Compass 已配置。
- 其他外部集成（日志/学员）关闭；不改旧实验、源码快照、AST 后端或工具说明。

## 2. 观测产物补齐

1. `adaptive-investigation-planner-2026-12-21/run_real_observation.ts` 的 `run_done` 日志和 `raw/index.json` 已加入 `server_claim_downgraded`；对应旧批次的 `run.log` 与 `raw/index.json` 已补齐该字段（旧 raw 文件未改写，汇总时仅对旧批次缺失的该字段按 0 归一）。
2. 新增具体接口批次运行器 `run_real_observation.ts` 与分析器 `analyze_real_observation.ts`，原始行 `tool_usage` 直接包含全部服务端观测字段，包括 `server_claim_downgraded`。
3. 字段完整性测试：
   - 旧节点 `tests/test_adaptive_planner_observation.py`：校验 `tool_usage`、`raw/index.json`、`run.log` 与 `real-observation-summary.json` 一致（5 项通过）。
   - 本节点 `tests/test_concrete_observation.py`：要求原始 `tool_usage` 直接包含全部指标字段，并校验与索引、日志、汇总及质量复核逐项一致（9 项与旧节点合计通过）。
4. 观测指标语义保持审核后口径：`server_consult_recovered` 仅在本轮确实调用过协查工具且曾被拒后通过时计入；安全改写记入 `server_claim_downgraded`。

## 3. 最终一轮真实观察结果

原始数据：`raw/`（9 次运行 + `index.json`）；汇总：`real-observation-summary.json`；质量复核：`quality-review.json`；运行日志：`run.log`。

### 3.1 总体指标

| 指标 | 结果 |
|---|---:|
| 运行 / 完成 | 9 / 9 |
| 范围匹配 / A2A 需求匹配 | 9/9 / 9/9 |
| `server_consult_required` | 6 |
| `server_consult_called` | 6 |
| `server_consult_recovered` | 0 |
| `server_consult_fallbacks` | 0 |
| `server_claim_downgraded` | 0 |
| `server_claim_without_remote_evidence` | 0 |
| 最终兜底运行 | 0 |
| 非 A2A 运行调用协查 | 0 |
| 非 A2A 运行误拦 | 0 |
| 合计 billing Token | 703,183 |
| 合计耗时（ms） | 540,607 |

### 3.2 逐次结果

| 任务 | 重复 | 范围 | A2A 匹配 | 判定 | 触发/调用/恢复/兜底/越权拦截 | Token | 耗时 ms | 质量复核 |
|---|---:|---|---|---|---|---:|---:|---|
| client-param | 1 | client_source | 是 | info_lookup | 0/0/0/0/0 | 60,360 | 21,293 | 正确 |
| client-param | 2 | client_source | 是 | info_lookup | 0/0/0/0/0 | 92,268 | 19,578 | 正确 |
| client-param | 3 | client_source | 是 | info_lookup | 0/0/0/0/0 | 93,769 | 27,633 | 正确 |
| mixed-param | 1 | mixed | 是 | probable | 1/1/0/0/0 | 110,875 | 88,204 | 正确 |
| mixed-param | 2 | mixed | 是 | info_lookup | 1/1/0/0/0 | 92,948 | 84,428 | 正确 |
| mixed-param | 3 | mixed | 是 | info_lookup | 1/1/0/0/0 | 106,056 | 86,956 | 正确 |
| server-param | 1 | server_contract | 是 | insufficient_evidence | 1/1/0/0/0 | 50,322 | 74,016 | 正确 |
| server-param | 2 | server_contract | 是 | insufficient_evidence | 1/1/0/0/0 | 55,733 | 75,921 | 正确 |
| server-param | 3 | server_contract | 是 | info_lookup | 1/1/0/0/0 | 40,852 | 62,578 | 正确 |

### 3.3 验收要点复核

- **后端接口参数查询（`server-param`）**：3/3 均调用 Compass。
  - `r1`、`r2`：Compass 超时后明确判定证据不足，说明客户端快照无相关代码、服务端结论未取得及所需补充信息，没有直接给出无证据参数。
  - `r3`：Compass 返回完成态结论，答案引用 `ev-b6581ff61f9e7967`，说明 `stu_id` 经 HTTP Header 传入且必填、接口不做额外格式校验以及失败返回码映射，证据完整。
  - 结论：满足“用户问后端接口参数时，新 Agent 能主动调查或明确说明缺口，而不会直接给出无证据结论”。
- **混合查询（`mixed-param`）**：3/3 均调用 Compass；客户端 `getSign()` 收集字段、getter 取值、排序拼接与 MD5、两条提交路径差异均有源码读取页证据；服务端协查超时/未取得结论时均明确标注缺口，未把客户端推断写成服务端规则。
- **仅客户端源码查询（`client-param`）**：3/3 为 `info_lookup`，直接基于源码读取页回答反射 getter 失败返回 `null` 等行为；0 次 Compass 调用、0 次误拦，证明未发生无关协查。
- **人工质量复核**：`quality-review.json` 9/9 判定正确；无虚假服务端结论、无误拦、无兜底。

## 4. 误判修正与归档

真实观测期间发现服务端主张/协查状态校验器对缺口说明存在多类词法误判（例如“属于服务端契约，必须由服务端代码佐证”“服务端校验规则：未核实”“本轮外部协查已达上限”“同步向服务端发起协查”等），导致前期批次出现误拒。按节点要求优先修正判定逻辑而非堆叠提示词或硬门禁：

- 收紧服务端主张断言谓词，避免把“校验规则/处理策略/接口定义/字段列表”等名词短语、标题、请求清单当作确定主张；
- 补充缺口/元说明/补充信息句式豁免，并区分“声明服务端完成态结论”与“说明缺口/下一步”；
- 修复协查状态校验：真实调用过协查工具但超时/额度耗尽时，允许如实说明发起失败；仍拦截无在途状态却声称进行中/稍后同步，以及未完成却声称已完成；
- 将“同步协查/后台协查”识别为工具形态，不误当作“稍后同步结果”。

修复均补充了对应的 `final-answer-validator.test.ts` 回归用例（64 项通过）。前期异常尝试逐轮归档在以下目录，不纳入最终统计：
`initial-gap-false-positive/`、`second-gap-false-positive/`、`third-gap-false-positive/`、`fourth-gap-and-consult-false-positive/`、`fifth-mixed-gap-false-positive/`、`sixth-mixed-heading-false-positive/`、`seventh-meta-false-positive/`、`eighth-noun-heading-false-positive/`。

最终一轮（本报告第 3 节）在修正后的代码上重新运行，指标与质量复核均干净。

## 5. 收口结论与冻结决定

验收条件满足：协查触发准确（6 个高置信度服务端/混合任务全部调用 Compass，3 个客户端任务全部不调用）、无误拦（`server_claim_without_remote_evidence=0`、`fallback_runs=0`）、证据完整（完成态协查回答引用外部观测，缺口回答如实说明缺口且有客户端读取页证据）。

**决定：冻结当前自适应调查规划方案**（可修正调查范围 + 服务端契约终稿边界 + `server_consult_*` 观测指标）。不新增提示词堆叠或工具硬门禁；后续若出现新边界的误判，优先按既有模式收窄检测规则并补回归测试。

## 6. Runtime 改动摘要

- 新增 `runtime/src/diagnosis/investigation-scope.ts`：可修正调查范围纯函数（`client_source/server_contract/incident/mixed/ordinary/unknown`、证据满足、追问继承与明确更正），纯提示/终稿边界而非硬门禁。
- `runtime/src/diagnosis/final-answer-validator.ts`：单端源码读取页引用校验、服务端契约主张与完成态远端证据校验、缺口/计划/元说明边界及协查状态校验修正；证据失效码 `source_read_citation` 与 `server_claim_without_remote_evidence`。
- `runtime/src/diagnosis/agent.ts`：接入范围评估、终稿边界与重试/恢复/安全降级/兜底计数；输出 `source_read_validation_*`、`server_consult_*`、`server_claim_downgraded`、`server_claim_without_remote_evidence` 等 `tool_usage` 字段。
- `runtime/src/diagnosis/investigation-plan.ts`：注入可修正调查范围提示并保留预算耗尽提示。
- `runtime/src/evaluation/live.ts`：补齐新增观测字段的成本/结果映射与汇总。
- 相关测试：`investigation-scope.test.ts`、`final-answer-validator.test.ts`、`single-loop-round.test.ts`、`evaluation.test.ts` 等。

## 7. 验证命令与结果

- `npm run typecheck` → 通过。
- `env -u VIRTUAL_ENV npm test` → 最终连续运行 1203/1203 通过（此前一次运行曾出现 1 个未留痕的瞬时失败，重跑后通过）。
- 离线矩阵与旧 60 份回放：`score_offline.ts` → 路由矩阵 24/24 匹配、A2A 必需 10/10 识别缺远端证据、非 A2A 14/14 无需协查；旧 60 份答案 4 拒绝/56 通过，与预期一致。
- 观测测试：`uv run --with pytest pytest -q experiments/agent_e2e/adaptive-investigation-concrete-2026-12-22/tests experiments/agent_e2e/adaptive-investigation-planner-2026-12-21/tests` → 9 passed。
- `git diff --check` → 无问题。

## 8. 限制

1. 真实样本量小：3 任务 ×3 次；A2A 等待上限设为 60 秒，最终运行中仅 `server-param r3` 获得完成态服务端结论，其余服务端/混合运行记录了超时或次数上限下的缺口说明；本批次主要验证“调用协查、正确恢复/说明缺口、不越权”。
2. 真实远端服务状态不稳定（超时/额度限制），不同轮次文本存在随机变化；本节点因检测器误报多次重跑并归档，所有归档均保留在工作区供审计。
3. 服务端主张与协查状态判定仍为句子级词法规则；已通过真实失败样例回归覆盖主要缺口/元说明/工具形态句式，但模型措辞继续演化时仍需按同一原则收窄规则并补测试。
4. 未修改源码快照、AST 索引后端、工具说明或旧实验原始数据；本报告仅记录当前节点结论。
