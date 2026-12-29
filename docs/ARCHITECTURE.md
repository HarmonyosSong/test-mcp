# 当前架构（Mastra TypeScript 单 loop + Ontology × AST）

> 最后同步：2026-12-29（分支 `refactor/compass-skeleton-ts`）。本文描述当前代码真实行为；历史 Python Agent、旧编排层与本地 Markdown 知识库 MCP 均已从运行时移除。

## 1. 整体拓扑

```mermaid
flowchart TD
  U[Web / 知音楼 Yach / CLI 评测] --> HTTP[Hono REST + SSE 路由<br/>conversations.ts / channel.ts]
  HTTP --> RR[runDiagnosisRound<br/>run-round.ts：准入/并发闸门/绑定/终态落库]
  RR --> CS[createRoundCapabilitySession<br/>capabilities/session.ts：按轮并行挂载可选能力<br/>code_index 目录默认不挂载]
  RR --> DA[DiagnosisAgent.stream<br/>diagnosis/agent.ts：能力装配与模型工具面收敛]
  DA --> AG[Mastra Agent 单 loop<br/>maxSteps 预算 + FinalResponseBudget]
  AG --> ONT[Ontology 唯一源码取证主干<br/>ontology_map 查 AST 菜单 / ontology_read 读方法源码]
  AG --> FB[纯兜底定位与直读<br/>search_project_text / read_project_file<br/>不注入 allowed_files、不过滤结果]
  AG --> SK[SkillsCapability（仅外部域手册）<br/>日志/取人/Token/协查；5 个流程 Skill 源码模式屏蔽]
  AG --> SP[SourceRouteCapability<br/>全量 snapshot_file_index + 模块匹配 + 静态 Ontology 指引]
  ONT --> RG[RoundGuard 工具护栏]
  FB --> RG
  RG --> SRC[read_project_file / search_project_text<br/>ontology_read 内部复用已 guard 的 read_project_file]
  RG --> OBS[ObservationRegistry<br/>append-only 元数据，ev-ID 内容哈希]
  RG --> LOG[日志工具：log-mcp（可选）]
  RG --> CONS[协查工具：request_compass_followup /<br/>consult_compass（Compass A2A）]
  AG --> AL[runAnswerLoop<br/>turn/answer-loop.ts]
  AL --> ENV[parseFinalEnvelope<br/>剥离 diagnosis-meta 并 expandHandles]
  ENV --> VAL[validateFinalAnswer<br/>final-answer-validator.ts（硬规则）]
  VAL -->|check.ok=true| CP[提交双轨检查点 messages_state<br/>正文/claims 持久化并外发]
  VAL -->|不合格且可重试| AG
  CP --> UI[前端两层展示<br/>干净正文 + 折叠面板 claims/文件行号]
```

## 2. 一轮诊断的执行链

1. **准入与快照准备**：`POST /conversations/:id/messages` 先过全局并发闸门与会话互斥，持久化用户消息与 `streaming` 占位；轮首按需触发源码快照准备（详见 [`source-snapshots.md`](source-snapshots.md)）。轮首**没有任何预查暗桩**：`turn/precheck.ts` 已物理删除，不会替模型自动调 `read_project_file`/`search_project_text`/`parse_hilog`，也不向用户消息拼接 `evidenceNote`。
2. **能力会话挂载**（`capabilities/session.ts` `createRoundCapabilitySession`，默认并行 `Promise.allSettled` 发现）：
   - `log`（可选）：log-mcp 日志检索工具；
   - `code_index`（目录工具，`includeCodeCatalog` 默认 false，不再默认每轮多拉起一个目录 MCP 进程）：显式传 `codeCatalogEnabled: true` 时才挂载，且 Ontology 主干下仍从模型可见工具面剔除；
   - `repository`（有 `workspacePath` 时必需）：源码仓库工具；
   - `learner` / `simulation_login`（可选）：学员查询与模拟登录工具；
   - **不再挂载 Knowledge MCP**（知识库与 `harmony_knowledge_mcp` 包已物理删除）。
   - 所有可选能力失败记入 `session.unavailable` 并继续本轮，不阻断诊断；`close()` 逆序断开客户端并触发 `AbortSignal`。
3. **模型单 loop 与 Ontology 唯一源码主干**（`RoundGuard`）：有源码工具（`read_project_file`/`search_project_text`）时 `deps.codeBackbone = true`，模型源码取证统一走 `ontology_map`（AST 方法菜单）+ `ontology_read`（按 `symbols` 精确读源码），`search_project_text`/`read_project_file` 仅作定位/直读兜底。流程编排型 5 个 Skill（`locate-app-issue`/`investigate-app-evidence`/`dynamic-source-context`/`report-app-diagnosis`/`compare-cross-platform`）与非 Ontology 对照臂开关（`sourceScopeRouting`/`navigationPlanning`/`searchNavigationCandidates`）及旧候选/源码导航规划（`SearchCandidatesCapability`/`source-navigation-plan`/`search-navigation-candidates`）已物理删除。保留的外部手册型 Skill（`query-platform-logs`/`lookup-learner-profile`/`get-simulation-login-token`/`escalate-compass`）仍可 `load_skill` 并按步重注入；非源码主干会话（纯日志/知识排查，`!codeBackbone`）保留 `InvestigationHintCapability` 动态调查提示。
4. **终稿循环**（`turn/answer-loop.ts`）：
   - 模型输出正文 + 末尾唯一 `diagnosis-meta` JSON 代码块；
   - 运行时先 `expandHandles`（把 `E#` 句柄替换为真实 `ev-ID`），再剥离 `diagnosis-meta`；
   - 对干净正文跑 `validateFinalAnswer`（feedback 只纠正具体引用与无依据断言，**不再诱导模型「改判证据不足」**）；不合格且还有重试次数时用 `buildRetryHistory` 按 `toolCallId` 配对保留**当轮全部闭合的 tool-call 与 tool 源码结果消息**，尾部追加带明确来源标注的 `【系统自动证据校验反馈（非用户发言）】`（不伪装成用户纠正，判定锚点要求按真实证据强度保留）；重试原因同步通过 `input.onToolTrace` 写入 `tool: 'final_answer_validation'` trace 记录供 AI 调试面板复盘，并通过 `onFixtureRejection` 回调透出原始 `check.feedback`；
   - **通过（`check.ok === true`）才提交双轨检查点并持久化终态**。后台**不再偷偷往 `证据不足` 草稿拼 `依据 ev-...` 编号**。最终仍未通过时分两类处理：**零已登记证据引用**的未通过草稿（凭空根因断言/无锚点文本）保守降级为 `判定：证据不足\n现有回答未通过证据校验…` 模板（防无证据 hallucination 外发）；**已有真实已登记证据引用**的正文保留原正文并附加 `> 注：本回答部分引用未通过自动证据校验…` 供用户结合复核依据核对（不再整篇吞掉有用分析）。

## 3. 骨架模块（`runtime/src/diagnosis/turn/` 与 `turn/capabilities/`）

- `agent.ts` 只负责 `TurnDeps` 初始化、`RoundGuard` 创建、Mastra `Agent` 组装、capability 列表装配与流事件转发。
- `turn/capability.ts`：`DiagnosisCapability` 接口（`systemSections`、`wrapTool`、`onModelToolCall`/`onToolResult` 等）与两个桥接器。`createPrepareStepBridge` 记录自己产出的 system 片段并在下一步从入参剔除，防止 Mastra 持久化 `systemMessages` 后跨步重复叠加。
- `agent.ts` 装配的核心 capabilities：`SourceRouteCapability`（无条件启用：模块路由匹配、全量文件索引缓存、静态 Ontology 指引、模块合并快照剥离 `target`）、`InvestigationHintCapability`（仅 `!codeBackbone` 的非源码排查轮注入调查提示，源码主干下为空）、`SkillsCapability`、`FinalResponseBudgetCapability`（默认开启：进入 `maxSteps` 预留收尾区后关工具要求收尾，`finalResponseBudget.enabled: false` 可关）。

## 4. `RoundGuard` 保留的护栏（只防失控，不指挥流程）

- 独立只读调用有界并发（`READ_CONCURRENCY = 4`）；会改变绑定/会话状态的工具按提交顺序独占执行，前序状态变更完成后重新解析路由签名。
- 调用次数与失败次数硬上限（防烧钱兜底）；同签名失败禁原样重试（上游标记 transient 允许一次）。
- 可复用只读结果缓存（带 `evidence_refs` 存在性校验，引用已失效则不命中缓存）；签名前剔除值为 `null` 的 nullish 参数（`target: null` 等价省略），同一源码路由 + `query` + `file_glob` 完整扫描（`scanned_files > 0`）0 命中后短路不带 `cursor` 的换 `limit` 重搜（不重复扫描、不耗调用预算）；`scanned_files = 0` 的 glob 未匹配不计入完整空搜（用 `scanned_files`/`next_cursor`/`truncated` 等结构化字段表达，不再附加 `coverage_hint` 文案）；完整空搜缓存短路的合成结果与真实 `observed` 同构（`{ result: { matches: [], ..., already_scanned_empty: true }, evidence_refs: [] }`）。Python 侧 `file_glob` 尾部 `/**` 自动归一为 `/**/*`；模型传向未绑定子槽的 `target` 由 `LazySourceHolder` 代理明确返回 `status: 'unbound'` 与绑定指引，**绝不回落事故端主工作区**（`SourceRouteCapability` 已彻底移除 `wrapTool`，不再剥离或改写 `target`）。
- 连续无进展达到阈值只累计 `stats.nudges` 观测计数，不硬阻断进收尾，也不再往工具结果塞 `round_guard_reminder` 劝导文案。工具结果的小作文治理契约：不往模型工具返回塞重复教学/使用说明（`ontology_map` 成功不再附教学 `hint`，`ontology_read` 成功不再附 `note`，规则统一在工具 schema description 与系统指引各说一处）；`limitation` 只写简短事实原因（已删除对照端失败时「可继续主绑定端分析」这类诱导拿主端冒充对照端的建议）；`source_limitations` 只写 App/组件短事实，存活 H5 口径由 `effectiveSourceLimitations` 从结构化 `h5_sources` 单向派生（系统 prompt 与 `prepare_source` 返回统一调用它），写路径不再用中文前缀反解析字符串状态。
- 软时限到期关闭全部工具并返回 `SOFT_DEADLINE_MESSAGE` 提示立即收尾（带 `soft_closed`），由调用方在收尾窗后硬 abort 兜底。

## 5. Ontology × AST 唯一源码主干（详见 [`ontology-modules.md`](ontology-modules.md)）

- **模块与非模块统一走 Ontology**：只要会话有源码工具，就挂载 `ontology_map` 与 `ontology_read`（`sourceScopeRouting: false` 对照臂已删除，无开关）。模块命中（`matchSourceRouteModule` 纯函数匹配 `routeModules`）时额外预载 curated `OntologyModuleContext`。
- **全量文件索引与真实路径解析**：Python 仓库 MCP 新增内部元数据工具 `snapshot_file_index`（`ProjectInspector.all_project_files`：先收集全部文本文件再按字典序排序，**绝不再用 `list_project_files(limit=500)` 的遍历序前 500 截断列表**做路由或补路径前缀）。该工具与 `get_symbol_menu` 都只供后端内部调用，模型工具面删除，不占 `RoundGuard` 模型工具次数也不登记为证据。
  - 修复前 500 截断使模块 `allowedFiles` 只剩 11～236 个随机残存文件，66% YAML `source` 缺顶层前缀的页面 `matchWorkspacePath` 解析到不存在的裸路径（全量索引下 246/246 = 100% 可解析），导致 `outline_degraded` 大面积假死；现在 `enrichOntologyWithAstMenu`/`ensureContextReady` 始终按全量索引重解析 `relativePath`。
- **非模块白名单已整体删除**：`source-scope-router.ts` 从 2,133 行精简为模块匹配纯函数与遥测类型；不再注入 `allowed_files`、不再过滤搜索结果行、不再打 `out_of_scope_read` 标签、不再后台 `callHidden` 预读源码算 import 依赖，旧的 `filterTraceRecord`/图工具 wrapper 全部物理删除。搜索工具默认扫描窗口 `max_search_files` 从 5,000 提升至 50,000（覆盖全仓文本文件一次扫完，消除宽搜假 0 命中）。
- **模型可见源码工具面**（`codeBackbone` 下统一）：
  - 保留：`ontology_map`（默认模块地图；`query` 按页面/类/文件名查全仓 AST 菜单；`paths` 直接拉文件 AST 菜单；`page` 拉指定模块页完整菜单）、`ontology_read`（`items`+`symbols` 精确整段方法、`pages` 核心方法打包、`start_line/end_line` 行窗口）、兜底 `search_project_text` 与 `read_project_file`；
  - 移除：`search_code_symbols`/`get_code_outline`/`trace_code_path`（旧图三件套）、`search_code_index` 目录、`list_project_files`、`load_business_context`、内部 `get_symbol_menu`/`snapshot_file_index`、`record_investigation`；
  - **始终保留** `prepare_source`/`prepare_h5_source`：主槽已绑定时 `prepare_source` 仍供模型传不同 `platform` 绑定对照端快照（`bindCompareSlot` 不触碰主端 `scope`，各端写入 `conversation.compare_sources` 互不顶掉）；重复绑主端且无新版本/形态变化时由 `prepare_source` 内部返回 `status: 'already_bound'` 短路，不重复物化快照。
- **跨端源码槽位与 Ontology 多平台支持**：每个平台快照只含该平台源码（鸿蒙为 monorepo，安卓/iOS 挂各自 `components/<组件>`），主工作区默认是主绑定端快照而非三端混合目录。直调 `read_project_file`/`search_project_text` 传 `target=平台名` 路由对应已绑定槽位（未绑定明确返回 `unbound`，绝不拿事故端 `.ets` 结果冒充安卓结果）；`ontology_map`/`ontology_read` 支持传 `platform`（`items[].platform` / 顶层 `platform`），通过 `ontology-slots.ts` 的按槽位隔离 `fileIndex`/`AstMenuCache` 解析真实路径与 AST 菜单，并在内部 `read_project_file` 携带对应槽位 `target`（主端等于事故端时路由主槽）。对照端未绑定时 Ontology 工具提前返回 `unbound` 提示且零跨仓误读；模块地图 `pages` 带 `snapshot_bound` 与顶层 `unbound_platforms` 标注。`known_gaps` 按平台轮转取样（上限 12 条，避免前两段占满配额导致最后一端整条被 `slice` 挤掉）作为纯文字备注返回，契约明确禁止把其中字符串直接当 `relative_path`。
- `ontology_read` 内部调用已包 `RoundGuard` 的 `read_project_file`（自身外层不重复 `guard.wrap` 以免死锁），证据写入 `ObservationRegistry` 返回真实 `ev_id` 与 `E#` 短句柄（`deps.expandHandles` 在终稿校验前展开）；`ontology_read` 在 `STATE_TOOLS` 中不被上下文外置。软时限或预算耗尽时，`ontology_map`/`ontology_read` 通过 `isClosed` 与 `RoundGuard` **同步返回 `soft_closed` 关闭**，不再出现普通工具已关而 Ontology 工具还能读的假象。

### 5.1 截图识图与页面识别（COS 图片附件 + `processLLMRequest`）

- **上传与元数据**：图片字节存腾讯云 COS（key 为 `<cosPrefix>/images/<ownerKey>/<yyyy-mm>/<uuid>.<ext>`，与模拟登录二维码的 `<cosPrefix>/<owner>/...png` 隔离），本地只在 `<dataRoot>/attachments/<ownerKey>/<uuid>.json` 写小元数据（目录 `0700`、文件 `0600`、tmp+rename 原子写）。`ImageAttachmentStore`（`capabilities/image-attachment-store.ts`）在纯 TS 下解析 PNG/JPEG/WebP 容器头校验真实格式、尺寸（单边 ≤8192、总像素 ≤3200 万、单张 ≤10MiB）并拒绝动图（APNG `acTL`、WebP VP8X 动画位），后缀按真实格式重命名；`Content-Type` 与实际格式不一致返回 415。复用现有 `COS_SECRET_ID` / `COS_SECRET_KEY` / `COS_REGION` / `COS_BUCKET` / `COS_PREFIX` / `COS_SIGNED_URL_TTL_SECONDS` 环境变量，四要素未配齐时 `GET /attachments/config` 返回 `enabled: false`、上传/带图发消息返回 503，前端自动隐藏上传按钮；正式桶与正式 `COS_PREFIX` 由部署环境注入，代码不写死桶名。
- **HTTP 接口与归属**：`GET /api/attachments/config`、`POST /api/attachments`（原始二进制 body + `Content-Type` + `X-Filename`，返回 `{ id, url: "/api/attachments/<id>", media_type, width, height, ... }`）、`GET /api/attachments/:attachmentId`（校验归属后从 COS 读字节回传，带 `nosniff` 与 `private, no-store`）。归属只认服务端 `identity.subject`（本地无身份为 `'local'`），跨用户读取预览或引用附件一律 404。
- **消息绑定与存储零二进制**：`POST /conversations/:id/messages` 接受 `{ content, attachment_ids }`（`attachment_ids` 为 UUID 数组，≤4 张，文字与图片至少有一项非空）。服务端从 `ImageAttachmentStore` 按本人归属查出真实元数据写入 `userMessage.attachments`（绝不信任客户端传的 MIME/URL，单条总字节 ≤40MiB），空文字时默认会话标题为「图片分析」。`ChatMessage` 与 `messages_state`、检查点历史里**只存文本标记 `[用户图片附件 id=<uuid>]`**（视频帧额外带 `第k帧（Xs）` 前缀；`agent.ts` 把当前轮与历史带附件 user 消息的标记拼进模型侧文本），从不落预签名 URL 或 base64。
- **出站最后一刻换真图**：`ImageInputProcessor`（`diagnosis/image-input.ts`）实现 Mastra **`processLLMRequest`**（在 `MessageList` 转为 `LanguageModelV2Prompt` 之后、发往 provider 之前调用；Mastra 官方保证改动只作用于本次调用，不回写持久 messageList / memory / UI）。它只扫描 `user` 文本和 `read_uploaded_image` 工具结果里的图片标记（忽略 `assistant`/`system` 文本中的伪造标记）：从最新出现往最旧挑去重后 ≤12 张且累计 ≤40MiB 的图片，现场签 COS 预签名 URL 并以 `{ type: 'file', data: URL, mediaType }` 发出；user 标记原地替换为短文本标签 + 图片 part；工具结果中的标记替换为文本并在连续 `tool` 消息块**之后**追加一条带图片的 `user` 消息（不打断 `assistant tool-call` 与 `tool` 结果的紧邻配对），同一张图单次请求最多发一个 `file` part。单张签名失败只降级为文本占位，不炸整轮。
- **`read_uploaded_image` 工具**：仅当会话有图片附件且图片存储可用时挂载，`allowedIds` 取当前会话全部 user 消息附件 ID 集合；越界/不存在返回 `{ isError: true }`，成功只返回 `[用户图片附件 id=<uuid>]` 标记，由 `ImageInputProcessor` 在下一请求统一换真图（规避工具多模态返回值序列化差异）。
- **`match_page_candidates` 本地认页面工具**：`turn/page-candidates.ts` 懒加载默认路由表（107 组件页面库存 + 22 个模块 Ontology 的 `summary`/`aliases`/`route`），按模型从截图读出的 `title`/`buttons`/`labels`/`tabs`/`query`/可选 `platform` 毫秒级打分（纯本地，不调 LLM）。通用按钮停用词（确定/取消/返回等）不加分；`platform` 显式传入时只回该平台；未传时 Top 5 兼顾跨端覆盖。返回 `{ count, candidates: [{ name, platform, component, route, source, module_id, summary, score, matched_clues }] }`，无 `note`/`hint` 小作文、不登记 `ev_id`。
- **Prompt 与证据纪律**：`prompt.ts` 明确图片标记与视频帧序列的语义；用户只问「这是哪个页面/截图内容」用「判定：信息查询」（`routeReadCitationIssue` 对无源码引用的 `info_lookup` 本就放行，无需放宽硬规则）；涉及代码逻辑、跳转条件或字段来源的结论仍必须 `ontology_read` 读源码拿真实读页 `ev_id`。`context-eviction.ts` 摘要器规则要求保留图片标记且未看图不得编造图片内容。
- **视频接入（浏览器本地可控抽帧 → 复用图片管道）**：网关原生 `video_url` 虽然返回 200，但服务端黑盒稀疏抽帧实测漏掉了录屏最后 2.5 秒的报错弹窗，因此不走原生视频流、也不依赖服务端 `ffmpeg`。`web/src/lib/videoKeyframes.ts` 在浏览器本地用 `<video>` 解码 + `canvas` 抽取（支持 `.mp4/.m4v/.mov/.webm`，原视频 ≤200MB 只本地读取不上传；缩放长边 ≤1280 的 JPEG 0.88 帧）：先按最多 30 个候选时间点算 48×48 灰度帧差，`pickKeyFrameTimestamps` 保证**首帧与末帧（结尾前 ≤0.2s）必保留**，优先纳入像素突变帧（阈值 ≥2.5，应对弹窗报错），再用最远点采样补齐到目标帧数（≤12 帧）。抽出的每帧作为普通 JPEG 帧调 `POST /attachments`（带 `X-Video-Frame` 头传 `VideoFrameMetaSchema`：`group_id/filename/duration_ms/timestamp_ms/index/total`）上传 COS，`ChatAttachment.kind` 为 `'video_frame'` 并携带 `video` 元数据。
  - **单视频约束**：带 `video_frame` 的消息后端强制所有附件同属一个 `video.group_id` 且 ≤12 帧、不与普通图片混发（违反返回 422）；纯图片仍最多 4 张。`SendMessageRequestSchema.attachment_ids` 上限放宽到 16，`ChatMessage.attachments` 上限 16。
  - **模型侧序列**：`modelContentWithImages` 把同一视频的帧按 `timestamp_ms` 正序拼成「`[用户视频关键帧序列：文件="..."，总时长 Xs，按播放顺序抽取 N 帧关键画面如下]` + `第k帧（Xs）[用户图片附件 id=...]`」，仍走 `ImageInputProcessor` 出站换预签名图，单次请求默认图片上限提至 **12 张**（≤40MiB），因此单个视频的全部关键帧可一次性给模型看全；`read_uploaded_image` 的 `allowedIds` 同样覆盖视频帧 ID，可单帧放大重看。
  - **视频前端交互**：`ChatComposer` 视频草稿独占（有视频草稿或本次选视频时不再混入图片，上传中显示抽帧/上传进度，失败可重试——已抽出的帧不重抽只重传未成功帧，移除草稿通过 `AbortController` 中止抽帧与上传）。气泡展示 `.chat-video-card`（文件名、时长、横向帧缩略图条带时间点角标，`object-fit: contain` 不裁切手机竖屏标题与按钮），点击打开 Lightbox 支持左右按钮与 `ArrowLeft`/`ArrowRight` 逐帧翻页并显示「第 k/N 帧 · 时间点 Xs」。视频只抽画面帧不含音轨（App 录屏排障以界面变化为主）。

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

### 6.3 `validateFinalAnswer` 硬规则（终稿瘦身后）

只校验机器可验证的协议/ID/元数据硬规则，不再用多端绑定完整性、逐端引用配额、正则猜“是否问服务端实际结果”、旧图导航/候选未回读或读页比例凑数规则整段打回：

1. 非空、无伪工具调用标签/协议泄露/未渲染占位符；判定锚点存在且唯一合法；
2. 引用 ID 存在且与当前 scope 匹配（`isRelevantObservation`）；`cited` 合并正文内联 ev-ID、顶层契约块 `evidence_ids` 与 **`claims[].evidence_ids`**（与提示“两处任选其一”承诺一致）；
3. `consultation_requested` 与真实协查工具调用交叉核验；`server_claim` 与未截断完成态协查回执元数据交叉核验；
4. `routeReadCitationIssue` 读页底线：引用源码证据（含只引搜索命中）时必须包含真实 `read_project_file` 读页 `ev-ID`（已读源码但零引用的 `info_lookup` 同样要求补引；**纯现场观测豁免**：未引用源码证据但已引用有效未截断非投影且相关的日志/协查观测，或本轮未读源码页时豁免）；
5. incident `located`/`probable` 保留的现场证据硬规则：有效非截断观测存在（`hasEvidence`）、不全为截断回执、`missingIncident` 时不可单凭源码判 `located`、`targetRequests` 哈希匹配、`ambiguousAttempt` 元数据规则。

`followup-text-guards.ts` 的文本启发式只供知音楼后台协查综合轮（`followup-analysis.ts`）使用，不在主诊断终稿 `validateFinalAnswer` 中调用。

## 7. 双轨上下文与持久化

- **UI 完整历史**保存在 `ConversationRecord.messages`（完整正文、steps、展示字段）；`publicConversation` 输出给前端前剥离 `messages_state`。
- **模型侧上下文检查点**持久化在 `ConversationRecord.messages_state`（老会话 JSON 默认 `[]`，天然兼容）。下一轮 `initialModelHistory` 校验 `messages_state` 的 role 与 `toolCallId` 配对完整性，非法或为空自动回退到 `historyFor` 重建。
- **仅成功提交**：检查点只在 `check.ok === true` 时更新（干净基线 `initialHistory` + 真实工具段 + 干净 `finalText`，按用户消息边界整组裁剪不拆 tool 配对）；重试草稿与纠错反馈不写入，降级/失败轮保留上一轮已提交检查点；`messages_state` 只在 `run-round.ts` `completed` 分支落盘；新话题边界时清空 `messages_state` 隔离旧学员工具上下文（源码快照绑定不清除）。
- 旧的大工具结果仍由 `ToolResultEvictor` 压缩为 `[ev-file:...]` 指针，模型确需被省略细节时才用 `read_evidence` 分段取回。`read_evidence` 始终保留在模型工具面（已删除 `extraActiveTools` 动态隐藏），无已外置文件时返回明确提示。`read_project_file` 等读页结果若已被外置截断（头 65%+尾 35%），指针与 `prompt.ts` 均明确告知：**未省略部分可直接引用，涉及被省略中段细节必须先取回原文核对再下结论引用**，杜绝“看不见原文但凭 `ev-ID` 有效硬引”的形式闭环。

## 8. 协查（Compass A2A）与知音楼综合

- `request_compass_followup`（异步后台跟进，故障协查默认）：本地已有初步归因需服务端补强时使用；发起后立即返回并收尾本轮，结果由后台等待并在后续消息推送；知音楼渠道也有此工具。
- `consult_compass`（同步等待）：仅在协查结论就是答案本身时使用（仅 web 渠道工具面开放），预算默认 4 次/轮；完成态结论作为 `kind=external` 正式观测登记进 `ObservationRegistry` 并带 `observation_context.consultation_id` 等元数据，与本地观测同级引用。
- 后台协查单独限流，主轮完成后释放诊断名额。协查契约细节见 [`spec/compass-a2a-integration.md`](../spec/compass-a2a-integration.md)（`spec/` 目录下的跨模块契约文档不在本次 `docs/` 重整范围内）。

## 9. 展示两层分离

- 主对话正文只展示面向提问者（多为非研发）的简洁中文结论、依据概述与必要缺口；`diagnosis-meta` 绝不经 SSE/消息正文外发。
- 前端折叠面板“排查过程”展示工具调用链；“复核依据”展示 `claims`（`investigation.claims`，`claims[].evidence_ids` 也计入 `evidence[].cited`）以及对应 `evidence` 的文件路径、`location` 行号与 `end_line`。
- **复核「待核实」口径**：`investigationFor` 只汇总模型/覆盖记录本身的事实缺口与轮次级异常（interrupted/degraded），不再把单个失败工具机械拼成 `${tool} 未能完成，相关信息有待核实。`（参数错误自愈后不再污染结论待核实，具体失败详情看工具卡片）；`scope_changed` 只按 `platform/version/build` 判定，首次绑定源码补上 `resolved_commit` 不再误报「调查范围已更改」。
- **源码证据直看代码原文**：点击正文 `[n]` 角标、“复核依据”的“查看代码原文”或工具结果里的 `ev_id` 按钮，打开只读代码抽屉（`EvidenceCodeDrawer`：语法高亮、真实行号、多段读页分段切换、分页续读、复制代码/出处；搜索命中证据高亮命中行并标注非完整方法读页）。数据来自只读接口 `GET /conversations/:id/evidence/:evId/code`：优先从本地落盘 trace 的 `read_project_file` / `ontology_read` 输出精确切出当时交付的代码段（毫秒级），trace 缺失时回退到工作区绑定快照按 `location` 行段读取（`realpath` 校验防越界与 `.env*` 读取），再退化到命中行摘要或出处卡片；非源码证据明确提示不支持。
- **工具步骤中文化与结构化结果**：`ToolStepCard` 标题使用中文业务动作（`toolMeta.ts`）+ 关键参数副标，英文工具 ID 缩小为右侧标签；“排查过程”展开时按需调用 `GET /conversations/:id/tool-steps/:stepId/result`（`evidence-code.ts` 从落盘 trace 按工具名 + 入参配对：结果摘要能匹配时优先精确匹配，脱敏差异不一致或失败 span 无 `output_preview` 时按 `tool.error` / 入参回退匹配，带 trace 文件 LRU 缓存；前端对失败调用渲染错误原因卡，仅在确无完整落盘时显示灰色小字说明而不弹黄色告警），由 `ToolResultView` 渲染：`ontology_map` AST 菜单/跳转图（`known_gaps` 默认折叠在底部「模块边界备注」）、`ontology_read`/`read_project_file` 带行号代码块、`search_project_text` 按文件分组命中与截断/扫描上限警示、日志 Markdown/JSON 表格（≤6 列 + 点行展开全部字段 + `partial_failures`/`truncated` 非全量横幅）、`count` 指标卡与分布条、`match_page_candidates` 候选页卡片（含 route、摘要、`matched_clues` 标签与匹配分）与 `read_uploaded_image` 图片/视频帧预览、通用键值摘要；均支持“结构化视图 / 原始 JSON（文本）”切换与一键复制，拉不到完整 trace 时自动回退原 500 字摘要。
- **图片输入与气泡展示**：`ChatComposer` 支持点击选图、输入框粘贴截图与拖拽图片，选中即调 `POST /attachments` 预上传（本地 `blob:` 即时缩略图预览、上传中禁发、失败可点击重试、单条最多 4 张），发送时只传 `attachment_ids`；用户气泡上方显示图片缩略图网格，点击打开 portal 大图 Lightbox（Esc/遮罩关闭），图片请求走同源 Cookie 鉴权的 `/api/attachments/:id`。

## 10. 数据与安全边界（当前有效约定）

- **数据根统一 `dataRoot`**：归档与评测默认路径全部由 `dataRoot` 派生为绝对路径（见 [`operations.md`](operations.md)），不再回退裸相对 `.data/` 路径。
- **内网全链路明文（2026-11-13 用户决定）**：`security/redaction.ts` 的 `redactSensitiveText` 为透传函数，uid/电话/Bearer 凭证/工具结果/归档内容在内网协作环境明文流转（模型配置的 API Key 等配置项另有 `configured-redaction` 保护 CLI 报错输出）。`AGENTS.md` 与测试均锁定该行为，不要误改回全量脱敏。
- **只读诊断**：Agent 不修改业务代码、不执行 shell、构建、设备或 DevEco CLI 操作；源码只从固定 commit 快照读取。
- **案例归档保留**：`archiveDiagnosisCase` 将终态助手消息对应的案例写入 `caseArchiveDir`（默认 `<dataRoot>/knowledge-cases/`），新案例自带 `knowledge_entry: null` 统计字段（详见 [`evaluation.md`](evaluation.md)）。

## 11. 能力状态与已知边界

- **源码取证已统一 Ontology 主干，残余边界在事件总线间接调用**：`route-tables/current.yaml` 当前有 22 个模块 Ontology（见 [`ontology-modules.md`](ontology-modules.md)）；非模块问题也已走 `ontology_map`/`ontology_read`，非模块白名单路由已退役。纯文本检索对跨仓 RxBus/字符串事件订阅这类间接调用链仍可能触发多轮定位搜索，已由全量搜索窗口、字面量不加引号工具契约、无进展停搜提醒与统一软关闭收敛，不在快照内的调用方应如实写缺口而非臆造。
- **单进程运行约束**：多进程并发准入 lease/CAS 尚不支持（见根 `README.md` 功能节）；会话内串行由 admission 与 slot 保护。
- **案例 `knowledge_entry` 仅为统计标签**：知识检索已下线，`knowledge_entry` 不反查任何知识条目，也不注入模型上下文。
- **本地源码镜像与 GitLab 下载**：绑定快照依赖本机 mirror 缓存或 `HARMONY_AGENT_GITLAB_TOKEN` 在线拉取；缺 token 且本地无精确快照时会返回缺口而非猜测版本。
