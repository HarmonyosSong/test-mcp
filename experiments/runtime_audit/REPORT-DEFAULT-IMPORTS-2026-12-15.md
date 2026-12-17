# 默认导出类的调用链追踪与证据核验

2026 年 12 月 15 日 · [核心能力](../../docs/agent-core-capabilities.md) · [当前进度](../../docs/agent-progress-2026-12-15.md) · [逐题数据](default-imports-2026-12-15.json)

**在同一份鸿蒙 7.106 快照中，8 处预选的默认导入调用从全部漏检到全部读到原文。** 新版最近一次单独复测中，三题的核心结果正确，三题都引用了覆盖指定行的源码页，综合通过两题。提前返回题的实参说明有歧义。三道合成题参与了开发，尚不足以证明整体诊断效果优于冻结版。

## 调用关系为什么会断

调用端写的是 `Pricing.pack(tracking)`，文件名是 `base.ets`，方法实际声明在 `Quote` 类里。只有把 `import Pricing from '../api/base'` 与 `export default class Quote` 连起来，才能解释三个不同的名字。直接搜索 `Quote.pack` 会漏掉这个调用。仅凭方法名查找则容易误收同一模块中其他类的 `pack`。

- [导入解析](../../mcp_server/src/harmony_repo_mcp/import_callers.py)用模块路径与导出键匹配，单独保存声明类名、本地别名、导入行和默认导出行。支持直接默认导入、`{ default as Local }` 和混合导入。要求唯一的具名默认类声明。匿名类、类型导入、竞争默认导出和间接转导出不建立这种关系。
- [跨对象调用](../../mcp_server/src/harmony_repo_mcp/receiver_callers.py)还要解析字段的类型或构造来源。[内置索引](../../mcp_server/src/harmony_repo_mcp/builtin_index.py)能从入口往下查，也能从方法往上查。每个方向最多两跳、六个候选。导入、组件和字段查询共用 64 个文件和 1,000,000 字节的解析预算。
- [运行时](../../runtime/src/diagnosis/graph-callers.ts)核对平台所绑定的快照、目标符号、文件和行号，按需补读默认导出声明。已交付源码覆盖完整声明时复用该页。每端自动回读最多六个窗口。图中的位置只用于查找源码，不能证明分支实际执行或现场发生了请求。
- [回答校验](../../runtime/src/diagnosis/call-site-claims.ts)针对部分可直接比对的表述，检查紧邻引用的调用原文和声明归属。仅使用本轮完整交付的带行号源码页，最多 48 页、每页最多 4,000 字符。多行表达式、任意转述或运行时派发仍需另行判断。

## 真实快照回读

同一快照的源码指纹为 `9cc9427e8ccdee098104811bbb9d108794979dce27a7ef190ec77584c93fe07d`。按目标方法发起一跳查询，实际读取方法声明，再按 Runtime 生成的窗口回读调用方和默认导出。表内行号来自各自文件。两个方法各有两处调用，共六次查询。

| 目标方法 | 导出行 / 方法行 | 调用端 | 导入行 | 字段行 | 调用行 |
| --- | --- | --- | ---: | ---: | ---: |
| RootTabsViewModel.initLoadData | 21 / 45 | CommonTabsRootPage | 11 | 37 | 81 |
| CourseListVModel.loadData | 7 / 22 | LearnListV2Page | 3 | 15 | 18 |
| TeacherDetailVModel.loadData | 85 / 114 | TeacherDetailV2Page | 8 | 26 | 39 |
| TeacherDetailVModel.getSpace | 85 / 308 | TeacherInfoCard | 3 | 10 | 27 |
| Utils.jumpToWX | 10 / 114 | CoursePrepareTaskComponent | 1 | — | 82 |
| Utils.jumpToWX | 10 / 114 | LearnDetailInfoComponent | 10 | — | 504 |
| Utils.millisecondToMD | 10 / 17 | LearnDetailInfoComponent | 10 | — | 137、138 |

[改动前](../code_index/default-imports-before-2026-12-15.json)没有找到这八个位置。[首次通过](../code_index/default-imports-first-2026-12-15.json)后又加入默认导出原文核对，[复验](../code_index/default-imports-verified-2026-12-15.json)仍通过 8/8，源码指纹未变。实际工程中这些导入名恰好与声明类名一致，改名情形由单元测试和合成题覆盖。

在 1,096 个 ETS 文件中，3 个有解析错误。对其他文件做不受追踪预算约束的语法树统计，静态调用候选从 [907](../code_index/static-calls-2026-12-15.json) 增到 [988](../code_index/static-default-imports-2026-12-15.json)，符合直接引用规则的表达式从 767 增到 838，涉及文件从 116 增到 124。统计与索引共用部分规则，无法衡量全仓召回率。另复跑了播放器与购物车三组、原有七个静态调用位置和另一工程的 32 个预选位置，均通过。

## 旧版和新版各跑了什么

[三道合成题](../../runtime/src/evaluation/datasets/default-imports.jsonl)分别覆盖两层实例字段与字符串转换、同模块同名静态方法、给定输入下的提前返回。冻结 Runtime 取自 `7e5b4c1f6360ff30cfc0222f05e325b95f1c8115`，使用文本导航。工作区启用内置索引。两者使用同一套工具服务、题目、计分器和 `deepseek-v4.1-flash` 模型。两版同时运行，之后每轮再对修正后的新版单独复测。结果包含运行时、提示和导航方式的共同影响。

| 轮次 | 综合通过 | 引用页覆盖 | 完成索引追踪 | 诊断模型请求 | 工具尝试 | 诊断输入 / 输出 Token | 耗时中位数 | 另计复核请求 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 第一轮冻结版 | 1/3 | 1/3 | 0/3 | 18 | 29 | 159,745 / 5,251 | 18.18 秒 | 1 |
| 第一轮新版 | 1/3 | 2/3 | 0/3 | 20 | 31 | 196,649 / 6,254 | 18.61 秒 | 4 |
| 第一轮新版复测 | 3/3 | 3/3 | 3/3 | 4 | 29 | 43,516 / 3,204 | 10.84 秒 | 4 |
| 第二轮冻结版 | 0/3 | 0/3 | 0/3 | 17 | 27 | 150,443 / 4,850 | 17.82 秒 | 0 |
| 第二轮新版 | 3/3 | 3/3 | 3/3 | 3 | 29 | 31,522 / 2,220 | 9.29 秒 | 3 |
| 第二轮新版复测 | 2/3 | 3/3 | 3/3 | 3 | 29 | 31,618 / 2,250 | 9.39 秒 | 4 |

综合通过要求题目检查通过且正向结论获得复核支持。引用页覆盖只衡量被引用的已读页能否覆盖指定行，正文中的具体行号可能仍有错。完成索引追踪仅表示该题至少一次成功调用追踪工具。耗时受并发负载影响，复核用量另计。逐题回答与复核意见见[第一轮](default-imports-round1-2026-12-15.html)和[第二轮](default-imports-round2-2026-12-15.html)。

## 哪些失败推动了修改

1. 第一轮新版没有触发自动追踪。“别名”被误解为禁用指令，问题识别还依赖固定词序。[问题识别](../../runtime/src/diagnosis/request-evidence.ts)现在能从明确的跨端调用链问题提取单个接口，继续排除禁止调用、多个目标和把题设值当搜索词的情况。首次有一题复核格式无效，另一题把局部文件推断成整个仓库。
2. 第一轮复测自动复核全过，抽查却发现回答先说一端提前返回，最后又说两端都组装了键。[矛盾检查](../../runtime/src/diagnosis/caller-discovery.ts)现在区分键的静态定义与本次结果。
3. 第二轮冻结版三题都缺少合规的 `ev-*` 引用。第一题把 Android 传入的 ID 写成了别名，后两题的核心值正确。第二轮新版三题通过自动复核，抽查仍发现 `Archive.build(label)` 在第 4 行却只引第 1 至 3 行，以及把 `Quote.pack` 写成 `Parcel.pack`，还混淆了分支返回值与声明类型。前两处新增了针对性检查，最后一处增加提示。
4. 最新复测中，第一题两端分别得到 `"RQ-2"` 和 `"K77"`，第二题得到 `"T-u5"` 和 `"q-a"`。第三题正确指出鸿蒙返回 `null`，Android 组装出 `trackingKey = "B6"`。评审对“调用表达式未传入它”判为矛盾，保留原分。更精确的说法是，鸿蒙入口已收到 `spare`，第 4 行提前返回，第 5 行的 `Pricing.pack(tracking)` 没有执行。该表达式的参数列表里只有 `tracking`。

离线回放用归档中的证据编号、平台、路径、交付行号与题库原文重建已读页。三处历史错误分别命中提前返回、调用行、方法归属检查。最新三份回答没有命中这三种模式。回放没有调用模型，也无法验证模型收到反馈后一定能改对。

## 复现

在仓库根目录运行。真实回读需要 [ArkTS 扩展](../../mcp_server/README.md#optional-arkts-navigation)、Runtime 依赖和相同的 7.106 快照。将 `ROOT` 指向快照根目录。离线回放只需 Runtime 依赖与已归档数据。

```sh
OUT=$(mktemp -d)
uv run --project mcp_server python scripts/verify_default_imports.py --root "$ROOT" --output "$OUT/default.json"
uv run --project mcp_server python scripts/verify_static_calls.py --root "$ROOT" --output "$OUT/static.json"
(cd runtime && node --import tsx scripts/replay-default-imports.mjs)
```

[配对脚本](../../runtime/scripts/paired-eval.mjs)需要本地保存冻结提交和已配置的模型，运行会产生用量。用新目录名执行，结果写入 `.data/evals/`。脚本会使用执行时的工作区代码，不能还原早期开发中的每个快照。

```sh
node runtime/scripts/paired-eval.mjs "imports-$(date +%Y%m%d-%H%M%S)" imports
```
