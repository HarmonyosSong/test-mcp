# 四页调用图里如何保留组件上游

2026 年 12 月 16 日 · [项目进度](../../docs/agent-progress-2026-12-15.md) · [核心能力](../../docs/agent-core-capabilities.md) · [上一轮基线](REPORT-COMPONENT-CALLBACKS-2026-12-16.md)

**同一份 7.106 快照中，56 个目标的静态第二跳由 124/135 提升至 135/135。** 新返回的 11 处上游都读到了原文，也核对了父方法、跨文件调用、导入和本地包映射。七目标专项中仍有 15 个已返回位置缺少部分原文，另有 6 个顶层记录未翻到。内置索引默认关闭，尚未部署。

## 为什么直接调用都找到了，入口却会漏掉

以 `convertLoginRsaKey` 为例，20 处直接调用占用了 24 个位置中的 20 个。5 处组件上游只能返回前 4 处。漏掉的位置是第 838 行的 `this.saveFinalOrder()` 调用点，父方法声明在第 843 行。直接调用还可能出现在同一行的不同字节列，按行去重会丢掉不同实参。

另一个目标 `trackSlsCustomLog` 有 22 处跨文件直接调用和 1 处本地直接调用。合并本地结果后，只能独立返回 1 处上游。四个产品都有名为 `HomePage.ets` 的文件，同名方法和相同的行号仍需按完整路径分开核对。

## 这轮改变了什么

1. [组件语法树](../../mcp_server/src/harmony_repo_mcp/import_callers.py)复用当前查询已解析的组件。只有父方法有一处可解析的非递归上游、没有未解析调用和截断，才允许随父方法带回。遇到多处上游仍按原顺序和额度分页。
2. [内置索引](../../mcp_server/src/harmony_repo_mcp/builtin_index.py)合并本地直接调用后确定余量。启用两跳组件追踪且跨文件直接调用超过一页时，优先保留原有顶层记录。溢出的单一上游可以放在对应父方法首次出现的合格记录中。每个父方法至多附一处。若直接调用占满四页，仍报告缺口。[分页](../../mcp_server/src/harmony_repo_mcp/code_index.py)保留原有响应长度限制，超限时先去掉该页附带位置并在各页标记不完整。
3. [读取计划](../../runtime/src/diagnosis/graph-callers.ts)从父记录继承完整路径、组件名、方法名和声明行，拒绝子记录改写归属、重复位置、越界行号和无效回调。每处调用保留自己的行号和 UTF-8 字节列。遇到带附属位置的查询，优先安排共用包映射和同时包含两跳的文件，尽量读齐一条链。未读取的记录不能作为证据。
4. 图查询仍至多四页，每页六条顶层记录。总调用位置可超过 24 处。源码回读每个计划仍至多 24 页、24,000 个 UTF-16 码元。每次翻页都消耗工具调用，真实诊断还受全轮剩余额度和停滞检查约束。

## 抽查范围与成本

[语法树抽查脚本](../../scripts/audit_component_calls.py)从已返回的第一跳方法出发，遍历同一组件里的 `this` 直接调用，排除递归等情况。它与索引共用解析器。逐项比较[上轮数据](../code_index/callback-audit-2026-12-16.json)与[本轮数据](../code_index/component-overflow-audit-2026-12-16.json)，56 个查询的直接调用数、父方法数及预期位置数均一致。共 590 处直接调用、137 个父方法、135 处预期上游，独立返回 124 处，附带 11 处。扫描不完整的查询从 6 个降至 4 个。样本含一处经语法恢复的父方法，无法估计全仓第一跳召回率、动态派发或现场触发情况。

[源码回读脚本](../../runtime/scripts/verify-component-callbacks.mjs)按历史快照 ID 校验每页，用实际交付的源码与快照逐行比较。计为核实需要读到调用点、所在入口声明以及适用的父方法声明、回调和注册行。对新增的 11 处另核对父方法内的调用、导入、清单和适用的转导出。目标声明由本地快照独立核对。脚本模拟有充足轮次调用额度的单个读取计划。导航字节数按各页 navigation 的紧凑 JSON 计算。

| 查询 | 已返回位置 | 核实位置 | 其中核实上游 | 源码页 | UTF-16 码元 | 导航字节 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| logout | 12 | 8 | 0 | 24 | 17,372 | 9,458 |
| convertLoginRsaKey | 25 | 25 | 5 | 19 | 12,903 | 17,991 |
| isSteamApp | 21 | 21 | 14 | 14 | 15,045 | 12,527 |
| isScienceApp | 21 | 21 | 14 | 14 | 15,224 | 12,562 |
| requestLocationPermissions | 9 | 9 | 1 | 21 | 12,457 | 8,003 |
| go2Navigation | 8 | 8 | 1 | 20 | 10,918 | 7,299 |
| trackSlsCustomLog | 34 | 23 | 11 | 24 | 16,263 | 21,167 |
| [合计](component-overflow-2026-12-16.json) | 130 | 115 | 46 | 136 | 100,182 | 89,007 |

只比较[原有六个目标](component-callbacks-2026-12-16.json)，核实位置从 91/95 升至 92/96。回读从 113 页降至 112 页，码元从 83,070 增至 83,919。新增的第七个目标另计。两组抽查存在重叠，不能相加推算覆盖率。

- `trackSlsCustomLog` 的 11 处上游全部核实。23 处直接调用里有 11 处没有读到调用行，已保留不完整提示。
- `logout` 有 4 处缺入口声明，另有 6 条顶层记录未翻到。单独反查中间方法又核实 2 处入口，额外 2 页、3,939 码元，未计入上表。
- 本轮验证静态候选与源码回读。模型最终能否正确写出参数、条件和引用，仍需独立题目对照。

## 回归结果

另用 14 个固定目标重跑[包路由回归](../../runtime/scripts/verify-star-routes.mjs)，输出与[上一轮文件](../code_index/callback-declarations-2026-12-16.json)逐字节一致。核实 74 处直接调用和 60 处组件上游，15 处反例未误连，读取 228 页、147,591 个 UTF-16 码元。Runtime 类型检查、构建和 1,142 项测试通过，MCP 670 项测试通过。

## 复现

在项目根目录使用相同的只读快照和已安装 ArkTS 语法的 MCP 环境，令 `root` 指向快照目录。脚本要求输出文件尚不存在。

```sh
out=$(mktemp -d)
uv run --project mcp_server --no-sync python scripts/audit_component_calls.py "$root" "$out/audit.json"
runtime/node_modules/.bin/tsx runtime/scripts/verify-component-callbacks.mjs "$root" "$out/readback.json"
runtime/node_modules/.bin/tsx runtime/scripts/verify-star-routes.mjs "$root" "$out/routes.json" --enumerate --components
```
