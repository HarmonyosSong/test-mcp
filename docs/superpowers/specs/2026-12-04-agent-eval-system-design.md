# 独立评测系统设计（Promptfoo + custom provider）

> 状态：待批准
> 日期：2026-12-04
> 提出：宋一博；目标：用固定 gold 问题集 + 重复采样，量化诊断 agent 的成功率与幻觉率，让「排查出问题」在迭代前暴露

## 1. 背景与意图

诊断 agent 上线后，改动（prompt/模型/工具链）缺乏发布前质量门禁：现有两套评测（`runtime/src/evaluation/` live-eval、`runtime/src/bug-evaluation/` 宙斯单 bug 验证）由其他团队实现和维护，本系统不依赖、不修改它们，独立建一套更强的发版质量评测。

核心形态（用户拍板）：

- **固定问题集**：每题带一份人工确认的正确答案（gold）
- **重复采样**：每次评测每题独立跑 10 遍全链路诊断（每遍全新会话、互不污染）
- **两个核心指标**：成功率（多少遍得出与 gold 一致的结论）、幻觉率（多少遍出现无支撑的关键断言）

## 2. 目标 / 非目标 / 反目标

**目标**

- 一键（一条命令）跑完整套评测，产出可读的 HTML 报告与机器可读 JSON
- 指标口径稳定可复现，能横向对比两次迭代（A/B）
- 每遍记录 token 成本与耗时，成本可审计
- 问题集 YAML 化，非 runtime 开发者也能加题

**非目标（v1）**

- CI 门禁、Web 页面点击按钮（v1 纯 CLI）
- 多轮对话问题集（v1 单问题单答案）
- 红队/安全评测、生产流量监控（已有哨兵）
- 知识库检索质量评测（kb-eval 已有）
- 修改 `runtime/src/evaluation/`、`runtime/src/bug-evaluation/`（其他团队资产）

**反目标**

- 评测系统自身复杂到需要诊断 agent 来维护
- judge 用完整 agent loop（带工具的评判者）：贵、慢、不稳

## 3. 约束

- 独立顶层目录 `eval/`；对 runtime 只读依赖（import app 代码），不改 runtime 任何文件
- judge 模型与主诊断模型错开：**复用现有内网网关凭证（OPENAI_BASE_URL/OPENAI_API_KEY），model 切到 `qwen4-max`**（用户拍板，无需单独 DashScope 配置）
- 全中文文案与注释；内网全明文不脱敏
- 评测在开发机跑（依赖完整 `.data`：仓库镜像、日志、知识 MCP）；不进 CI（v1）
- 预算放开（领导拍板），但墙钟时间与模型限流要可控：并发可配
- question 上限 20,000 字符（SendMessageRequestSchema），内嵌日志摘要需裁剪

## 4. 路线取舍

| 路线 | 取舍 | 结论 |
| --- | --- | --- |
| **A. Promptfoo + custom provider** | repeat 编排/断言/报告/A-B 矩阵零自建；provider 管道自写 | **选定（用户拍板）** |
| B. 扩展 bug-evaluation | Web 按钮现成；但 repeat/报告矩阵/judge 全自建，且与其他团队资产耦合 | 否 |
| C. 扩展 live.ts | harness 现成；纯 CLI 无报告，与 B 功能重叠；属其他团队资产 | 否 |

## 5. 总体架构

```
eval/
  datasets/<集名>.yaml        # 问题集（人工维护 gold，证据自包含）
  provider.ts                 # Promptfoo custom provider：单遍全链路诊断
  judge.ts                    # 判定器：规则层 + judge 层（结构化输出）
  promptfooconfig.yaml        # tests=数据集, repeat=10, assert=读 metadata
  reports/                    # 输出（gitignore）
```

一次评测 = Promptfoo 加载数据集 → 每题 repeat 10 次调 provider →
provider 走完整生产路径跑单遍诊断并返回报告+证据+成本 →
judge 给出 success/hallucination → Promptfoo 聚合出报告。

## 6. 组件设计

### 6.1 问题集格式（YAML）

**用户拍板：连范围推断一起测**——不注入 scope，版本/平台线索写进问题文本，走完整生产路径（`resolvePromptSourceContext` 从文本推断）。题库防日志腐化：**关键证据自包含**（日志摘要嵌进 question），并标注有效期。

```yaml
- id: xesapp-android-crash-790
  question: |
    用户反馈学而思安卓 7.90.0 首页滑动崩溃。
    日志摘要（2026-11-28 抓取）：……（关键证据自包含）
  expected_scope:               # 仅用于归因比对，不注入 agent
    platform: android
    version: 7.90.0
  gold:
    verdict: 已定位             # 词表（final-answer-validator）：已定位|可能定位|证据不足|工具异常|信息查询；可省略表示不校验
    root_cause: （人工确认的正确根因，一段中文）
    key_facts:                  # 判定成功/幻觉的关键事实点
      - 崩溃发生在 X 类 Y 方法
      - 触发条件是 Z
  evidence_valid_until: 2027-06-01   # 证据有效期（日志留存窗口）；过期题报告标注并默认跳过
```

加题规范：question 必须自含平台/版本线索与关键日志摘要；gold 必须人工确认；新增线上事故回溯入集。

### 6.2 Provider（每遍独立全链路，纯生产路径）

`callApi` 被 Promptfoo 每题调用 10 次，每次：

1. `mkdtemp` 会话态目录 → 独立 LibSQL → `createRuntimeApp`（快照/mirror 缓存共享复用，见下）
2. Hono `app.request()` 进程内驱动 HTTP 路由（不起端口、不改 runtime）：
   `POST /conversations` → `POST /conversations/:id/messages`，读 SSE 到 `RUN_FINISHED`/`RUN_ERROR`；
   local auth 要求 Host 为 loopback 且 POST 带 `Origin: config.publicBaseUrl`
3. 收集终态报告、证据清单、实际绑定结果（推断出的 platform/version/workspace）、token 成本、耗时
4. 归因比对（规则层）：实际绑定 vs `expected_scope` → `scope_mismatch` 标记
5. 调 judge（6.3）得 success/hallucination，连同全部 metadata 返回
6. 清理：终稿后短 grace（秒级）再删 scratch；知音楼式协查 settle 不等（见 §6.6），其对已删 scratch 的写库失败日志属预期噪音

**隔离边界（拍板）**：会话态每遍全隔离（DB/观测目录/查询日志）；仓库快照与 mirror 缓存跨遍共享（首遍物化后复用，否则 10 遍 × N 题全量物化墙钟失控）。物化是 mkdtemp+rename 原子操作，与同机 dev server 并发风险低。

**限流（拍板）**：每遍独立 admission 互不知晓，不能依赖它限流；provider 内自加全局信号量（默认并发 4，可配）+ deepseek RPM 退避重试。

**前置自检**：`.data` 完整性（镜像/知识库）、log-mcp（默认 127.0.0.1:8766）可达、judge 端点可达、知识 MCP 可 spawn；缺项明确报错不硬跑。

### 6.3 判定器（两层）

**规则层（确定、免费）**：诊断是否完成、verdict 标记可解析且 ∈ 五词表、与 gold.verdict 一致（gold 提供时）、scope 归因比对。硬门槛失败 → 该遍 success=false，不再进 judge 层。

**judge 层（语义，一次结构化模型调用）**：

- 输入：question、gold（root_cause + key_facts）、终态报告全文、报告引用的证据清单、实际绑定结果、**步骤摘要**（工具名序列 + 成败标记 + 证据计数，不含工具输出全文——抓「工具全挂了还下已定位」这类过程性幻觉温床，token 代价小）
- 输出 JSON：`{ success, success_reason, unsupported_claims: [{ claim, why }], notes }`
- **成功口径**：报告结论方向与 gold.root_cause 一致、key_facts 无重大遗漏/矛盾
- **幻觉口径（用户已确认）**：影响结论的关键断言，既不在 gold 中、也无引用证据支撑；措辞瑕疵、路径描述不完整不算
- judge 输出经 zod 校验，解析失败重试 1 次，再失败记 judge_error（该遍计入幻觉率分母但不计入成功率分子，报告单独标注）
- `qwen4-max` 为推理模型（实测 reasoning 占 completion 大头）：judge 调用 `max_tokens ≥ 1000` 留推理余量；端点已实测可用（现有网关 key，2026-12-04）

### 6.4 指标口径

- **成功率** = 10 遍中 judge success 的比例（按题，再宏平均）
- **幻觉率** = 10 遍中 `unsupported_claims.length > 0` 的比例（按题，再宏平均）
- **归因维度**：`scope_mismatch`（范围推断错）与诊断失败分开统计——成功率低时能看出是推断环节还是诊断环节的问题
- 每遍附：input/output/cache token、耗时、verdict 分布、协查发起情况
- **trace 全量留档**：每遍的 steps（工具调用序列/参数/成败）写 `eval/reports/traces/<case>-<时间戳>.json`，metadata 记文件路径——失败复盘与 v2 过程性 judge 的语料（过程性 judge v1 不做，有效路径多样、判据主观）
- 报告区分：规则层失败 / judge 失败 / judge_error

### 6.5 Promptfoo 接线

- `tests` 指向数据集；`repeat: 10`；assert 用 javascript 断言读 provider metadata（judge 逻辑版本化在仓库里，不散落在 YAML）
- provider 返回 tokenUsage，Promptfoo 聚合成本
- 报告：`eval/reports/<时间戳>.html` + `.json`

### 6.6 协查处理（拍板）

judge 评**首个终稿**（生产用户体验的就是它），不等 compass followup settle（SSE 回执窗口最长 660 秒，等则每遍墙钟 +11 分钟）。协查是否发起、是否落地记 metadata，后续可另立「协查修正率」指标。

### 6.7 触发

- `make agent-eval`（或 `npm --prefix eval run eval`）：全量
- 支持 `--filter <case-id>` 跑单题调试
- 迭代前手动跑；大改动（prompt/模型/工具链）必跑

## 7. 已定（用户拍板）与我的拍板

**用户已定**：总体形态（gold 集 ×10 遍 × 成功率/幻觉率）；幻觉口径（§6.3）；预算放开；走 Promptfoo 路线；独立建设不动其他团队评测；**连范围推断一起测**；**题库证据自包含 + 有效期标注**。

**我的拍板（builder 可提异议，用户可否决）**：

- judge 逻辑放 provider 内（非 Promptfoo model-graded YAML 断言）：结构化输出可单测、可重试、版本化在仓库
- v1 单问题集、CLI 触发、开发机运行
- judge 用现有网关 `qwen4-max`（qwen 系与 deepseek 主模型错开）；成功判定规则层硬门槛先行，省 judge 调用
- 协查不等 settle，评首个终稿，协查情况记 metadata
- 快照/mirror 缓存跨遍共享，会话态每遍全隔离
- provider 内全局信号量限流 + 退避，不依赖每遍独立的 admission
- 归因比对放规则层（实际绑定 vs expected_scope）
- judge_error 计入幻觉率分母、不计入成功率分子并单独标注
- trace 全量留档进 reports/traces/（v2 过程性 judge 语料）；judge 输入只加紧凑步骤摘要，不喂工具输出全文（用户拍板 1+2，过程性 judge 缓议）

## 8. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| judge 自身不稳/有偏 | 结构化输出 + 重试 + 与主模型错开；抽样人工复核 judge 判定（前 20 条必看） |
| 单遍诊断耗时长 → 全量数小时 | 并发可配；`--filter` 调试；报告按题增量写入 |
| 模型限流（deepseek RPM） | provider 内信号量 + 退避重试 |
| 环境缺失（镜像/日志/log-mcp） | 前置自检，缺则明确报错不硬跑 |
| 题库随日志留存腐化 | 用户拍板：证据自包含 + `evidence_valid_until` 标注；过期题标注并默认跳过 |
| 问题集太薄导致指标虚高 | gold 答案必须人工确认；新增线上事故回溯入集（后续流程） |
