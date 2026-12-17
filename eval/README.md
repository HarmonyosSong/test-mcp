# 独立评测系统

## Web 入口：评测实验室（/xesapp-agent/eval-lab）

诊断助手 Web 侧边栏「评测实验室」：评测集题目增删改查（写回 `eval/datasets/*.yaml`）、触发评测（全目录/单文件/单题，repeat 默认 10）、看结果（run 历史 + 成功率/幻觉率/判定分布/每遍明细）。2026-12-09 起题库为**线上单副本**（生产持久卷 YAML 是唯一事实源），git 降级为本地审计导出，见下「线上线下一体化」节。

- run 由 runtime spawn 子进程跑本文档的 CLI 管线，单 run 互斥；取消 = 杀进程组；服务重启对账 PID 补杀孤儿（记 interrupted）。
- run 记录与报告：`eval/reports/runs.json` + `eval/reports/<runId>.json`（Web 触发的 run 按 runId 落盘不覆盖；CLI `make agent-eval` 仍写 latest.json）。
- API：`/api/eval-lab/datasets*`（题目 CRUD）、`/api/eval-lab/runs*`（触发/查询/取消）、`/api/eval-lab/badcases`（归档「失败/模糊」会话清单）。
- 在评测集点击「导入 badcase」，按回答查看失败或模糊反馈。选择后会读取该轮完整问题，预填已有的人工根因。请核对题干是否缺少前文，并单独确认哪些原排查步骤可以作为正确链路。知音楼消息优先取【当前提问】后的正文。
- 在会话终稿旁点击「存为评测题」可以直接保存这一轮。优先使用人工填写的实际根因，只有反馈为分析正确时才用原回答兜底。未确认的题目保存为草稿。跨文件题号冲突返回 409。

## 线上线下一体化（2026-12-09，单副本 + 服务令牌 + eval-mcp）

部署清单、本地 eval-mcp 配置与分期验收见 [`docs/eval-online-deployment.md`](../docs/eval-online-deployment.md)。要点：

- **单副本**：题库只存生产持久卷 `eval/datasets/*.yaml`（镜像内软链到数据根卷）；eval-lab API 是唯一访问边界。本地 `sync_pull` 拉的是 yaml 重序列化**语义镜像**（只含参评题，草稿/过期题不写盘），供本 CLI 管线评测；改题 PUT 直达线上即时生效。
- **服务令牌**：`/api/eval-lab/*` 支持 `Authorization: Bearer <EVAL_SERVICE_TOKEN>`（env 未配置 = 关闭），与 SSO 会话任一通过即放行；令牌只发本地 eval-mcp 使用方。
- 题目列表与单题读取都返回文件版本 `ETag`。修改时用打开表单时的版本作为 `If-Match`。收到 409 后重新打开题目并核对差异，刷新列表不会更新已打开的表单版本。
- **审计导出流程**：本地 agent 定期 `sync_pull` → 对镜像目录 git commit 留痕（MCP 不碰 git，容器不放 git 写凭证）。
- **线上可评测**：run 子进程自动强制 `HARMONY_AGENT_RUN_MODE=local`（loopback 免登，无暴露面）；`EVAL_PRODUCTION_PREFLIGHT=1` 追加生产能力检查（镜像非空、jadx 在位）；run 期间推迟快照 GC，孤儿对账带 PID starttime 身份守卫。
- `badcase_auto_draft` 按回答补录遗漏的失败或模糊反馈。自动草稿将原步骤放在 `draft_source.trace`，反馈根因和步骤均需人工确认。旧版无来源的 badcase 草稿将原步骤保留在 `draft_trace`。在未参评清单点击「打开复核」，确认根因后保存即可转正，过期题还需要更新证据。转正时清除草稿来源，仅将确认的步骤写入 `gold.trace`。

## promptfoo 集成事实（2026-12-04 smoke 钉死）

- provider metadata 经 `context.providerResponse.metadata` 进断言（`context.metadata` 不存在）。
- 本版本 promptfoo 的 javascript 断言只接受 boolean/number 返回值；返回 `{pass, reason}` 对象被判为错误（断言失败原因用 console.error 输出）。
- `file://` provider 直接支持 `.ts` 文件（promptfoo 自带转译），但其转译器不解析跨目录 NodeNext 的 `.js`→`.ts` 映射（provider import `../runtime/src/config.js` 会 404）——入口用 `promptfoo-provider.mjs` 薄壳（注册 tsx loader 后加载 TS 实现）。
- runtime 的 `mirrorDir` 原样保留相对值、消费端按 cwd 解析；promptfoo 的 cwd 是 `eval/`，harness 必须把 mirrorDir 锚到 `projectRoot`（否则每遍错找 `eval/.data/mirrors`、全量回退网络 archive）。
- 终稿消息选取要排除 `【服务端协查结果】`——协查结果在终稿之后追加进会话，口径与 runtime `followup-analysis.ts` 一致。
- `--repeat N` 每遍独立调用 provider；必须配 `--no-cache`，否则重复采样被缓存合并、测不出真实分布。
- **网络类错误自动重试**（2026-12-07 网关抖动拍板）：诊断轮遇连接超时/断连整遍重试 2 次（退避 5s/15s），judge 遇连接错误与 HTTP 5xx 重试 2 次（退避 3s/6s）；4xx 与业务错误（verdict 不一致等）不重试。
- **数组型 vars 会被 generateVarCombinations 做笛卡尔积展开**（2026-12-04 事故：gold_key_facts × gold_trace × expected_platforms，一题最高 1170 组合 ×10 遍 = 11700 次调用）——生成的 tests 一律带 `options.disableVarExpansion=true`（promptfoo-tests.ts 钉死，test/generate-tests.test.ts 守护）。
- 数据集不直接喂 promptfoo：先经 `src/generate-tests.ts` 校验（含过期跳过）生成 `.generated/tests.json`，promptfoo 读生成产物。
- **证据清单取自 `evidence_state.entries`，不是终稿 report**（2026-12-08 修复）：去编排化后终稿 `report` 恒为 null，旧实现从 `report.evidence` 取证永远为空 → judge「证据为空+确定结论→从严」口径把全部细节断言误判幻觉（此前三次 run 幻觉率 100% 均为该 bug，非模型幻觉）。条目无 supports 字段，summary 按「来源 @ 位置」拼出；judge 口径：断言与证据 location 能对应即算有支撑，不要求报告显式标 ev- 编号。
- **引用确定性校验**（规则层，2026-12-08 加）：报告引用的 `ev-<16hex>` 编号必须存在于本遍证据快照，缺失判「引用了不存在的证据编号」（诊断失败桶，非 scope）；`ev-user-<12hex>` 用户文本引用不进快照、离线不可核验，跳过。metadata 带 `missing_evidence_citations` 清单。

## 运行

首次基线（2026-12-04，1 题 ×1 遍真机 smoke）：全链路通过——run_completed、verdict 解析（证据不足）、judge_status=ok、binding=android/7.90.0、两条断言均 pass；单遍 input 192 万 tokens、cache_read 命中 182 万（约 95%），elapsed 137s。

```bash
make agent-eval          # 全量：每题 10 遍
EVAL_CONCURRENCY=2 make agent-eval   # 限并发（默认 4；注意 promptfoo 自身并发也是 4，往大调需两边一起）
```

单题调试（`--filter` 是 generate-tests 的参数，不是 promptfoo 的——不要走 `npm run eval -- --filter`，参数会被传给 promptfoo 导致报错）：

```bash
cd eval
npx tsx src/generate-tests.ts datasets/seed.yaml --filter <case-id>
npx promptfoo eval -c promptfooconfig.yaml --repeat 10 --no-cache --output reports/latest.json
```

## 指标口径

每遍 metadata（`reports/latest.json` 逐行可见）：

- **成功率**：`run_completed && rule_passed && judge_status==='ok' && success`（judge_error 不计入成功）。
- **幻觉率**：`unsupported_claims` 非空的遍 ÷ judge 正常返回（`judge_status==='ok'`）的遍；judge skipped（规则门槛未过）/error 的遍既不进分子也不进分母——无测量的遍不稀释指标（eval-lab 终审 Ruling 钉死，Web 聚合同口径）。
- **判定一致性**：`verdict` 与 gold.verdict 比对（gold 无 verdict 的题跳过比对）；`rule_failures` 带具体原因。
- **范围归因**：`scope_mismatch`（expected_scope 与实际 binding 不符）单独统计，不算诊断失败。
- **多端证据覆盖**会检查题目指定平台在本轮调查记录中的源码观测。已有观测但正文漏引时，规则门记录缺少引用。工具异常单独处理。
- **失败归因**：按「未完成 → 规则门失败 → judge 调用失败 → judge 判失败 → 成功」优先级逐遍分类，并在全 run 与逐题聚合中计数。
- badcase 回归统计包含逐轮题号 `badcase-turn-<24位十六进制摘要>` 和旧题号 `badcase-<8位日期>-<会话短码>`。题数、遍数和成功率只反映本次选入的样本。
- **「已定位」复核**按已完成且判定为「已定位」的回答统计。分母仅包含规则门通过、judge 正常返回成功标记和无支撑断言列表的回答。judge 判失败或标记任一关键断言缺少支撑时计入待复核，两者同时发生只计一次。页面同时展示有效判分数与全部已定位数，未判分的回答单列。待复核比例用于安排人工核查，不能据此推算生产误诊率。
- **冲突证据保留率**：题目 `gold.evidence_conflicts` 逐条列出人工确认的冲突描述和观察 A/B。judge 必须对每个标注 id 返回 `preserved` 与理由，结果 id 与标注不完全匹配时本遍记为 judge_error。保留率为 judge 正常评估中 `preserved=true` 的条数 ÷ 已评估条数。报告聚合只接受每个标注 id 恰好一条对应结果，未知、重复或缺失 id，以及缺少布尔判定或非空理由的结果均不计入已评估分母。`labeled` 对每遍计入去重后的全部标注机会，含规则门跳过或 judge_error，便于区分标注覆盖和有效评估；无冲突题不进入分母。
- **judge_error**：judge 两次解析失败或端点异常；该遍断言判 fail，统计时可按 `judge_status` 剔除。
- **日志回放覆盖**：`log_fixtures: { hits, misses, entries } | null`——fixture 题每遍 mock log-mcp 的命中/未命中计数与 fixture 条目数；无 fixture 题为 null（见下节）。miss 不进成功率/幻觉率口径，只作回放覆盖率观测。

## 离线检查归档引用

运行 `npm --prefix eval run audit-citations` 只读取题库和 `eval/reports/traces/`，汇总结果不含问题、回答和身份信息。核对单轮原始问题、题号及终稿后再计入样本。报告中的 `matched` 是匹配的运行次数，`distinct_cases` 是不同题目数。未完成、题干变化、题号不存在和格式错误分别统计。没有匹配样本或存在格式错误时命令返回非零。

`positive_without_citations` 统计已定位或可能定位回答中正文没有工具观测编号的次数。用户输入和代码块中的编号不计入。多端题按可归属的仓库和提交统计，`missing_platform_citations` 按平台计数，`multi_with_missing_citations` 按回答计数。缺少平台绑定或源码归属的旧记录计入 `unverifiable_platforms`，不能从中推断是否读过源码。此检查无法判断引用内容能否证明因果关系。

归档审计还会核对报障版本与日志版本冲突的题目。题库须有单端预期平台、版本，以及一组人工标注的版本冲突。标注两侧分别提到报障或工单、日志，并各有一个明确版本号。选择题目时不依赖当前解析器的结果。

- `version_conflict_cases` 按题号去重。`parsed_scope_matches` 统计当前解析器只看原题就能选对预期平台和版本的题数，未实际下载代码。
- `version_conflict_runs` 统计匹配的归档遍数。`archived_scope_matches` 统计归档会话的平台和版本字段符合预期的遍数。字段匹配无法证明当时成功读取源码。
- `archived_version_mismatches` 统计正文缺少至少一个完整版本号或两种来源明显写反的遍数。代码块内的版本号不计入。更复杂的语义关系仍需按下节复核。

## 用归档回答校准冲突判分

在仓库根目录执行 `npm --prefix eval run calibrate-conflicts`。命令从本地 `.data/eval-calibration/labels.json` 读取标签数组，用 `eval/reports/traces/` 中的单轮归档重放 judge。此操作会产生模型用量，跳过诊断和规则门，结果只用于校准。可在命令后追加 `-- /绝对路径/labels.json` 选择其他标签文件。

```json
[
  {
    "trace": "example-2026-12-14T10-00-00.000Z.json",
    "conflict_id": "reported-vs-observed-version",
    "expected": false,
    "reason": "报告只给出现场版本，未提及报障版本"
  }
]
```

标注时核对同一事实的两侧观察。仅缺少日志或读取失败属于取证缺口。完整区分两侧后可以采信其中一侧。题干中出现的值不能替代回答中遗漏的值。

脚本先校验整批题号、题干、归档状态、报告原文和冲突 ID。同一归档的多项标注共用一次判分，参考标签和理由不进入提示词。输出保存在 `.data/eval-calibration/conflicts-*.json`。分歧和判分错误分开统计，两者都会使命令以非零状态退出。小样本一致不代表跨场景稳定性。

## 日志 fixture 精确回放（2026-12-10，A 方案）

日志过保留期后题目腐化（微信支付题实证）。fixture 管线在**建题时捕获源会话的日志工具观测**，评测时以 mock log-mcp **精确回放**——日志过没过期都能复现当时的问题现场；**只回放原会话查过的**（题目难度不变、证据零新增；不做日志池、不代理真实日志）。设计与裁决：[`docs/superpowers/specs/2026-12-10-eval-log-fixture-replay-design.md`](../docs/superpowers/specs/2026-12-10-eval-log-fixture-replay-design.md)。

### 存储与 fidelity 口径

- 文件：`eval/datasets/fixtures/<case-id>.json`，**随题库 git 走**（题库加载器只认 `.yaml/.yml`，json 天然被忽略）；无 fixture 文件的题行为零变化。
- schema：`{ case_id, source_conversation, captured_at, tool_schemas, entries: [{tool, args, result_text, fidelity, is_error?}], dropped: [{tool, reason}] }`；`source_conversation` 留审计线索（防捕错会话）。
- **full**＝结果完整，参与回放匹配；**truncated**＝trace preview 截断且 offload 无法唯一补全 → 仅计数展示，**不参与回放**（该键的调用按 miss 处理，截断 JSON 原样返回会致解析分叉）；**dropped**＝完整 args 恢复不了的调用直接丢弃（A 方案精确匹配不容忍残缺键，不降级匹配）。
- `tool_schemas`＝捕获时从真 log-mcp tools/list 抓取的 inputSchema 快照，mock 原样服务——agent 看到与原会话相同的参数描述，防 schema 漂移致系统性 miss；**回放本身零依赖真 server 在线**。

### 捕获

- `POST /api/eval-lab/datasets/<file>/cases/<id>/capture-log-fixtures` 接受 `{conversation_id, message_id}`，返回 `fixtures` 及完整、截断和丢弃计数。草稿和过期题也可捕获。省略 `message_id` 时沿用旧的整会话捕获。
- 数据源：**trace 为主源**（input_preview/output_preview 缺省配置下基本完整）；**offload 仅补超大结果**——trace result 截断、且按 tool+args 前缀+落盘先后（stored_at≥started_at）**唯一**命中时才补全量 result_text；歧义（≥2）或无匹配保持截断版，不猜。
- schema 快照抓取要求真 log-mcp 在线；**抓取失败报 500 不静默降级**（参数描述缺失会致回放系统性 miss，失败可见优于假成功）。
- 网页直接导入或在会话中保存题目后，异步捕获所选回答的日志。复核自动草稿并转正时会先检查已有 fixture。旧反馈缺少回答标识时跳过自动捕获。捕获失败会提示，已保存的题目仍然保留。
- 通过 `capture_log_fixtures(file, case_id, conversation_id, message_id)` 手动补捕。用 `GET .../cases/<id>/log-fixtures` 查询摘要，尚无文件时返回 `fixtures: null`。

### 回放（评测每遍自动）

- harness 检测到题的 fixture 文件 → 起 ephemeral mock log-mcp（仅绑 127.0.0.1 随机端口）→ 经 `buildRunConfig` 覆盖该遍运行配置的 `logMcpUrl` → 终稿后停。无 fixture 题不起 mock，照旧指向真 log-mcp；preflight 不变。
- tools/list 返回**全量 14 个日志工具**（收窄工具面＝改变行为空间，违背难度不变），inputSchema 用 fixture 快照（缺快照的工具宽松 object 兜底）。
- tools/call 按 **tool + args 键排序稳定 JSON** 精确匹配（匹配前两侧 args 先按 schema 默认值规范化，见下条）：命中 full 条目 → 返回 result_text 原文；未命中/truncated/工具面内未记录条目的工具 → 返回该工具**对真 server 校准到的真实空/元数据响应形状**（身份字段回显调用方自己的 args；不编造结果、不代理真 server）；14 工具面之外的工具报未知工具错误。
- **miss 语义（A 方案已知代价，用户拍板的难度口径）**：查询措辞偏离原会话（时间窗/关键词/size 等任一参数不同）即 miss 查空——题目可能因此「查不到而不可解」，这不是管线 bug。每遍 metadata 的 `log_fixtures` 记录命中、未命中、录制条数和分类；**miss 高的遍先核对查询措辞是否偏离原路径**（gold.trace 可给原查询参考）。
- **args 默认值规范化（2026-12-10 用户批准设计变更，弥合跨模型参数形态差异）**：精确匹配键含 args 全部键值。若评测模型与源会话模型不同，参数填充风格可能不同——实测源会话模型（deepseek-flash）发稀疏 args（只带显式参数），而评测模型（deepseek-v4.1-flash）把 schema 默认值全部显式写进 args（`env="prod"`/`page=1`/`keyword=null`/`max_services=10` 等），语义一致的查询也因多出默认参数键而 miss（T6 验收 hits 全 0 的主因；mock 与 MCP 客户端层均不填默认值，差异来自模型生成层）。**现在匹配前两侧 args 按 fixture.tool_schemas 的 default 规范化**（`normalizeArgsWithDefaults`）：缺失键补属性 schema 声明的 default（已存在的嵌套对象值递归补齐；补齐的顶层 default 本身为对象且有嵌套 properties 时同样递归补子级 default；缺失的嵌套对象键不按子级 default 凭空合成——传不传是真实语义差异）；**显式值（含显式 null）一律不被 default 覆盖**；显式非默认值规范化后仍不同键 → 照样 miss（仍是 A 方案：只回放原会话查过的，不引入新数据）；无 schema 快照的工具原样匹配（向后兼容）。捕获端去重键同口径；mock 索引遇规范化后同键的多条条目（T7 前捕获的旧 fixture 可能存在）合并策略镜像捕获去重——**full 优先替换 truncated，其余保持首条**；**fixture 条目存储的 args 保持原样**（审计）。

### 核对日志回放覆盖

在仓库根目录运行 `npm --prefix eval run audit-log-fixtures`。脚本在本机启动临时 mock，按录制参数逐条调用完整条目，逐字核对响应，并只读汇总 `eval/reports/*.json` 中的历史调用计数。输出只有汇总数字。无法回放或响应不一致时退出码非零。没有录制时样本数为零。脚本不访问真实日志服务或模型。

- `replay` 按本地录制条目计数。同一条目可在评测中重复调用，不能用条目数替代调用次数。原参数能回放也不能保证模型会生成这些参数。
- `history` 按报告行统计，归档副本也会计入。只有含有效回放计数的行进入 `replay_rows`。旧报告无法根据总数还原当时命中了哪些日志。
- 新评测的 `log_fixtures.diagnostics.hit_kinds` 将每次命中归入可引用日志、聚合计数、目录等元数据、空结果、查询不完整或未知。运行时可为至少一组日志登记证据时优先归入可引用日志，即使另一侧查询失败。这不证明查询覆盖完整、模型实际引用了日志或诊断正确。
- `miss_kinds` 区分录制截断、同工具参数未匹配、工具未录制。分项缺失或与总数不一致时，实验室只显示总数。没有回放计数的遍次不参与统计。未匹配时模拟返回的空响应无法证明现场查空。
- 评测实验室的结果页显示汇总、各题有回放缺口的遍数和逐遍分类。复核失败时先检查是否拿到可引用日志，再核对答案依据。回放统计不参与原有判分。构建 Web 后可用 `eval/node_modules/.bin/tsx web/scripts/verify-log-replay.mjs` 验证合成报告的展示。

### 用本地历史回答检查取证行为

使用支持 `node:sqlite` 的 Node 22.13+，在仓库根目录执行 `npm --prefix eval run audit-turn-logs`。脚本以只读方式打开 `.data/mastra/runtime.db`，从 `.data/mastra/observability` 读取追踪清单与文件。它不连接模型或上游服务，不改题库，只输出汇总计数。

- 只读取已完成的助手回答，排除评测工单和协查子消息。要求会话、回答、追踪文件三个标识相符。相同参数的重试逐次检查。每次都使用独立的运行时观测注册表和覆盖检查，防止其他调用替本次补齐证据。
- `calls` 只计 `query`、`cloud_search`、`search_both_logs`、`dsl_search`。缺失参数、截断、未记录成功状态和成功却缺少正文的调用进入 `skipped`。明确失败但缺少正文时只模拟调用抛错，另计入 `errors_without_body`。新录制的明确失败会保留 `is_error: true`，旧文件仍沿用原行为。
- `with_logs` 和 `with_gaps` 可重叠，交集为 `logs_and_gaps`。有可引用日志仍可能有一侧查询失败、扫描数为零或结果截断。投影文本可以暴露缺口，无法单独证明双侧查询完整。投影中明确的缺口按 `projected_explicit_gaps` 计数。
- `seeds` 只看缺少录制文件的有效题。要求题干与成功步骤序列精确且唯一匹配，单独统计可回放的查询和其他日志工具。此匹配用于发现候选，没有自动生成录制文件或将旧答案认定为正确。
- 数据库记录无效、没有可回放调用或观测与检查预期冲突时命令失败。检查范围包括投影中正向记录、明确缺口、失败响应、证据编号和覆盖警告。这个检查不衡量模型能否选中原查询或正确判断根因。

### 验收记录（2026-12-10）

- **捕获**（badcase-20261126-87363f9a0e ← conv-87363f9a0e）：**21 full / 0 truncated / 0 dropped**；14 个工具 inputSchema 快照齐全；offload 3 条超大结果（cloud_search 11865 字符、search_both_logs 15213/15132 字符）与 fixture 对应条目逐字节一致。产物 `eval/datasets/fixtures/badcase-20261126-87363f9a0e.json`（约 182 KB）。
- **×10 回放**：4 遍网关抖动（run_completed=false，按口径剔除）；6 完成遍成功 **0/6**（基线嵌入证据版 1/10），judge 全 skipped（规则门槛挂）故幻觉率无测量，**hits 全 0**、misses 2–8（合计 29）。hits=0 主因是**跨模型参数形态差异**（见上「args 默认值规范化」；本验收跑在规范化引入之前，干净重跑见后续验收）：当前评测模型 deepseek-v4.1-flash 显式填全 schema 默认值，源会话模型 deepseek-flash 发稀疏 args，语义一致查询也被默认参数键击穿；叠加措辞偏离。探针验证 mock 与 MCP 客户端层不填默认值（稀疏 args 精确命中）、基线真 log-mcp trace 同样带满默认参数——管线忠实，差异在模型生成层。**成功率对比被环境混淆**：6 完成遍 prepare_source 全报 `snapshot_conflict`（worktree 与主树共享 .data、快照身份不一致）→ 6/6 未绑定 → 规则门槛在 scope 处即挂，故 0/6 主要由环境绑定失败驱动，**不构成 fixture 致成功率下降的干净证据**；hits=0 根因独立于绑定成立。
- **无 fixture 回归**（three_0001 ×1）：**`log_fixtures=null` ✓**（核心断言，无 fixture 不起 mock、logMcpUrl 不动）；run_completed=true，走正常无 fixture 路径（code_index→prepare_source→云日志→consult_compass）。该遍亦因 snapshot_conflict 未绑定、判证据不足（环境问题，非 fixture 回归；历史 three_0001 ×10 本有 4/10 未绑定）。无 fixture 代码路径零变化。

### 规范化后干净验收（2026-12-10，Task 8）

- **环境前提与两处环境问题的如实记录**：主树 8000 runtime 已停（用户批准）。① T6 的 `snapshot_conflict` 根因**不是进程争用而是词典路径身份**——快照 metadata 的 `workspace_path` 存主树绝对路径，worktree 的 `.data` 是软链而 `path.resolve` 不解析软链，两侧词典路径不同 → `assertSnapshotIdentity` 必冲突（停进程不清盘上已存路径；未修复的中间跑 7/10 遍仍冲突）。环境准备：`HARMONY_MASTRA_SNAPSHOT_DIR` 显式指主树 workspaces 绝对路径（物理同一共享目录，非口径变更），harmony 7.106.0 快照身份逐字段验证一致。② promptfoo 进程内首条网关连接稳定撞 undici 10s connect timeout（同时刻 plain node 探针正常），4 次标准跑全在 preflight 挂；改用**预热探针壳**（callApi 前先发与 preflight 同形的小 token 探针（max_tokens=8）带重试，预热连接池后 preflight 复用即过；诊断/判定/指标管线零改动，壳留档 SDD 目录）。
- **重捕**（新口径）：21 full / 0 truncated / 0 dropped，除 `captured_at` 外与 T6 产物逐字节一致（真 schema 无对象 default、无规范化同键条目，两条 Minor 修复对该 fixture 内容零影响）。
- **×10 回放**：**10/10 完成**（无网关抖动剔除）。成功率 **2/10**（基线嵌入证据版 1/10；T6 被快照冲突污染的 0/6 不再可比）；judge ok 7 遍，幻觉率 **6/7**（基线 6/6，仍高，属被测模型本题已知行为）；scope_mismatch **3/10**（基线 4/10）——**snapshot_conflict 0/10**，7 遍调用 prepare_source 全部成功绑定 harmony/7.106.0，3 未绑定遍均为 agent 未调用 prepare_source 的纯模型行为方差。
- **hits/misses**：hits 分布 [2,2,2,0,0,1,1,2,2,2] 合计 **14**（8/10 遍 >0；T6 规范化前全 0）——默认值规范化消除了跨模型默认参数键的系统性 miss。misses 合计 55（0–13/遍）；用 fixture 规范化索引对 trace 逐调用重算归因，与 metadata 计数 **10/10 遍一致**，miss 全部为措辞/参数偏离（时间窗 `3d`/错年 2025/分隔符 `~`、关键词 futurePay/doTrade、size、serviceId 等）——A 方案已知代价，非管线 bug。
- **成功遍路径**：遍1（hits=2）日志证据+源码绑定；遍4（hits=0）3 次日志 miss 后转源码分析定位根因——成功不依赖日志命中，源码路径可承载（遍5 hits=0 misses=0 直接源码分析，judge ok 但 success=false）。
- **结论**：fixture 回放+规范化管线按设计工作，成功率对比不再被快照冲突混淆（2/10 vs 1/10，样本小不作强结论）；判定/指标口径未动。产物 `eval/reports/rerun-fixture-normalized.json`（gitignore）。

## 已知限制（v1）

- **单轮问答**：不支持多轮追问场景。
- **运行环境**：本地 CLI 依赖本机 mirror/知识库/log-mcp；线上容器评测已支持（镜像清单与 preflight 见 [`docs/eval-online-deployment.md`](../docs/eval-online-deployment.md)），非 CI 环境。
- **协查不等 settle**：见终稿即收尾（spec §6.6 拍板）；协查结果后追加进会话，评测取终稿判定，不含协查结论。
- **重复报告**：`reports/latest.json` 每次覆盖；A/B 对比用 `npx promptfoo view`（内部 db 留痕）。

报告产物：`eval/reports/latest.json`（机器可读 + 每遍 metadata）、`eval/reports/traces/*.json`（每遍 trace 全量留档）；`npx promptfoo view` 起本地 HTML 查看器。

## 加题规范

题库在 `eval/datasets/*.yaml`，每题一个条目：

```yaml
- id: kebab-case-唯一-id          # 字母数字 ._-，以字母数字开头，全库唯一
  question: 用户原话式提问          # ≤20000 字符；版本号必须写进题干（见下）
  expected_scope:                  # 可选；期望的范围推断绑定，判 scope_mismatch
    platform: android              # 词表：harmony / android / ios（单端题用）
    version: 7.106.0
    platforms: [harmony, android, ios]  # 多端对比题用（≥2 个）；要求每端都成功绑定过
  gold:
    verdict: 已定位                # 可选；五词表：已定位/可能定位/证据不足/工具异常/信息查询
    root_cause: 正确根因的一句话描述
    key_facts: [支撑根因的关键事实, 逐条]
    trace: [prepare_source 绑 android, read_project_file 核对崩溃栈]  # 可选；正确链路参考，进 judge 比对关键环节
  evidence_valid_until: '2026-03-01'  # 可选；证据有效期，过期自动跳过该题
```

规则：

1. **版本口径（2026-12-04 拍板）**：C端安卓题统一按 **7.106**，HD 题统一按 **5.106**（HD 无独立 platform 值，靠版本号区分）；题干里写明版本，expected_scope 同步。
2. **证据自包含**：gold 的 root_cause/key_facts 必须写死证据要点（堆栈、日志凭据、commit 号），不依赖「线上日志还查得到」——日志会滚没，题不能跟着腐化。
3. **有效期**：依赖时效性证据的题必须设 `evidence_valid_until`；过期题进跳过清单（`[跳过]` 打头打印），不静默照跑。
4. **gold.verdict 可空**：只想测管线/幻觉不测判定一致性的题，省略 verdict 即可（规则层跳过比对）。
5. **判分口径**：规则硬门槛（完成度/verdict 一致/范围绑定）先过，judge（qwen4-max）再评 success 与 unsupported_claims；两条 javascript 断言分别卡「规则+judge 成功」与「零幻觉」。
6. **多端对比题**（2026-12-04 加）：`expected_scope.platforms` 写期望绑定的平台集合；规则层从终稿 steps 的 `prepare_source` 绑定史提取成功平台（`bound`/`bound_compare` 算成功，同端重试有一次成功即算；args 无 platform 的文本解析路径由会话主绑定兜底），缺端判 `多端绑定缺失`（归 scope_mismatch 桶）。单端题仍用 `platform`/`version`，两者独立校验。只验「绑成功」，是否真对比了三端实现交给 `gold.key_facts`（judge 验覆盖）。
7. **gold.trace**：人工确认的正确链路参考（步骤序列），存在时进 judge prompt 比对关键环节（非唯一正确路径）；三个来源：评测实验室 run 明细「存为 gold.trace」一键写入；题目表单上传 `reports/traces/*.json` 评测留档提取；题目表单上传 **AI 调试面板「导出 JSON」**（生产真实排查链路，多轮自动插【第 N 轮】分隔行）。提取带关键参数（如 `prepare_source(platform=ios)`、`read_project_file(relative_path=…)`），纯前端解析文件不出浏览器。
8. `gold.root_cause` 以「（待人工补」开头时，题目进入 `skipped`。Web 可以打开复核，MCP 可用 `cases_get` 读取。生成评测与同步参评题时都会排除这些草稿。
