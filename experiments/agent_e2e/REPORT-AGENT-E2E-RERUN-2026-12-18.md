# Agent 端到端评测修复与重跑报告（v2，2026-12-18）

## 1. 结论与边界

- 审核报告 `review-2026-12-18/REVIEW.md` 的三项 P1 已修复：多仓库来源绑定、完整工具请求/响应轨迹、关键词筛查与语义复核分离。
- 旧冻结题库、35 个冻结源码、旧运行、旧评分、旧报告和旧人工复核全部保留未改；审核时记录的 65 个受保护文件哈希复算一致。
- 保持同一模型（`OpenAI / deepseek-v4.1-flash`）、同预算（180 秒，`maxRemoteCalls=0`）和同 10 道题；在新目录重跑文本组与索引组各 10 次，共 20 次独立真实会话，全部完成、无预算退出。
- 新评分协议 v2 的结论：文本组语义正确 10/10、索引组语义正确 9/10；两组关键关系、必需调用点、分支映射均 10/10；两组来源正确性均 10/10；文本组严格引用读取覆盖 9/10，索引组 10/10。索引组新发现的语义错误是 `swift-setmode-callers` 将 12 处调用写成“共 13 处 / 9 次 arrow”。
- 本节点仍使用固定版本回归集，不是独立 holdout；仍不扩展 AST 后端，也不要求每题调用 `trace_code_path`。

## 2. 三项 P1 的修复

### 2.1 多仓库来源绑定（P1-1）

- 新增 `protocol-v2/source-provenance.json`，逐文件映射仓库 ID、仓库名、ref、commit、角色和挂载路径：
  - Objective-C 主仓 `XesAppBusinessServiceCode@bf792161...` 作为 shell，`mount_path=""`，8 个文件；
  - `XesAppConfigKitCode@d55d6e0c...` 作为 component，`mount_path="components/XesAppConfigKitCode"`，2 个文件（`.mm/.h`）。
- 新运行器为每个语言组构建隔离的组合工作区，按挂载路径复制冻结文件；会话的 `source_repositories` 携带两个仓库的完整身份。
- 新运行中 `XesAppCrashTestViewController.mm` 的实际读取页：
  - 工作区路径：`components/XesAppConfigKitCode/XesAppConfigKit/NetworkHost/Controller/XesAppCrashTestViewController.mm:1`
  - `source_context.repository_id = registry-3c1af8bae32693799aed`
  - `source_context.resolved_commit = d55d6e0cdede607a1289fd9ddae9dfff820ebed7`
  - `source_context.path = XesAppConfigKit/NetworkHost/Controller/XesAppCrashTestViewController.mm`
  - 文本组与索引组一致；新答案正文也写明 `XesAppConfigKitCode` 及正确 commit（索引组写组件归属）。
- v2 评分要求证据页同时匹配工作区路径、仓库 ID、commit、仓库相对路径和实际交付行范围；负例测试覆盖把来源改为错误仓库/全零 commit 必须判否。旧基线 `objcxx-crash-paths` 两组的错误来源已保留在旧运行和旧复核中，未修改旧 JSON。

### 2.2 完整工具轨迹（P1-2）

- 在真实 Agent 工具执行边界新增可选 `ToolTraceEntry` 回调（`runtime/src/diagnosis/agent.ts` + `run-round.ts`）：
  - `request`：完整 `call_id`、工具名、完整 `arguments` 对象、时间；
  - `response`：完整 `call_id`、状态（completed/failed）、未截断的 `result`、可选 `error`、耗时；
  - 覆盖正常模型工具调用、预检查工具调用，以及未收到结果/中断时的关闭记录。
- 运行器 v2 把完整轨迹写入每题 `tool_traces`，同时保留界面用的 500 字 `steps` 摘要；`run-round` 回调经过现有脱敏入口。
- 新 20 次运行的完整轨迹统计：

| 组别 | 工具调用 | 完整 request/response 配对 | 完整 result 字符数 | 旧的截断摘要条目（仍保留，不作复查原文） |
|---|---:|---:|---:|---:|
| 文本 | 101 | 101/101 | 310,403 | 87（仅摘要字段，完整版在同题 `tool_traces`） |
| 索引 | 75 | 75/75 | 234,574 | 61（同上） |

- 新运行中每一对请求/响应的 `call_id` 匹配 `steps`，`full_tool_trace_valid` 两组各 10/10；旧基线的 157 条截断问题仍保存在旧目录，按要求未编辑旧 JSON。

### 2.3 评分假阳性与语义复核（P1-3）

- 新增版本化评分协议 `protocol-v2/PROTOCOL.md`、`requirements.json` 和评分器 `score_agent_e2e_v2.py`，绑定原 `tasks.json` SHA-256 `593ed6ce...`：
  - `keyword_screen` 只记录关键词命中，明确 `informational_only=true`，不参与 `answer_correct`、边命中或任何语义汇总；
  - 语义结论来自逐份人工复核，复核必须绑定答案文本 SHA-256、逐项覆盖 relation/call_site/branch，状态分为正确/缺失/错误/方向错误/无依据等；
  - `declared_answer_correct` 与结构化字段计算矛盾时直接拒绝评分文件；
  - 关键词堆砌、反向边、否定边、错误分支、漏掉必需调用点、答案哈希不符、来源错误、输出目录拒绝覆盖等负例均有测试；新增 `test_score_agent_e2e_v2.py` 与旧测试合计 13 passed。
- 旧 20 份答案已按同一 v2 结构化要求补做语义复核，结果 `protocol-v2/reviews-old-answers-2026-12-18.json`：
  - 旧文本组语义 10/10、旧索引组 9/10；
  - 旧索引组 `swift-setmode-callers` 判为语义不正确：虽声称讨论了动态派发，却断言“在本快照范围内，不存在覆盖实现，实际执行的就是 62-86 行这一份实现”，并对 `public/open/@objc` 覆写规则表述混淆；
  - 旧 `objcxx-crash-paths` 两组来源均判错（旧运行绑定到主仓 commit）；旧严格引用覆盖按正确 provenance 复核为文本 8/10、索引 7/10。
  - 旧基线复核汇总见 `scores-v2-legacy-review-2026-12-18.json`。

### 2.4 可复现性保护

- **配置一致性**：v2 评分器强制校验 20 份运行模型字段完全相同、预算完全相同、上下文淘汰/历史预算/远程调用上限相同；文本组必须 `fast + navigation=false`，索引组必须 `builtin + navigation=true`，两组均 `code_catalog_enabled=false`；若改模型、改预算 900 秒或开启文本组导航会直接报错。
- **指纹**：运行产物记录 runner、数据集、协议文件（PROTOCOL/provenance/requirements/scorer）以及 14 个相关运行时源码文件 SHA-256；评分器复核这些指纹与当前文件一致。
- **冻结源码前后校验**：v2 运行器运行前后各核对一次 35 个文件 SHA-256 和五组 manifest，全部通过；每题记录 `frozen_sources_verified_before/after=true`。
- **拒绝覆盖**：输出目录非空时运行器立即失败；已实际执行验证：对 `/tmp/agent-e2e-v2-overwrite` 返回“输出目录已存在运行文件，拒绝覆盖”并以 exit 1 结束。
- **隔离生产代码目录索引**：两组均关闭 `code_catalog_enabled`，索引组只启用内置 AST/调用导航；索引缓存目录指向临时目录；实际工具面无 `search_code_index` 调用。

## 3. 新运行方法与工具面

- 冻结题库/源码未改：`dataset/tasks.json` SHA-256 `593ed6cee56a97f4736bdc53bab0f721da34da0ff60697d31d43dc073268c195`；35 个冻结文件哈希复算通过。
- 运行命令（每组在新目录执行，不覆盖旧目录）：
  - `runtime/node_modules/.bin/tsx experiments/agent_e2e/run_agent_e2e_v2.ts --group text --output experiments/agent_e2e/raw/2026-12-18-rerun-v2/text --budget-seconds 180`
  - `runtime/node_modules/.bin/tsx experiments/agent_e2e/run_agent_e2e_v2.ts --group index --output experiments/agent_e2e/raw/2026-12-18-rerun-v2/index --budget-seconds 180`
- 原始轨迹目录：
  - `experiments/agent_e2e/raw/2026-12-18-rerun-v2/text/`（10 题 + `index.json`）
  - `experiments/agent_e2e/raw/2026-12-18-rerun-v2/index/`（10 题 + `index.json`）
- 新运行结果中：
  - 文本组实际工具：`search_project_text`48、`read_project_file`45、`list_project_files`6、`load_skill`1、`record_investigation`1；无导航/目录索引工具。
  - 索引组实际工具：`search_project_text`35、`read_project_file`27、`search_code_symbols`5、`list_project_files`6、`load_skill`2；无 `trace_code_path`（保持自然使用，未强制）、无目录索引工具。

## 4. 新评分结果（v2）

### 4.1 总体

| 指标 | 文本组 | 索引组 |
|---|---:|---:|
| 完成 | 10/10 | 10/10 |
| 预算退出 | 0 | 0 |
| 语义正确（结构化复核） | **10/10** | **9/10** |
| 关键关系全正确 | 10/10 | 10/10 |
| 必需调用点全正确 | 10/10 | 10/10 |
| 分支映射全正确 | 10/10 | 10/10 |
| 不确定性要求达标 | 10/10 | 10/10 |
| 来源正确性（复核 + 自动来源绑定） | 10/10 | 10/10 |
| 严格引用+回读+来源覆盖 | **9/10** | **10/10** |
| 完整工具轨迹有效 | 10/10 | 10/10 |
| 工具调用 | 101 | 75 |
| 导航调用（`search_code_symbols`） | 0 | 5 |
| `read_project_file` 调用 / 登记页 | 45 / 39 | 27 / 26 |
| 输入 tokens | 861,047 | 596,359 |
| 输出 tokens | 24,219 | 19,726 |
| 总 billing tokens | 885,266 | 616,085 |
| 总耗时 ms | 197,565 | 177,850 |
| 关键词筛查命中数（仅诊断，不作结论） | 8/10 | 9/10 |

注：新运行中索引组 Token 明显低于文本组，但这是单次 10 题配对的观测值；模型在同题上的探索路径波动很大（同一模型旧运行与新运行差异就很大），**不能据此宣称普遍成本优势**。

### 4.2 逐题

| task_id | 语言 | 语义（文本/索引） | 来源（文本/索引） | 引用覆盖（文本/索引） | 轨迹有效 | billing tokens（文本/索引） | 耗时 ms（文本/索引） | 工具/导航（文本 → 索引） |
|---|---|---|---|---|---|---|---|---|
| arkts-portrait-chain | arkts | 是/是 | 是/是 | 是/是 | 是/是 | 42,752 / 50,871 | 13,660 / 13,660 | 文本检索3+读2 → 文本检索3+读2（0 nav） |
| arkts-keyboard-ambiguity | arkts | 是/是 | 是/是 | 是/是 | 是/是 | 73,279 / 59,558 | 22,332 / 17,241 | 检索8+读4 → symbol1+检索5+读1+list1（1 nav） |
| kotlin-photo-filechain | kotlin | 是/是 | 是/是 | 是/是 | 是/是 | 65,411 / 40,454 | 27,643 / 15,443 | 检索2+读6 → symbol2+检索2+读2（2 nav） |
| kotlin-permission-callers | kotlin | 是/是* | 是/是 | 是/是 | 是/是 | 36,916 / 52,522 | 14,522 / 16,306 | 检索3+读3 → 检索5+读3（索引含 1 条轻微超出来源范围推断） |
| java-localcache-write | java | 是*/是 | 是/是 | 是/是 | 是/是 | 91,674 / 76,780 | 23,945 / 22,613 | 检索9+读4+list2 → symbol1+检索5+读3+list1（1 nav） |
| java-sign-static-import | java | 是/是 | 是/是 | 是/是 | 是/是 | 61,748 / 102,074 | 19,714 / 24,633 | 检索4+读2+list1+load_skill1+record1 → 检索7+读2+list2（0 nav） |
| swift-setmode-callers | swift | 是/**否** | 是/是 | 是/是 | 是/是 | 123,938 / 79,341 | 19,660 / 21,786 | 检索7+读3+list1 → 检索3+读4+list2（0 nav） |
| swift-preparedata-callers | swift | 是/是 | 是/是 | 是/是 | 是/是 | 302,070 / 76,674 | 29,531 / 17,171 | 检索6+读15+list1 → symbol1+检索1+读4+load_skill1（1 nav） |
| objc-orientation-callers | objc | 是/是 | 是/是 | **否**/是 | 是/是 | 63,005 / 46,973 | 14,816 / 14,529 | 检索5+读5 → 检索2+读5+load_skill1（0 nav） |
| objcxx-crash-paths | objc | 是/是 | 是/是 | 是/是 | 是/是 | 24,473 / 30,838 | 11,742 / 14,468 | 检索1+读1+list1 → 检索2+读1（0 nav） |

`*` 为有轻微问题但不改变语义结论：文本组 `java-localcache-write` 有路径拼写 `unicenter`；索引组 `kotlin-permission-callers` 对外部权限库默认弹窗/跳设置作了超出快照的轻度推断（后文又承认未核实）。

### 4.3 旧基线与新运行对比（保留旧问题，不混淆口径）

- 旧基线按审核后 v2 复核协议重评：
  - 语义：文本 10/10、索引 9/10（旧索引 swift-setmode 过度断言实际执行实现）；
  - 来源：两组各 9/10（`objcxx-crash-paths` 旧运行两组均错绑到 `bf792161...`）；
  - 严格引用覆盖（按正确 provenance）：文本 8/10、索引 7/10；
  - 旧运行存在 157/182 条工具响应只有截断摘要，不能作为完整复查依据。
- 新运行修复后的主要差别：
  - `objcxx-crash-paths` 两组来源均正确，读取页 `source_context` 为 `registry-3c1af8... / d55d6e0c...`；新答案也引用正确 commit。
  - 全部工具请求/响应完整保存并可配对（176 对）。
  - 语义结论由结构化复核产生；新索引组 `swift-setmode-callers` 仍出现事实错误：把 12 处调用写成“共 13 处 / 9 次 arrow”，表格内容正确但总结错误，因此新索引组语义为 9/10。该错误在旧基线中不存在（旧文本组也未出现）；保留为失败。
  - 新文本组 `objc-orientation-callers` 内容正确但未引用任何 ev-ID，严格引用读取覆盖判否；新索引组该题通过。
  - 新运行导航调用 5 次均为 `search_code_symbols`（4 题使用），`trace_code_path` 仍为 0；自然使用策略保持不变。

## 5. 逐题语义发现与待办

- **保留的新失败**：`swift-setmode-callers`（索引组）把“总共 12 处、8 arrow/3 switch/1 default”写成“13 处、9 arrow”，尽管逐行表格齐全；语义判定为 false，评分 JSON 和复核 JSON 均记录 material issue。后续可选对“枚举计数”加专门校验，但本轮不修改冻结题库或强制模型。
- **保留的旧失败**：旧 `swift-setmode-callers` 索引组“实际执行的就是 62-86 行实现”及 `public/open/@objc` 混用；旧 `objcxx-crash-paths` 两组错误仓库 commit；旧文本 `objc-orientation-callers` 搜索摘录代替读取页。均未被覆盖或删除。
- **来源与引用纪律**：新运行所有 20 份答案来源均正确；但文本组 `objc-orientation-callers` 零 ev-ID 引用，说明“答案内容正确”与“引用读取页覆盖”必须继续分开报告。后续若要把引用纳入硬门禁，应在前置校验或收尾提示中处理，不能只在评分器里掩盖。
- **导航使用**：`search_code_symbols` 5 次均为 callable 符号查询；`trace_code_path` 0 次。保持不强制每题 trace；后续如需提升调用链使用率，应单独做有目标的可用性改进并另设实验。
- **关键词筛查**：新文本组关键词筛查 8/10 而语义 10/10；新索引组关键词筛查 9/10 而语义 9/10 但命中原因并非语义判断（`swift-setmode` 关键词命中却语义错误）。这直接证明关键词不能替代语义复核。

## 6. 验证与交付物

- 运行时：`env -u VIRTUAL_ENV npm test` → **1168 passed, 0 failed**；`tsc --noEmit` 通过；聚焦测试 87 passed。
- 评分器测试：`env -u VIRTUAL_ENV python3 -I -m pytest -q experiments/agent_e2e/tests/test_score_agent_e2e.py experiments/agent_e2e/tests/test_score_agent_e2e_v2.py` → **13 passed**。
- 旧交付保护：审核记录的 65 个受保护文件哈希复算全部一致（0 changed）；旧 raw/scores/report/dataset/manual-review/runner/scorer 均未修改。
- `git diff --check` 通过；未提交 Git commit。

主要新增/修改：

- 运行时修复：`runtime/src/diagnosis/agent.ts`、`run-round.ts`（完整工具轨迹回调）；`runtime/src/capabilities/{lazy-source,mcp,session}.ts`、`http/conversations.ts`、`app.ts`、`evaluation/live.ts`（工具面与配置隔离）；对应测试 `runtime/test/{single-loop-round,lazy-source,capability-session}.test.ts`。
- v2 运行器：`experiments/agent_e2e/run_agent_e2e_v2.ts`
- v2 评分协议/要求/来源映射：`experiments/agent_e2e/protocol-v2/{PROTOCOL.md,requirements.json,source-provenance.json}`
- v2 语义复核：`experiments/agent_e2e/protocol-v2/reviews-old-answers-2026-12-18.json`、`reviews-rerun-v2-2026-12-18.json`
- v2 评分器与测试：`experiments/agent_e2e/score_agent_e2e_v2.py`、`score_legacy_answers_v2.py`、`experiments/agent_e2e/tests/test_score_agent_e2e_v2.py`
- v2 评分 JSON：`experiments/agent_e2e/scores-v2-2026-12-18.json`、`scores-v2-legacy-review-2026-12-18.json`
- 新原始轨迹：`experiments/agent_e2e/raw/2026-12-18-rerun-v2/{text,index}/`
- 协议/源码指纹：`dataset/tasks.json` = `593ed6ce...`；`source-provenance.json` = `6a80b11c...`；`requirements.json` = `613ef405...`；新评分 JSON = `4abc6ac8...`。
