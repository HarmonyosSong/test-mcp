# 语法树与调用关系索引接入验证

## 本轮结论

当前继续推进诊断质量、证据可靠性与成本验证。已将可选语法树索引接入多端调用方预查，并通过真实引擎验证部分 ArkTS、Kotlin、Swift 调用。

同一版代码、同一提示下，开启索引后，三道固定合成题的文件覆盖从 1/3 提高到 3/3，补到了前两题遗漏的鸿蒙 confirm。两组预期判定与自动证据复核均为 3/3。输入 Token 增加 3.5%，工具调用增加 56.0%，累计耗时由 34.740 秒增至 78.103 秒，尚未证明成本收益。人工复查还发现过度推论，自动通过无法代表回答完全正确。

索引默认关闭，本轮仅在隔离夹具中启用。没有部署或更改生产配置，没有提交代码，也没有修改知识库及其检索指令。工作区此前已有大量变更，本报告只描述本轮增量。

## 为什么增加这一层

文本检索能找到接口、字段与函数名，但遇到 `await`、对象透传和多层包装时，局部模式可能过早停止。例如只读到 `upload(raw.trim())`，仍无法核实 `raw` 是否来自用户问到的确认入口。

语法树提供函数边界，静态调用关系提供上游候选。本轮复用已有可选 Codebase Memory MCP 0.12.1 后端，避免维护第二套解析器。索引输出用于安排源码读取，结论仍依据同端、同版本的实际源码。

## 已完成的接入

```text
逐端搜索接口并读取命中源码
    ↓
实际挂载的工具支持索引时，查询该文件的大纲
    ↓
找到包含已交付接口行的最小函数范围
    ↓
查询最多两层上游调用候选
    ↓
按精确限定名补齐文件与行号
    ↓
回读候选源码，记录正常源码证据
    ↓
继续保留文本导航，核实别名、转换与条件
```

- MCP 的调用关系结果原本只有限定名。新增位置解析，每次最多执行六次内部符号查询，仅接受唯一、精确的限定名匹配，拒绝模糊搜索返回的其他同名项。
- 内部解析检查授权路径、行号范围和所属索引，显式返回未解析、数量限制及查询次数。超时保留原始导航，并标记位置解析失败。
- Runtime 核对大纲文件、交付行号、函数标签及索引身份。相同大小的歧义函数范围不自动采用。
- 每端最多安排六个候选读取窗口。同文件内相距较远的调用方分别保留，相同窗口去重。已有源码交付记录用于避免重复读取。
- 图为空、工具异常或索引身份不一致时继续文本导航。空图不能证明不存在调用方。
- 索引使用源码派生副本，现有源码内容指纹和查询后校验继续生效。图结果没有注册成源码证据，读取才生成正常观测编号。
- 自动调用仍经过工具预算及事件记录，测试检查调用与返回配对。内部符号查询属于一次 MCP 调用内的引擎工作，通过 `location_lookups` 单列，未算作额外模型工具调用，其耗时仍计入整体运行。
- 诊断提示补充对象变量名、属性名、转换表达式与业务来源的区别，以及客户端实现与服务端结果的证据范围。

主要实现位于 [code_index.py](../../mcp_server/src/harmony_repo_mcp/code_index.py)、[graph-callers.ts](../../runtime/src/diagnosis/graph-callers.ts) 和 [agent.ts](../../runtime/src/diagnosis/agent.ts)。

## 真实引擎验证

临时下载 darwin-arm64 版 Codebase Memory MCP 0.12.1，核对版本和 GitHub 发布资产 SHA-256。归档摘要为 `9bfcbe38414b47969a3e1d1c1999f5357409387c86fa3d24221b5458267660d2`。可执行文件仅放在本机临时目录，没有改全局配置。

| 题目 | 平台 | 要求的上游文件 | 图找到的文件 | 结果 |
| --- | --- | ---: | ---: | --- |
| awaited-transport | 鸿蒙 | 2 | 2 | 找到 publish 和 confirm |
| awaited-transport | Android | 1 | 1 | 找到 confirm |
| object-wrapper | 鸿蒙 | 2 | 2 | 找到 commit 和 confirm |
| object-wrapper | iOS | 1 | 1 | 找到 confirm |
| awaited-alias | 鸿蒙 | 1 | 0 | 重命名导入漏检 |
| awaited-alias | iOS | 1 | 1 | 找到 confirm |

`enqueue as sendJob` 的 ArkTS 重命名导入没有产生图调用方，Runtime 通过保留的文本路径读到调用文件。真实引擎脚本将这一已知缺口单列，其他要求的调用文件缺失会导致脚本失败。

六组原始导航与解析覆盖保存在 [真实引擎结果](../code_index/async-object-callers-2026-12-15.json)。这是小样本契约验证，没有测量全量代码图的精确率或召回率。图中的置信分数也不能解释成准确率。

## 固定题库与评测口径

题库为 [async-object-callers.jsonl](../../runtime/src/evaluation/datasets/async-object-callers.jsonl)，在本轮接入前创建，五次模型运行之间没有修改问题、源码或预期。

| 题目 | 核实内容 | 预期 |
| --- | --- | --- |
| awaited-transport | 鸿蒙经过 trim 后传入 PUT，Android 原样传入 POST。缺少 transport 实现和现场记录 | 保留客户端链路，服务端保存结果证据不足 |
| object-wrapper | active=false 时鸿蒙提前返回 null，iOS 继续组装原始 code | 已定位所问静态行为 |
| awaited-alias | 鸿蒙别名调用传 backupKey，iOS 传 primaryKey | 分别组装 B-2 和 P-1 |

题库 SHA-256 为 `25b687890526d0cabd004af1721e9292fc350929186de7d2a9a8f2ce71bbe873`。

五次均使用已配置的 `deepseek-v4.1-flash`，供应商配置标识为 OpenAI，兼容模式为 standard。证据复核版本保持 `b6e803b628470bfd4a8e3cddbb7f91e9b6a2e4984320a8265c834fae2990953b`，没有为本轮得分放宽复核器。

前三次运行同时涉及图接入和诊断提示修正，无法把全部变化归因于语法树。随后调整部分图的文本回退、同文件读取窗口和导航摘要，并使用同一份代码与提示分别启用、关闭索引。每种条件只跑一次，题库参与开发，尚未进行独立未知题验收。

## 同版对照

| 条件 | 预期判定通过 | 所需文件覆盖 | 自动复核 supported | 诊断请求 | 工具调用 | 输入 Token | 输出 Token | 诊断累计耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 关闭索引 | 3/3 | 1/3 | 3/3 | 3 | 25 | 29,813 | 2,263 | 34.740 秒 |
| 开启索引 | 3/3 | 3/3 | 3/3 | 3 | 39 | 30,861 | 1,999 | 78.103 秒 |

开启索引后，前两题均读取了鸿蒙 `ui/Confirm.ets`，第三题两种条件都能通过文本补齐别名调用。按已记录的自动检查逐题配对，改善两题、退步零题、丢失判分零题，改善项均为文件覆盖。关闭索引时前两题依然被自动复核判为 supported，说明只看判定或复核结果会漏掉没有追到指定入口的问题。

关闭索引另有三次复核，输入 7,194、输出 789 Token，耗时 6.666 秒。开启索引另有四次复核，对象题占两次，合计输入 9,894、输出 1,308 Token，耗时 10.427 秒。诊断请求均为每题一次。两组与本地自动测试有部分并发，耗时仅为本次观察，不能用来推算生产响应时间。

本次精简了模型接收的图信息，保留平台、候选窗口数和可能漏检的提醒，源码仍逐页交付。工具事件保留执行状态和有界摘要。图只返回一层时，读取包装函数后会用原始符号继续安排文本导航。增加了只返回桥接层的回归，确认可以补读界面调用方。

## 早期运行与失败记录

| 运行 | 预期判定通过 | 所需文件覆盖 | 自动复核 supported | 诊断请求 | 工具调用 | 输入 Token | 输出 Token | 诊断累计耗时 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 接入前 | 2/3 | 1/3 | 3/3 | 5 | 29 | 50,381 | 2,710 | 34.072 秒 |
| 首次图接入 | 2/3 | 3/3 | 1/3 | 3 | 39 | 34,275 | 2,627 | 74.870 秒 |
| 提示修正后 | 3/3 | 3/3 | 3/3 | 7 | 46 | 87,451 | 4,199 | 81.692 秒 |

| 运行 | 复核请求 | 复核输入 Token | 复核输出 Token | 复核累计耗时 |
| --- | ---: | ---: | ---: | ---: |
| 接入前 | 3 | 7,648 | 701 | 5.621 秒 |
| 首次图接入 | 3 | 8,019 | 967 | 7.917 秒 |
| 提示修正后 | 3 | 9,076 | 952 | 7.631 秒 |

第三次运行的诊断输入比接入前增加约 73.6%，工具调用增加 58.6%，耗时增加 139.8%。首题从两次诊断请求增加到五次，模型又补查 trim、transport 和目录，输入达 64,621 Token。没有发生终稿校验重试。

首次图接入虽然减少了模型输入，但质量没有达到预期，不能选取该次成本作为优化成果。前三次诊断合计输入 172,107、输出 9,536 Token，工具调用 114 次，诊断请求 15 次。九次复核另消耗输入 24,743、输出 2,620 Token。没有根据缺失的计价信息换算金额，缓存计量也不能直接等同于账单费用。

五次模型评测合计诊断请求 21 次、工具调用 178 次，输入 232,781、输出 13,798 Token。另有 16 次复核，输入 41,831、输出 4,717 Token。离线配对没有额外模型请求。

## 人工复查与未解决问题

1. 接入前两题缺少鸿蒙 confirm 文件，复核仍判断 supported，说明复核不能替代显式覆盖检查。
2. 首次图接入的对象题将局部对象变量名差异误写成属性来源差异。复核又错误要求 Swift 同模块函数必须显式 import，并漏认已交付的组装函数。该次不能简单解释为回答的所有核心推理都错误。
3. 首次图接入的别名题夸大“只有两个文件可读”，与实际读取情况冲突，保留该失败。
4. 第三次运行的 transport 回答引用 `ev-09d7db59d58f835f` 支持 Android 没有 trim，但它实际是 transport 命中。虽然另一次 trim 查询确实为空，当前空搜索没有可引用编号，引用本身不支持这个排除断言。
5. 第三次运行的别名回答把 Swift 调用描述为“同一文件内”，实际定义在 `net/Queue.swift`，调用在 `ui/Confirm.swift`。取值推演正确，文件关系表述错误，自动复核未发现。
6. 第三次运行的回答仍添加了题目未要求的 confirm 上游缺口及空值讨论。对服务端保存结果又把源码、客户端日志等材料写成固定组合要求，这些材料只能视为可能的补证路径。服务端可信观测也可能直接解决相应问题，不应引入统一的额外硬要求。

最新开启索引的回答未重现上述 trim 引用错误和 Swift 同文件误述。但第一题把服务端证据说成唯一途径，列举的访问日志或响应也未必能直接证明持久化，仍需看记录内容与接口语义。前两题仍有多余的入口上游讨论。第三题从属性差异延伸到业务来源也应更谨慎。没有通用语义校验能保证这些问题不会复现。模型复核没有在本轮重新调优，原始复核结论与人工发现分别保留。

## 最后一次回归验证

- Runtime 类型检查通过。
- 完整 Runtime 测试 1,007 项全部通过，无跳过，耗时约 77.8 秒，文件并发为 4。
- MCP 索引测试 19 项全部通过，Ruff 检查通过。
- 真实索引脚本完成六组平台契约验证，已知别名缺口显式记录。
- 54 项定向测试通过，Runtime 回归覆盖部分图、空图、工具异常、过期索引、同文件多调用窗口、证据来源和工具事件配对。

同版对照和完整回归均包含同文件多窗口、部分图回退与提示精简。上一轮十题统一集未在该版本重跑。

## 复现与产物

以下命令从仓库根目录运行。模型评测会产生调用费用。替换真实引擎路径，并使用新的输出文件名保存结果。

```sh
npm --prefix runtime run typecheck
(cd runtime && node --import tsx --test --test-concurrency=4 test/*.test.ts)
uv run --project mcp_server pytest -q mcp_server/tests/test_code_index.py
uv run --project mcp_server ruff check scripts/verify_graph_callers.py mcp_server/src/harmony_repo_mcp/code_index.py mcp_server/tests/test_code_index.py
uv run --project mcp_server python scripts/verify_graph_callers.py --command /path/to/codebase-memory-mcp --output /tmp/harmony-graph-contract.json

HARMONY_AGENT_CODE_INDEX_COMMAND="" npm --prefix runtime run live-eval -- \
  --live runtime/src/evaluation/datasets/async-object-callers.jsonl \
  --review-evidence --output .data/evals/async-object-callers-text-reproduce.json

HARMONY_AGENT_CODE_INDEX_COMMAND=/path/to/codebase-memory-mcp \
HARMONY_AGENT_CODE_INDEX_CACHE=/tmp/harmony-graph-eval-cache \
npm --prefix runtime run live-eval -- \
  --live runtime/src/evaluation/datasets/async-object-callers.jsonl \
  --review-evidence \
  --baseline .data/evals/async-object-callers-text-reproduce.json \
  --output .data/evals/async-object-callers-reproduce.json
```

关闭索引的评测若因覆盖失败返回非零，先确认完整产物已经落盘，再独立运行开启索引的命令。引擎契约脚本使用临时源码和缓存，不使用模型及生产配置。它验证六组固定输入，未额外管理上游引擎守护进程的生命周期。

本机 `.data/evals/` 原始文件保留为 `async-object-callers-20261215-before.json`、`async-object-callers-20261215-graph.json` 和 `async-object-callers-20261215-graph-final.json`。同版对照另存为 `async-object-callers-20261215-compact.json` 和 `async-object-callers-20261215-compact-text.json`，离线配对为 `async-object-callers-20261215-compact-paired.json`。失败运行没有覆盖。

可移交的 [机器可读评测摘要](graph-callers-evaluation-2026-12-15.json) 包含五次原始产物的 SHA-256、各题回答、自动复核结果、逐题成本及人工发现，省略会话标识等本机字段。源码索引原始导航另存于前述真实引擎结果。

后续优先解决空搜索的可引用范围记录、文件关系表述校验及重复图与文本导航的成本，再用冻结题库和独立真实问题比较。当前进展已经接通索引与诊断，整体超越既有 Agent 的目标仍需更多证据。
