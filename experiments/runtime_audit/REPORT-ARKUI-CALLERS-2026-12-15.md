# ArkUI 页面、回调与源码回读验证

2026 年 12 月 15 日。验证范围覆盖可选语法解析、真实 CBM 0.12.1 调用图、Runtime 读页选择和 Repository MCP 源码读取。没有在设备上触发事件，也没有运行模型评测。

## 关键结果

在本机鸿蒙工程的同一份只读快照上，649 个 `.ets` 文件中，TypeScript 语法能无报错解析 417 个，ArkTS 语法能解析 647 个。新增 230 个，原先能解析的文件均保留。仍有两个文件遇到语法错误。这个指标只衡量语法树是否报错，不能证明符号绑定、程序运行或诊断结论正确。

两组真实导航共返回八个补充调用位置。按实际读取内容逐行核对，已拿到全部八处调用表达式和相应导入。每组最多六个初始读取窗口。其中一组达到六个候选位置的上限，仓库里可能还有其他调用。此次验证没有测量全仓的调用召回率。

## 为什么增加独立的语法扩展

原有 [TypeScript 解析](REPORT-IMPORT-CALLERS-2026-12-15.md)可以处理部分 ArkTS 代码。遇到带装饰器的 `struct`、`Column() { ... }` 等 ArkUI 结构时，解析失败会使整个文件退出补查。继续沿用原有解析器会漏掉页面上的真实调用。

[补充解析器](../../mcp_server/src/harmony_repo_mcp/import_callers.py)现在根据扩展名选用语法。`.ts` 保持 TypeScript 语法。`.ets` 在安装可选扩展时使用 ArkTS，否则复用原有 TypeScript 路径。导航结果的 `ets_grammar` 记录实际选择。出现语法错误时跳过该文件。补查仍限制在快照内，以唯一定位的具名导出函数为目标，受两层、六个位置、64 个解析文件、总计 1,000,000 字节和每个文件 128,000 字节约束。

初测把 ArkTS 源码归档放进 uv 项目的可选依赖后，普通启动也出现了下载重试。一次解析依赖花费约 44 秒，Runtime 测试中一项校验失败，另有两个迟到的测试 MCP 子进程需要手动关闭。现已将扩展隔离为[独立安装清单](../../mcp_server/requirements-arkts.txt)，使用固定提交的 MIT 许可 `tree-sitter-arkts` 0.3.0，并以 SHA-256 校验归档。安装需要 C 编译环境。全新环境的下载也发生过重试，最终安装成功。正常启动不需要下载该扩展。精确同步项目环境后可能需要重装，详见[安装说明](../../mcp_server/README.md#optional-arkts-navigation)。本轮仅安装在开发环境，未修改全局或生产配置。

## 页面方法和回调的边界

在具名顶层 `struct` 方法中识别导入函数的直接调用。对于直接传入 `onClick`、`onChange`、`onTouch`、`onAppear`、`onDisAppear`、`onSubmit` 的单个箭头函数，另记录事件成员名和注册位置。方法名匹配只能提供候选，不能证明组件类型、事件触发或回调分支实际执行。多层回调、保存到变量后注册、其他间接调用仍会漏检。遇到同名遮蔽等无法可靠区分的使用方式时，可能放弃同文件中该名称的其他调用。

[窗口选择](../../runtime/src/diagnosis/graph-callers.ts)会核对目标限定名、快照和行号范围。导入、注册和调用相距较远时分别读页。相邻调用若已落入先前请求的行范围，优先把剩余预算分给还没安排读取的位置。请求可能因字符预算而被截断，证据始终以实际交付的原文为准。[诊断循环](../../runtime/src/diagnosis/agent.ts)提示模型区分回调注册和现场触发。图记录本身不进入源码证据。

## 合成事件样本

五个文件包括目标定义、一个真实别名调用和参数遮蔽、注释、嵌套回调三个干扰项。原生索引返回零个调用方。补充解析仅返回 `Confirm.ets`，三个窗口分别读到了第 253 行的调用、第 100 行的 `onClick` 注册以及第 1 行的导入。大纲与调用追踪累计约 1.09 秒。样本用于解析验证，未做 ArkTS 编译或设备测试。

## 真实工程

工程为 `xesapp_xuejia_hd/lc_stu_harmonyos` 的本地工作区，HEAD 为 `5c768f8975bde510676345deecd0aea9911ff6ba`。允许快照中包含 681 个源码文件，原生引擎报告 8 个文件未索引。两轮快照指纹相同，验证前后源码一致。原始记录仅保存导航位置、统计和快照摘要。每轮使用独立的临时缓存。

| 目标函数 | 补充解析工作量 | 实际读到的调用行 | 大纲与追踪耗时 |
| --- | --- | --- | ---: |
| NavigationSettingLineCell | 5 个文件，34,493 字节 | PlaybackNavSettingView 第 34 行，NavigationSettingView 第 486 行 | 4.23 秒，含首次建图 |
| NavigationSettingCell | 3 个文件，25,552 字节 | PlaybackNavSettingView 第 42、56 行，NavigationSettingView 第 223、262、277、356 行 | 1.82 秒，复用进程 |

第一组中，原生图已找到正确文件。以方法声明为中心读取的窗口止于第 394 行，实际调用位于第 486 行。补充窗口读取成功。第二组中，[首次运行](../code_index/arkui-navigation-2026-12-15.json)将多个名额用于相邻调用，第 356 行未读到。[调整排序后的结果](../code_index/arkui-readback-2026-12-15.json)在相同预算下覆盖了全部六个已返回的调用位置。上述耗时不含读取、模型或网络开销，仅为单次测量。两组真实样本是页面方法，事件回调另由合成样本验证。

## 回归及复现

- Runtime 类型检查通过，全量 1,014 项通过，未跳过。测试覆盖错误事件位置、远距离读页、重叠窗口、工具调用配对与提示内容。
- 在独立 Python 3.12 环境中，未安装扩展时两组索引测试 63 项通过，10 项扩展专用测试跳过。按校验清单安装后，MCP 全量 296 项通过，无跳过。
- [验证程序](../../scripts/verify_arkui_callers.py)调用真实 Node 窗口选择函数和 Python 读取器。读取时按完整相对路径比对源码，只输出文件名与位置。复现需要先安装项目依赖和上述语法扩展。

```sh
out=$(mktemp -d)
uv run --project mcp_server python scripts/verify_arkui_callers.py --command /path/to/codebase-memory-mcp --root /path/to/lc_stu_harmonyos --output "$out/arkui.json"
uv run --project mcp_server pytest -q mcp_server/tests
npm --prefix runtime run typecheck
(cd runtime && node --import tsx --test --test-concurrency=4 test/*.test.ts)
```

省略 `--root` 可单独执行合成事件样本。真实工程部分使用以上两个目标函数，需对应版本的工程。生产部署、跨组件动态分派和真实故障回答质量仍待验证。
