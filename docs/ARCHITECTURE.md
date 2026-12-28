# 当前架构（Mastra TypeScript 单 loop + Ontology × AST）

> 最后同步：2026-12-28（分支 `refactor/compass-skeleton-ts`）。本文描述当前代码真实行为；历史 Python Agent、旧编排层与本地 Markdown 知识库 MCP 均已从运行时移除。

## 1. 整体拓扑

```mermaid
flowchart TD
  U[Web / 知音楼 Yach / CLI 评测] --> HTTP[Hono REST + SSE 路由<br/>conversations.ts / channel.ts]
  HTTP --> RR[runDiagnosisRound<br/>run-round.ts：准入/并发闸门/绑定/终态落库]
  RR --> CS[createRoundCapabilitySession<br/>capabilities/session.ts：按轮并行挂载可选能力]
  RR --> DA[DiagnosisAgent.stream<br/>diagnosis/agent.ts（约 471 行装配与事件转发）]
  DA --> AG[Mastra Agent 单 loop<br/>maxSteps 预算 + FinalResponseBudget]
  AG --> SK[SkillsCapability<br/>SkillRegistry YAML frontmatter<br/>已加载 Skill 每步持续重注入]
  AG --> SP[SourceRouteCapability + OntologyModuleContext<br/>默认开启 sourceScopeRouting，加载 route-tables/current.yaml]
  AG --> RG[RoundGuard 工具护栏]
  RG --> SRC[源码工具：read_project_file / search_project_text /<br/>list_project_files / parse_hilog / get_symbol_menu 内部]
  RG --> ONT[ontology_map / ontology_read<br/>仅模块 Ontology 命中时挂载]
  RG --> LOG[日志工具：log-mcp（可选）]
  RG --> CONS[协查工具：request_compass_followup /<br/>consult_compass（Compass A2A）]
  RG --> OBS[ObservationRegistry<br/>append-only 元数据，ev-ID 内容哈希]
  AG --> AL[runAnswerLoop<br/>turn/answer-loop.ts（约 230 行）]
  AL --> ENV[parseFinalEnvelope<br/>剥离 diagnosis-meta 并 expandHandles]
  ENV --> VAL[validateFinalAnswer<br/>final-answer-validator.ts（约 397 行硬规则）]
  VAL -->|check.ok=true| CP[提交双轨检查点 messages_state<br/>正文/claims 持久化并外发]
  VAL -->|不合格且可重试| AG
  CP --> UI[前端两层展示<br/>干净正文 + 折叠面板 claims/文件行号/调用链]
```

## 2. 一轮诊断的执行链

1. **准入与快照准备**：`POST /conversations/:id/messages` 先过全局并发闸门与会话互斥，持久化用户消息与 `streaming` 占位；轮首按需触发源码快照准备（详见 [`source-snapshots.md`](source-snapshots.md)）。轮首**没有任何预查暗桩**：`turn/precheck.ts` 已物理删除，不会替模型自动调 `read_project_file`/`search_project_text`/`parse_hilog`，也不向用户消息拼接 `evidenceNote`。
2. **能力会话挂载**（`capabilities/session.ts` `createRoundCapabilitySession`，默认并行 `Promise.allSettled` 发现）：
   - `log`（可选）：log-mcp 日志检索工具；
   - `code_index`（可选，`includeCodeCatalog` 可关）：代码索引目录工具；
   - `repository`（有 `workspacePath` 时必需）：源码仓库工具；
   - `learner` / `simulation_login`（可选）：学员查询与模拟登录工具；
   - **不再挂载 Knowledge MCP**（知识库与 `harmony_knowledge_mcp` 包已物理删除）。
   - 所有可选能力失败记入 `session.unavailable` 并继续本轮，不阻断诊断；`close()` 逆序断开客户端并触发 `AbortSignal`。
3. **模型单 loop 与工具护栏**（`RoundGuard`）：模型自主决定工具调用顺序，按任务加载 `skills/*/SKILL.md`（最多建议 1–2 个直接相关技能；`SkillsCapability` 默认每步重注入已加载技能正文，防止长链路遗忘）。
4. **终稿循环**（`turn/answer-loop.ts`）：
   - 模型输出正文 + 末尾唯一 `diagnosis-meta` JSON 代码块；
   - 运行时先 `expandHandles`（把 `E#` 句柄替换为真实 `ev-ID`），再剥离 `diagnosis-meta`；
   - 对干净正文跑 `validateFinalAnswer`；不合格且还有重试次数时把 `check.feedback` 回灌模型重写；
   - 通过（`check.ok === true`）才提交双轨检查点并持久化终态；最终仍未通过的降级行为见 `answer-loop.ts`（不整篇模板替换有真实观测的草稿）。

## 3. 骨架模块（`runtime/src/diagnosis/turn/` 与 `turn/capabilities/`）

- `agent.ts` 只负责 `TurnDeps` 初始化、`RoundGuard` 创建、Mastra `Agent` 组装、capability 列表装配与流事件转发。
- `turn/capability.ts`：`DiagnosisCapability` 接口（`systemSections`、`wrapTool`、`onModelToolCall`/`onToolResult` 等）与两个桥接器。`createPrepareStepBridge` 记录自己产出的 system 片段并在下一步从入参剔除，防止 Mastra 持久化 `systemMessages` 后跨步重复叠加。
- `agent.ts` 装配的核心 capabilities：`SourceRouteCapability`（源码范围路由与模块 Ontology 上下文）、`InvestigationPlanCapability`（非模块路径的提示段与计划上下文）、`SearchCandidatesCapability`（非模块搜索候选）、`SkillsCapability`、`FinalResponseBudgetCapability`（默认开启：进入 `maxSteps` 预留收尾区后关工具要求收尾，`finalResponseBudget.enabled: false` 可关）。

## 4. `RoundGuard` 保留的护栏（只防失控，不指挥流程）

- 独立只读调用有界并发（`READ_CONCURRENCY = 4`）；会改变绑定/会话状态的工具按提交顺序独占执行，前序状态变更完成后重新解析路由签名。
- 调用次数与失败次数硬上限（防烧钱兜底）；同签名失败禁原样重试（上游标记 transient 允许一次）。
- 可复用只读结果缓存（带 `evidence_refs` 存在性校验，引用已失效则不命中缓存）。
- 连续无进展达到阈值只在结果里附 `round_guard_reminder` 软提醒，不硬阻断进收尾。
- 软时限到期关闭全部工具并返回 `SOFT_DEADLINE_MESSAGE` 提示立即收尾（带 `soft_closed`），由调用方在收尾窗后硬 abort 兜底。

## 5. Ontology × AST 取证（详见 [`ontology-modules.md`](ontology-modules.md)）

- `route-tables/current.yaml` 默认加载（`HARMONY_AGENT_ROUTE_TABLE` 可覆盖路径，`sourceScopeRouting: false` 仅供对照关闭）。
- 当命中模块 `scopeKind === 'module'` 且模块 Ontology 生效时：
  - 工作区为三端合并快照，模型直调 `read_project_file`/`search_project_text`/`list_project_files` 时 `SourceRouteCapability.wrapTool` 剥离 `target`（统一走 `incident` 主槽，避免未建子槽报 `unbound`）；物理端归属由扩展名 `file_platform` 记录（如 `.kt` → android，`.m` → ios，`.ets` → harmony）。
  - 模型工具面摘除 `prepare_source`/`prepare_h5_source`、`code_index` 目录工具、旧图导航工具（`search_code_symbols`/`get_code_outline`/`trace_code_path`）与内部 `get_symbol_menu`；不注入 `prepare_source` 绑定提示与旧图导航提示；`load_skill` 白名单排除 `dynamic-source-context`。
  - 挂载 `ontology_map`（紧凑页面/方法区间/路由跳转图菜单）与 `ontology_read`（按 `pages` 自动 AST 打包、`items`+`symbols` 按方法名、`start_line/end_line` 窗口三种模式），内部读页走 `read_project_file` 经 `RoundGuard` 与 `ObservationRegistry` 登记真实 `ev_id`。
  - `ontology_read` 列入上下文外置 `STATE_TOOLS`（证据结果不被外置压缩丢弃）；返回句柄 `E1/E2...` 在终稿校验与输出前由 `deps.expandHandles` 自动还原为真实 `ev-ID`。

## 6. 终稿契约：干净正文 + `diagnosis-meta` + 硬规则校验

### 6.1 五种判定锚点（首行）

`判定：已定位` / `判定：可能定位` / `判定：证据不足` / `判定：工具异常` / `判定：信息查询`。

- 事实、实现逻辑、规则、参数含义或跨端差异问题，核心问题已被源码/日志/协查观测回答时用 `信息查询`（未覆盖的次要细节写进缺口，不升 `已定位` 也不降 `可能定位`）。查学员信息同样用 `信息查询` 并按 `lookup-learner-profile` 模板作答。
- 故障排查按因果确定性选 `已定位` / `可能定位` / `证据不足`；工具失败实质阻碍作答才用 `工具异常`。

### 6.2 `diagnosis-meta` 契约块

正文结束后紧跟一个 ` ```diagnosis-meta ` JSON 代码块（块后无其它文字），运行时自动剥离，用户只看到干净正文：

- `consultation_requested`（布尔，必填）：本轮是否实际调用协查工具；机器拿它与真实工具调用记录交叉核验，填 `true` 但没调会被打回。正文不再写“已发起协查/协查中”等状态承诺。
- `server_claim`（布尔，必填）：是否给出服务端接口契约/处理结果结论；为 `true` 时 `evidence_ids` 必须包含未截断的完成态协查回执 `ev-ID`。
- `evidence_ids`（字符串数组）：引用真实观测 `ev-ID`（或 `E#` 句柄，系统自动展开），或用户输入的 `ev-user-` ID；禁止自创。
- `claims`（数组）：`{"text": "要点简述", "evidence_ids": [...]}`，供折叠面板展示“结论→依据→文件行号”。

### 6.3 `validateFinalAnswer` 硬规则（397 行，无中文语义正则）

只校验机器字段、ID 集合、观测元数据与固定协议标记：

1. 非空、无伪工具调用标签/协议泄露/未渲染占位符；判定锚点存在且合法；
2. 引用 ID 存在且与当前 scope 匹配（`isRelevantObservation`）；
3. `consultation_requested` 与真实协查工具调用交叉核验；`server_claim` 与未截断完成态协查回执元数据交叉核验；
4. 代码导航命中未回读、搜索候选未回读时禁止 `located`/`probable`；
5. `routeReadCitationIssue` 整篇读页底线：源码类结论须引用真实 `read_project_file` 读页 `ev-ID`；**纯现场观测豁免**（未引用源码证据但已引用有效未截断非投影且相关的日志/协查观测，或本轮未读源码页时豁免；只引 `search_project_text` 命中仍要求补读源码）；
6. `bindingHistory`/`platformReferences` 纯集合规则（多端漏绑/漏尝试/漏引）与 `missingIncident`、`targetRequests` 的 `request_hashes` 匹配、`ambiguousAttempt`、`hasEvidence` 等机器状态规则。

`followup-text-guards.ts` 的文本启发式只供知音楼后台协查综合轮（`followup-analysis.ts`）使用，不在主诊断终稿 `validateFinalAnswer` 中调用。

## 7. 双轨上下文与持久化

- **UI 完整历史**保存在 `ConversationRecord.messages`（完整正文、steps、展示字段）；`publicConversation` 输出给前端前剥离 `messages_state`。
- **模型侧上下文检查点**持久化在 `ConversationRecord.messages_state`（老会话 JSON 默认 `[]`，天然兼容）。下一轮 `initialModelHistory` 校验 `messages_state` 的 role 与 `toolCallId` 配对完整性，非法或为空自动回退到 `historyFor` 重建。
- **仅成功提交**：检查点只在 `check.ok === true` 时更新（干净基线 `initialHistory` + 真实工具段 + 干净 `finalText`，按用户消息边界整组裁剪不拆 tool 配对）；重试草稿与纠错反馈不写入，降级/失败轮保留上一轮已提交检查点；`messages_state` 只在 `run-round.ts` `completed` 分支落盘，切题时清空。
- 旧的大工具结果仍由 `ToolResultEvictor` 压缩为 `[ev-file:...]` 指针，模型确需被省略细节时才用 `read_evidence` 分段取回（`ev-ID` 始终有效）。

## 8. 协查（Compass A2A）与知音楼综合

- `request_compass_followup`（异步后台跟进，故障协查默认）：本地已有初步归因需服务端补强时使用；发起后立即返回并收尾本轮，结果由后台等待并在后续消息推送；知音楼渠道也有此工具。
- `consult_compass`（同步等待）：仅在协查结论就是答案本身时使用（仅 web 渠道工具面开放），预算默认 4 次/轮；完成态结论作为 `kind=external` 正式观测登记进 `ObservationRegistry` 并带 `observation_context.consultation_id` 等元数据，与本地观测同级引用。
- 后台协查单独限流，主轮完成后释放诊断名额。协查契约细节见 [`spec/compass-a2a-integration.md`](../spec/compass-a2a-integration.md)（`spec/` 目录下的跨模块契约文档不在本次 `docs/` 重整范围内）。

## 9. 展示两层分离

- 主对话正文只展示面向提问者（多为非研发）的简洁中文结论、依据概述与必要缺口；`diagnosis-meta` 绝不经 SSE/消息正文外发。
- 前端折叠面板“排查过程”展示工具调用链；“复核依据”展示 `claims`（`investigation.claims`，`claims[].evidence_ids` 也计入 `evidence[].cited`）以及对应 `evidence` 的文件路径、`location` 行号与 `end_line`。

## 10. 数据与安全边界（当前有效约定）

- **数据根统一 `dataRoot`**：归档与评测默认路径全部由 `dataRoot` 派生为绝对路径（见 [`operations.md`](operations.md)），不再回退裸相对 `.data/` 路径。
- **内网全链路明文（2026-11-13 用户决定）**：`security/redaction.ts` 的 `redactSensitiveText` 为透传函数，uid/电话/Bearer 凭证/工具结果/归档内容在内网协作环境明文流转（模型配置的 API Key 等配置项另有 `configured-redaction` 保护 CLI 报错输出）。`AGENTS.md` 与测试均锁定该行为，不要误改回全量脱敏。
- **只读诊断**：Agent 不修改业务代码、不执行 shell、构建、设备或 DevEco CLI 操作；源码只从固定 commit 快照读取。
- **案例归档保留**：`archiveDiagnosisCase` 将终态助手消息对应的案例写入 `caseArchiveDir`（默认 `<dataRoot>/knowledge-cases/`），新案例自带 `knowledge_entry: null` 统计字段（详见 [`evaluation.md`](evaluation.md)）。

## 11. 能力状态与已知边界

- **Ontology 模块覆盖有限但正在扩充**：`route-tables/current.yaml` 当前有 11 个模块 Ontology（见 [`ontology-modules.md`](ontology-modules.md)）；未命中模块的问题仍走通用源码路由/搜索路径（`source-scope-router.ts`、`InvestigationPlanCapability`、`SearchCandidatesCapability` 仍在非模块路径活跃），这是后续可继续收敛的区域。
- **单进程运行约束**：多进程并发准入 lease/CAS 尚不支持（见根 `README.md` 功能节）；会话内串行由 admission 与 slot 保护。
- **案例 `knowledge_entry` 仅为统计标签**：知识检索已下线，`knowledge_entry` 不反查任何知识条目，也不注入模型上下文。
- **本地源码镜像与 GitLab 下载**：绑定快照依赖本机 mirror 缓存或 `HARMONY_AGENT_GITLAB_TOKEN` 在线拉取；缺 token 且本地无精确快照时会返回缺口而非猜测版本。
