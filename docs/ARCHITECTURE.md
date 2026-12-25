# 当前系统架构

> 本文描述当前 TypeScript Runtime 的实现。2026-11-17 起诊断链路为**单 loop 去编排化架构**
>（[0004 去编排化](decisions/0004-deorchestration.md)）：模型自主决定排查路径，代码层只封装工具与横切护栏。

## 1. 运行时边界

```text
Web / 知音楼 IM / 评测
        |
        v
Hono 产品 API + SSO/local 身份 + AG-UI 兼容 SSE
        |
        v
RunAdmission（全局并发闸门 + 会话互斥）
        |
        v
runDiagnosisRound（单 loop，唯一诊断路径）
        |
        +-- DiagnosisAgent.stream（maxSteps=96，模型自主规划排查路径）
        |     +-- 内置 load_skill（SkillRegistry 按可用工具过滤技能目录）
        |     +-- RoundGuard 横切护栏：只读工具有界并发、状态修改独占 / 调用与失败硬上限 /
        |     |   同签名失败禁重试 / 结果缓存 / 连续无进展只注入提醒 / 软时限关工具
        |     +-- ObservationRegistry（append-only 观测元数据，ev-ID 内容哈希）
        |     `-- FinalAnswerValidator（非空 / 无协议泄露 / ev-ID 存在性 / 判定锚点）
        |
        +-- 能力会话：可选 LogCenter Catalog + SLS / 可选 code_index 目录 / 学员与模拟登录工具（Stage 1 起诊断轮不再挂载 Knowledge MCP）
        +-- 懒代理源码工具组（LazySourceHolder：read/search/list/parse_hilog 等 8 个代理，
        |     未绑定返回提示；主槽及按平台划分的对照槽，prepare_source 轮内热绑定快照）
        +-- prepare_source：按用户描述与已确认日志事实绑定 version-registry 只读快照；
        |     传与事故端不同的 platform 则绑定对照端快照（跨端实现对比，事故 scope 不变）
        `-- consult_compass（可选）：委派 Compass 服务端研发 Agent，预算 4 次/轮，完成态结论登记为正式观测

ProductStore → LibSQL（会话、快照、协查记录、观测元数据）
```

Mastra 负责模型与 Agent 流执行；Hono 只暴露产品定义的 REST/SSE 路由。Python 进程只提供
Repository/code_index MCP（Knowledge MCP 包与入口暂保留但诊断轮不再挂载），不再拥有产品 Agent 或 HTTP 服务。Runtime 不提供 Shell、
业务仓库写入、构建或设备操作。

### `turn/` 模块化骨架与 Ontology-First 取证

`DiagnosisAgent`（`diagnosis/agent.ts`）负责 `TurnDeps` 初始化、Mastra `Agent` 组装与事件转发；
横切逻辑收敛到 `diagnosis/turn/`（`TurnDeps` + `DiagnosisCapability` 接口与两个桥接器）：

- `turn/capability.ts`：`systemSections`（动态 system 提示）、`wrapTool`（工具包装）、`onModelToolCall`/`onToolResult`（观测追踪）。`createPrepareStepBridge` 记录本桥接器产出过的所有片段正文并在下一步先从入参 `systemMessages` 剔除，防止 Mastra 将返回的 `systemMessages` 持久化进 `messageList` 后跨步叠加。
- `turn/ontology.ts`：**Ontology × AST 混合模块上下文（`OntologyModuleContext`）**与两个核心工具：
  - 模型开始前通过 Python repo MCP 常驻 AST 工具 `get_symbol_menu`（`AstMenuCache` 本轮缓存）预取各页方法/函数精确行区间与字段初始化跨度；AST 提取的 URL 字面量与 Ontology `pages[].route` 自动配对出已验证页面流转关系（`pageLinks`）；
  - `ontology_map`：默认返回 <5KB 紧凑地图（核心方法区间与跳转关系，防外置）；传 `page`（1–4 页）拉指定页完整 AST 符号列表；
  - `ontology_read`：支持 `pages`（按 summary 全部点名行号映射最小 AST 方法节点 + 字段上下文合并成连贯块自动打包）、`items`+`symbols`（按符号名精确整段读取）与行号窗口回退；内部调用 `read_project_file` 走 `RoundGuard` 与 `ObservationRegistry` 返回真实 `ev_id`。
  - `ontology_read` 列入上下文外置的 `STATE_TOOLS`（证据永不外置丢弃）；返回句柄 `E1/E2...` 在终稿校验与输出前由 `TurnDeps.expandHandles` 自动替换为真实 `ev-ID`；分段续读严格按 `read_project_file` 返回的 `next_line` 推进（`next_line=null` 即到末尾，绝不越过 `total_lines` 重读，单段失败也不丢弃同区间已读段）。
- Ontology 合并快照槽位归一：`SourceRouteCapability.wrapTool` 在 `ctx.ontology` 生效时将模型直调的 `read_project_file`/`search_project_text`/`list_project_files` 的 `target` 剥离走 `incident` 主槽（避免合并快照未建子槽导致的 `unbound` 与 `prepare_source` `already_present` 互相矛盾），物理端归属仍由扩展名 `file_platform` 记录；`answer-loop.ts` 的多端漏引检查也只把真实 `read_project_file` 读页计入 `platformReferences`（搜索命中不算“已读源码”）。
- 源码范围路由 / Ontology **默认开启**（`sourceScopeRouting !== false`）：`runDiagnosisRound` 在未显式传 `sourceRouteTable` / `sourceRouteModules` 时通过 `route-table-defaults.ts` 自动加载 `route-tables/current.yaml` 的组件与模块表（`HARMONY_AGENT_ROUTE_TABLE` 可指定路径）；`sourceScopeRouting: false` 仅供对照实验关闭。
- 当路由表模块词命中 `scopeKind=module` 时，自动进入 Ontology 模块模式（无需开关）：`SourceRouteCapability` 注入模块工作指南与读页证据进度，物理摘除与合并快照/AST 菜单冲突的工具与提示：
  - 模型工具面不再暴露 `prepare_source`/`prepare_h5_source`、`code_index` 目录工具、旧图导航工具（`search_code_symbols`/`get_code_outline`/`trace_code_path`）与内部 `get_symbol_menu`（也不再有 `prepare_source` 返回 `already_present` 的假拦截 wrapper）；
  - 模型工具面不再注入 `prepare_source` 绑定指引段与旧图导航约束段；不再发旧图导航建议（`navigationPlanning`）与 AST 关系候选附件（`searchNavigationCandidates`）；
  - 技能目录与 `load_skill` 白名单一致地排除 `dynamic-source-context`（其正文专门教 `prepare_source` 绑快照），同时保留 `compare-cross-platform` 等读码技能可加载。
  - 未命中模块 Ontology（`deps.ontology === null`）时不挂载 `ontology_map`/`ontology_read`（非模块故障排查不再携带两个用不上的工具 schema），其余源码与导航工具行为保持原样。
- **轮首零预查暗桩**：`turn/precheck.ts` 与 `PrecheckGuidanceCapability` 已物理删除；轮首不再替模型自动发起 `search_project_text`/`read_project_file`/`parse_hilog` 等工具调用（无 `precheck-*` 事件），绝不向用户消息正文拼接 `evidenceNote` 或预读目录；版本冲突提醒等纯提示仅通过 `InvestigationPlanCapability.systemSections` 注入 system 消息。所有检索与读页由模型按需发起。
- 源码物理平台归属：模型未显式指定 `target` 槽位读取时，`.ets/.kt/.java/.m` 文件记录 `observation_context.file_platform` 作为该文件的物理端归属（修正合并快照里 `.kt` 被默认 `incident` 路由标成 harmony 的问题）；显式槽位 `target` 保持原路由归属。
- `SkillsCapability` 默认在每步 system 提示持续重注入已加载 Skill 正文（`skillReinjection: false` 可关）；`SkillRegistry` 使用 `yaml` 解析 frontmatter。
- **第 3 期收口：双轨上下文真回放 + 硬规则校验器**：
  - **双轨存储与恢复**（`turn/context-checkpoint.ts`）：模型侧压缩检查点持久化在 `ConversationRecord.messages_state`（老会话 JSON 兼容默认 `[]`），UI 完整历史仍在 `messages`（含完整 steps/正文，`publicConversation` 对前端剥离 `messages_state`）。下一轮 `agent.ts` 通过 `initialModelHistory` 优先从合法 `messages_state` 恢复（校验 `role` 与 `toolCallId` 配对完整性，非法或为空自动回退 `historyFor` 从 `replay` 重建），模型输入来自上一轮末步经 `ToolResultEvictor` 处理后的真实上下文（含 `ev-file` 指针与检查点摘要消息、文本 content 归一化为字符串并剥离 `providerOptions`）；重试草稿与纠错反馈不进入检查点，检查点只保留干净基线 `initialHistory` + 真实新增工具段 + 干净 `finalText`（按 `user` 边界分组整组裁剪保证永不拆散 tool 配对）。
  - **仅成功终态提交检查点**：`answer-loop.ts` 仅在 `check.ok === true`（终稿硬规则校验通过）时更新 `committedCheckpoint`；降级（`verdict=null`）或失败轮原样保留上一轮已提交检查点，`messages_state` 只在 `run-round.ts` `completed` 分支落盘，切题时清空。
  - **校验器砍到纯硬规则**（`final-answer-validator.ts` 从 791 行收敛到约 410 行，主校验函数体约 180 行）：只保留非空/协议标记与固定判定锚点、`ev-ID` ∪ `structuredEvidenceIds` 存在性与 `isRelevantObservation` 范围匹配、`consultation_requested` 与协查工具调用交叉核验、`server_claim` 与未截断完成态协查回执元数据交叉核验、导航/搜索候选未回读时的 `located`/`probable` 状态拦截、整篇真实读页底线（纯读页计数与 source 类型）、`bindingHistory`/`platformReferences` 纯集合规则、`missingIncident` 布尔 + 现场观测 kind 元数据、`asksActualServerOutcome` + 观测元数据、`targetRequests` `request_hashes` 匹配（`matchesRequest`）、`ambiguousAttempt` 与 `hasEvidence`。中文时态/倒装、行号区间猜测、文件名词干、版本对调措辞、复现措辞、内联变量名、谎称读不到、`answerStrengthIssue`/`fabricatedComparisonPageIssue` 等文本正则全部从 `validateFinalAnswer` 摘除；`followup-analysis` 综合轮专用文本函数迁至 `followup-text-guards.ts` 并在原文件 re-export 保持 import 兼容。
  - **`FinalResponseBudget` 缺省开启**：`finalResponseBudget.enabled` 缺省视为开启（进入 `maxSteps - stepReserve` 预留区自动关闭工具并要求收尾），显式 `enabled: false` 可关。

- **终态输出契约：干净正文 + 末尾 `diagnosis-meta` 契约块**（`final-envelope.ts` / `turn/answer-loop.ts` / `final-answer-validator.ts` / `turn/prompt.ts`）：
  - 模型正文面向提问者写自然语言结论（首行保留 `判定：` 锚点），不再要求在正文逐个贴 `ev-` 编号或行号清单；所有引用观测 ID 写进末尾唯一 ` ```diagnosis-meta ` 围栏 JSON 块的 `evidence_ids` 与 `claims[].evidence_ids`，布尔 `consultation_requested` 与 `server_claim` 必填；
  - `answer-loop.ts` 先 `expandHandles`（契约块里的 `E#` 同步展开为真实 `ev-ID`）再 `parseFinalEnvelope` 剥离契约块：对正文跑 `validateFinalAnswer`（`cited` = 正文内联 `ev-` ∪ `structuredEvidenceIds`，未知 ID、范围不匹配、读页覆盖等规则全部复用同一套机器核验）；未输出契约块的旧格式输出自动走兼容路径（`displayText` 原样保留）；
  - 协查核验**彻底移除中文时态/倒装正则**（`claimsConsultInFlight` 及其正则常量已删除），只查 `consultationRequested === true` 时本轮 `calledTools` 是否真含 `request_compass_followup`/`consult_compass`（交叉核验防自报撒谎）；历史在途/完成协查状态由会话真实状态在展示层呈现；
  - 放行给用户的 `text` 只含干净正文，契约块绝不经 SSE/消息正文外发；结构化 `claims` 经 `completed` 事件写入 `ChatMessage.evidence_claims` 并由 `investigationFor` 汇入 `investigation.claims`（同时 `claims` 的 ID 计入 `evidence[].cited`，每条 evidence 附 `end_line`）；
  - 前端两层展示：正文只渲染干净中文（残留 `ev-` 时仍兼容转 `[n]` 角标），折叠面板“排查过程”放工具调用链、“复核依据”放逐条要点 `claims`（结论→证据角标）与完整文件行号区间（`location` + `end_line`）。
- 数据目录与本地日志环境：`config.ts` 返回的 `dataRoot` 统一归一为绝对路径；`run-round.ts` 归档/查询记录去掉裸相对 `.data` 兜底（统一 `dataRoot` 下 `knowledge-cases`/`knowledge-queries.jsonl`）；`evaluation/cli.ts` 默认输出写 `<dataRoot>/evals/latest.json`；`Makefile dev-log-mcp` 使用 `LOG_MCP_ENV ?= test`（未设置时默认 `test`，不再从 `.env` 偷带 prod；部署环境显式导出的 `LOG_MCP_ENV` 与命令行传参均生效），本地连生产须显式 `make dev-log-mcp LOG_MCP_ENV=prod` 或 `LOG_MCP_ENV=prod make start`，`.env.example` 默认改 `test`。
- 终稿校验与降级契约（`final-answer-validator.ts` / `turn/answer-loop.ts`）：
  - `routeReadCitationIssue` 采用**文章级底线**（`answer-loop.ts` 统一 `requireReadPageCitation: true`，与实验开关解耦）：本轮读过源码页的肯定性结论（`已定位`/`可能定位`）至少引用一个真实 `read_project_file` 读页 `ev-ID`（附读页清单供直接选用）；纯现场观测结论豁免（未引用源码证据但已引用有效未截断且相关的日志/协查观测 `ev-ID`，或本轮根本未读源码页），零引用由通用 `hasEvidence` 规则拦截；只引搜索命中仍提示补读源码；`info_lookup` 仅在引用源码搜索/读页证据时套用本底线，其余交给 `singleSourceReadCitationIssue` 等专门规则。全程不做逐句行号猜测；
  - 校验重试用满原有 2 次；最终仍未通过时，**引用了真实观测的草稿保留正文并记降级（`verdict=null`）**，只有零有效观测引用的肯定根因才返回保守兜底文案，不再把长报告整篇替换为模板。

## 2. 一轮诊断

1. `POST /api/conversations/:id/messages` 先经过全局并发闸门和会话互斥，再持久化用户消息与
   streaming 占位。同会话并发返回 409，全局容量不足返回 429。
2. 轮首最佳努力绑定源码：用户显式带版本时省一轮工具往返；歧义/缺口转为 limitations 文本。
3. `createRoundCapabilitySession()` 按轮并行创建可选日志目录、code_index、学员与模拟登录工具（Stage 1 起不再
   创建 knowledge 会话、不暴露知识检索工具），统一传播 AbortSignal，结束时逆序清理。学员身份经 Runtime 私有内存上下文传给日志工具，不进入模型 schema。
4. 模型自主决定排查路径：日志观察 / 粘贴 hilog 解析 / 源码取证（Ontology 模块优先 `ontology_map` →
   `ontology_read` 按 AST 符号读整段方法，非模块或 Ontology 未命中走 `search_project_text` / `read_project_file`，
   未绑定快照时按需 `prepare_source`）→ 本地证据不足且指向服务端时协查。技能正文（skills/）承载业务流程指引，模型按需 load_skill。
5. 软时限（默认 900s）到期后 RoundGuard 关闭全部工具并提示收尾；180s 收尾窗后硬 abort 兜底。
6. 终稿最多打回两次。校验仍未通过时，用户只看到证据不足提示，调查记录标记为
   `validation=degraded`、`verdict=null`。评测和统计读取持久化判定，旧消息兼容正文判定。
7. 工具终态和观测快照先持久化再发送 SSE；completed/failed 终态在流结束前保存。
   启动恢复修复遗留 streaming；历史 waiting_confirmation 一律按中断修复（审批流已退役）。

8. 后台协查单独限流。发起时冻结调查范围，主轮完成即释放诊断名额。
   工具、展示、评测使用的字段见[调查工作台说明](investigation-workbench.md)。

## 3. 证据与数据边界

| 内容 | 当前归属 | 能否支撑正向根因 |
| --- | --- | --- |
| 同一快照的源码读取/搜索 | `ObservationRegistry`，`kind=source`，携带 `source_context={repository_id, resolved_commit, path}` | 可以，但仍需模型说明因果 |
| 对照端快照的源码读取/搜索（`target=compare`） | 同上注册表，`source_context` 携带对照端仓库与 commit，与事故端观测共存 | 可以（对比差异需标注两端平台与版本） |
| 日志服务检索 | 有记录的服务或主题分组生成 `kind=log` 观测 | 可以。部分失败时仅支持已实际查到的内容 |
| 可追溯到用户输入的 hilog 解析 | `ObservationRegistry`，`kind=log` | 可以 |
| 用户消息 | `ev-user-*` 用户引用 | 只能证明报告现象，不能单独证明技术根因 |
| Skill / 代码索引 Catalog（Knowledge MCP 不在诊断轮挂载） | 导航与判据线索 | 不可以 |
| Compass 协查完成态结论 | `ObservationRegistry`，`kind=external`，`observation_context` 携带 consultation_id | 可以（服务端事项的确信证据，与本地观测同级） |
| 代码索引图节点/边 | Repository/code_index MCP 内部导航结果 | 不可以，必须回读同一快照源码 |

注册表 append-only、无淘汰、无正文存储（500 条元数据软上限）。最终回答引用的 ev-ID 由
校验器检查存在性。源码还要求仓库和 commit 匹配。正向判定须至少引用一个有效观测。摘录和因果关系仍需复核。

## 4. 动态版本快照与并发

- Runtime 启动时加载 `version-registry/<platform>/<product-line>.yaml`，只接受 `verified: true`
  的 ref/commit 映射。用户不登记仓库、不选择分支、不绑定本地目录。
- `prepare_source` 与轮首预绑共用同一解析链路：明确版本按指定登记行绑定；产品线未写出但登记表
  命中唯一产品线时自动补齐；缺少版本时选择唯一范围内最新已核验构建；无法唯一确定时返回缺口
  说明，由模型决定追问或先查日志。
- GitLab archive 物化前校验登记 commit；登记的 `repos` 可包含一个 shell 和多个 component/config，
  通过安全的 `mount_path` 生成组合只读工作区。组件无需手工登记：iOS 按壳工程 Podfile.lock、
  安卓按 settings.gradle 本地组件声明 + `<模块>_PACKAGE_VERSION` 钉版本与 per-module tag 自动解析，
  发布列车同 commit 的组件只物化一份快照（`capabilities/component-resolution.ts`，运行时绑定与
  code-index 离线索引共用同一链路）。
- 源码证据的 `source_context` 由 Runtime 从会话绑定的仓库、commit 和挂载路径注入，稳定证据 ID
  也包含该身份；换版本必须重新绑定，旧源码证据不能改标到新 commit。
- 跨端对比：`prepare_source` 传与事故端不同的 `platform` 绑定对照端快照（同版本优先，未登记按
  对照平台规则回落并标注），写入会话 `compare_sources` 字段。`compare` 仅指向最近绑定的对照平台，
  源码工具以 `target` 参数路由。对照端观测按对照端仓库身份归因，与事故端观测共存于同一注册表。
- 单进程内不同会话可并行，各自拥有独立能力会话、护栏实例、注册表和远端任务。
- 会话写入使用 CAS 合并。准入、后台任务配额和回执处理仅支持单进程。

## 5. 持久化与安全

可选 CBM 索引与 code_index 目录是动态绑定快照的派生产物，缓存在 `.data/codebase-memory/` 与
`code-index/`：索引不进入观测注册表，生产缓存复用和回收仍需部署验收。

`product_conversations` 保存消息、观测元数据快照、协查记录、外部结论和 Slot 审计；
`product_snapshots` 保存动态版本登记产生的固定快照元数据。`product_repositories` 仅为旧数据
迁移保留。`<dataRoot>/knowledge-queries.jsonl` 与 `<dataRoot>/knowledge-cases/` 是可重建的观测产物，
不是对话事实源；案例归档体为 steps + 注册表元数据 + messages_state。

模型配置保存在 owner-only `.data/model-config.json`，不进入产品数据库。2026-11-13 起全链路
不脱敏（用户决定，内网协作排查）：学员编号/电话/凭证在工具结果、事件、证据、案例归档和日志中
均明文保留；Runtime 每轮仍从用户明确标签构造学员标识上下文，用于日志匹配与
matched_identifiers 观测元数据。Compass 及其模型链路均在内网，外发摘要只包含用户原文和具体
协查问题。

## 6. 当前能力状态

| 能力 | 当前状态 |
| --- | --- |
| Mastra + Hono + LibSQL 主链路 | 已实现，旧 Python Agent/FastAPI 已删除 |
| 单 loop 诊断 + RoundGuard 护栏 + 最终回答校验 | 已实现并有回归测试 |
| prepare_source 轮内热绑定 / consult_compass 协查工具 | 已实现；真实 Compass A2A 已做过受控联调 |
| 多用户会话隔离与全局并发闸门 | 单进程已实现 |
| LogCenter Catalog/SLS 工具组 | 目标绑定、身份发现、观测和关联入账框架已实现；真实生产字段覆盖仍待验收 |
| 学员日志 → 平台确认 → 日志证据 | 合成 mock 链路已实现；真实学员与 HarmonyOS/具体业务字段尚未联调 |
| Android/iOS/HarmonyOS 精确版本快照选择 | 登记表加载、精确选择、GitLab archive 物化、多仓组合挂载、轮内热绑定已实现；iOS/安卓组件自动解析物化已上线 |
| 跨端实现对比（对照端快照） | prepare_source 显式 platform + 懒代理双槽位已实现并有回归测试 |
| 代码导航（CBM + code_index 目录） | 可选挂载 `search_code_symbols`、`get_code_outline`、`trace_code_path` 与目录三工具；code_index 条目含角色/关键符号/数据流注解（96 条覆盖三端含组件仓库）；导航只作线索，失败回退文本搜索 |
| 知音楼 IM 输出 | 固定结构化模板：判定锚点 + 加粗归属指引 + 分点原因 + 动态补充信息；网页端保留完整结论与依据 |

启动、配置和验证命令以根目录 [README.md](../README.md) 为准。
