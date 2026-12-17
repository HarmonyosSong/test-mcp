# 从鸿蒙本地包追到真实调用方

2026 年 12 月 15 日 · [核心能力](../../docs/agent-core-capabilities.md) · [当前进度](../../docs/agent-progress-2026-12-15.md) · [逐题回答和评审意见](package-routes-2026-12-15.html) · [归档数据](package-routes-2026-12-15.json)

**在鸿蒙 7.106 快照的 12 处预选调用中，内置索引从 0 处找到 12 处。** 只给目标方法、多个调用方共用六个读取窗口时，6 处拿齐指定原文。分别点名入口时，12 处都能拿齐。模型复测两题都算对了值，自动评审也都通过，人工复核仍发现一处错误的 Android 包关系。

## 为什么需要解析包

页面导入的名称、模块公开的名称和真正声明方法的类名可能各不相同。下面是第一道合成题。只搜索 `Volume.list` 看不到页面的调用。只搜索 `Agent.list` 又会误收另一个外部包。

| 核对顺序 | 文件与行号 | 这一步确认的事实 |
| --- | --- | --- |
| 1 | `app/ReaderPage.ets` 第 1、3 行 | 页面将 `@sample/reading` 的 `Library` 命名为 `Agent`，调用 `Agent.list(isbn)` |
| 2 | `oh-package.json5` 第 2 至 3 行 | 根工程在 `overrides` 中将该包映射到 `file:./books` |
| 3 | `books/oh-package.json5` 第 2 至 3 行 | 模块的 `name` 与包名一致，`main` 指向 `Index.ets` |
| 4 | `books/Index.ets` 第 1 行 | 入口用 `export { Volume as Library } from './core/wire'` 公开原类 |
| 5 | `books/core/wire.ets` 第 1 至 3 行 | `Volume.list` 将实参转大写并加上 `B-` 前缀 |

给定 `isbn = "k9"` 和 `title = "AxQ"`，鸿蒙得到 `bookKey = "B-K9"`。Android 在 `ui/ReaderPage.kt` 导入 `net.list`，传入 `title`，函数在 `net/Books.kt` 将其转为小写，得到 `"axq"`。这个结论只描述给定输入下的源码组装结果。

## 实现和边界

- [快照](../../mcp_server/src/harmony_repo_mcp/code_index.py)在内置模式加入文件名恰为 `oh-package.json5` 的普通文件。修改映射、模块清单或入口后，原会话的旧缓存会失效。外部 CBM 的扫描范围保持原样。
- [本地包解析](../../mcp_server/src/harmony_repo_mcp/package_routes.py)用 Tree-sitter 解析数据字面量，不执行工程配置。要求根清单显式映射 `@scope/name` 到工程内的 `file:./目录`，且模块名称、入口和具名转导出能唯一对应。支持包名和指向同一入口的显式子路径。类型导出、星号推断、默认转导出、连续多级转导出和依赖锁解析均不在本轮范围。
- [内置索引](../../mcp_server/src/harmony_repo_mcp/builtin_index.py)双向追踪顶层函数、静态方法和可解析的 `this.field.method()`。每方向最多两跳、六个候选，清单、入口和源码共用每次追踪 64 个文件、1,000,000 字节的解析预算。
- [读取窗口](../../runtime/src/diagnosis/graph-callers.ts)按问题首行出现的完整页面、类或方法标识符给已有候选排序。引号中的输入值和后续日志不参与排序。只在鸿蒙端为包关系补读清单与入口，邻近的导入、调用或条件可合并。每端最多安排六个图导航窗口，每页最多 4,000 字符。运行时仍可按实际交付范围续读或继续检索。
- [引用与校验](../../runtime/src/diagnosis/call-site-claims.ts)以实际读取并引用的源码为依据。图上的文件名、行号和别名只能用来找原文。静态绑定不能证明设备使用的版本、实际派发或网络发送。

## 真实快照上的两种问法

[验证脚本](../../scripts/verify_package_calls.py)固定目标声明、调用方、导入和调用行。一跳查询后用 Runtime 生成窗口，通过 `read_project_file` 核对调用方的导入与调用、根清单的 overrides 及映射、模块的 name 与 main、入口转导出。方法声明另读。点名入口时仅向排序传递文件名或方法名，不提供预期行号。

| 目标方法 | 预选位置 | 索引找到 | 只给目标方法时读齐 | 分别点名入口时读齐 | 单次解析文件 / 字节 |
| --- | ---: | ---: | ---: | ---: | ---: |
| NetworkUtil.isAvailable | 4 | 4 | 2 | 4 | 12 / 171,488 |
| AppUtil.getNavigationIndicatorHeight | 2 | 2 | 1 | 2 | 11 / 202,938 |
| ImageUtil.savePixelMap | 4 | 4 | 1 | 4 | 7 / 126,324 |
| ProtocolUtil.getChildPrivacyUrl | 2 | 2 | 2 | 2 | 6 / 49,204 |
| 合计 | 12 | 12 | 6 | 12 | 四次查询均无解析错误或预算截断 |

[改动前](../code_index/package-calls-before-2026-12-15.json)四次查询都没找到这批调用。[首次实现](../code_index/package-calls-first-2026-12-15.json)找到 12 处，按当时的检查读齐 5 处。[最终复验](../code_index/package-calls-verified-2026-12-15.json)额外要求读到根清单第 30 行的 overrides。另有 3 处同名调用来自 `@pura/harmony-utils`，均未归入本地 `AppUtil`。

例如 `ImageUtil.savePixelMap` 的四处调用散布在两个文件。只问方法时，首个调用的代码、导入、两份清单、入口和提前返回已占六页。点名 `cutPage.generateCroppedImage` 时可优先取第 970 行。这里的 12/12 统计分别指定入口后的覆盖，不能解读为四次查询读全所有调用，更不能外推全仓召回率。

前后的源码指纹均为 `9cc9427e8ccdee098104811bbb9d108794979dce27a7ef190ec77584c93fe07d`。加入 27 份清单后的快照指纹为 `8b77dd29392fc2c9e2d95fc85af85e3c82fb37e319eaa8121bec95b0097c3d5a`。复跑默认导入 8 处、跨对象 3 组、静态调用 7 处和另一工程的 32 个位置，均通过。前三组相较上轮各查询多解析 3 个文件，调用位置与读取结果保持一致。见[扫描基线](../code_index/REPORT-SCAN-2026-12-15.md)。

## 两道合成题的模型对照

[题目](../../runtime/src/evaluation/datasets/package-routes.jsonl)覆盖两层别名的静态调用和跨对象字段绑定。冻结 Runtime 取自 `7e5b4c1f6360ff30cfc0222f05e325b95f1c8115`，使用文本导航。工作区使用内置索引。两边共用工具服务、题目、计分器和 `deepseek-v4.1-flash`。首轮并发运行，修改提示和校验后仅复测新版。运行时、提示、导航和机器负载均可能影响结果。

| 版本 | 综合通过 | 指定行引用页覆盖 | 完成索引追踪 | 诊断模型请求 | 工具尝试 | 诊断输入 / 输出 Token | 耗时中位数 | 另计复核请求 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 冻结版 | 0/2 | 0/2 | 0/2 | 12 | 23 | 112,679 / 4,525 | 21.89 秒 | 1 |
| 新版首轮 | 1/2 | 2/2 | 2/2 | 2 | 26 | 23,120 / 1,508 | 10.44 秒 | 2 |
| 新版单独复测 | 2/2 | 2/2 | 2/2 | 2 | 26 | 23,220 / 1,370 | 16.55 秒 | 2 |

综合通过要求题目检查通过且正向结论获得自动复核支持。指定行覆盖只看所有被引用的已读页能否覆盖要求的行。完成索引追踪表示该题至少成功调用一次追踪工具。以上都不能单独衡量核心值准确率。两道题参与了开发，复测也沿用原题，仍需独立样本。

1. **冻结版**两题的关键结果基本正确。第一题没有合规的证据编号，第二题没有覆盖全部指定行。评审对另一入口的路径解释存在争议，保留原始评分。
2. **新版首轮**第一题获评审支持，但把 `import net.list` 紧挨着标到了定义文件第 2 行，实际导入在调用文件第 2 行。第二题正确给出鸿蒙 `"xY7"`、Android `"F2"`，又把两端的 `shareId` 说成了不同的键名。新增检查分别比对同端唯一已引导入行、同一 URL 下单个 data 键的字面名称。
3. **单独复测**两题的值和键名都正确，两次回答均未触发校验重试。第二题把 `package ui` 调用 `package net` 中的函数写为“同包导入”，评审也未发现。随后加了针对 Kotlin 明确包声明、导入和唯一顶层函数的检查。该项完成离线回放，尚未重新调用模型验证修订效果。

[离线回放](../../runtime/scripts/replay-package-routes.mjs)按归档的引用编号、平台、路径和实际交付起止行恢复源码页。第一题两份清单从第 2 行开始，回放不会补入未读的第 1 行。三处历史错误均可检出。将复测第二题的“同包导入”改为“跨包导入”后不再触发该检查。规则只覆盖部分明确表述，不能保证每句话正确。

## 复现

真实回读需要相同的 7.106 快照、[ArkTS 语法扩展](../../mcp_server/README.md#optional-arkts-navigation)和 Runtime 依赖。将 `ROOT` 指向该快照。从仓库根目录运行，离线回放无需模型。

```sh
OUT=$(mktemp -d)
uv run --project mcp_server python scripts/verify_package_calls.py --root "$ROOT" --output "$OUT/calls.json"
uv run --project mcp_server pytest -q mcp_server/tests/test_package_routes.py
(cd runtime && node --import tsx scripts/replay-package-routes.mjs)
```

使用 [配对脚本](../../runtime/scripts/paired-eval.mjs) 需要本地保存冻结提交、配置模型并消耗模型用量。命令使用当前工作区创建新一轮结果，历史快照和原始分数保留在归档中。

```sh
node runtime/scripts/paired-eval.mjs "packages-$(date +%Y%m%d-%H%M%S)" packages
```
