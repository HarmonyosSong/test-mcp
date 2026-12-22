# Agent 端到端索引接入验收报告（2026-12-18）

## 1. 结论摘要

- **真实 Agent 接入已验证**：文本组与索引组均通过 `createRuntimeApp -> ProductStore 独立会话 -> runDiagnosisRound -> DiagnosisAgent.stream` 执行；20 次运行全部完成，无预算退出。
- **发现并修复一个真实接入缺口**：此前 `fast` 无索引模式下 `createLazySourceToolset` 仍静态暴露 `search_code_symbols/get_code_outline/trace_code_path`，且 prompt 仅凭工具名存在就注入导航约束。现已按配置隐藏导航工具并同步 prompt 判定；同时为配对实验增加版本目录索引开关，文本组工具面严格保持为文本检索、源码读取与文件列举。
- **10 道题（5 语言 × 2 题）已冻结**：均为固定版本真实源码回归集，不是独立 holdout；参考答案由源码逐行阅读确认，不取自索引输出。`tasks.json` SHA-256：`593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`。
- **答案正确性与关键调用边**：自动规则两组各 9/10；人工复核确认 `kotlin-permission-callers` 两组的 `scan_not_direct` 是评分同义词覆盖不足导致的误判，实际语义正确，因此两组答案正确性均应为 10/10；关键调用边两组均 10/10。自动分与人工复核记录分文件保留，不回改冻结题库。
- **严格证据引用**：文本组 9/10，索引组 7/10。索引组在 `objc-orientation-callers` 改善了“引用页覆盖源码行”，但在 `java-localcache-write`、`java-sign-static-import`、`objcxx-crash-paths` 出现退化（引用了搜索摘录而非读取页，或完全没有 ev-ID）。
- **成本没有一边倒**：文本组总 billing tokens 832,361（input 809,161 + output 23,200），索引组 821,335（input 799,733 + output 21,602），索引组总体低约 1.3%，但题目间分化明显：4 题更低、6 题更高。主要收益来自 `swift-preparedata-callers`（索引组少 146,087 tokens）与 `swift-setmode-callers`、`arkts-portrait-chain`；主要退化来自 `arkts-keyboard-ambiguity`、`kotlin-photo-filechain`（各多约 5.3 万 tokens）。
- **结构化导航的真实使用情况**：索引组 10 题中只有 5 题实际调用了导航工具（共 7 次：`search_code_symbols` 6 次、`get_code_outline` 1 次、`trace_code_path` **0 次**），另有 1 次 `search_code_index`。调用链追踪工具已可用且既有后端测试覆盖，但本次真实模型在自然题目下没有主动选择 `trace_code_path`；这是下一优先级最高的接入体验问题。

## 2. 实际接入核对与最小修复

### 2.1 已确认的真实路径

- `runtime/src/diagnosis/run-round.ts` 构造 `LazySourceHolder`、按 `conversation.workspace_path` 预绑定快照，并通过 `DiagnosisAgent.stream` 运行主循环。
- `CapabilityMcp.createRepositorySession` 根据 `HARMONY_AGENT_CODE_INDEX_MODE` / `COMMAND` 启动 Repository MCP：
  - `builtin`：暴露 `read_project_file/search_project_text/list_project_files/parse_hilog/load_business_context` 之外，还暴露 `search_code_symbols/get_code_outline/trace_code_path`；
  - `fast` 且无索引命令：只暴露基础文本与读取工具。
- 工具结果经 `ObservationRegistry` 登记为 `ev-ID`；`read_project_file` 记录实际交付区间的 `delivered_end_line`，最终回答中的引用可追溯到读取页。
- `trace_code_path` 的未解析诊断字段、Swift/Java/Kotlin/ArkTS 后端能力和文本回退路径已由现有后端测试及前序节点验证；本次真实 Agent 运行中使用了 `search_code_symbols/get_code_outline/search_code_index`，并在导航为空或不足时实际回退到 `search_project_text`（如 Swift `prepareData` 题）。

### 2.2 本次修复

1. `runtime/src/capabilities/lazy-source.ts`：`createLazySourceToolset(holder, { includeCodeNavigation })`；为 `false` 时直接不注册三个导航代理工具，而不是绑定后返回 unavailable；默认保持 `true` 兼容既有调用。
2. `runtime/src/capabilities/mcp.ts`：新增 `codeIndexConfigured(config)`，统一内置模式/显式命令的判定。
3. `runtime/src/diagnosis/run-round.ts`：新增 `codeNavigationEnabled`（默认 true）和 `codeCatalogEnabled`（默认 true）；前者传给懒源码工具组，后者控制是否挂载 `search_code_index` 目录工具，供配对实验严格隔离文本组工具面。
4. `runtime/src/http/conversations.ts`、`runtime/src/app.ts`、`runtime/src/evaluation/live.ts`：真实 HTTP/live 路径按配置传递导航开关；`/api/meta` 复用 `codeIndexConfigured`。
5. 测试：
   - `runtime/test/lazy-source.test.ts`：无索引配置时隐藏三个导航工具且保留文本工具；默认仍暴露。
   - `runtime/test/single-loop-round.test.ts`：只有文本工具时 prompt 不包含“代码导航工具约束”。
   - `runtime/test/capability-session.test.ts`：`codeIndexConfigured` 判定；`includeCodeCatalog:false` 不调用代码目录会话。
   - 聚焦运行时测试 86 passed；`tsc --noEmit` 通过；新增评分器测试 3 passed。

## 3. 冻结题库与源码

- 冻结目录：`experiments/agent_e2e/dataset/`
- 冻结文件：`sources/<lang>/...`、`tasks.json`；逐文件 SHA-256、行数、仓库/commit/ref 元数据均在 `tasks.json.groups`。
- 源码来源与限制：
  - ArkTS：`registry-87be3c995a823343daae`，`peiyou_xueersi_harmony/xesapp@0a85dc81...`，ref `7.105.0`，4 文件；
  - Kotlin：`registry-0aa37cc40023de720ee6`，`peiyou_xueersiapp_XesApp/xesApp_Pad_Android@1dca7be0...`，ref `V5.105.0-2608-CUSTOM`，5 文件；
  - Java：复用 Java 固定回归快照 5 文件，commit `595d4758...`；该快照已参与前序节点开发，只能作为回归集；
  - Swift：复用 Swift 固定回归快照 11 文件，commit `fb589b1e...`；同一快照已参与前序节点开发，只能作为回归集；
  - Objective-C/Objective-C++：`XesAppBusinessServiceCode@bf792161...`（8 文件）与 `XesAppConfigKitCode@d55d6e0c...`（2 文件：`.mm/.h`）。
- 题目覆盖：跨文件两跳、调用者枚举、静态导入、多调用方、歧义/不确定性、未解析/裸调用回读、ObjC++ 分支路径；每题保存 `reference_answer`、`reference_evidence`（路径+行号）、关键边与答案检查项。

## 4. 运行配置

- 运行器：`experiments/agent_e2e/run_agent_e2e.ts`
- 模型（仅记录非敏感状态）：`OpenAI / deepseek-v4.1-flash`，`compatibility_mode=standard`。
- 两组相同：冻结源码、题目、模型、`investigationBudget.maxSeconds=180`、`maxRemoteCalls=0`、`historyBudgetChars` 默认值、上下文淘汰默认配置、同一运行器与评分规则；每题独立 `ConversationRecord`。
- 两组不同：
  - 文本组：`codeIndexMode=fast`、`codeIndexCommand=''`、`codeNavigationEnabled=false`、`codeCatalogEnabled=false`；实际工具面 `search_project_text / read_project_file / list_project_files`。
  - 索引组：`codeIndexMode=builtin`、`codeNavigationEnabled=true`、`codeCatalogEnabled=true`；实际工具面在上述基础上增加内置 AST/调用导航（及 `search_code_index`）。
- 原始轨迹：`experiments/agent_e2e/raw/2026-12-18/text/` 与 `.../index/`，每题一个 JSON（pseudo 拼接文本增量、完整 ToolEvent、最终回答、tokens、耗时、evidence_state、investigation；`index.json` 为清单）。
- 评分：`experiments/agent_e2e/score_agent_e2e.py`；评分 JSON：`experiments/agent_e2e/scores-2026-12-18.json`。
- 指标口径：`billing_tokens = input_tokens + output_tokens`（未按 cacheRead 扣费折算；input_tokens 为各步骤累计输入）；`read_pages` 为已登记的 `read_project_file` 读取页数，不等同于工具调用次数；`evidence_all_cited_and_read` 要求参考答案每个证据行都被最终回答实际引用的 `read_project_file` 观测页覆盖，搜索摘录不算读取页。

## 5. 汇总指标

| 指标 | 文本组 | 索引组 | 差值（索引-文本） |
|---|---:|---:|---:|
| 完成任务 | 10/10 | 10/10 | 0 |
| 自动答案正确 | 9/10 | 9/10 | 0 |
| 人工复核答案正确 | 10/10 | 10/10 | 0 |
| 关键边全部命中 | 10/10 | 10/10 | 0 |
| 严格证据引用+回读 | 9/10 | 7/10 | -2 |
| 预算退出 | 0 | 0 | 0 |
| 总 tool calls | 92 | 90 | -2 |
| 导航工具调用 | 0 | 7（`search_code_symbols`6、`get_code_outline`1、`trace_code_path`0） | +7 |
| `search_code_index` 调用 | 0 | 1 | +1 |
| `read_project_file` 调用 | 48 | 38 | -10 |
| 登记读取页数 | 40 | 35 | -5 |
| 总 input tokens | 809,161 | 799,733 | -9,428 |
| 总 output tokens | 23,200 | 21,602 | -1,598 |
| 总 billing tokens | 832,361 | 821,335 | -11,026 (-1.3%) |
| 总耗时 (ms) | 200,241 | 186,519 | -13,722 (-6.9%) |

## 6. 逐题结果

（正确/边/证据列均为 `文本 / 索引`；tokens 为 billing tokens；工具列为实际 ToolEvent 计数。）

| task_id | 语言 | 维度 | 正确 | 关键边 | 严格证据 | billing tokens | 耗时 ms | 工具（文本 / 索引） |
|---|---|---|---|---|---|---|---|---:|---|
| arkts-keyboard-ambiguity | arkts | ambiguity_uncertainty | 是/是 | 是/是 | 是/是 | 35,429 / 88,258 | 14,100 / 19,433 | `search_project_text`4+`read`1 / `search_project_text`10+`read`1 |
| arkts-portrait-chain | arkts | cross_file_two_hop | 是/是 | 是/是 | 是/是 | 66,719 / 54,601 | 17,189 / 15,033 | `search_project_text`3+`read`7 / `search_code_index`1+`search_project_text`2+`read`2 |
| java-localcache-write | java | cross_file_two_hop | 是/是 | 是/是 | 是/否 | 90,629 / 88,759 | 23,943 / 25,367 | `search_project_text`5+`read`5+`list`2 / `search_project_text`5+`search_code_symbols`1+`read`3+`list`1 |
| java-sign-static-import | java | static_import_crossfile | 是/是 | 是/是 | 是/否 | 59,553 / 73,963 | 17,403 / 19,014 | `search_project_text`5+`read`2+`list`1 / `search_project_text`4+`read`4+`list`1 |
| kotlin-permission-callers | kotlin | multi_caller_ambiguity | 自动否、复核是 / 同左 | 是/是 | 是/是 | 57,614 / 59,447 | 18,981 / 17,278 | `search_project_text`4+`read`4 / 同 |
| kotlin-photo-filechain | kotlin | cross_file_two_hop | 是/是 | 是/是 | 是/是 | 81,897 / 134,681 | 24,030 / 22,033 | `search_project_text`4+`read`4 / `search_code_symbols`2+`search_project_text`3+`read`7 |
| objc-orientation-callers | objc | multi_caller_crossfile | 是/是 | 是/是 | 否/是 | 56,094 / 82,332 | 16,197 / 17,992 | `search_project_text`2+`read`6 / `search_code_symbols`1+`search_project_text`5+`read`6+`get_code_outline`1 |
| objcxx-crash-paths | objc | objcxx_branching_and_negative | 是/是 | 是/是 | 是/否 | 23,348 / 29,667 | 12,948 / 12,881 | `search_project_text`1+`list`1+`read`1 / 同 |
| swift-preparedata-callers | swift | unresolved_and_source_readback | 是/是 | 是/是 | 是/是 | 303,107 / 157,020 | 36,916 / 21,369 | `search_project_text`6+`read`14+`list`2 / `search_code_symbols`1+`search_project_text`5+`read`7 |
| swift-setmode-callers | swift | callers_and_dispatch_ambiguity | 是/是 | 是/是 | 是/是 | 57,971 / 52,607 | 18,534 / 16,119 | `search_project_text`3+`read`4+`list`1 / `search_code_symbols`1+`search_project_text`2+`read`3 |

## 7. 发现与分析

### 7.1 结构化导航何时看起来值得使用

- **精确方法名 + 调用者枚举/目标定位**：`swift-setmode-callers` 索引组 token 少 5,364、耗时少 2.4 秒，证据覆盖不降；但该组唯一一次 `search_code_symbols` 查询的是类名 `XesAppSettingViewController`，结果为空，随后仍靠文本检索完成——因此这次节省不能归因于导航命中，而更多来自模型当次探索路径较短，需要重复实验才能分离模型波动。
- **缩小阅读范围、减少上下文膨胀**：`swift-preparedata-callers` 索引组少 146,087 tokens、少 15.5 秒、读取页从 10 降到 6；但索引组自己的回答也承认 `search_code_symbols` 只返回定义（134 行），没有返回调用点；调用点 74/120/124 最终由全文检索+读取补齐。这是一条明确边界：当前 `search_code_symbols` 是 callable 符号搜索，不是调用者搜索；调用者应使用 `trace_code_path`，模型没有主动使用。
- **多调用方 + 跨文件证据要求**：`objc-orientation-callers` 索引组调用了 1 次 symbol search + 1 次 outline，严格证据从文本组的“否”变为“是”，但 token 增加 26,238。若任务是“必须列全调用者并给出可核对引用”，多花的成本换取了更完整的引用页；但并非所有任务都值得。
- **不推荐的结构化场景**：类名/类型名查询 `search_code_symbols`（如 `TakePictureActivity`、`LocalCache`、`XesAppSettingViewController`）返回空（`projection=callables_only`），随后模型仍回到文本搜索，造成额外往返。`kotlin-photo-filechain` 索引组多 52,784 tokens、`java-sign-static-import` 多 14,410 tokens，均没有对应正确性收益；`arkts-keyboard-ambiguity` 索引组多次文本搜索重试，多 52,829 tokens，属于纯退化。

### 7.2 证据与引用退化

- `text/objc-orientation-callers` 实际读过 `XCLScanEngine.m:120-185`（覆盖 165 行），但最终只引用了搜索结果 `ev-0e60...`（行 165）而不是读取页 `ev-f6c7...`；严格口径判否，报告保留“读过但未引用读取页”的区别。
- `index/java-localcache-write`、`index/java-sign-static-import` 同样存在：读页已完成但最终引用搜索摘录；`index/objcxx-crash-paths` 的 `判定：信息查询` 回答没有任何 ev-ID（最终校验器允许信息查询无引用，但评分器按证据要求判否）。这类退化不是索引工具本身造成，而是最终回答引用纪律不稳定；后续应在 Agent 收尾提示/校验中把“实现/代码问题必须引用实际读取页”前置，而不是放任模型只引搜索摘录。
- `kotlin-permission-callers` 的自动误判来自规则词表未覆盖“只负责申请权限、不打开扫码页”等表述；冻结题库不改，`manual-review-2026-12-18.json` 记录了人工复核和原文引用，两组同口径，不影响配对方向。

### 7.3 接入体验缺口（未在本轮继续改产品）

1. **模型不选择 `trace_code_path`**：20 次真实运行中 0 次调用。工具描述已写明从 outline/symbol search 取 qn，但模型在自然任务下更倾向 `search_code_symbols`/`search_project_text`。下一步应先把“找调用者用 `trace_code_path`、`search_code_symbols` 只找 callable 定义且不返回调用者”写入简洁约束，再重跑同一冻结集；本轮不改 prompt，以免改变已冻结实验条件。
2. **`search_code_symbols` 对类名返回空**：模型不会自动改用方法名；属于查询语义提示不足，而不是后端错误。可在工具描述中明确 `query` 应传可调用符号名。
3. **索引调用结果中的 parse_errors 可见但未影响回退**：`objc-orientation-callers` 的 `search_code_symbols` 结果含 `parse_errors:1`，`get_code_outline` 对 `XCLScanEngine.m` 返回空行；模型按回退文本搜索完成。后续若要提升 ObjC 导航，应针对该语法缺口做专门任务，不在本轮扩边界。

## 8. 待办优先级

- **P0（阻塞后续质量判断）**：决定是否把“调用链/调用者问题必须明确尝试 `trace_code_path`，且最终实现类回答必须引用读取页 ev-ID”写入系统/收尾约束；改后需用同一冻结集重跑两组，当前结果保留为基线。
- **P1**：改进导航工具描述中的 callable 查询语义与 `search_code_symbols` 不返回调用者的说明；降低模型对类名查询的空转。
- **P1**：收敛“信息查询无引用”的校验空白，至少在评分/提示层强制关键结论引用实际 `read_project_file` 页；防止严格证据退化扩大。
- **P2**：Objective-C 解析失败路径（`XesAppBusinessService` 某些 `.m`）单独审计；本轮不扩展语法边界。
- **P2**：把 10 题冻结集作为回归基线持续复用；不称为独立 holdout，不据此外推普遍提升。

## 9. 交付物与验证

- 运行器：`experiments/agent_e2e/run_agent_e2e.ts`
- 评分器及测试：`experiments/agent_e2e/score_agent_e2e.py`、`experiments/agent_e2e/tests/test_score_agent_e2e.py`（3 passed）
- 冻结题库：`experiments/agent_e2e/dataset/tasks.json`、`dataset/sources/`
- 原始轨迹：`experiments/agent_e2e/raw/2026-12-18/{text,index}/`
- 自动评分 JSON：`experiments/agent_e2e/scores-2026-12-18.json`
- 人工复核记录：`experiments/agent_e2e/manual-review-2026-12-18.json`
- 运行时修改：`runtime/src/capabilities/lazy-source.ts`、`mcp.ts`、`session.ts`、`diagnosis/run-round.ts`、`http/conversations.ts`、`app.ts`、`evaluation/live.ts` 及对应 3 个测试文件。
- 验证：运行时聚焦测试 86 passed；`tsc --noEmit` 通过；runtime 全量 1167 项中 1166 passed、1 项因当前 shell 继承 `VIRTUAL_ENV=log-mcp/.venv` 的环境警告失败，使用 `env -u VIRTUAL_ENV` 单独复跑该文件 5/5 passed（与本节点修改无关）；评分器 pytest 3 passed。
- 本节点未提交 Git commit，历史材料未修改。
