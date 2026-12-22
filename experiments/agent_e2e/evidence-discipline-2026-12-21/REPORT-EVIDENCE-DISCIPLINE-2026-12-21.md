# 单端源码证据纪律校验交付报告（2026-12-21）

## 1. 交付摘要

按“先设计与测试矩阵，再 TDD、离线回放、最小 runtime 改动”的顺序完成单端源码 `info_lookup` 读取页引用校验：

- 设计文档：[2026-12-21-single-source-read-citation-design.md](../../../docs/superpowers/specs/2026-12-21-single-source-read-citation-design.md)
- Runtime 改动：`runtime/src/diagnosis/final-answer-validator.ts`
- 测试改动：`runtime/test/final-answer-validator.test.ts`（新增 12 个校验器用例，文件共 55 个用例）
- 离线回放：`replay_expanded_answers.ts`、`replay-results.json`
- 回放结果测试：`tests/test_evidence_discipline_replay.py`（2 passed）

校验只在以下条件同时满足时启用：`verdict === 'info_lookup'`、问题含源码实现/调用点/调用链/分支行为语义词、单端问题、非多端对照、非现有调用者发现流程。普通信息查询、多端流程、调用者流程、非 `info_lookup` 和缺省 `question` 均豁免。

## 2. 变更内容

### 2.1 触发与豁免

在 `final-answer-validator.ts` 增加内部 `singleSourceReadCitationIssue`：

- 仅在 `info_lookup` 且 `question` 命中 `SOURCE_QUESTION`（实现、源码、逻辑、调用链/调用点/调用方、跨文件、分支、如何控制/判断/获取、显隐、约束、持久化、序列化、返回什么等）时运行；
- 以下情况直接豁免：
  - `mentionedPlatforms(question).size >= 2`（多端问题）；
  - 传入 `platformReferences`（多端对照）；
  - `scope.compare_sources` 非空；
  - 传入 `callerDiscovery`（现有多端/调用者发现流程）；
  - `question` 缺省、非 `info_lookup`、普通信息查询无语义词；
  - fenced code 内的 `ev-ID` 按既有 `citationIds` 口径不计入引用。

### 2.2 读取页校验规则

1. 从 `observations`（扩展可选 `entries` 以读取未引用观测；传入 `ObservationRegistry` 时本来就有 `entries`）收集与当前 `scope` 相关的 `kind=source`、`source=mcp:read_project_file`、有 `location` 的读取页。
2. 必须至少引用一个相关读取页：
   - 只引用 `mcp:search_project_text` 命中 → 打回并提示搜索命中只能定位候选，需回读源码引用读取页；
   - 有读取页但答案一个都没引用 → 打回并列出可引用读取页；
   - 没有任何读取页 → 打回并提示先调用 `read_project_file`。
3. 按 `location` 去掉行号分组读取页，取文件名去扩展名 `stem`（长度 ≥3 且按标识符边界匹配，避免 `CacheUtil` 误匹配 `AppCacheUtil`）。若答案正文（剥离代码块）或用户问题提到该 `stem`，则该文件任意读取页必须被引用；否则打回并列出缺失文件与可引用读取页 ID。
4. 范围不匹配的读取页不计为有效读取页（既有范围不匹配校验优先返回）；同范围内只引用无关文件读取页且目标文件被提及但未引用时，由第 3 条拦截。

### 2.3 调用位置

新校验放在 `validateFinalAnswer` 解析判定锚点之后、其他校验之前；未改动 `agent.ts`、`run-round.ts` 或工具协议，`FinalAnswerValidationContext` 不新增必填字段。`observations` 参数类型增加可选的 `entries`（`ObservationRegistry` 既有公开属性），旧调用/测试保持兼容。

## 3. 测试矩阵与结果

| 编号 | 测试用例 | 结果 |
|---|---|---|
| T1 | 单端实现问题，有读取页但无引用 | 打回，反馈缺少读取页 |
| T2 | 单端问题只引用搜索命中 | 打回，反馈搜索不能代替读取页 |
| T3 | 单端问题引用有效读取页 | 通过 |
| T4a | 提及已读目标文件，只引用同范围无关文件读取页 | 打回并指出目标文件 |
| T4b | 引用范围不匹配的读取页 | 打回（范围/读取页校验） |
| T5 | 引用搜索命中加无关读取页、漏目标读取页 | 打回 |
| T6 | 多个已读文件提及但只引用其中一个 | 打回并指出缺失文件 |
| T7 | 读取页与搜索命中同时存在且引用读取页 | 通过 |
| T8 | 读取页 ID 仅在 fenced code 中 | 打回（不算引用） |
| T9 | `CacheUtil` 仅作为 `AppCacheUtil` 子串出现 | 通过，不误触发 |
| T10 | 普通信息查询（学员/登录设备/平台/设备型号） | 全部通过，不受影响 |
| T11 | 多端问题、`platformReferences`、`compare_sources`、`callerDiscovery` | 全部不触发新规则、保持通过 |
| T12 | 缺省 `question` 的旧调用 | 通过，向后兼容 |

相关验证命令与实际结果：

- `node --import tsx --test test/final-answer-validator.test.ts` → **55 passed**（含新增 12 个用例，全绿）。
- 相关流程测试：`final-answer-validator.test.ts`、`caller-discovery.test.ts`、`call-site-references.test.ts`、`source-binding.test.ts`、`source-read.test.ts`、`single-loop-round.test.ts` → **188 passed**。
- Runtime 全量测试：
  - 直接运行 `npm test` 首次得到 1179/1180，唯一失败为既有 `cases.test.ts` 的知识校验子进程受当前 shell 的 `VIRTUAL_ENV=/Users/tal/Desktop/HarmonyOS_Agent/log-mcp/.venv` 污染，uv 输出环境路径警告，与本次改动无关；
  - 清除该环境变量后 `env -u VIRTUAL_ENV npm test` → **1180 passed**；单独 `env -u VIRTUAL_ENV node --import tsx --test test/cases.test.ts` → **5 passed**。
- TypeScript 检查：`npm run typecheck` → 通过（无输出错误）。

## 4. 离线回放 60 份扩展实验答案

脚本：`replay_expanded_answers.ts`（从 `trace-entry-card-expanded-2026-12-21/raw` 恢复每条 `ObservationRegistry`，不调用模型、不修改 raw）。
结果：`replay-results.json`。

- 总运行：60；期望拒绝：4；实际拒绝：**恰好 4**；其余 56 份全部通过；`matched_expectation=true`。
- 识别结果：
  1. `control/swift-setmode-callers/r6`：`回答提及了已读源码文件 XesAppSettingViewController，但未引用该文件的读取页 ev-ID（ev-eb7bd9a7ccec8968）`——拦截搜索命中替代读取页。
  2. `control/swift-setmode-callers/r8`：`回答提及了已读源码文件 XesAppSettingViewController，但未引用该文件的读取页 ev-ID（ev-d75d0a45f7d191bd、ev-01d8309f2b5c2941）`——拦截只引用 cell 读取页、漏引用 ViewController 读取页。
  3. `hint/java-localcache-write/r3`：`回答涉及单端源码实现/调用/分支，但未引用已读取的 read_project_file 读取页（可引用：ev-7ab93db12e5344dd、ev-bf19bdd0e19e8b3e、ev-3f4bf8914fb30dd3）`——拦截读过三文件但零引用。
  4. `hint/java-localcache-write/r10`：`回答提及了已读源码文件 XesCommonUtil，但未引用该文件的读取页 ev-ID（ev-c12f9ed70a328d57）`——拦截漏引用 XesCommonUtil 读取页。
- 回放结果测试：`python3 -m pytest -q experiments/agent_e2e/evidence-discipline-2026-12-21/tests/test_evidence_discipline_replay.py` → **2 passed**。

## 5. 限制与说明

1. **词法触发范围**：`SOURCE_QUESTION` 是基于问题文本的语义词匹配，覆盖本次要求的实现/调用点/调用链/分支行为单端源码问题；极少数含“实现”等词的普通查询可能被保守纳入，测试已覆盖常见普通信息查询。实际运行中未读取源码且被触发的问题会要求先回读源码或改用证据不足。
2. **元数据相关性边界**：`final-answer-validator` 只持有观测元数据，不保存源码正文；同范围内“无关读取页”的识别依赖范围过滤与答案/问题中出现的文件名 stem。若答案完全不提任何目标文件名且只引用另一个同范围读取页，validator 无法仅凭元数据判断语义无关。
3. **多端/调用者流程豁免**：按用户要求，单端新规则不叠加到多端对照和 `callerDiscovery` 调用者流程；这些流程继续由既有校验负责。
4. **未改产品运行流程与旧实验**：本次只修改最终答案校验器与其测试，未改 AST 后端、工具说明、模型调用或入口卡片实验目录；未提交 Git commit。
