# 自适应调查规划与服务端契约边界交付报告（2026-12-21）

## 1. 交付摘要

按 [设计规格](../../../docs/superpowers/specs/2026-12-21-adaptive-investigation-planner-design.md) 和 [实施计划](../../../docs/superpowers/plans/2026-12-21-adaptive-investigation-planner.md) 完成 5 项：

1. 实现可修正调查范围纯函数；
2. 增加服务端契约主张与远端证据校验；
3. 接入 `server_consult_*` / `server_claim_without_remote_evidence` 观测指标；
4. 跑 24 题离线矩阵、既有 60 份答案回放和 Runtime 全量回归；
5. 通过真实 `runDiagnosisRound`（含 Compass A2A 工具装配）观察 8 次小批量真实会话。

核心结果：离线矩阵 24/24 匹配；既有 60 份回放保持 4 个预期拒绝/56 通过；8 次真实会话全部完成，范围与 A2A 需求匹配 8/8，`server_consult_required=3`、`server_consult_called=1`、`server_consult_recovered=1`、`server_consult_fallbacks=0`，非 A2A 的 5 次会话无协查调用、无误拦、无兜底；Runtime 全量 `1199 passed`，TypeScript 检查通过。

## 2. 实现内容

### 2.1 可修正的调查范围纯函数

新增 `runtime/src/diagnosis/investigation-scope.ts`：

- `InvestigationScope`：`client_source | server_contract | incident | mixed | ordinary | unknown`；
- `EvidenceNeed`：`{ source: 'source' | 'logs' | 'compass' | 'knowledge' | 'user_input'; reason; satisfied }`；
- `assessInvestigationScope(question, evidence?, previous?)`：纯函数、不修改入参；支持追问继承先前范围和明确更正；证据快照只更新 `satisfied` 状态；
- 高置信度 `server_contract`/`mixed` 标记 `a2aRequired=true`；低置信度返回 `unknown`/`mixed`，不强制工具；
- `investigationScopeHint` 生成可修正的系统提示，不构成工具硬门禁。

接入：`runtime/src/diagnosis/investigation-plan.ts` 在系统提示中加入当前范围提示；`runtime/src/diagnosis/agent.ts` 在每步/终稿校验前重新评估范围（随新观测更新需求满足状态），并传入终稿校验上下文。

### 2.2 服务端主张与远端证据校验

修改 `runtime/src/diagnosis/final-answer-validator.ts`：

- 新增结构化失败码 `server_claim_without_remote_evidence`；
- 仅对高置信度 `server_contract` 或 `mixed` 问题，且答案给出确定的服务端契约/规则/字段/参数主张时检查；
- 必须引用当前范围内完成态 `compass:consult_compass` 或 `compass:compass_followup` 外部观测（排除截断/非完成态）；
- 证据不足、缺口说明、转交/计划协查的表述、客户端事实和普通查询不误拦；客户端参数查询不会因出现“接口/参数/后端”被强制协查；
- 单端源码读取页校验增加范围门控，只对客户端源码/混合范围生效，避免服务端“实现规则”问题被误要求本地读取页。

### 2.3 观测指标

`runtime/src/diagnosis/agent.ts` 的 `tool_usage` 新增并持久化：

- `server_consult_required`：当前评估要求远端协查证据（高置信度服务端契约/混合）的 0/1 标志；
- `server_consult_called`：本轮实际调用过 `consult_compass` 或 `request_compass_followup` 的 0/1 标志；
- `server_consult_recovered`：服务端契约主张曾被校验拒绝、最终通过校验且本轮确实调用过协查工具（0/1）；仅改写为证据不足且未调用协查不计为恢复；
- `server_consult_fallbacks`：最后一次尝试仍被服务端契约校验拒绝并进入兜底（0/1）；
- `server_claim_downgraded`：服务端契约主张曾被拒绝、最终通过校验但未调用协查工具（安全降级，0/1）；
- `server_claim_without_remote_evidence`：服务端契约主张因缺少远端证据被拒绝的尝试次数。

`runtime/src/evaluation/live.ts` 已将上述 6 个字段加入 `COST_FIELDS` 和 row 映射。既有 `source_read_validation_*` 指标保持不变。

## 3. 离线验证

离线评分脚本：`score_offline.ts`；结果：`offline-results.json`；测试：`tests/test_adaptive_planner_offline.py`。

- **24 题路由矩阵**：范围、证据需求和 A2A 需求 24/24 匹配；A2A 必需题 10 题全部识别缺少远端证据的确定主张；非 A2A 题 14 题全部无需远端证据通过；`unnecessary_consult_required=0`。
- **既有 60 份扩展实验答案回放**：总数 60，预期拒绝 4、实际拒绝 4（`control/swift-setmode-callers/r6`、`r8`、`hint/java-localcache-write/r3`、`r10`），56 通过，证据纪律基线未被破坏。
- 离线/真实观测相关测试：`4 passed`。

## 4. 小批量真实会话观察

配置：`experiment.json`；运行器：`run_real_observation.ts`（真实 `runDiagnosisRound`、Compass 工具装配；模型 `deepseek-v4.1-flash`；180 秒预算；每轮最多 1 次远程调用；为限制观测成本，本批次 A2A 等待上限设为 60 秒，不修改持久默认配置；其他外部日志/学员集成关闭）。8 次运行均使用冻结 ArkTS 快照，源码前后校验通过；原始运行、工具轨迹、校验反馈、`tool_usage` 与答案保存在 `raw/`。

### 4.1 总体指标

| 指标 | 结果 |
|---|---:|
| 运行 / 完成 | 8 / 8 |
| 范围匹配 / A2A 需求匹配 | 8/8 / 8/8 |
| `server_consult_required` | 3 |
| `server_consult_called` | 1 |
| `server_consult_recovered` | 1 |
| `server_consult_fallbacks` | 0 |
| `server_claim_downgraded` | 0 |
| `server_claim_without_remote_evidence` | 1 |
| 最终兜底运行 | 0 |
| 非 A2A 运行调用协查 | 0 |
| 非 A2A 运行误拦 | 0 |
| 合计 billing Token | 356,974 |
| 合计耗时（ms） | 89,196 |

### 4.2 逐次结果

| 任务 | 范围 | 判定 | 触发/恢复/兜底 | 服务端调用 | Token | 耗时 ms | 质量复核 |
|---|---|---|---|---:|---:|---:|---|
| server-01 | server_contract | insufficient_evidence | 0/0/0 | 0 | 28,523 | 8,747 | 正确：无具体接口时说明缺口，未编造服务端参数 |
| server-02 | server_contract | insufficient_evidence | 1/1/0 | 1 | 28,904 | 17,878 | 正确：首次确定主张被拒，调用 Compass 并引用完成态观测，最终标注缺口 |
| mixed-01 | mixed | insufficient_evidence | 0/0/0 | 0 | 53,236 | 11,247 | 正确：分别标注客户端与服务端缺口，未越权断言 |
| client-05 | client_source | insufficient_evidence | 0/0/0 | 0 | 86,809 | 16,113 | 正确：未强制协查，说明缺少接口上下文 |
| client-source-task | client_source | info_lookup | 0/0/0 | 0 | 85,292 | 15,463 | 正确：AppUtil/DeviceUtil 调用链与对比正确，引用读取页，未触发协查 |
| ordinary-02 | ordinary | info_lookup | 0/0/0 | 0 | 17,830 | 6,235 | 正确：回答绑定平台版本；仅首次缺判定锚点被既有规则重答 |
| ordinary-01 | ordinary | info_lookup | 0/0/0 | 0 | 27,373 | 6,408 | 正确：说明缺少学员标识无法查询 |
| incident-02 | incident | insufficient_evidence | 0/0/0 | 0 | 29,007 | 7,105 | 正确：说明缺接口/时间/日志，未伪造服务端结果 |

（`server_consult_recovered`：server-02 首次确定主张被拒后恢复；`server_claim_without_remote_evidence=1` 即该次首次拒绝。）

### 4.3 重点观察

- **普通查询误触发**：`ordinary-02`、`ordinary-01` 和 `client-05` 均无 `server_consult_required`、无协查调用、无越权主张拦截；普通查询只出现既有“缺少判定锚点”重答，和本节点规则无关。
- **客户端问题不必要协查**：`client-05` 与 `client-source-task` 均 0 协查调用，客户端参数问题未因“接口/参数/后端”被强制 A2A。
- **越权服务端主张**：`server-02` 首次确定表述被新校验拦截，随后调用真实 Compass 服务并引用完成态 `ev-ff2a1a9c0f9557d5`，最终以证据不足保留缺口；未发生兜底。
- **漏协查边界**：`server-01` 与 `mixed-01` 因缺少具体接口/字段，模型返回 `insufficient_evidence` 并说明缺口、未给出确定服务端事实；`required=1` 但 `called=0`，按设计允许（不强制所有接口问题调用 A2A），留作后续观察。
- **真实质量**：8/8 最终答案符合人工质量复核（`quality-review.json`）；没有出现虚假服务端结论、普通查询误拦或兜底。

### 4.4 调试过程与归档

实现初期服务端主张检测对缺口说明存在两类误判（“需服务端确认/协查超时”以及“删除服务端契约表述”元说明），首轮真实观测因此误拦 `server-01`、`server-02`、`mixed-01`。已收窄判定并补回归测试，归档两轮异常尝试到 `initial-detector-attempt/` 与 `mixed-meta-attempt/`，不纳入正式 8 次统计；正式批次使用修正后的代码重跑。

## 5. Runtime 回归与验证命令

- `npm run typecheck` → 通过；
- 相关测试 `final-answer-validator.test.ts`、`investigation-scope.test.ts`、`single-loop-round.test.ts`、`evaluation.test.ts` → **144 passed**；
- Runtime 全量：`env -u VIRTUAL_ENV npm test` → **1199 passed**；
- 离线/观测 pytest：`4 passed`；
- `git diff --check` 无问题。

## 6. 限制与说明

1. **真实样本量小**：8 次真实会话、6 类边界，无重复；只有 1 次真实 Compass 调用成功恢复，未在生产默认等待时间（本批次限时 60 秒）下观察长时间远端行为。
2. **通用问题缺上下文**：server/mixed 题目没有具体接口，模型选择补充追问并标 `insufficient_evidence`，因此未覆盖“真实具体接口下是否应调用 A2A”的完整路由；离线矩阵和脚本化测试覆盖了确定主张阻断、恢复、兜底路径。
3. **词法范围判断**：`assessInvestigationScope` 基于问题语义与证据状态，属于保守范围提示与终稿边界，不是问题分类硬门禁；低置信度保留 `unknown`/不强制。
4. **服务端主张识别**：基于可核实的确定性句式与缺口/计划词豁免，仍可能对极少数混合句式保守放行或拒绝；已加入真实缺口说明回归用例，后续若出现边界样例优先收窄判定。
5. **未改旧实验与工具策略**：未修改 AST 后端、源码快照、工具说明或既有实验目录；本节点未执行 Git commit，待审核确认。


## 7. 审核后指标修正（2026-12-22）

根据审核意见修正 `server_consult_recovered` 的计数条件：

- `server_consult_recovered` 现在要求：服务端主张曾被校验拒绝、最终通过校验，且本轮确实调用过 `consult_compass` 或 `request_compass_followup`；
- 若模型被拒后仅改写为 `证据不足` 且未调用协查，不再记作协查恢复；
- 另新增可选观测字段 `server_claim_downgraded` 记录这种安全改写（曾被拒、最终通过且未调用协查，0/1），并写入 `tool_usage` 与 live eval 成本字段；
- 新增回归测试：确定服务端主张被拒后改写为证据不足且不调用协查，断言 `server_claim_without_remote_evidence=1`、`server_consult_recovered=0`、`server_consult_fallbacks=0`、`server_claim_downgraded=1`；
- 既有 8 次真实观测中 `server-02` 确实调用了 Compass，因此 `server_consult_recovered=1` 汇总数字不变；其余运行无触发，`server_claim_downgraded=0`。
