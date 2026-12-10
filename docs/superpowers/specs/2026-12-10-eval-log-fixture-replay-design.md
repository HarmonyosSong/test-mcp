# 评测日志 Fixture 精确回放设计（A 方案：只回放原会话查过的）

> 状态：待批准
> 日期：2026-12-10
> 提出：宋一博；拍板：A 精确回放，不做日志池（线上问题稀疏，池子覆盖率低且引入原会话没查到的数据失真）

## 1. 意图

日志过保留期后题目腐化（微信支付题实证）。现状只有「过期跳过」与「人工嵌证据进题干」两条路。本功能在建题时**自动捕获原会话的日志工具观测为 fixture**，评测时以 mock log-mcp **精确回放**——日志过没过期都能复现当时的问题现场，且只回放原会话查过的（题目难度不变、证据零新增）。

## 2. 目标 / 非目标 / 反目标

**目标**
- fixture 捕获：从源会话的 evidence-offload（完整）与 AI trace preview（截断，标 fidelity）提取日志类工具调用（tool + 完整 args + 结果）
- 精确回放：评测子进程的日志工具调用按 tool+args 精确匹配 fixture，命中返回记录结果，未命中返回空（与真实查空一致）
- 可观测：每遍 metadata 记 fixture_hits/misses，miss 高时能看出「查询措辞偏离原路径」
- 与现有件咬合：harness env 注入通道、badcase 导入/存为评测题管线、eval-mcp

**非目标**
- 不做日志池/关键词过滤/时间窗兜底（用户否决）
- 不代理真实 log-mcp（回放历史现场混入当前日志=失真）
- 不改判定/指标口径；fixture 题的 gold 仍人工确认

**反目标**
- 给 agent 原会话没查到的数据（题目变简单）
- 编造未命中查询的结果

## 3. 约束与已侦察事实（builder 审查后修正）

- **数据源真相（审查修正）**：offload 的 args_summary 是 truncateMiddle 80 字符摘要（context-eviction.ts:484），**只有 result_text 完整**；trace 的 input_preview/output_preview 在 mastraObservabilityPreviewChars 缺省 0 时「2M 上限内基本完整」——**trace 才是 args+result 双完整的主源**
- offload 文件名=toolCallId，但 trace FlowTool 无 toolCallId——两源无法按调用 id 精确 join
- log-mcp 是 HTTP MCP（/mcp，streamable）；mock 需实现 initialize/tools/list/tools/call 子集
- 评测子进程 LOG_MCP_URL 可经 buildRunConfig 注入（harness 已有 env/config 覆盖通道）
- 工具面全量清单 = LOG_MCP_TOOL_NAMES（runtime/src/model/metadata.ts:57，14 个）；skill 依赖 cloud_topics/cloud_count 等元数据工具，收窄工具面=改变行为空间
- 工具 inputSchema 的参数描述是模型生成 args 的主要依据（skill 明文「相对窗写法见工具参数」）——宽松 schema 会致系统性 miss

## 4. 组件设计

### 4.1 Fixture 存储与 schema
- 位置：`eval/datasets/fixtures/<case-id>.json`（git 可追溯，随题库走；加载器 /\.ya?ml$/ 过滤天然忽略 json）
- schema：`{ case_id, source_conversation, captured_at, tool_schemas, entries: [{ tool, args, result_text, fidelity: 'full'|'truncated' }], dropped: [{ tool, reason }] }`
- **tool_schemas**：捕获时从真 log-mcp tools/list 抓取的 inputSchema 快照存入 fixture——mock 原样服务（agent 看到与原会话相同的参数描述，防 schema 漂移致系统性 miss；回放零依赖真 server 在线）
- args 为完整参数对象；匹配键 = tool + 规范化 JSON（键排序稳定 stringify）

### 4.2 捕获（eval-lab 新端点 + 纯函数）
- `POST /api/eval-lab/datasets/:file/cases/:id/capture-log-fixtures` body `{conversation_id}`
- **trace 为主源**（审查裁决）：args=input_preview、result=output_preview（缺省配置下基本完整）；fidelity 按实际截断判定（preview 限额/截断标记检测）
- **offload 仅补超大结果**：trace result 截断且 offload 有同工具结果时，按 tool+时间邻近+args 前缀**唯一**匹配才补 result_text（join 歧义 → 丢弃不猜）
- **完整 args 恢复不了的调用 → 丢弃**（dropped 计数上报，不降级匹配——A 方案精确匹配不容忍残缺键）
- **fidelity=truncated 条目不参与回放匹配**（只计数展示；截断 JSON 原样返回会致解析分叉）
- 捕获时同步抓真 log-mcp tools/list 的 inputSchema 存 tool_schemas
- 返回 `{entries, full_count, truncated_count, dropped_count}`；题目无 fixture 文件 = 现行为，完全向后兼容

### 4.3 Mock log-mcp（eval/src/log-mock.ts）
- Node HTTP server 实现 MCP streamable 子集（initialize/tools/list/tools/call），评测 harness 每遍起停（ephemeral 端口）
- **tools/list 返回全量 LOG_MCP_TOOL_NAMES**（审查裁决：收窄工具面=改变行为空间，违背难度不变）；inputSchema 用 fixture.tool_schemas
- tools/call：精确匹配命中（仅 fidelity=full 条目）→ 返回 result_text；未命中/未记录工具 → 该工具真实空结果形状（与真实查空同构，形状按工具核对）
- 命中/未命中计数回传 harness 进 metadata

### 4.4 Harness 接线
- runSingleDiagnosis：case 有 fixture → 起 mock，buildRunConfig 覆盖 logMcpUrl 指向 mock；终稿后停 mock
- metadata 加 `log_fixtures: { hits, misses, entries } | null`
- preflight 不变（真 log-mcp 仍在，mock 只替换子进程指向）

### 4.5 集成（P2）
- badcase 导入：预填时自动捕获 fixture（源会话 id 现成）
- 存为评测题：保存时自动捕获
- eval-mcp 工具 `capture_log_fixtures`；题目表单显示 fixture 状态（N 条 full/M 条 preview）

## 5. 分期与验收

- **P1 回放管线**：schema+捕获端点+mock+harness+测试。验收：微信支付题从 conv-87363f9a0e 捕获 fixture（trace 主源，offload 补超大结果），×10 重跑走 mock，metadata 有 hits/misses；无 fixture 题行为零变化
- **P2 建题集成**：导入/存题自动捕获 + MCP 工具 + 表单状态。验收：badcase 导入一条带日志会话 → fixture 自动生成 → 评测走回放

## 6. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| A 方案查询措辞偏离 → miss 查空、题目不可解 | metadata hits/misses 显式暴露；gold.trace 给原查询参考；接受为用户拍板的难度口径 |
| offload 只覆盖大结果，小结果仅 preview | fidelity 分层标记；捕获返回 full/preview 计数，人工知悉保真度 |
| mock MCP 协议实现不全 → 子进程握手失败 | 先对真 log-mcp 抓握手报文对齐；集成测试走真实 createRuntimeApp+mock |
| fixture 与 gold 不一致（捕获错会话） | 捕获端点校验 conversation 存在；fixture 记 source_conversation 可审计 |

## 7. 已定 / 我的拍板 / builder 检查项

**用户已定**：A 精确回放、无池子、不代理真实日志。

**我的拍板**：fixture 随题库 git 走（fixtures/<case-id>.json）；offload 优先 preview 兜底并标 fidelity；未命中返回真实空结果形状；mock 每遍起停；P1 管线 P2 集成。

**builder 检查项**：日志工具空结果形状按工具逐个核对；trace preview 截断检测口径；offload join 唯一性判定实现；mock 与真 log-mcp 握手报文对齐。

## 8. builder 审查裁决（2026-12-10，设计前提修正）

- Ruling: 捕获主源改 trace（offload args 实为 80 字符摘要，trace preview 缺省配置下基本完整）；offload 仅唯一 join 时补超大 result，歧义丢弃 — 若错：超大结果条目缺失（dropped 计数可见）
- Ruling: 完整 args 恢复不了的调用丢弃不降级匹配（A 精确匹配不容忍残缺键）— 若错：覆盖率降（dropped 上报）
- Ruling: tools/list 返回全量 LOG_MCP_TOOL_NAMES（收窄工具面=改变行为空间，违背难度不变）— 若错：无
- Ruling: inputSchema 捕获时快照进 fixture（agent 看到与原会话相同的参数描述；回放零依赖真 server；防漂移）— 若错：schema 与原会话时代不一致（快照即当时形状，反而更保真）
- Ruling: fidelity=truncated 条目不参与回放匹配（截断 JSON 原样返回致解析分叉）— 若错：大结果题目命中率降（计数可见）
- Ruling: 回放结果形状以 trace output（原 agent 实际所见）为准；offload 补充时形状转换按真 server 报文核对 — 若错：证据注册路径分叉（集成测试走真实 createRuntimeApp 兜底）
