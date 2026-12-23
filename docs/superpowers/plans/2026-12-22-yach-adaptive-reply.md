# 知音楼自适应交互与答复实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 按 `docs/superpowers/specs/2026-12-22-yach-adaptive-reply-design.md` 实现知音楼按问题意图自然作答、经过验证的内部答案 + 统一 IM 展示适配、可靠进度反馈与查询/故障分开归档。

**Architecture:** 新增响应意图与上下文纯函数；主轮与综合轮共用新自然表达提示；知音楼展示统一由确定性适配器处理系统判定锚点、已注册 ev-ID 引用、长度与无可用链接降级；进度卡改为收到即建卡、排队提示、事件驱动状态、有限等待提示与安全失败观测；归档依据 `response_context.intent` 与旧消息兼容回退。

**Tech Stack:** TypeScript, Node test runner（tsx）, Mastra Agent, Zod schema。

**Spec:** `docs/superpowers/specs/2026-12-22-yach-adaptive-reply-design.md`

## Global Constraints

- 沿用单 loop Agent、自适应调查范围和现有证据校验，不增加固定工具调用顺序。
- 保留 A2A 600 秒等待配置，不继续扩大等待事件实验，不缩短远端等待。
- 知音楼继续使用后台 `request_compass_followup`；初次答复和协查补充分别发送。
- 不增加每轮专门分类/播报/润色的模型调用；复用主轮与已有综合轮。
- 不修改知识库、AST 后端、旧实验或冻结评测答案。
- 不新增固定字数门禁；遵守单条 IM 4000 字符限制。

## Tasks

### Task 1: 意图、response_context 与归档边界

**Files:**
- Create: `runtime/src/diagnosis/response-context.ts`
- Modify: `runtime/src/domain/schemas.ts`
- Modify: `runtime/src/diagnosis/run-round.ts`
- Modify: `runtime/src/channels/yach/archive.ts`
- Test: `runtime/test/yach-archive.test.ts`, `runtime/test/response-context.test.ts`

- [ ] 写意图分类、追问继承、明确更正、旧消息无元数据兼容测试。
- [ ] 为消息添加可选 `response_context`（intent/stage/question_message_id/parent_message_id）。
- [ ] 主轮 assistant 消息写入意图与原问题 ID，后台协查在途时标记 preliminary；回执消息写入 supplement 与原问题/父消息关联。
- [ ] `isFaultFinalAnswer` 支持可选意图上下文；新查询消息不挂归档，旧消息回退原判定规则。
- [ ] 跑目标测试。

### Task 2: 知音楼统一展示适配

**Files:**
- Create: `runtime/src/channels/yach/display.ts`
- Modify: `runtime/src/channels/yach/channel.ts`
- Test: `runtime/test/yach-display.test.ts`、`runtime/test/yach-channel.test.ts`

- [ ] 写首行判定锚点移除、已注册 ev-ID 清理、保护用户讨论/代码字面量、空正文按意图降级、长消息段落边界截断测试。
- [ ] 实现确定性展示适配，保留事实、数字、否定、范围、缺口与用户要求代码；不删除未注册或用户提到的 ev-ID 字面量。
- [ ] 初次与 `onCompassFollowupSettled` 共用适配器；按原意图决定归档；补充消息绑定原问题并在用户换话题时加简短前缀。
- [ ] 跑目标测试。

### Task 3: 知音楼自然表达与综合轮证据

**Files:**
- Create: `runtime/src/diagnosis/yach-prompt.ts`
- Modify: `runtime/src/diagnosis/agent.ts`
- Modify: `runtime/src/diagnosis/followup-analysis.ts`
- Modify: `runtime/src/capabilities/consult-tool.ts`
- Modify: `runtime/src/diagnosis/run-round.ts`
- Test: `runtime/test/followup-analysis.test.ts`、`runtime/test/agent-prompt.test.ts`

- [ ] 替换知音楼旧固定故障/实现模板为新自然表达提示（spec §6），不保留冲突旧模板。
- [ ] 综合轮不再按【实现说明】标题选模板，改为继承原问题意图；先构造本次可用证据（回执外部证据 + 源码分析 + 原轮证据 ID）并传入 prompt。
- [ ] 综合稿校验接受 `判定：信息查询` 与真实 ev-ID，拒绝未提供/不存在的 ev-ID 与多锚点；失败回退保留事实与缺口，不回到故障模板。
- [ ] 更新后台协查工具状态提示措辞，渠道统一追加“已提交”提示并避免重复。
- [ ] 跑目标测试。

### Task 4: 进度状态、排队与等待反馈

**Files:**
- Modify: `runtime/src/channels/yach/progress-map.ts`
- Modify: `runtime/src/channels/yach/progress.ts`
- Modify: `runtime/src/orchestration/admission-wait.ts`
- Modify: `runtime/src/channels/yach/channel.ts`
- Modify: `runtime/src/channels/yach/history.ts`
- Test: `runtime/test/yach-progress.test.ts`、`runtime/test/yach-channel.test.ts`

- [ ] 按事件更新文案：收到提示、排队反馈、核实学员/源码/日志、提交服务端核实、仅提交成功后显示已提交；正文增量不改变阶段。
- [ ] 进度卡改为真正收到问题即建卡，覆盖准入等待、超时、/stop、异常与最终关闭；排队时更新一次明确反馈。
- [ ] 实现 45 秒无公开变化最多两条等待提示、总公开进度上限、finish 幂等、迟到事件忽略、计时器/监听清理。
- [ ] 记录卡片 create/push/close 失败与耗时安全日志；首屏失败最多补一条普通收到提示，不阻断终稿。
- [ ] 更新群历史过滤新进度文案；跑目标测试。

### Task 5: 结果发送、长消息与归档集成

**Files:**
- Modify: `runtime/src/channels/yach/channel.ts`
- Modify: `runtime/src/channels/yach/archive.ts`
- Modify: `runtime/src/channels/yach/display.ts`
- Test: `runtime/test/yach-channel.test.ts`、`runtime/test/yach-archive.test.ts`

- [ ] 初始终稿/异步补充均走统一展示适配、长度截断与按意图归档；查询缺证据不挂归档。
- [ ] 超长消息按段落/行边界截断，保留关键否定/缺口，不留下未闭合代码块。
- [ ] 更新发送失败/取消/排队超时状态记录；终稿送达失败不记已送达。
- [ ] 跑目标测试与 `npm --prefix runtime run typecheck`。

### Task 6: 全量回归与验收

- [ ] 补充 spec §10 中可自动化的 YACH 关键用例，覆盖意图、展示、综合、进度、归档、失败与兼容。
- [ ] 运行 `env -u VIRTUAL_ENV npm --prefix runtime test` 全量测试、类型检查、`git diff --check`。
- [ ] 不进行真实知音楼群发消息；记录离线验证结果与限制。
