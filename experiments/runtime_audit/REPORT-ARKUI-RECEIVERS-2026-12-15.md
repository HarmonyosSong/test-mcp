# 跨对象调用追踪与证据核实

2026 年 12 月 15 日

## 页面通过 ViewModel 调用时如何定位

只看 `this.vm.plan(this.display)` 无法决定要读哪个 plan 方法。现在索引从快照大纲中的完整限定名和方法行范围出发，检查具名导出的类、相对路径导入、别名、对象字段和同一组件或类内的调用位置。Runtime 回读这些位置。图中的类名和调用关系只提供导航，只有源码读取才能登记证据。

| 字段形式 | 可从源码确认 | 仍需核实 |
| --- | --- | --- |
| `private vm = new Model()` | 初始化时构造 Model | 调用时是否仍为初始对象 |
| `@Param vm: Model` | 声明类型与导入 | 父级实际注入的对象和方法覆盖 |
| 有明确类型，后续又给字段赋值 | 类型、初始化与直接赋值语句 | 哪次赋值生效和实际调用顺序 |

对于具名类的直接实例方法，支持 TypeScript 与 ArkTS 的部分写法。第一跳为对象字段调用，第二跳可继续查找本组件的直接 this 方法调用。可选调用、工厂返回、计算属性、复杂回调、声明与构造冲突等会被跳过。发现直接重新赋值且缺少声明类型，或直接赋值超过两处时，保守跳过该字段。间接写入和运行时派发没有完整分析。

## 真实工程验证

在同一份 681 文件的只读工程快照中预选六组、九处直接调用。仅当对应文件和行号交付的表达式与目标源码一致时计入回读。另核对导入、字段声明及已发现的重赋值行。测试中发现两套同名 FunnyPhoto 页面与模型，验证脚本按预选工程目录区分，解析器按导入路径区分。

| 目标方法 | 修改前读到 | 首次补查 | 最终读到 | 最终读取页数 |
| --- | ---: | ---: | ---: | ---: |
| reportAnswerWithActionHandle | 0 | 2 | 2 | 6 |
| acceptButtonClicked | 0 | 1 | 1 | 2 |
| uploadImageToServer | 0 | 1 | 1 | 2 |
| stopRecording | 0 | 3 | 3 | 6 |
| getInteractionData | 0 | 1 | 1 | 3 |
| setMyTheSeatInfoModel | 0 | 0 | 1 | 3 |

最后一处在 201,932 字节的文件中。原先单文件 128,000 字节的解析上限将它跳过。现在仅当候选文件含导入、目标类名与方法名时，跨对象分析允许最多 256,000 字节。每次总计仍限 1,000,000 字节和 64 个文件。该字段在第 430 行初始化，第 433 行重新赋值，第 1062 行调用。最终三处均读到，且标记为重新赋值的类型候选。六组均读到相应导入和字段。

[基线](../code_index/receivers-before-2026-12-15.json)、[首次补查](../code_index/receivers-first-2026-12-15.json)、[提高匹配文件上限后](../code_index/receivers-large-2026-12-15.json)和[最终回读](../code_index/receivers-final-2026-12-15.json)有相同快照摘要。此前[组件内部方法的 15 个预选位置](../code_index/receivers-method-regression-2026-12-15.json)也全部读到。这里量的是预选位置覆盖，不能推算全仓召回率或模型判断准确率。

## 模型评测

[固定合成题](../../runtime/src/evaluation/datasets/arkui-receiver-callers.jsonl)包含两套同名类，分别测试本地构造和外部注入。每题要求两端四个文件共九行的实读引用。鸿蒙的 `display=" west "` 经 trim 和大写转换得到 `"WEST"`，Android 透传 `original="A9"`。注入题还要求区分声明类推演、运行时对象和服务端实际收到的值。未向模型发送真实工程内容。

每组为两题总计，模型均为 deepseek-v4.1-flash。首轮和最终轮使用不同的评审提示版本，只对同版本的文本组和索引组做比较。完整记录见[逐题回答和指标](arkui-receivers-2026-12-15.json)。

| 组别 | 全部行有引用 | 评审支持 | 工具尝试 | 失败 | 诊断模型请求 | 输入 Token | 输出 Token | 诊断秒 | 复核秒 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 首轮文本 | 1/2 | 0/2 | 20 | 2 | 6 | 66186 | 2364 | 25.67 | 7.60 |
| 首轮索引 | 2/2 | 1/2 | 26 | 0 | 4 | 48122 | 3574 | 35.56 | 7.18 |
| 最终文本 | 1/2 | 1/2 | 15 | 0 | 5 | 55525 | 2504 | 31.80 | 4.37 |
| 最终索引 | 2/2 | 2/2 | 26 | 0 | 2 | 22300 | 1515 | 34.38 | 4.62 |

四组预期判定都为 2/2。两轮文本组均漏引注入题的导入、字段、注册和调用。首轮两组构造题评审返回无效，旧记录无法区分具体原因，索引组回答还提及了读取范围外的字段初值。最终轮扩大跨对象导入附近的读取范围，并明确限制无关字段推断。评审提示与既有的 800 字符、最多 16 个不重复证据行约束对齐，开始记录格式错误类别，未放宽判断阈值。最终两组没有格式错误。

人工检查确认最终索引组两题都正确给出了组装值，注入题也明确无法确定实际对象和服务端结果。构造题末尾对 Android 入参来源的概括仍偏宽，onPlan 内部取 row.original 已有源码，缺的是更上游的对象构造。最终索引组多用了 11 次工具尝试，诊断耗时增加约 2.58 秒。小样本存在模型波动，无法据此决定默认开启。

## 复现

按 [MCP 说明](../../mcp_server/README.md#optional-arkts-navigation)准备可选语法扩展。CBM 指向 0.12.1 可执行文件，ROOT 指向已测工程。模型评测使用已配置的模型，输出使用新的临时目录。

```sh
OUT=$(mktemp -d)
DATA=runtime/src/evaluation/datasets/arkui-receiver-callers.jsonl
uv run --project mcp_server python scripts/verify_receiver_calls.py --command "$CBM" --root "$ROOT" --output "$OUT/readback.json"
HARMONY_AGENT_CODE_INDEX_COMMAND='' npm --prefix runtime run live-eval -- --live "$DATA" --review-evidence --output "$OUT/text.json"
HARMONY_AGENT_CODE_INDEX_COMMAND="$CBM" HARMONY_AGENT_CODE_INDEX_TRANSPORT=stdio npm --prefix runtime run live-eval -- --live "$DATA" --review-evidence --baseline "$OUT/text.json" --output "$OUT/graph.json"
```
