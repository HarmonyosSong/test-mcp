# 会话写路径并发一致性设计（P0 架构修复）

> 2026-12-03 三方架构审查（编排残留/工具三方一致性/状态机异步）产出的四个 P0，
> 同根于「单进程多写者整记录覆写」模型，本设计一次性收敛。

## 背景与问题

runtime 持久化模型：`ProductStore.saveConversation` 是「整记录 INSERT ON CONFLICT DO UPDATE」
（store.ts:126-135），每个写者（诊断轮次、settle 后台协查、web 归档回执、知音楼渠道）
持有 conversation 内存副本整个写回。多写者并发时后写者抹掉先写者的增量（lost update）。
准入闸门 admission 只装在 web 渠道，其余写者全部绕过。四个切面：

1. **知音楼绕过并发准入**：channel.ts:406 直接 runDiagnosisRound，app.ts:486-517 构造未传
   admission。web 轮在跑时群里来消息（或反向）双轮并发，消息/steps/consultations 互相
   覆写丢失；全局 maxConcurrentRuns 对 IM 流量不生效。
2. **settle 写覆写竞态**：run-round.ts settle 重取-追加-整记录 save，与在跑轮次的逐次
   tool 事件 save 交错——群里已推送协查结论，工作台记录里协查消息与 completed 状态被抹掉。
3. **重启丢在途协查**：consultation=sent 时进程重启，detached promise 消亡，consultation
   永卡 sent；群里已被承诺「结果稍后同步」永远不到；残留 sent 还被
   hasActionablePriorConsultation 误当合法「在途协查」豁免假声称校验。
4. **删除会话复活**：conversations.ts DELETE 不查在途，在途轮下一次 tool-end save 把
   整记录写回复活已删会话。

## 目标 / 非目标 / 反目标

**目标**
- 同会话任意时刻最多一个在跑诊断轮（全渠道）。
- settle/归档等后台写者与轮次写交错时不丢数据（lost update 归零）。
- 进程重启后所有承诺过的「协查稍后同步」要么兑现要么如实失效。
- 已删除会话不被在途写者复活。

**非目标**
- 多进程/多实例部署的分布式一致性（admission 接口注释已预留 LibSQL lease 替换点，本期不做）。
- conversation.data 整 JSON blob 的拆表/行级化（增量写方案，见方案评估）。
- Compass A2A 协议扩展（task 查询端点属跨团队依赖）。

**反目标（做了算失败）**
- 为解决并发引入新的替模型做决定的编排逻辑（违背去编排化原则）。
- 修补钉导致的写者间特例协议（每个写者自定义合并规则且互不知晓）。

## 约束

- record_hash 已存储于**独立列**（store.ts:126-138 的 digest(data)，migration/legacy.ts:76），
  可直接用于 `UPDATE ... WHERE id=? AND record_hash=?`；但 getConversation 只 SELECT data，
  记录上不带 hash——CAS 需要新增暴露接口（见下）。禁止新建并行存储。
- 全部写者收口于 saveConversation 一个函数；禁止写者间自定义双边协议。
- Compass slot 只有 invoke/cancel 两个端点（compass-slot.ts），无按 task 查询结果的接口——
  重启后的在途协查无法重拉结果。
- 知音楼渠道自有「同员工同群串行队列」（channel.ts session 机制），为会话内第一层串行；
  admission 提供全局第二层。
- repairInterruptedConversations 在 store.initialize() 内跑，是启动修复的既有挂点；
  快照 GC 在 server.ts 启动序列挂接（config 在手）——重启对账采用 GC 同款挂点，
  不放进 store（ProductStore 构造只收 client，拿不到配置）。

### CAS API 形态（builder check 补充，已拍板）

- `getConversationWithHash(id) → {record, recordHash}`：SELECT data, record_hash。
- `createConversation` 保持纯 INSERT（新会话无旧 hash 可比对）。
- `saveConversationCAS(record, expectedHash)`：**纯** `UPDATE ... WHERE id=? AND record_hash=?`；
  rowsAffected=0 抛 `ConversationWriteConflictError`（携带最新 {record, recordHash}），
  **禁止回退 INSERT**——这是「已删会话不被在途写者复活」的主机制（DELETE 的 409 只缩窗口）。

### 逐字段写者所有权与合并规则（builder check 补充，已拍板）

冲突重试时「重新施加自己的增量」按字段所有权执行，不是整记录覆盖：

| 字段 | 轮次 | settle | 归档/PATCH/enrich | 合并规则 |
|---|---|---|---|---|
| messages（自己的 assistant 整条，含 steps） | 写 | 只追加回执 | 只读 | 轮次按 id 整对象替换；settle 按 id 查重追加 |
| consultations | upsert sent 检查点 | transition sent→completed/failed | 不写 | 按 id 合并；已终态记录不被轮次检查点覆盖（施加前查状态） |
| external_findings | 不写 | upsert | 不写 | 按 id 合并 |
| workspace_path 等绑定字段 | prepare 写 | settle 兜底写 | 不写 | 新快照值非空时保留（「非空不覆盖」），轮次只在自身确实变更时写入 |
| messages_state / evidence_state / title / updated_at | 独占 | 不写 | 不写 | 整字段重施加 |
| slot_audit | consult 追加 | 不写 | 不写 | append 合并（去重） |

- `persistTerminalConversation`（终态落库重试）改造：每次重试重新「读-施加-CAS」，
  不得用同一旧 hash 重复 UPDATE（第二次起必失败）。
- 轻量写者（web PATCH 改标题、web/知音楼归档回执、web/知音楼 enrich）统一走
  saveWithRetry ≤3 次，仍失败返回 409 或记日志降级——不允许 500 或静默丢写。

## 方案评估（已拍板 2026-12-03）

| 方案 | 内容 | 结论 |
|---|---|---|
| A 会话级写锁 | 同会话写操作排队 | 单独不成立：锁只防写交错，轮次仍用旧副本覆写；settle 等 18 分钟轮次会延迟推送 |
| B 增量写 | messages/consultations 拆表行级 upsert | 根治但 schema 大改+迁移+全查询路径重写，排除 |
| **A+C 组合** | admission 会话互斥 + CAS 乐观锁解写交错 | **采纳**：改动集中在 store 收口+写者重试循环，各写者增量天然幂等 |

## 设计

### 1. 知音楼接入 admission

- app.ts 构造 YachChannel 时注入 admission（与 web 同一实例）。
- channel.ts enqueue/runSession：每条消息开轮前 `acquire({conversationId, runId})`；
  acquire 失败进入**等待循环**：`waitForChange` 唤醒 → 重新 acquire → 仍 busy 则再 wait，
  超时跨多次唤醒累计（默认 10 分钟，配置项 yachAdmissionWaitSeconds），超时回复
  「系统繁忙，请稍后再发」。InMemory acquire 的「检查-写入」无 await（admission.ts:46-49），
  循环内不得插入多余 await 以保原子性。
- **/stop 等待窗口关闭**：AbortController 在 acquire 之前创建并传入 waitForChange 的
  signal——等待期间 /stop 能真正取消等待，不会出现「回复已停止但诊断照样开跑」。
- **release 政策（已拍板）：finally 无条件 release**。web 现状「终态落库成功才 release」
  在 CAS 下会因重试用竭造成永久泄漏（原审查 P1），web 侧同步统一为 finally 无条件——
  落库失败由启动 repair 修复 streaming 消息，准入名额不泄漏。
- 现有 session.queue 排队限额语义保留（队满立即拒绝「上一轮仍在诊断」）；admission
  等待是入队消息在队内的等待，不改变排队上限。
- /stop、/new、归档回执的处理不变（不占 admission）。
- 全局 maxConcurrentRuns 自此对 IM 生效。

### 2. CAS 写通道

- store.saveConversation 改为 compare-and-swap：`UPDATE ... WHERE id=? AND record_hash=预期`；
  影响 0 行抛 `ConversationWriteConflictError`（含当前最新记录）。
- 写者改「读-改-写」循环，冲突时重取最新、**重新施加自己的增量**、重试（上限 3 次，
  仍失败则按现有失败路径处理——轮次记 failed、settle 放弃本轮 save 但推送不受影响）：
  - 轮次写者：增量=自己那条 assistant 消息对象（内存持续更新）——冲突重试时按 id 替换
    新快照 messages 中的同 id 项，语义安全（轮次只改自己的消息）。
  - settle：增量=push 一条回执消息 + transition 一条 consultation + upsert 一条 finding——
    按 id 幂等施加，重复执行无害。
  - web 归档回执：增量=更新目标消息 analysis_feedback——按 id 定位施加。
  - 知音楼 enrich：增量=更新 assistantMessage.content——同轮次语义。
- INSERT 路径（新会话）不参与冲突检测（无旧 hash 可比对）。

### 3. 重启后在途协查对账

- 挂点：server.ts 启动序列（与快照 GC 同款，config 在手）——**不放进 store.initialize**
  （ProductStore 构造只收 client，拿不到阈值配置）。调用
  `reconcileInterruptedConsultations({store, timeoutMs, recordEvent})`。
- 状态迁移：expireExternalConsultation 守卫 pending、transitionExternalConsultation 不接受
  expired——**新增 `expireSentConsultation`**（守卫 status=sent；计时用 updated_at
  即转入 sent 的时刻，阈值 max(a2aWaitSeconds×2, 30min)）。
- 每个被 expire 的协查向会话追加一条说明消息（assistant、completed）：
  「服务端协查因服务重启未能完成，未收到结论；如需协查请重新提问发起。」——经
  saveWithRetry 落库，不触发任何渠道回调；同时写时间线事件 compass_followup_expired
  （exporter 在 createMastra 已注册，时序先于启动序列，可行）。
- **知音楼群补通知**：仅落库对工作台可见，但承诺发出在群里——channel.start() 时扫描
  近 24h 内 expired 的 yach_im 会话（consultations.updated_at 在窗口内），经 mapping
  反查群/私聊补发同文案说明一次（进程内集合去重，防重复启动补发）。
- hasActionablePriorConsultation 只认 sent/completed，expired 不再豁免假声称（现状已符合，
  对账后无残留 sent 副作用）。

### 4. 删除会话查在途

- RunAdmission 接口扩展 `isConversationBusy(conversationId): Promise<boolean>`
  （InMemory 查 conversations Map；接口注释承诺的 LibSQL lease 替换实现同步承担）。
- DELETE /conversations/:id 前置检查：isConversationBusy(id) + messages 有无
  streaming 消息；在途则 409「诊断进行中，请先停止或等待完成」。
- 竞态窗口（查完到删之间新轮开始）概率极低；主防复活机制是 CAS 的 UPDATE-only 语义
  （写者重试不会 INSERT），启动 repair 仅兜底复活会话的 streaming 消息转 failed，
  非主机制。

## 测试策略

- admission：知音楼双消息同会话串行（第二条等待第一条 release）、global_busy 排队与超时话术、
  release 泄漏回归（终态落库失败路径）。
- CAS：构造双写者冲突（轮次 save 与 settle save 交错）断言双方增量都存活；重试上限后
  按既有失败路径；INSERT 新会话不受影响。
- 对账：sent 超时记录被 expire、说明消息追加、事件落盘、hasActionablePriorConsultation
  不再豁免；未超时 sent 不动。
- 删除：在途 409、空闲删除成功、删除后旧轮 save 不再复活（配合 repair 断言终态）。

## 开放问题（实现时定，不阻塞）

- 知音楼排队等待上限的具体秒数与文案措辞。
- CAS 重试上限（默认 3）是否随写者类型区分（轮次写频繁、settle 低频）。
- expired 阈值的默认值（a2aWaitSeconds×2 ≈ 20 分钟）是否保守/激进。
