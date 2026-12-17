# 从底层方法追到页面入口

2026 年 12 月 15 日

## 这次补上了哪些调用

之前从播放接口反查，只能看到中间层调用。页面持有的播放器是可选字段，调用写成 `this.player?.start()`。定位到中间层还不足以知道页面是否会进入播放逻辑。现在从底层方法反查时，索引会继续找谁导入了中间类、哪个字段引用了它、哪一行调用了那个方法。Runtime 核对路径、类名、方法名和声明首行，回读对应源码。

正向和反向共用相同的导入、字段、赋值与调用检查。同文件有多个待查方法时，一次遍历保留各自的调用。发现同名导入、默认导出冒充具名导出、只引用方法或跨普通函数的 `this` 时跳过。可选接收者用 `optional_receiver` 标明。直接传给函数或构造器的箭头回调记录 `callback_line`，在这一跳停止。方法自身的可选调用 `obj.method?.()` 仍跳过。

每个方向最多两跳、六个候选。两跳共用每次 64 个文件和 1,000,000 字节的解析预算。Runtime 预查每端最多选六个初始阅读窗口。相邻字段与赋值可以共用一页。只有读取结果覆盖相应行时，模型才能用它们证明源码行为。

## 真实快照前后对照

同一份 7.106 快照，[改动前](../code_index/receiver-chains-before-2026-12-15.json)和[改动后](../code_index/receiver-chains-2026-12-15.json)指纹相同。验证用 Runtime 生成阅读窗口，核对读取工具交付的每个目标行与快照原文。表中完成要求同时匹配调用位置、对应元数据以及指定行。

| 查询 | 之前 | 现在 | 回读页数变化 | 解析文件数变化 |
| --- | --- | --- | ---: | ---: |
| AbstractBasePlayer.getDuration | 只读到 XesPlayer | 回读到页面第 90 行，包含字段和赋值 | 3 → 6 | 4 → 12 |
| AbstractBasePlayer.start | 只读到中间层和本文件 | 回读到页面第 355 行，包含字段和赋值 | 3 → 6 | 4 → 25 |
| CartRootListDataSource.initCheckMap | 未读到调用页 | 回读购物车第 115 行回调和第 127 行调用 | 0 → 3 | 2 → 2 |

三组完整回读从 0/3 到 3/3。两条播放路径已用满六页。中间字段声明为基类，赋值涉及具体实现，静态链路无法确定运行时最终执行了哪个覆盖方法。购物车的调用受回调和非空条件约束。预选样本不能推算全仓召回率。

[静态方法验证](../code_index/static-calls-2026-12-15.json)另核对 WebSocket、WebView 注入和购物车 ViewModel 的七个预选位置。1,096 个 ETS 文件中有三个解析错误。脚本在其余文件中找到 907 个满足跨文件相对导入与静态声明条件的调用表达式，其中 767 个通过当前规则筛选。两次筛选共用解析逻辑，不能作为独立标注的精确率或召回率。另一份 681 文件工程的[历史样本回归](../code_index/receiver-chains-regression-2026-12-15.json)继续覆盖导入、组件和跨对象三组合计 32 个位置。

## 模型能否给出正确的值

[两道合成题](../../runtime/src/evaluation/datasets/receiver-chains.jsonl)共用同一套页面、模型类和 API。题设已进入按钮回调。鸿蒙对象存在时，输入 `" se-4 "` 先去空格再转大写，组装为 `"SE-4"`。对象为 `undefined` 时，求值到 `?.` 即短路，没有调用下游方法，也没有本次组装值。Android 两次都传入 `row.original`，得到 `"K9"`。

[逐题原始回答、复核理由和成本](receiver-chains-2026-12-15.json)包含同一模型 deepseek-v4.1-flash、题库与评审版本的三轮配对记录。每行统计两题。页覆盖衡量引用页合起来是否覆盖全部指定行，无法保证逐句引用准确。时间为诊断累计值，评审另计。测试与其他本地任务有并行，耗时只作记录。

| 轮次 | 引用页覆盖 | 自动复核支持 | 工具尝试 | 诊断输入 / 输出 Token | 诊断秒 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 首轮文本 | 0/2 | 0/2 | 12 | 20,327 / 1,351 | 22.79 |
| 首轮内置 | 1/2 | 1/2 | 20 | 一题用量未知 | 20.14 |
| 补查类名后文本 | 2/2 | 2/2 | 20 | 22,579 / 1,436 | 18.00 |
| 补查类名后内置 | 2/2 | 1/2 | 20 | 22,264 / 1,403 | 19.24 |
| 加入空值代入后文本 | 2/2 | 1/2 | 20 | 22,673 / 1,511 | 31.33 |
| 加入空值代入后内置 | 2/2 | 2/2 | 20 | 22,381 / 1,481 | 21.69 |

- 首轮文本组只读到鸿蒙组装函数，错误借用 Android 的 K9。内置组第二题在诊断模型请求时返回 Bad Request，未生成回答。该次保留在分母中。
- 文本回退现在可以用完整页面里唯一导出的简单类名定位候选。第二跳检查相对具名导入和对应字段上的调用，仍需源码核实。第二轮内置组有一题因导入表述被判矛盾，另有回答把未执行的假设值写进结果表。
- 第三轮内置组两题的核心推演正确。人工复核仍发现空值题把导入也标作“未执行”，可选链只决定该次方法调用。文本组一题同时写了短路和进入方法后返回。新增校验要求题设有明确空值、已读可选调用、同一行引用与明确矛盾。重放 11 份有效回答时，只有这份回答触发了新检查。首次回放暴露 `vm?: Model` 的问号被识别为疑问句，修复后复验通过。回放只验证拦截，未验证重答能否纠正。

题目参与了开发，两组成本和复核结果有波动。还需用独立问题比较完整诊断质量、调用成本和延迟。保留显式开启策略。

## 复现

按 [MCP 文档](../../mcp_server/README.md#optional-arkts-navigation)准备 ArkTS 语法扩展。设置 ROOT 为对应的 7.106 快照，LEGACY_ROOT 为测量过的 681 文件工程。以下命令只在本地查源码或回放已保存的回答。

```sh
OUT=$(mktemp -d)
uv run --project mcp_server python scripts/verify_receiver_chains.py --root "$ROOT" --output "$OUT/chains.json"
uv run --project mcp_server python scripts/verify_static_calls.py --root "$ROOT" --output "$OUT/static.json"
uv run --project mcp_server python scripts/verify_builtin_index.py --root "$LEGACY_ROOT" --output "$OUT/regression.json"
(cd runtime && node --import tsx scripts/replay-receiver-chains.mjs)
```

下面两次调用使用已配置的模型，会产生用量。两组独立运行，遇到失败时检查各自的输出文件。当前代码包含第三轮之后的校验修正。

```sh
OUT=$(mktemp -d)
for mode in fast builtin; do
  HARMONY_AGENT_CODE_INDEX_MODE="$mode" HARMONY_AGENT_CODE_INDEX_COMMAND="" \
    npm --prefix runtime run live-eval -- --live runtime/src/evaluation/datasets/receiver-chains.jsonl \
    --review-evidence --output "$OUT/$mode.json"
done
```
