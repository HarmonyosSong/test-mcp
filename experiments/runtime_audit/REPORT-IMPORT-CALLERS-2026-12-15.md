# 导入别名、类方法和调用点回读验证

2026 年 12 月 15 日。本文记录开发环境的源码导航验证和两轮模型评测。五项核心能力的设计说明见[项目文档](../../docs/agent-core-capabilities.md)。

## 本轮解决的问题

在同一份合成代码中，CBM 0.12.1 能找到普通具名导入的调用方，却漏掉了 `.ets` 和 `.ts` 的重命名导入。例如页面把 `enqueue` 改名为 `sendJob`，调用时只出现 `sendJob(row.backupKey)`。原生调用图报告零个上游。补查导入绑定后，Agent 可以回读页面并核对实际属性。鸿蒙按给定输入组装为 `jobKey="B-2"`，iOS 在同模块假设下组装为 `jobKey="P-1"`。

长方法暴露了另一个问题。原生索引可以正确找到方法，但以方法首行为中心读一页，可能读不到调用。当前项目中，`DiagnosisAgent.stream` 从第 422 行开始，实际调用在第 836 行。补充导航单独给出导入和调用位置，已用项目读取器核对两处原文。

## 取舍与实现

1. [索引后端](../../mcp_server/src/harmony_repo_mcp/code_index.py)保留最近登记的至多 32 份文件大纲中的函数限定名和实际路径。仅当目标在已记录大纲里有唯一来源、查询使用完整限定名且方向包含上游时才补查。只给简单名称时继续用原生导航。查询前后仍检查快照和派生副本。
2. 为了区分导入、注释、同名参数和直接调用，本轮选用 [Tree-sitter 补充解析](../../mcp_server/src/harmony_repo_mcp/import_callers.py)。[依赖声明](../../mcp_server/pyproject.toml)增加 `tree-sitter>=0.25,<0.27` 和 `tree-sitter-typescript==0.23.2`，锁定的解析器版本为 0.26.1。解析器只读取已获准的快照字节。依赖随 MCP 安装，索引命令仍默认留空。没有更改生产配置或部署服务。
3. 目标须为唯一的具名导出函数。解析相对路径、扩展名和目录入口，仅保留候选唯一的具名导入。顶层具名函数可以再追一层。具名顶层类的方法体内可以定位直接调用，到该方法为止。TypeScript 中的 `.js` 导入仅在没有其他匹配文件且存在对应 `.ts` 时标记为 `js_to_ts_candidate`，会提醒模型核对模块配置。
4. 原生计数、位置与 `import_navigation` 分开保存。补充阶段超时保留已解析的原生位置。[Runtime](../../runtime/src/diagnosis/graph-callers.ts)校验快照、目标限定名、文件路径和行号。先选择实际调用附近的源码，导入不在该窗口内时单独读取，多行导入读到结束行。两类导航预查合计最多六个去重窗口，每窗 4,000 字符。工具事件成对保留，只有读到的源码能作为调用证据。
5. 缺少索引或图不完整时仍有文本导航。补充解析没有通过类型检查来证明绑定。语法不兼容、候选冲突、间接调用、嵌套回调和可检测的重名遮蔽都可能导致跳过。对同一局部名称，文件中任一无法确认的同名使用可能让整个文件的该名称被跳过。同文件包装、重导出、动态派发及 ArkUI 特有语法仍有缺口。

解析上限为每次 64 个文件、合计 1,000,000 字节、每文件 128,000 字节、两层、六个位置。跳过超过 51 行的导入。上限针对解析量，筛选阶段仍需遍历快照。结果包含解析文件数、字节数、语法错误数和超限标志。

## 真实引擎与失败记录

| 合成题 | 平台 | 原生上游文件 | 补充上游文件 |
| --- | --- | --- | --- |
| 异步上传 | 鸿蒙 | Publish、Confirm | Publish、Confirm |
| 异步上传 | Android | Confirm | 无 |
| 条件包装 | 鸿蒙 | Commit、Confirm | Commit、Confirm |
| 条件包装 | iOS | Confirm | 无 |
| 重命名导入 | 鸿蒙 | 无 | Confirm |
| 重命名导入 | iOS | Confirm | 无 |

六组的两类结果合并后均覆盖预期文件。首次 [stdio](../code_index/import-callers-stdio-2026-12-15.json) 累计 14,318 毫秒，[CLI](../code_index/import-callers-cli-2026-12-15.json) 累计 59,573 毫秒。排除临时目录导致的快照标识差异后，导航结果一致。类方法支持加入后[再跑 stdio](../code_index/import-callers-class-2026-12-15.json)累计 13,426 毫秒，六组导航与首次结果一致。每组运行次数有限，部分测试并行执行，耗时不能作为稳定加速比。

另用混合正反例检查 `.ets` 和 `.ts` 两种定义文件，每种各跑两种传输方式。[首次通过的四组](../code_index/import-bindings-verified-2026-12-15.json)及[类方法更新后的四组](../code_index/import-bindings-class-2026-12-15.json)均只返回预期的 Alias、Plain、Distant 和 Top。包含第二层调用与远距离调用。参数遮蔽、回调、字符串、纯类型导入、错误模块和有歧义的无扩展名导入均未作为补充候选返回。

曾遇到两种不同的失败，分别保留如下。

- 最初共享缓存的探测在 `.ets` 的 CLI 大纲查询中出现 `CodeIndexUnavailable`，当时没有完整 JSON。原因未确定，不能据此认定缓存有问题。后续脚本默认使用隔离缓存，保留失败记录。
- [隔离缓存初测](../code_index/import-bindings-isolated-2026-12-15.json)同时放入 `net/Queue.ts` 和 `net/Queue.ets`，两者同名同函数。两组 ETS 通过，两组 TS 无法从原生大纲选出唯一目标。后续改用 `net/Queue/index.ts` 作为竞争模块，仍验证无扩展名时的歧义。原生同路径主名冲突仍未解决。

## 项目实测和实际交付范围

对当前项目 494 个允许文件做三轮大纲、符号查询和上游追踪。包含 361 个 TS、32 个 TSX、99 个 Python 和 2 个 JS 文件。原生索引报告 131 个未索引文件。原生两层上游为 `DiagnosisAgent.stream` 和 `runDiagnosisRound`。

| 阶段 | 首次大纲含建图 ms | 后八次中位数 ms | 九次查询及关闭 ms | 补充解析三次 ms | 引擎树采样峰值 KiB |
| --- | ---: | ---: | ---: | --- | ---: |
| [仅顶层函数](../code_index/project-import-navigation-2026-12-15.json) | 4,444 | 410 | 7,944 | 16.6、7.8、7.5 | 99,760 |
| [增加类方法，与回归并行](../code_index/project-class-navigation-2026-12-15.json) | 4,016 | 1,073 | 12,909 | 51.1、45.7、16.2 | 97,856 |
| [增加类方法，单独运行](../code_index/project-class-standalone-2026-12-15.json) | 2,223 | 352 | 5,504 | 25.5、31.3、15.6 | 99,888 |

第一行快照与后两行不同。第一行补充解析没有找到类方法，后两行在相同快照上均找到导入与调用。每次解析三个文件，最后两组每次 103,348 字节。每组只启动一个工作进程，均以 0 退出。关闭时仍观察到一个后代进程，分别在约 281、283、563 毫秒的观测后确认全部退出。源文件未变，临时缓存清理成功。RSS 采样只统计引擎进程树，未计入 Python 适配器和其中加载的 Tree-sitter，无法据此推算新增依赖的总内存开销。

在类方法第一次测量的三次追踪上执行真实 `graphCallerPages`，得到相同窗口。将窗口传给 `ProjectInspector.read_project_file` 后，得到下列结果。三页因字符预算被截断，目标行均已交付。

| 文件 | 请求行 | 交付行 | 已读内容 |
| --- | --- | --- | --- |
| agent.ts | 816–896 | 816–872 | 第 836 行调用 graphCallerPages |
| agent.ts | 3–9 | 3–9 | 第 5 行从 graph-callers.js 导入 |
| agent.ts | 402–482 | 402–468 | 第 422 行 stream 方法声明 |
| run-round.ts | 587–667 | 587–665 | 第 607 行 runDiagnosisRound 声明 |

## 模型判定、人工核对和成本

使用相同 [三题样本](../../runtime/src/evaluation/datasets/async-object-callers.jsonl)、`deepseek-v4.1-flash` 和相同复核版本。两轮模型评测均完成于增加类方法支持之前。原十题 10/10 为[历史记录](REPORT-GRAPH-STDIO-2026-12-15.md)，本轮没有重跑。图导航时间按每题工具步骤里的大纲和追踪耗时求和，可能包含并行时间。

| 阶段 | 预期判定与所需源码覆盖 | 自动复核 | 诊断请求 | 工具尝试 / 失败 | 输入 / 输出 Token | 图导航 ms | 诊断 ms |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| 历史 stdio 基线 | 各 3/3 | 2 支持、1 矛盾 | 5 | 42 / 1 | 52,347 / 2,850 | 7,461 | 55,474 |
| 补查导入 | 各 3/3 | 3 支持 | 3 | 39 / 0 | 31,009 / 2,621 | 10,329 | 41,727 |
| 调整组装与发送提示 | 各 3/3 | 2 支持、1 未完成 | 4 | 39 / 0 | 43,451 / 3,174 | 15,130 | 84,748 |

| 阶段 | 复核请求 | 复核输入 / 输出 Token | 复核 ms |
| --- | ---: | ---: | ---: |
| 历史 stdio 基线 | 3 | 8,422 / 969 | 7,061 |
| 补查导入 | 3 | 7,851 / 807 | 6,304 |
| 调整组装与发送提示 | 4 | 10,344 / 1,282 | 9,185 |

首轮三题自动复核全部支持，人工检查发现两处重要问题。别名题把没有发送记录写成请求尚未发出。条件包装题正确推出鸿蒙提前返回 `null`，后文又把两端概括为组装完成，还将同一对象的形参改名当作属性来源差异。由此调整了[诊断提示](../../runtime/src/diagnosis/agent.ts)，要求按输入逐端检查可达性，保留完整返回结构，并在缺少发送证据时明确未知。此次没有修改题库和复核标准。

调整后的逐题检查结果如下。

- 上传题按给定输入得到鸿蒙 `"B-9"` 和 PUT、Android `" B-9 "` 和 POST，服务端结果未知。终稿校验重试一次。复核两次均未生成可接受的结构化判定，记录为 `invalid_response`，评测命令退出码为 1。该题未获有效复核，原始输出不足以确定是哪项格式检查失败。
- 条件包装题正确区分鸿蒙提前返回和 iOS 返回元组。回答额外出现了源码里没有的 `acquire`，前文称没有发送，后文又说是否已发送未知。复核器引用了这句话但仍判为支持。
- 别名题正确给出 `B-2`、`P-1` 和 Swift 完整元组，并保留同模块假设和发送状态未知。关于空串的补充讨论与用户给定的输入无关。

目前能够验证的是部分导航漏检已被补上。小样本、推理波动和未完成的复核都限制了质量比较。自动复核仍可能漏掉无依据的额外断言。逐题回答、复核原因、成本、项目回读、源码和产物摘要见[机器可读记录](import-callers-evaluation-2026-12-15.json)。

## 复现

从仓库根目录执行，使用 CBM 0.12.1 的实际可执行文件路径。以下命令不调用模型。完整 Runtime 测试 1,012 项通过且无跳过，类型检查通过。MCP 全量 286 项通过，涉及的 Python 文件通过 Ruff。

```sh
engine=/path/to/codebase-memory-mcp
out=$(mktemp -d)
uv run --project mcp_server python scripts/verify_graph_callers.py --command "$engine" --transport stdio --output "$out/stdio.json"
uv run --project mcp_server python scripts/verify_graph_callers.py --command "$engine" --transport cli --baseline "$out/stdio.json" --output "$out/cli.json"
uv run --project mcp_server python scripts/verify_import_callers.py --command "$engine" --output "$out/bindings.json"
uv run --project mcp_server python scripts/profile_code_index.py --command "$engine" --root . --outline runtime/src/diagnosis/graph-callers.ts --symbol graphCallerPages --output "$out/profile.json"
uv run --project mcp_server pytest -q mcp_server/tests
npm --prefix runtime run typecheck
(cd runtime && node --import tsx --test --test-concurrency=4 test/*.test.ts)
```

以下命令使用已配置的模型，会产生用量。当前版本已包含类方法支持，复跑不能还原旧版本的模型响应。

```sh
HARMONY_AGENT_CODE_INDEX_COMMAND="$engine" HARMONY_AGENT_CODE_INDEX_TRANSPORT=stdio npm --prefix runtime run live-eval -- --live runtime/src/evaluation/datasets/async-object-callers.jsonl --review-evidence --output "$out/live.json"
```
