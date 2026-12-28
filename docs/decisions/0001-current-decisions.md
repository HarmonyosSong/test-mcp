# 0001：当前运行时与 Ontology 架构决策基线

> 状态：Accepted（生效中）
> 汇总日期：2026-12-28（合并整理自 2026-12 三期骨架重构与后续知识层下线决策；单条决策的原始实施时间以代码历史为准）

## D1. 诊断主链路使用 TypeScript Mastra 单 loop + 模块化骨架

- **决策**：运行时主链路为 `runtime/` 下 Mastra Agent 单 loop（`agent.ts` 约 471 行，只做 `TurnDeps` 初始化、`RoundGuard` 与 `Agent` 组装、capability 装配与事件转发）；横切逻辑放进 `turn/`（`TurnDeps` + `DiagnosisCapability` 接口与桥接器、`answer-loop.ts`、`context-checkpoint.ts` 等）。
- **理由**：避免巨型函数闭包与多层编排框架互相牵制；模型在清晰工具面上自主决定排查顺序，桥接器负责把 capability 的 system 片段与工具包装接入 Mastra 而不污染持久化消息。
- **不采用**：不再恢复 Python Agent / 四阶段报告流水线 / `submit_diagnosis_report` 工具提交报告（均已退役删除）。

## D2. 零预查暗桩、零 `evidenceNote` 小作文

- **决策**：轮首不替模型自动发起源码读取、全文搜索或 hilog 解析；不向用户消息正文拼接 `evidenceNote` 动态指令。纯提示类约束只通过 capability 的 `systemSections` 注入系统消息；工具护栏（`RoundGuard`）只做预算、并发、缓存、防死循环提醒与软时限，不替模型选流程。
- **理由**：暗桩预查烧 token、把未验证线索伪装成上下文事实，并与模型自主决策互相打架（`main_wip` 对照臂工具调用均值 4.1 vs 重构后 2.7，重构臂无 `precheck-` 步骤）。
- **代价**：移除了靠正则与意图分类偷偷告诉模型“该判什么”的补偿机制，因此判定口径必须写成稳定清晰的 5 锚点契约（见 D5）。

## D3. 工具护栏（`RoundGuard`）保留硬资源约束、去掉流程阻断

- **决策**：保留只读有界并发（4）与状态修改独占、调用/失败硬上限、同签名失败禁原样重试（transient 一次）、只读缓存与软时限关工具；连续无进展只附软提醒文本，不再硬阻断进入固定 finalize 阶段。
- **理由**：防失控烧钱和死循环属于机器资源边界；何时换方向、何时追问由模型基于证据判断。

## D4. 模块业务逻辑用「Ontology 选页 + AST 开菜单 + 按方法名取证」，不用知识库检索，也不靠纯函数调用图

- **决策**：模块级问题优先走 `route-tables/current.yaml` 中的模块 Ontology 与 `ontology_map`/`ontology_read`；后端 Python 侧用 `get_symbol_menu` 做单文件直接 Tree-sitter 解析（不受局部 `has_error` 整树丢弃和图导航 128KB 上限限制），用 AST 方法行区间切整段方法，并用 AST URL 字面量 + Ontology `route` 自动验证页面跳转图。
- **理由**：人工 summary 易过期、盲猜行号窗口会截断（如只想读 244 行却读到 260 行）；纯函数调用图连不出 URL/scheme 页面跳转。AST URL × Ontology route 正好互补且能实时计算。
- **边界**：非模块问题仍可走 `search_project_text`/`read_project_file` 等通用源码工具；模块 Ontology 下模型工具面摘掉 `prepare_source`、图导航与 `code_index` 目录工具以减少冲突与 schema 负担；跨端同名页 `ontology_read` 全读并标注平台。

## D5. 终稿采用「干净正文 + `diagnosis-meta` 契约块」，校验器只跑硬规则

- **决策**：模型面向用户写干净中文正文（首行五选一判定锚点：`已定位`/`可能定位`/`证据不足`/`工具异常`/`信息查询`），末尾附 `diagnosis-meta` JSON（`consultation_requested`、`server_claim`、`evidence_ids`、`claims`）。运行时剥离契约块、展开 `E#` 句柄后，只跑机器字段/ID 存在性与范围/观测元数据/工具调用记录/纯集合规则的硬规则校验（`final-answer-validator.ts`），不做中文时态、倒装句、措辞强度或行号区间猜测正则。
- **理由**：让人看的正文和给机器核的字段分层；消除“prompt 要求贴 ID、prompt 又要求简洁不贴 ID”的自相矛盾。正则猜中文既脆又大量误杀。
- **细节**：
  - `consultation_requested` 取代“正则猜中文协查在途句”，与真实协查工具调用交叉核验；
  - `server_claim` 核验未截断完成态协查回执元数据；
  - `routeReadCitationIssue` 对纯现场观测（已引真实有效日志/协查 `ev-ID` 且未引用源码证据）豁免源码读页底线，防止纯日志定位因顺手读过一页源码被误杀；只引搜索命中仍要求真实读页。

## D6. 展示分两层：简洁正文给提问者，调用链/行号放折叠面板

- **决策**：SSE 与消息正文只放干净正文（契约块被剥离）；`claims` 写入 `ChatMessage.evidence_claims` 并汇入 `investigation.claims`，前端折叠面板展示要点→依据以及工具调用链与文件行号（`location`/`end_line`）。
- **理由**：面向老师/客服的简洁话术和面向研发的证据详情不再挤在一段文字里互相稀释。

## D7. 模型上下文与 UI 历史双轨存储，仅成功终态提交检查点

- **决策**：模型侧压缩检查点存 `messages_state`，UI 完整历史存 `messages`（`publicConversation` 剥离 `messages_state`）；下一轮优先回放校验通过的 `messages_state`（含真实工具配对、检查点摘要、`ev-file` 指针），非法/老会话回退 `historyFor`。仅 `check.ok === true` 时提交检查点并落盘。
- **理由**：UI 需要完整可回看记录，模型需要紧凑且配对的上下文；失败/降级轮不能把错误检查点固化给后续轮次。

## D8. 本地 Markdown 知识库与 Knowledge MCP 整体下线（Stage 1 + Stage 2 已完成）

- **决策**：物理删除 `knowledge/` 目录、`harmony_knowledge_mcp` Python 包与入口脚本、`Makefile` 的 `knowledge-validate`/`knowledge-querylog`、运行时知识检索挂载、`draft/apply` 知识提案生产链与 `reviewed-links` 死索引。跨域/服务端规则类知识问题通过 Compass A2A 协查（或本地源码/日志取证）解决。
- **理由**：诊断实测剥离知识工具后模块题正确率不掉（20 次 `semantic` 15/20，与剥离前基线持平，对比 `main_wip` 2/20）；知识库维护成本、召回噪声与旧入口路由干扰大于收益。

## D9. 保留案例归档与案例上的 `knowledge_entry` 统计字段（用户拍板）

- **决策**：保留 `archiveDiagnosisCase`（目录默认 `<dataRoot>/knowledge-cases`）和 `knowledge_entry` 字段；`cases link` 只校验 confirmed 与 kebab-case 格式后写字段（不查知识库文件、不写 `reviewed-links`），`listCases` 返回该字段，`reviewCase` 在根因变化或撤销确认时清空。
- **理由**：案例复盘与标签统计仍有价值，字段保留成本极低；但它不再具备知识检索回流用途，边界必须写清避免误解。

## D10. 数据根强制 `dataRoot`，不兼容裸相对 `.data` 分裂路径

- **决策**：`run-round.ts` 案例归档与评测默认输出统一由 `config.dataRoot` 派生绝对路径；未显式传归档配置时不写隐式 cwd 相对目录。
- **理由**：消除本地多进程/不同 cwd 启动时 `.data` 分裂成多份导致归档丢失的问题。

## D11. log-mcp 默认连 `test` 环境，`prod` 必须显式

- **决策**：`Makefile` `LOG_MCP_ENV ?= test`，同时保留外部部署环境变量与命令行显式覆盖；`LOG_MCP_ENV` 仅允许 `test`/`prod`。
- **理由**：本地开发默认安全环境，防误查生产日志网关；部署环境显式导出的 `LOG_MCP_ENV` 与命令行 `make ... LOG_MCP_ENV=prod` 都能正常生效。

## D12. 内网明文流转与只读边界保持不变

- **决策**：遵循 2026-11-13 用户决定，全链路内网明文（`redactSensitiveText` 透传，uid/电话/凭证明文保留用于跨侧排查），仅保留函数边界便于未来调整；Agent 保持只读诊断（不改代码、不跑构建/设备/DevEco CLI、不写业务仓库）。
- **边界提醒**：修改 `redaction.ts` 前必须确认产品决策变更，否则会与 `observability.test.ts` / `single-loop-round.test.ts` 的明文断言冲突。
