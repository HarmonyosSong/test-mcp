# 鸿蒙 7.106 调用索引复验与成本

2026 年 12 月 16 日 · [核心能力说明](../../docs/agent-core-capabilities.md) · [项目进度](../../docs/agent-progress-2026-12-15.md)

> 后续进展见[组件第二跳自动续查](REPORT-COMPONENT-PAGES-2026-12-16.md)。本文保留早期单页和逐方法补查的原始数据。

**四个目标方法的 23 处项目内直接调用均能双向定位并回读，3 处外部包同名调用均未误连。** 原来只验 15 处，漏掉了部分调用形态。两跳查询仍会截断。对图片保存和弹窗点击分别补查中间方法后，读到 13 处上游调用。内置索引依然默认关闭，尚未部署。本轮没有新增模型对照。

## 怎样检查漏检

[独立枚举脚本](../../scripts/audit_direct_calls.py)从同一只读快照的 1,655 个 TS 和 ETS 文件中筛选包含这四个方法名的文件，直接解析其中的 23 个文件。它与内置索引共用授权文件范围和语法库，独立遍历调用表达式，核对接收者、具名导入和包名，不调用图的连边、排序或分页逻辑。范围限于已检查的直接成员调用写法，不能衡量动态派发、别名赋值或其他方法的召回率。

[回读脚本](../../runtime/scripts/verify-direct-calls.mjs)只将目标声明传入反查工具。读取计划执行完后，依据枚举结果匹配路径、行号和 UTF-8 字节列，逐行比对实际交付内容、导入和包映射。向下验证另以调用位置找所属符号，再检查返回的目标和位置。表中页数和 UTF-16 码元只统计反查后读取的源码，不含大纲、图请求、下游验证或模型输入。每个目标单独使用最多 24 页、24,000 码元的枚举预算。

| 目标 | 直接调用各页 | 双向定位及回读 | 源码页 | UTF-16 码元 |
| --- | --- | --- | ---: | ---: |
| NetworkUtil.isAvailable | 6 + 4 | 10/10 | 21 | 10,084 |
| AppUtil.getNavigationIndicatorHeight | 5 | 5/5 | 13 | 5,188 |
| ImageUtil.savePixelMap | 5 | 5/5 | 13 | 11,294 |
| ProtocolUtil.getChildPrivacyUrl | 3 | 3/3 | 9 | 3,160 |
| 合计 |  | 23/23 | 56 | 29,726 |

[逐点记录](../code_index/direct-calls-2026-12-16.json)包含外部包的三个反例。原先五个额外的网络检查位置可以通过翻页获取。这次又发现并修正了三个漏检。

- **实例字段初始化**　`XesWebview.ets` 第 280 行使用项目内的 AppUtil。反查需要读第 152 行的所属类型、字段及导入。字段单独标记为 `FieldInitializer`，只支持向下查询。另有三个 AppUtil 调用从外部包导入，不能接到本项目实现上。
- **嵌套回调**　`CameraAndAlbumPage.ets` 第 65 行传入组件选项，第 67 行注册拍照回调，第 68 行注册内层回调，第 72 行才调用保存方法。保留两层位置，不据此推断回调已执行。
- **构造器选项回调**　`PriorityDialogComponent.ets` 第 73 至 77 行包含条件、构造表达式、点击属性和协议地址调用。索引按注册表达式和实际调用分别定位，遇到对象展开、重复属性或计算键时跳过。

## 单次两跳查询仍会丢掉哪些位置

[原预算检查](../../runtime/scripts/verify-graph-budget.mjs)的判据保持原样。[本轮结果](../code_index/direct-budget-2026-12-16.json)中自适应和点名读取都覆盖 15/15 处及指定分支，四组均无解析错误，严格完整性断言仍失败。自适应回读合计 45 页、45,288 码元，和上表一跳枚举的深度、窗口大小与预算不同。网络检查需要第二页。图片保存有五处直接调用，留给组件上游的名额只有一个。另一次包路由两跳检查在 `popupClick` 处停止，当时六个名额都被第一跳占用。

`scan.method_bridge_limited=true` 会保留 `scan.limited=true`，同时明确指出组件第二跳超限。Runtime 提示从中间方法的大纲另行反查。[补查脚本](../../runtime/scripts/verify-method-bridges.mjs)逐一查询初次返回的具名组件方法，排除回调和字段，按实际源码中的 `this.方法名(` 位置对照。此处对照限于指定文件和拼写。每处调用与返回的注册位置均用原文件核对。

| 目标 | 首次返回第二跳 | 另查方法数 | 补查核实 | 回读页 | UTF-16 码元 |
| --- | ---: | ---: | ---: | ---: | ---: |
| savePixelMap | 1 | 4 | 2/2 | 2 | 3,026 |
| popupClick | 0 | 6 | 11/11 | 10 | 10,189 |

[第一次补查](../code_index/method-bridges-before-2026-12-16.json)中，点击相关位置只找到 1/11。后续为组件内的 `this.method()` 增加了 `then` 首个箭头参数、点击内的 `setTimeout`、直接选项和一层嵌套选项的登记位置。遇到回调就停止扩展。普通函数、其他对象、动态键和更深层选项不接入这条规则。[复验](../code_index/method-bridges-2026-12-16.json)共额外调用 10 次大纲、10 次图查询和 12 次源码读取。补查由验证脚本执行，产品只提示补查。受限查询仍保留缺口，不能把补查成本计成一次请求，也不能保证真实会话有足够预算完成所有步骤。

## 子类文件和 ArkUI 样式链

- **子类文件内的静态继承调用**　[独立 TypeScript 语法树](../../runtime/scripts/verify-derived-local.mjs)定位到 XESRouter 内九处调用，分别位于第 20、28、36、50、52、63、65、66、73 行。由[修改前的 0/9](../code_index/derived-local-before-2026-12-16.json)提升至[双向定位与回读 9/9](../code_index/derived-local-2026-12-16.json)。脚本点名子类文件，核对父类导入、完整子类、父类声明和方法行。五个目标累计读 52 页、31,028 码元。其他文件仍有超限风险。
- **继承反查开销**　先排除相对路径不能解析到目标父类的文件，保留语法树对声明、同名覆盖和遮蔽的判断。对比[上一轮](../code_index/dense-callees-budget-2026-12-16.json)，AppUtil 从 18 文件、312,933 字节降回 11 文件、202,938 字节。NetworkUtil 从 13 文件、181,124 字节降至 12 文件、171,488 字节。解析上限维持 64 文件、1,000,000 字节，快照指纹检查另计。
- **ArkUI 样式链**　当语法树的错误全部是组件 `stateStyles` 与下一行 `.onClick` 之间的缺失分号，且属于 `struct.build()` 时，内置导航可保留原始节点。源码和字节位置保持不变。其他错误仍拒绝恢复。[复验脚本](../../runtime/scripts/verify-arkui-styles.mjs)在两个页面由[0/3](../code_index/arkui-styles-before-2026-12-16.json)提高至[3/3](../code_index/arkui-styles-2026-12-16.json)，共读 15 页、9,361 码元。FirstContactPage 的第 77 至 78 行直接跨过样式链，EditUserInfoPage 的两个调用位于同文件其他点击回调。两页均保留 `parse_errors`、`recovered_files` 和不完整提示。

## 回归与复现

[本地调用](../code_index/local-callers-final-2026-12-15.json)的 58 处和[密集调用](../code_index/dense-callees-final-2026-12-16.json)的 111 处复验输出与先前归档逐字节一致。[命名空间](../code_index/direct-namespace-2026-12-16.json)和[静态工厂](../code_index/direct-factory-2026-12-16.json)各核实 14 处。[包路由一跳](../code_index/direct-star-2026-12-16.json)读齐预选 48 处、追加 18 处和包内直接导入 8 处。各组存在重叠，分别统计。

Runtime 类型检查、构建、1,124 项测试与 11 组历史回答回放通过。MCP 627 项测试与 Ruff 检查通过。知识库校验通过，仍有 37 条未人工验证告警，相关检索与查询日志测试 68 项通过。历史回答回放没有调用模型。此前[四题同题复测](REPORT-INHERITED-CALLERS-2026-12-16.md)综合通过 3/4，回调题的复核格式和正文误述还需独立新题验证。

在已安装可选 ArkTS 语法扩展的环境中，将 `SNAPSHOT_ROOT` 指向只读 7.106 快照绝对路径。脚本要求输出文件尚不存在。

```sh
cd runtime
export UV_NO_SYNC=1
out=$(mktemp -d)
for name in direct-calls method-bridges derived-local arkui-styles; do
  node --import tsx "scripts/verify-$name.mjs" "$SNAPSHOT_ROOT" "$out/$name.json"
done
node --import tsx scripts/verify-star-routes.mjs "$SNAPSHOT_ROOT" "$out/star.json" --enumerate
```

以下两项保留严格断言。预算脚本先写结果再返回失败。包路由两跳脚本在超限时直接停止。

```sh
node --import tsx scripts/verify-graph-budget.mjs "$SNAPSHOT_ROOT" "$out/budget.json"
node --import tsx scripts/verify-star-routes.mjs "$SNAPSHOT_ROOT" "$out/star-two.json" --enumerate --depth-two
```
