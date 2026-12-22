# 单端源码问题读取页引用纪律设计（2026-12-21）

## 1. 背景与目标

`trace-entry-card-expanded-2026-12-21` 的 60 份离线答案中，严格证据覆盖两臂均为 28/30；失败集中在两类：

1. **读过源码却未引用读取页**：`control/swift-setmode-callers/r6`、`control/swift-setmode-callers/r8` 实际读取了 `XesAppSettingViewController.swift`，但正文只引用搜索命中 ID，或只引用另一个文件的读取页。
2. **用搜索命中代替源码回读**：`hint/java-localcache-write/r3` 读取三个文件却未引用任何 `ev-ID`；`hint/java-localcache-write/r10` 未引用 `XesCommonUtil.java` 读取页。

现有 `final-answer-validator.ts` 校验 ev-ID 是否存在、是否匹配当前范围、多端场景是否逐端引用，以及若干专项规则；但单端源码类 `info_lookup` 没有通用的“必须引用实际读取页”要求。

目标：在不影响普通信息查询、多端流程和现有调用者发现流程的前提下，为**单端、询问实现/调用点/调用链/分支行为的 `info_lookup` 答案**增加最小读取页引用校验，稳定拦住上述两类缺口。

## 2. 触发范围

仅在同时满足以下条件时启用新校验：

1. `verdict === 'info_lookup'`；
2. 存在 `context.question`，且问题文本命中“源码问题”语义词：
   - 源码/实现/代码/函数/方法/类/逻辑/执行过程/执行流程/分支/判断条件/显隐/约束/调用链/调用点/调用方/调用者/谁调用/被谁调用/调用了谁/调用到/跨文件/下一跳/返回值/返回什么/取值来源/持久化/序列化/路径构成/如何判断/怎么判断/如何控制/怎么控制/如何获取/怎么获取/如何处理/怎么处理/如何合并/如何构成/做了什么 等；
3. 问题按 `mentionedPlatforms(question)` 属于单端（平台词集合大小 `< 2`）；
4. 未提供 `context.platformReferences`（多端对照引用集合）；
5. `context.scope?.compare_sources` 为空/未提供（多端对照上下文）；
6. 未提供 `context.callerDiscovery`（现有调用者发现流程）。

## 3. 豁免情况

以下情况不启用本规则，保持原有行为：

- 判定不是 `info_lookup`（`located`/`probable`/`insufficient_evidence`/`tool_error` 走既有规则）；
- 普通信息查询：问题不含源码实现/调用/分支语义（例如学员信息、登录设备、平台状态、设备型号、请求结果等）；
- 问题未提供（`context.question` 缺省）——向后兼容旧调用/旧测试；
- 多端问题：问题提及 ≥2 端、或传入 `platformReferences`、或 `scope.compare_sources` 非空；
- 现有调用者/调用链专项流程：传入 `callerDiscovery` 时由既有 `CallerDiscovery`/`CallSiteReferences` 校验负责，不与新规则叠加；
- 代码块内的引用不计入（沿用 `citationIds` 对 fenced code 的剥离口径）。

说明：“源码问题但本轮完全没有读取页”不被豁免；规则会要求先实际调用 `read_project_file` 并引用读取页。若模型只能检索、无法读取，应如实说明证据不足，而不是以 `info_lookup` 声称实现结论。

## 4. 证据判定规则

对启用规则的答案，使用 `observations` 中与当前 `scope` 相关的源码读取页（`entry.kind === 'source'` 且 `entry.source === 'mcp:read_project_file'` 且有 `location`；`scope` 提供时用 `isRelevantObservation` 过滤）：

1. **必须至少引用一个相关读取页**：引用的 ev-ID 中必须至少有一个属于上述读取页。
   - 若同时没有任何读取页引用、但引用了 `mcp:search_project_text` 搜索命中：打回，提示“搜索命中只能定位候选，请回读源码并引用读取页编号”。
   - 若没有任何读取页引用且存在已读取但未引用的页面：打回，提示读取页未在正文引用。
   - 若完全没有读取页：打回，提示先用 `read_project_file` 读取后再作答。
2. **提及的已读文件必须有该文件的读取页引用**：将相关读取页按 `location` 去掉行号后的路径分组；取文件名去扩展名作为 `stem`（长度 ≥3 且有标识符边界匹配，避免短词误伤）。若答案正文（剥离代码块后）或用户问题文本提到了某个 `stem`，且该路径存在读取页但答案没有引用该路径任意一个读取页，则打回，反馈列出缺少引用的文件 stem 与可引用的读取页 ev-ID。
   - 这条规则用于拦住“读过目标文件却只引用搜索命中/另一文件读取页”的情况，例如答案同时提到调用方文件与实现文件，却只引用实现文件页。
3. **无关读取页**：
   - 范围不匹配（`isRelevantObservation` 为 false）的读取页不算有效读取页；此前“引用与当前调查范围不匹配”校验仍优先拒绝。
   - 若答案提及了某个已读目标文件，却只引用同范围内另一个无关文件的读取页，则第 2 条会因目标文件读取页未引用而打回。
   - 元数据限制：validator 只持有观测元数据（不保存源码正文），若答案完全不提任何文件名/stem 且只引用一个同范围内不同文件的读取页，无法仅靠元数据判断语义无关；此边界在测试与报告中明确记录。
4. **有效读取页引用**：答案引用相关 `mcp:read_project_file` 读取页，且没有“提及的已读文件缺引用”的情况，放行到后续既有校验。

## 5. 测试矩阵

测试文件：`runtime/test/final-answer-validator.test.ts`（使用真实 `ObservationRegistry` 捕获读取/搜索观测）。

| 编号 | 场景 | 预期 |
|---|---|---|
| T1 | 单端实现问题，`info_lookup`，有读取页但答案无任何引用 | 打回，反馈缺少读取页引用 |
| T2 | 单端调用链/调用点问题，只引用 `search_project_text` 搜索命中 | 打回，反馈搜索不能代替读取页 |
| T3 | 单端实现/分支问题，引用有效 `read_project_file` 读取页 | 通过 |
| T4a | 单端分支问题，读取目标文件页但正文引用同范围无关文件读取页（目标 stem 在正文出现） | 打回，反馈目标文件读取页未引用 |
| T4b | 单端实现问题，引用范围不匹配（另一仓库/快照）的读取页 | 打回（范围不匹配/无有效读取页） |
| T5 | 单端调用点问题，引用搜索命中为主且只引用另一文件读取页，目标文件读取页仍在注册表 | 打回（搜索替代/目标文件缺引用） |
| T6 | 普通信息查询（学员信息、登录设备、平台状态）无源码语义关键词、无引用 | 通过，不受新规则影响 |
| T7 | 多端问题（问题提及 ≥2 端，或 `platformReferences`/`compare_sources` 存在） | 不触发新单端规则，保持既有行为 |
| T8 | 现有调用者流程（`callerDiscovery` 存在，单端调用链问题，答案仅引用搜索命中/无读取页） | 新规则豁免，不被新增拦截；既有 `CallerDiscovery` 行为保持不变 |
| T9 | 缺省 `question`（旧调用） | 不触发新规则，既有测试全部保持 |
| T10 | 唯一读取页 ID 仅出现在 fenced code block | 不计入引用，打回 |
| T11 | 答案提及的已读文件 stem 被更长标识符包含（边界测试） | 不误触发文件引用要求 |
| T12 | 读取页与搜索命中同时存在，引用有效读取页且目标文件 stem 命中 | 通过 |
| T13 | 多文件问题：答案提及两个已读文件，只引用其中一个读取页 | 打回，指出缺失文件的读取页 |

## 6. 离线回放与验收

1. 先写失败测试（T1–T13），运行 `final-answer-validator.test.ts` 观察新增用例失败、既有用例通过。
2. 最小修改 `final-answer-validator.ts`（扩展 observations 类型可选 `entries`，增加内部判定与上述规则），不新增 context 必填字段、不改 agent/runtime 流程。
3. 离线回放 `trace-entry-card-expanded-2026-12-21` 的 60 份答案：
   - 从 `raw/{arm}/*.json` 恢复 `ObservationRegistry.restore(evidence_state)`；
   - 用 `original_prompt` 作为 `question`，按语言映射构造单端 `scope`，调用 `validateFinalAnswer`；
   - 不调用模型；期望仅 4 个已知证据失败样例被打回：`control/swift-setmode-callers/r6`、`control/swift-setmode-callers/r8`、`hint/java-localcache-write/r3`、`hint/java-localcache-write/r10`，其余 56 份通过新校验（若出现额外失败需分析并记录）。
   - 输出回放结果 JSON 与摘要报告，保留每个运行的行号、期望/实际状态与反馈摘要。
4. 运行 `final-answer-validator.test.ts`、相关 runtime 测试、runtime 全量测试与 `npm run typecheck`（runtime）。
