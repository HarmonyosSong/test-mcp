# 多平台源码槽位与逻辑查询语义中性化 设计文档

日期：2026-12-08
状态：待用户审批
关联：2026-12-07 评测 three_0001 归因（绑定缺失/幻觉）、终稿校验器校验 6/7（commit 0bdf2bf）

## 1. 背景与意图

线上提问中大量是「问方法/实现逻辑」而非「报故障」（如「三端 userinfo 接口 talModifyTime 入参怎么给」）。现行源码绑定机制是为故障排查设计的「1 事故端 + 1 对照端」双槽模型，逻辑查询被迫套进这个框架，产生三类真实问题：

1. **槽位互顶**：对照端槽同时只保留一个快照，三端查询绑第三端会把第二端顶掉，agent 被迫来回重绑（评测 trace 实锤：「重新绑定 iOS 为对照端」）。
2. **语义错位**：逻辑查询没有事故，但工具返回/prompt/回答里「事故端」措辞弥漫；单端逻辑查询同样受影响。
3. **IM 输出模板错位**：知音楼渠道强制故障模板（【给支持老师】归属指引 +【问题原因】现象→直接原因→影响范围），逻辑查询被迫编出「现象」和「归属 XX 端请研发跟进」。

用户拍板：一步到位做多槽位改造（方案 A），语义中性化覆盖单端/多端逻辑查询，IM 逻辑输出模板并进本次范围。

## 2. 目标

- 三端（及未来更多端）源码各绑一次、任意查阅、互不顶掉。
- 源码工具 `target` 支持直接传平台名；未绑定/未知值明确报错，绝不静默回落事故端。
- 逻辑/方法类查询（单端与多端）的回答不再使用事故/排查措辞。
- IM 渠道逻辑查询有专属输出模板，不套故障叙事。
- 故障排查类问题的现有行为完全不变（纯增量）。

## 3. 非目标

- 真「无事故模式」数据模型（主绑定字段保留，见 §6 决策 D3）。
- Python repository MCP 侧任何改动（target 在 TS 代理层剥离，底层无感知）。
- 版本登记表、快照物化、H5 链路。
- 协查分析轮的** holder 绑定行为**（仍只挂事故端）；但协查综合终稿的 IM 模板要加逻辑分支（见决策 D6，builder check 后补）。
- 判定词表扩词（不新增「逻辑说明」等第六个判定词，见决策 D4）。
- mirror 层 GC。
- **回滚兼容**（旧版本代码读新形态记录）：不支持，见决策 D7。

## 4. 反目标（做了就算失败）

- 平台名路由被静默吞成事故端（读错端源码不报错）。
- GC 漏提取 map 形态的对照快照引用 → 活跃快照被误删（静默数据丢失）。
- 平台观测误归因到事故端（ev-ID 归属契约失效）。
- 并发写（主轮绑定 vs 协查 settle 兜底）互相抹掉对方刚绑的平台槽。
- 故障类问题行为回归（范围推断/日志/协查/IM 故障模板不变）。
- eval 规则门与终稿校验器口径被迫改动（`bound_compare` 状态字符串保留）。

## 5. 备选方案与取舍

- **方案 A（选定）：多槽位改造。** 槽位扩为「1 主绑定 + N 平台槽」，target 传平台名直接路由。语义正确、三端真平等、四端（H5）可扩展。代价：动会话 schema、holder、观测归因、CAS 合并、GC，约 10 个生产文件 + 7 个测试文件（约 41 处单槽字面量）。
- **方案 B（否决）：仅 prompt/文案矫正。** 半天完成但槽位互顶的物理问题仍在，agent 查三端仍来回重绑。用户明确「一步到位」。
- **先 B 后 A（否决）：** 用户选择直接 A。

## 6. 设计（六块）与关键决策

### ① 数据结构：compare_source → compare_sources map

- `ConversationRecordSchema.compare_source`（单对象，schemas.ts:324-340,360）改为 `compare_sources: Record<'harmony'|'android'|'ios', CompareSourceBinding>`（partial，nullable optional default null）。
- **读时迁移**：zod `preprocess` 把旧单对象升格为 `{[binding.platform]: binding}`；写时落新形态。旧会话零启动迁移，`record_hash` 经 saveConversation 自然重算（store 无版本化迁移框架，所有读写过 zod parse，此路最省）。
- 绑定条目结构（platform/workspace_path/repository_id/resolved_commit/source_repositories/bound_at 等）不变。
- **决策 D1**：字段改名 compare_sources（复数）而非复用旧名改形态——grep 可区分新旧消费点，迁移遗漏会在类型层暴露。
- **决策 D7（builder check 后补）：不支持回滚到旧版本，作为部署约束写明。** 旧代码 parse 新记录会静默丢弃 compare_sources（z.object 非 strict），旧 GC 只认 compare_source → 回滚窗口内 map 引用的活跃快照会被误删。权衡：过渡期双写旧字段与 D1 冲突且延长迁移复杂度；本系统是单操作者内网工具、无正式部署流水线，回滚需求不存在。快照即使被误删也可重新物化（代价是重绑轮次）。计划中明确「部署后不回滚旧版本」；若未来要回滚，先跑一次 GC 豁免或停 GC。

### ② CAS 合并粒度：按平台 key 合并

- `compare_sources` 从 BINDING_FIELDS 的「整字段 stringify 比较后覆盖」（run-round.ts:147-161,238-241,429-435）改为**按平台 key 合并**：同 key last-writer-wins，异 key 取并集。
- 其余绑定字段（platform/version/workspace_path 等）整字段语义不动。
- settle 兜底「空位才补」语义细化为「该平台的 key 不存在才补」。
- 这是并发安全的关键点，必须有测试钉死「主轮绑 android 与 settle 补 ios 并发 → 两槽都在」。

### ③ holder 与路由：动态槽位 + 显式 target

- `SourceSlot = 'incident' | 'harmony' | 'android' | 'ios'`；holder 容器改动态键（incident + 平台槽），`close()` 动态遍历，按槽位串行 bind 语义保留。
- `target` 枚举扩为 `z.enum(['incident','compare','harmony','android','ios'])`：
  - 平台名 → 该平台槽；若等于主绑定平台则路由主槽。
  - **决策 D2**：`compare` 保留为兼容别名 = 最近绑定的对照平台槽（旧 prompt 习惯与测试字面量兼容成本最低）。holder 记录最近对照绑定平台。
  - 未绑定 → 明确报「X 端源码未绑定，先 prepare_source(platform=X)」；未知值 → schema 拒绝。**废除静默回落**。
- 每槽一个独立 Python MCP 子进程（mcp.ts:156 createRepositorySession），三端 = 三进程，成本可接受；换绑只关同槽旧进程。
- `round-guard.ts` DEFAULT_TOOL_ARGS 的 `target:'incident'` 归一化与 stableSignature 同步适配（平台名与 incident 指向同槽时签名应一致，防缓存击穿——具体归一规则由实施者定，测试钉住）。
- `prepare_source` 对照分支改写 `compare_sources[platform]`，返回 `status:'bound_compare'`（**字符串保留**，校验器/eval 规则门零改动）+ 返回体带 platform；usage 文案中性化（见⑤）。
- **决策 D5（builder check 后补）：主平台切换的一致性不变量。** 主绑定平台并非不可变（clearIncompleteSourceBinding + 文本重解析可换主平台）。规则：
  - 主平台从 A 切到 B 时，把 A 的旧主绑定**降级写入** `compare_sources[A]`（覆盖同 key——旧主绑定是 A 端最新事实），并 `holder.bind(A旧workspace, 'A')` 挂平台槽，保住「各绑一次、任意查阅」承诺。
  - 同时**删除** `compare_sources[B]`（若存在）：B 端身份归主槽独占，避免 map 里残留旧版本对照条目造成双身份歧义。
  - `compare` 别名永远指向「最近绑定的对照平台且 ≠ 现任主平台」。
  - 测试钉死：A→B 切换后 target='A' 仍可读、map 无 B 条目、别名不指向 B。

### ④ 观测归因：按平台取上下文

- `compareSourceContexts` 单槽 thunk（observations.ts:102-159、agent.ts:395）改为按平台取 `compare_sources[platform].source_repositories`。
- `compareSlot = target==='compare'` 判定（observations.ts:206-211）改为「target 指向非主绑定平台」；target 平台名决定 source_context 归属侧。
- ev-ID 哈希契约不变（target 不进哈希）；换绑不淘汰已登记观测的性质保留（source_context 登记时固化）。
- 对照路径归属校验（observations.ts:233-241）与「空对照列表不回落事故端」（:289-291）语义按平台细化。

### ⑤ 语义中性化 + IM 逻辑查询模板

- **覆盖范围：所有「实现逻辑/方法类查询」，单端多端一视同仁**（用户明确纠正过范围）。
- prompt（agent.ts 源码快照段）：逻辑/方法类查询时主绑定只是源码查阅入口，回答用「XX 端的实现」表述，不用事故/排查措辞，不要求学员 ID/故障时间；多端逻辑查询三端各绑一次、target 传平台名任意查阅。
- 工具返回文案（bindExplicitSlot/bindCompareSlot 的 usage、unbound hints）：「事故端」改「主绑定端」等中性表述（故障语境下仍可称事故端，文案区分两类场景由 prompt 承担，工具文案统一中性）。
- **IM 逻辑查询输出模板**（agent.ts yach_im 输出规范新增分支，与现有 learner-profile 分支并列）：
  - 触发：本次是实现逻辑/方法查询（模型判断，同 learner-profile 分支的判断方式）。
  - 模板：判定锚点 + **【实现说明】**（按端分段：实现逻辑陈述 + 代码块证据「文件位置+关键片段」；与用户描述不一致处指出差异）+ **【补充信息】**（可选：版本口径、未覆盖端缺口）。
  - 不写【给支持老师】归属指引、不写现象→直接原因→影响范围。
  - **决策 D4**：判定词表不扩词。逻辑查询按证据确信度用现有词（源码核实充分=已定位，推断=可能定位，缺口=证据不足）。理由：五词表是 eval/web/渠道解析的跨系统契约，扩词牵扯面大；判定锚点语义由正文模板承担。副作用核查：校验 6/7 跳过 info_lookup——逻辑查询用已定位则绑定完整性打回**仍然生效**（这是保留现有词的关键收益）。
- **决策 D6（builder check 后补）：逻辑查询允许协查，综合终稿加逻辑分支。** 「逻辑查询不发起协查」不钉死——逻辑问题确实可能需要服务端事实（现行 prompt「解读后仍缺服务端事实时才协查」对逻辑查询同样合理）。因此协查路径两处故障叙事都要加逻辑分支：
  - 主轮 prompt 规则 4（agent.ts:320-322）：发起协查后的「（初步）」降级填法，逻辑查询用【实现说明】模板的初步版（不填【给支持老师】归属指引）。
  - settle 综合终稿 `synthesizeYachReply`（followup-analysis.ts:237-256）：模板按问题类型分支——逻辑查询用【实现说明】结构综合本地+协查结论，故障查询维持现有 v2 模板一字不动。问题类型由分析轮输入携带（主轮判定的查询类型随协查上下文传递，具体传递机制实施者定）。
  - 生产文件估算 +1（followup-analysis.ts），约 11 个文件。反目标「IM 故障模板不变」指故障查询的模板不变，逻辑分支是纯增量。
- **决策 D3**：首绑端仍进主槽（conversation.platform 等字段不动）。真「无事故模式」要动范围推断/日志/GC 全链路，收益小牵扯大；数据层「主绑定」≠排查流程，逻辑查询同样需要版本解析。

### ⑥ GC 与前端

- `snapshot-gc.ts collectUsageIndex`（:110-114）读**未经 zod 的原始 JSON**：新旧两种形态都认（单对象 → 按旧路提取；map → 遍历各平台条目提取 workspace_path + source_repositories）。漏提取 = 活跃快照被误删，测试钉死双形态。
- web：`types.ts` 新增 compare_sources 类型；会话详情/调试面板新增多平台绑定展示（现有 ChatThread/ChatPanel 只展示事故端，不受影响）。前端展示为最小增量，不做专门 UI 重构。

## 7. 测试策略

约 41 处单槽字面量分布 7 个测试文件（lazy-source / prepare-source-tool / observations / single-loop-round / snapshot-gc / source-binding / final-answer-validator），逐任务 TDD 改造。新增用例必须钉死：

1. 平台名路由不吞值：target='ios' 读 iOS 槽；未绑定明确报错；target='compare' 别名指向最近对照平台。
2. map 并发合并不互抹：主轮绑 android 与 settle 补 ios 并发 → 两槽都在。
3. GC 双形态提取：旧单对象与新 map 的快照引用都进使用索引。
4. 观测按平台归因：三端各绑后 target 平台名的观测 source_context 归属正确；换绑后旧观测仍有效。
5. 旧会话读时迁移：单对象 compare_source 的旧记录 parse 后升格 map，saveConversation 后落新形态。
6. 故障类回归：现有跨端 e2e（single-loop-round.test.ts:330-395）改造后语义不变。
7. 主平台切换不变量（D5）：A→B 切换后 target='A' 仍可读、map 无 B 条目、compare 别名不指向现任主平台。
8. 协查综合逻辑分支（D6）：逻辑查询发起协查后，settle 综合终稿用【实现说明】结构；故障查询的 v2 模板输出逐字不变。
9. eval 闭环：three_0001 重跑，绑定缺失归零且无「重新绑定 X 为对照端」的重绑轮次。

## 8. 风险

- **CAS 合并（②）与观测归因（④）是最高风险点**：都有现成测试基建，TDD 钉死。
- 三 MCP 进程的内存/启动成本：每进程为既有 harmony-repository-mcp，三端场景才三进程；close() 动态遍历保证不泄漏。
- compare 别名的「最近对照平台」语义在重绑后指向变化：与旧单槽行为一致（旧槽也是被顶掉），不新增风险。

## 9. 留给实施者的

- round-guard 签名归一的具体规则（平台名与 incident 同槽时的缓存键处理）。
- 各 unbound hint / usage 文案的最终措辞（中性、中文、无 emoji）。
- IM 逻辑模板的字段细节措辞（结构已定：判定 +【实现说明】+【补充信息】）。
- 测试 fixture 的具体构造。

## 10. 我替用户拍的决策清单（审批时重点看）

- D1：字段改名 compare_sources（复数），不复用旧名。
- D2：target='compare' 保留为兼容别名（最近对照平台，且 ≠ 现任主平台）。
- D3：首绑端仍进主槽，不做真无事故数据模式；语义中性化由 prompt/文案承担。
- D4：判定词表不扩词，逻辑查询用现有五词；IM 模板按问题类型分支。
- D5（builder check 后补）：主平台 A→B 切换时，A 降级写入 map 并挂平台槽，删除 map[B]；保住「各绑一次、任意查阅」。
- D6（builder check 后补）：逻辑查询允许协查；主轮初步降级与 settle 综合终稿都加逻辑分支（followup-analysis.ts 进范围，生产文件约 11 个）；故障模板逐字不变。
- D7（builder check 后补）：不支持回滚到旧版本（部署约束）；不做过渡期双写。