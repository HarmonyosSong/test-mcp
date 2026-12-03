# 会话写路径并发一致性实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 消除「单进程多写者整记录覆写」造成的四个 P0：知音楼绕过并发准入、settle 写覆写竞态、重启丢在途协查、删除会话复活。

**Architecture:** A+C 组合——admission 提供会话级互斥（防双轮、删除查在途），CAS 乐观锁（store 层 record_hash 冲突检测 + 写者「读-改-写」重试）解决轮次与 settle 的写交错。重启对账复用 repairInterruptedConversations 的 initialize 挂点。

**Tech Stack:** TypeScript (runtime)、LibSQL（product_conversations 表）、node:test。

**Spec:** docs/superpowers/specs/2026-12-03-session-write-path-consistency-design.md

## Global Constraints

- 不得引入替模型做决定的编排逻辑（去编排化原则）；本计划只动写路径与准入，不碰诊断决策。
- record_hash 已存储于独立列（store.ts 的 digest(data)），禁止新建并行存储。
- 全部写者必须收口于 store 的同一写入口；禁止写者间自定义双边协议。
- Compas slot 只有 invoke/cancel 两端点；重启对账不得依赖「重拉协查结果」。
- 中文注释；每任务 TDD（先红后绿）；提交结尾 Co-Authored-By: Claude Code <noreply@anthropic.com>。
- 推送前必跑 `npx tsc -p tsconfig.json --noEmit`（tsx 测试不查类型）。

## Review Focus

1. **CAS 重试时轮次写者的「增量重施加」**：轮次只改自己的 assistant 消息（content/steps/status/tokens 持续更新），冲突重试时按 id 替换新快照 messages 中同 id 项——但 consultations/external_findings 上轮次也可能已写过（consult 检查点）。替换 messages 之外，这些数组字段也要按 id 合并，漏了就是新一轮 lost update。
2. **InMemory admission 的 acquire 原子性依赖「无 await 的检查-写入」**：知音楼 waitForChange 唤醒循环里不得插入别的 await，否则多会话抢占时原子性失效。
3. **对账追加说明消息触发渠道推送**：initialize 阶段知音楼渠道未启动、web SSE 未连接——说明消息落库即可，但实现者要确认不会经 onCompassFollowupSettled 之类的渠道回调外发（该回调只对 settle 挂接）。
4. **expired 阈值边界**：a2aWaitSeconds 配置可达 3600s，阈值默认 ×2=7200s——一个正常在途 10 分钟的协查在阈值内会不会被误 expire？阈值应取 max(配置×2, 固定下限如 30 分钟)。
5. **DELETE 竞态窗口**：检查（busy/streaming）与执行删除之间存在新轮开始的窗口——测试要钉住「空闲删除成功、在途 409」，窗口本身由启动 repair 兜底（spec 已接受），不写额外防护。

---

### Task 1: store CAS 原语与 admission 查询接口

**Files:**
- Modify: `runtime/src/product/store.ts`（getConversation 区域、saveConversationReady）
- Modify: `runtime/src/orchestration/admission.ts`（RunAdmission 接口 + InMemory 实现）
- Test: `runtime/test/product-store.test.ts`、`runtime/test/run-admission.test.ts`

**Interfaces:**
- Consumes: 现有 record_hash 列与 digest(data)（store.ts:126-138）。
- Produces:
  - `getConversationWithHash(id): Promise<{ record: ConversationRecord; recordHash: string }>`（SELECT data, record_hash；不存在抛 ProductNotFoundError）
  - `saveConversationCAS(record, expectedHash): Promise<{ record: ConversationRecord; recordHash: string }>`——**纯** `UPDATE ... WHERE id=? AND record_hash=?`；rowsAffected=0 抛 `ConversationWriteConflictError`（携带最新 `{record, recordHash}`）；成功返回新 hash。**禁止回退 INSERT**——这是「已删会话不被在途写者复活」的主机制。`createConversation` 保持纯 INSERT；原 `saveConversation` 保留签名不变（行为与现状一致），CAS 为新接口，不影响未迁移写者。
  - `RunAdmission.isConversationBusy(conversationId): Promise<boolean>`（InMemory：conversations Map 查询）

- [ ] **Step 1: 写失败测试**——`product-store.test.ts` 加用例：getConversationWithHash 返回的 recordHash 与 save 后再次读取一致；saveConversationCAS 用错误 expectedHash 抛 ConflictError 且携带最新记录、用正确 hash 成功且 recordHash 变化。`run-admission.test.ts` 加：acquire 后 isConversationBusy=true、release 后 false。

- [ ] **Step 2: 跑测试确认红**——`npx tsx --test test/product-store.test.ts test/run-admission.test.ts` 新用例失败（接口不存在）。

- [ ] **Step 3: 实现**——store.ts 加 ConversationWriteConflictError（含 `latest: {record, recordHash}`）、getConversationWithHash、saveConversationCAS；admission.ts 接口加 isConversationBusy + InMemory 实现。

- [ ] **Step 4: 跑测试确认绿 + 全量**——新用例过，`npm test` 全量绿。

- [ ] **Step 5: 提交**——`feat(runtime): store CAS 原语与 admission 会话忙查询——写路径一致性基础设施`

### Task 2: 知音楼接入 admission（排队等待语义）

**Files:**
- Modify: `runtime/src/app.ts:486-517`（YachChannel 构造注入 admission）
- Modify: `runtime/src/channels/yach/channel.ts`（YachChannelDeps 87-95、enqueue 218-275、runSession 259 起、handleEvent 406 附近）
- Test: `runtime/test/yach-channel.test.ts`（如不存在则新建，复用 channel 现有测试夹具模式）

**Interfaces:**
- Consumes: Task 1 的 RunAdmission.isConversationBusy（删除检查用）、现有 acquire/release/waitForChange。
- Produces: `YachChannelDeps.admission: RunAdmission`（必填）；知音楼轮次的 admission grant 生命周期与 web 对齐（终态持久化成功后 release，失败/abort 走 finally release）。

- [ ] **Step 1: 写失败测试**——同会话两条群消息：第一条在跑（acquire 持有）时第二条 acquire 失败进入等待循环（不回复「繁忙」），第一条终态后第二条被唤醒开跑；global_busy 同样进等待循环，超过配置上限（默认 10 分钟，config.ts 加 `yachAdmissionWaitSeconds`）回复「系统繁忙，请稍后再发」，超时跨多次唤醒累计；**/stop 等待窗口**：acquire 前创建 AbortController 并传入 waitForChange 的 signal，等待期间 /stop 取消等待、诊断不开跑（回复「已停止当前诊断。」后不再开跑）；release 政策=finally 无条件（终态落库失败路径也释放——伪造持久化失败断言 grant 不泄漏）。

- [ ] **Step 2: 跑测试确认红。**

- [ ] **Step 3: 实现**——YachChannelDeps 加 admission；runSession 开轮前 acquire（AbortController 先创建，signal 一并传入后续 waitForChange）；失败进入等待循环（waitForChange 唤醒后重新 acquire，循环内无多余 await 保持原子性；超时跨唤醒累计）；超时回复；**finally 无条件 release**（web 侧 conversations.ts:271 的 `if (terminalPersisted)` 条件同步移除，统一 finally release——消除原审查发现的泄漏 P1）。等待循环与现有 session.queue 串行队列共存：session.queue 管「同员工同群」、admission 管「全局与会话级」；现有排队限额语义保留（队满立即拒绝）。

- [ ] **Step 4: 跑测试确认绿 + 全量。**

- [ ] **Step 5: 提交**——`feat(runtime): 知音楼接入 admission 并发准入——会话互斥与全局上限对 IM 生效`

### Task 3: CAS 应用到四个写者

**Files:**
- Modify: `runtime/src/diagnosis/run-round.ts`（轮次 saveConversation 包装处 377 起、settle 的 saveConversation 319 附近）
- Modify: `runtime/src/http/conversations.ts:100-101`（归档回执 save）
- Modify: `runtime/src/channels/yach/channel.ts:370/495`（resolveConversation 落库、enrich 落库）
- Test: `runtime/test/run-round.test.ts`（或写冲突专项测试文件）、`runtime/test/conversation-routes.test.ts`

**Interfaces:**
- Consumes: Task 1 的 getConversationWithHash/saveConversationCAS/ConversationWriteConflictError。
- Produces: `saveWithRetry(store, conversationId, apply): Promise<void>` 公共辅助（runtime/src/product/write-retry.ts）——循环：getConversationWithHash → apply(record) 返回新记录 → saveConversationCAS；ConflictError 时重试 ≤3 次；`apply` 是各写者的「增量重施加」函数，逐字段所有权按 spec 的合并规则表：
  - 轮次：按 id 整对象替换自己的 assistant 消息；consultations 只 upsert 自己的 sent 检查点（施加前查状态，**已终态不覆盖**）；workspace 等绑定字段「非空不覆盖」；messages_state/evidence_state/title/updated_at 独占整字段施加。
  - settle：回执消息按 id 查重追加；transition consultation（施加前查状态，已终态跳过）；finding 按 id upsert。
  - 归档回执（web + 知音楼两处）：按 id 更新目标消息 analysis_feedback。
  - enrich（web + 知音楼两处）：按 id 更新 assistantMessage.content；PATCH 改标题/model_override：按字段施加。
- `persistTerminalConversation` 改造：每次重试重新「读-施加-CAS」，不得用同一旧 hash 重复 UPDATE（第二次起必失败）。
- 轻量写者统一策略：saveWithRetry ≤3 次仍失败 → HTTP 写者返回 409，渠道写者记日志降级——不允许 500 或静默丢写。

- [ ] **Step 1: 写失败测试**——双写者交错：写者 A（轮次语义，改自己的 assistant）与写者 B（settle 语义，push 回执）并发，断言两条增量都存活于最终记录（现有整记录覆写下 B 的增量丢失，测试红）。

- [ ] **Step 2: 跑测试确认红。**

- [ ] **Step 3: 实现 write-retry.ts + 四个写者接入。**

- [ ] **Step 4: 跑测试确认绿 + 全量。**

- [ ] **Step 5: 提交**——`fix(runtime): CAS 写通道覆盖轮次/settle/归档/IM enrich——lost update 归零`

### Task 4: 重启后在途协查对账

**Files:**
- Create: `runtime/src/product/consultation-reconcile.ts`（对账主逻辑）
- Modify: `runtime/src/server.ts`（启动序列挂点，与快照 GC 同款位置——**不放 store.initialize**，ProductStore 构造只收 client 拿不到阈值配置）
- Modify: `runtime/src/config.ts`（`consultationReconcileTimeoutMinutes`，默认 max(a2aWaitSeconds×2, 30)）
- Modify: `runtime/src/orchestration/consultation.ts`（**新增 `expireSentConsultation`**——expireExternalConsultation 守卫 pending、transition 不接受 expired，均不可用）
- Modify: `runtime/src/channels/yach/channel.ts`（channel.start 补通知）
- Test: `runtime/test/consultation-reconcile.test.ts`（新建）

**Interfaces:**
- Consumes: Task 3 的 saveWithRetry（对账写说明消息也可能与轮次交错）；recordConversationEvent（exporter 在 createMastra 已注册，时序可行）。
- Produces:
  - `expireSentConsultation(consultation, now): ExternalConsultation`——守卫 status=sent，断言 `now - updated_at >= 阈值` 由调用方判定（函数只做状态迁移+digest 校验）。
  - `reconcileInterruptedConsultations({store, timeoutMs, recordEvent}): Promise<{expired: number}>`——扫全部会话 consultations：status=sent 且 updated_at 距今超阈值 → expireSentConsultation + 向会话追加说明消息（assistant/completed：「服务端协查因服务重启未能完成，未收到结论；如需协查请重新提问发起。」经 saveWithRetry 落库，**不触发任何渠道回调**）+ 时间线事件 compass_followup_expired。
  - channel.start 补通知：扫近 24h 内 expired 的 yach_im 会话（consultations.updated_at 在窗口内），经 mapping 反查群/私聊补发同文案一次（进程内集合去重防重复启动补发）——仅落库对群不可见，承诺发出在群里必须在群里兑现。

- [ ] **Step 1: 写失败测试**——造两条 consultation（sent 超时 / sent 未超时）：对账后超时的转 expired、说明消息追加、事件落盘；未超时不动；expired 后 hasActionablePriorConsultation([{status:'expired'}])=false 回归。expireSentConsultation 对 pending/completed 状态抛 invalid_state。知音楼补通知：构造 expired 的 yach_im 会话，channel.start 后按 mapping 反查补发一次（断言 reply 调用），同会话不重复补发。

- [ ] **Step 2: 跑测试确认红。**

- [ ] **Step 3: 实现**——consultation.ts 加 expireSentConsultation；consultation-reconcile.ts 主逻辑；server.ts 启动序列挂点（GC 挂点同位置）；阈值取 max(config×2, 30min)；channel.start 补通知（mapping 反查 + 进程内去重）。

- [ ] **Step 4: 跑测试确认绿 + 全量。**

- [ ] **Step 5: 提交**——`fix(runtime): 重启后在途协查对账——超时 sent 转 expired 并补说明，承诺不落空`

### Task 5: 删除会话查在途（409）

**Files:**
- Modify: `runtime/src/http/conversations.ts`（DELETE 段 462-471）
- Test: `runtime/test/conversation-routes.test.ts`

**Interfaces:**
- Consumes: Task 1 的 isConversationBusy、Task 2 注入的 admission（http 层已在用同一实例）。
- Produces: DELETE 前置检查：isConversationBusy(id) 或 messages 存在 streaming → 409「诊断进行中，请先停止或等待完成」；否则删除。

- [ ] **Step 1: 写失败测试**——造会话（admission 持有 grant）：DELETE 返回 409；release 后 DELETE 成功；无 grant 但 messages 有 streaming 同样 409。

- [ ] **Step 2: 跑测试确认红。**

- [ ] **Step 3: 实现**——DELETE 段加前置检查（两个条件任一即 409）。

- [ ] **Step 4: 跑测试确认绿 + 全量。**

- [ ] **Step 5: 提交**——`fix(runtime): 删除会话前查在途——诊断进行中拒绝删除，防在途写者复活`

---

## 执行顺序

Task 1（基础设施）→ Task 2/3/4/5 相互独立可并行，建议顺序 2→3→4→5（3 是面最大的，4 依赖 3 的 saveWithRetry）。

## 收尾

全部任务完成后：全量 `npm test` 绿、`npx tsc -p tsconfig.json --noEmit` 干净、整支 code review（fresh reviewer 最 capable 模型），确认后推送双远端。
