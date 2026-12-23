# 知音楼单最终答复实施报告

2026-12-22。依据 `docs/superpowers/specs/2026-12-22-yach-single-final-reply-design.md` 实施。

## 范围与约束

- 每个用户提问在知音楼最多发送一份最终分析正文；等待期间只更新进度卡。
- 保留工作区已有自适应答复、展示适配、进度卡、证据校验等修复。
- 未调整 AST、知识检索或工具选择策略；未新增每轮分类/润色模型。
- 未执行 Git commit；未发送真实知音楼消息；未修改历史会话和旧实验材料。
- `.env` 只在本地恢复 `HARMONY_AGENT_A2A_WAIT_SECONDS=600`（文件已被 git 忽略），未输出或提交任何凭据。

## 主要改动

### 单最终发送与生命周期

- `runtime/src/channels/yach/channel.ts`
  - 移除初次正文发送、协查补充发送和等待初次发送的屏障；从渠道诊断参数中剥离旧 `onCompassFollowupSettled` 回调。
  - 主轮结束后若存在后台协查，更新进度为“正在核对服务端信息，完成后统一回复”，通过 `waitForAbortable` 等待本轮 `followupSettlement`；随后只走一个最终展示与发送入口。
  - `/stop` 立即关闭当前进度卡；等待、整理和认领前后均检查取消信号；取消后迟到回执只留档并标记 `cancelled`。
  - 发送前通过 CAS 认领最终发送权；成功写 `sent`，平台明确失败写 `failed`，超时或异常状态未知写 `unknown`，不自动重试或改发另一份结论。
  - 主轮失败与运行异常均只保留一个对外终态出口，避免失败提示后又发送后台结论。
  - 重启补通知跳过已发终稿、已取消、已发送/发送中、发送结果已定的轮次。
- `runtime/src/channels/yach/delivery.ts`（新增）
  - 最终投递状态认领/更新、发送失败分类、可取消等待封装。
  - 认领状态限制为空白/`ready`/`investigating`/`waiting_consult` → `sending`；重复或并发认领只有一个成功。
- `runtime/src/domain/schemas.ts`
  - 新增 `final_delivery` 可选字段及状态枚举：`investigating`、`waiting_consult`、`ready`、`sending`、`sent`、`failed`、`unknown`、`cancelled`、`superseded`。
- `runtime/src/diagnosis/run-round.ts`
  - 暴露 `followupSettlement?: Promise<CompassFollowupSettlement | null>`；Web 仍使用原回调/SSE 行为。
  - 知音楼主轮和协查回执记录 `final_delivery`；知音楼综合终稿 `response_context.stage` 使用 `answer`，Web 保持 `supplement`。
  - 协查收尾在当前记录上判定原轮取消/终态：取消或原轮已结束时，迟到回执保存为 `cancelled`/`superseded`，不会恢复为可发送终稿。
- `runtime/src/product/consultation-reconcile.ts`
  - 重启对账把关联的 `investigating`/`waiting_consult`/`ready` 消息标为 `failed (restart_interrupted)`，`sending` 标为 `unknown (restart_interrupted)`，避免长期假装仍在处理。
- `runtime/src/channels/yach/progress-map.ts` / `progress.ts`
  - 等待协查状态使用“正在核对服务端信息，完成后统一回复”；保留收到即建卡、真实事件进度、45 秒等待提示最多两次、公开进度上限、失败安全、迟到创建关闭等行为；`/stop` 立即关闭卡片。

### 表达与证据纪律

- `runtime/src/diagnosis/yach-prompt.ts`
  - 用单最终答复自然表达与证据强度规范替换旧双回复/故障模板说明，清理“稍后补充”等冲突指令。
- `runtime/src/diagnosis/agent.ts`、`runtime/src/capabilities/consult-tool.ts`
  - 知音楼后台协查工具说明改为“完成内部初稿、不写稍后补充、由渠道进度卡反馈”，不再要求初稿对外发送。
- `runtime/src/diagnosis/response-context.ts`
  - 识别“应该展示/实际没有展示”等预期与实际不符的真实异常，同时保留假设性规则查询为解释；修正“没有异常日志”等否定表述。
- `runtime/src/diagnosis/final-answer-validator.ts`
  - 新增结论强度校验：`probable` 不得把原因写成确定根因；`located` 同时承认关键因果链/响应/解析/模型未确认时拒绝并提示降级。
  - 新增虚构对照页面校验：另一页面/普通列表的确定性实际展示断言必须有该句现场日志证据；源码或远端协查结论不能替代。
  - 保留并继续执行服务端主张校验。
- `runtime/src/diagnosis/followup-analysis.ts`
  - 综合轮使用统一单最终答复规范，输入明确标注未对外发送的内部初稿、完成态回执、未解决缺口；校验服务端确定主张须引用本次完成态回执。
- `runtime/src/channels/yach/display.ts` 等已有修复保持不变：代码/行内代码/用户讨论 ev-ID 保护、锚点剥离、截断补闭合围栏与结构保护、无工作台链接兜底。

### 配置与等待

- 代码默认值：`A2A_CONFIG_DEFAULTS.waitSeconds = 600`；Runtime `investigationMaxSeconds = 900`；`run-round` 默认软预算 900 秒，收尾窗 180 秒。
- 本地 `.env` 已从 1000 恢复为 `HARMONY_AGENT_A2A_WAIT_SECONDS=600`；重启后真实启动日志确认 `waitSeconds: 600`，无知音楼出站消息。
- 600 秒从实际 A2A 发送请求起计时，主轮软预算发生在等待之前，不会在 600 秒正常等待期间提前截断；总交互耗时仍包含提交、客户端取证、综合与发送，不承诺整次必在 600 秒内完成。

## 历史样本离线回归（conv-2ce81e6cc2）

新增只读夹具 `runtime/test/fixtures/conv-2ce81e6cc2.ts` 与测试 `runtime/test/yach-conv-2ce81e6cc2-regression.test.ts`，不改历史会话或旧实验；测试只注入历史文本与已登记编号，不调用模型、不发送消息：

- 原问题意图识别为 `incident`，最终故障答复可作为归档目标。
- 历史服务端主张只引用客户端读取页、未引本次完成态回执时被拒绝。
- 历史答案将“已定位/根因是类型不匹配”与未确认解析链并存时被强度校验拒绝（保留历史失败）。
- 历史首轮虚构“普通跨报列表能看到入口、成功记录页看不到”被识别并拒绝；即使句末附远端回执也不算现场日志。
- 采用候选表达、保留缺口并引用完成态回执的候选稿可以通过综合校验。

## 测试结果

- `npm --prefix runtime run typecheck`：通过。
- `env -u VIRTUAL_ENV npm --prefix runtime test`：1252 项全部通过（0 失败）。
- `git diff --check`：通过（无空白错误）。
- 新增/更新覆盖：成功合并、协查先完成主轮后结束、远端失败/超时缺口答复、`/stop`（排队/主轮/等待）、迟到回执、重复入站事件、旧回调剥离、CAS 重复/并发认领、发送平台失败、发送超时未知、进度卡创建失败、排队隔离、重启对账状态与已发终稿跳过补通知、Web 兼容、意图成对回归、历史样本离线回归。

## 已知限制

- 平台没有可用的幂等发送键，不声称平台级 exactly-once；CAS 认领与持久化状态防止本服务重复认领，发送超时/异常如实记为 `unknown` 且不自动重试。
- 持久化存储若持续不可用，最终认领会失败以避免重复发送；当前仅保证不重复出站，未在该极端情况下向用户伪造成功。
- 结论强度、虚构对照页面、服务端回执引用均为规则/启发式校验，不能覆盖所有自然语言变体；仍可能拒绝合格表述并回退到安全文案。
- Web 保持原有“主轮+异步协查补充”体验；只有知音楼切换为单最终答复。
- 旧消息没有 `final_delivery` 时沿用兼容逻辑，未回写历史记录。
- 真实模型在线效果未重新跑付费实验；离线测试只验证规则与状态机。未执行真实知音楼受控试用。

## 真实知音楼受控试用步骤（需额外明确授权，本次未执行）

1. 在测试群/测试账号确认部署配置 `HARMONY_AGENT_A2A_WAIT_SECONDS=600`，并确认没有待补发的历史 expired 回执。
2. 启动 Runtime 后观察启动日志 `waitSeconds: 600`，确认无配置凭据输出。
3. 发送普通逻辑/客户端查询：应只有进度卡状态变化，完成后一条最终正文，卡片关闭并显示“已回复”。
4. 发送需服务端协查的混合问题：等待期间只看进度卡；协查完成（或失败/超时）后只收到一条合并正文，无初稿/补充两条消息。
5. 在协查等待期间发送 `/stop`：立即收到停止确认、卡片关闭，之后即使远端返回也不再推送分析结果。
6. 检查会话记录与出站日志，确认每题只有一条逻辑最终分析正文；测试结束后不修改历史会话/旧实验，不提交配置凭据。

## 2026-12-23 补充：老师侧服务端结论整理

根据最新知音楼实测样本（`conv-a3ede717d7`）调整：

- 新增 `runtime/src/diagnosis/yach-server-conclusion.ts`：去除 Compass 回执中的“代码来源”、引用 refs/tags/分支/提交、主集群部署/最新成功构建“版本提示”等内部溯源块，保留正文、字段表、代码块与限制说明；原始回执仍留在 consultation/finding/events。
- 综合轮输入与回退拼装先剥离内部溯源；回退正文把服务端“结论”段提前，再呈现“服务端字段实际值（多退少补跨报成功、未结算记录）”等关键字段。
- 展示层做兜底清理，并清理综合稿中多余的“判定锚点：”内部标签。
- 综合提示明确要求第一行单独写判定锚点、先结论后关键字段；模型省略锚点时仅在存在结构化结论段时沿用原轮既有判定，再经过原强度与证据校验（仍拒绝“可能定位”却写成“已定位为/根因是”的表述）。
- 复验：`npm --prefix runtime run typecheck` 通过；`env -u VIRTUAL_ENV npm --prefix runtime test` **1259 项全部通过**；`git diff --check` 通过；Runtime 已重启并确认启动日志 `waitSeconds: 600`，无知音楼出站消息。

补充（2026-12-23 复测 `conv-e70363626d`）：综合稿已生成自然结论但因漏引本次服务端回执编号被校验拒绝，回退成原始 Compass 段落。已把回执编号在综合证据列表中前置并标注“必须引用”，提示中单列回执引用要求；若其他校验全通过且唯一问题是漏引本次回执，使用同一综合模型带反馈重试一次，仍失败才回退。复验 typecheck 通过、Runtime 全量 **1260 项通过**、`git diff --check` 通过，Runtime 已重启（`waitSeconds: 600`，无真实知音楼出站）。

补充（2026-12-23 复测 `conv-39b5d2af4e`）：该轮模型判断有服务端字段缺口但未调用 `request_compass_followup`，只要求老师补 uid/抓包。已在知音楼系统/工具/自然表达提示中明确：当结论取决于服务端接口实际字段值、类型或业务口径且本地无法核实时，应先调用后台协查再回答，不要只索要 uid/抓包；未强制改变工具清单或固定工具路由。复验 typecheck、Runtime 全量 1260 项与 `git diff --check` 均通过，Runtime 已重启（`waitSeconds: 600`，无真实知音楼出站）。
