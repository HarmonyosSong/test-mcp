# Kotlin r2 索引修复闭环

## 交付范围

- 基线：`experiments/code_index/kotlin-r2-paired-2026-12-17-fixed-runner-baseline/`。
- 最终结果：本目录；原始检索与独立评分使用不同的 `python -I` 进程。
- 中间目录 `kotlin-r2-paired-2026-12-17-index-fix/` 也完整保留。它生成后又补充了 companion 属性可见性规则，因此最终结论只使用本目录，不覆盖任何旧记录。
- 冻结标注、问题投影、固定源码和旧 raw/scores 均未修改。冻结标注 SHA-256 仍为 `d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`。

## 基线与最终结果

| 方法 | 结果 | 声明命中 | 项目源码边召回 | 外部未解析 / 未返回 | 候选位置覆盖 | 工具调用 | 读取页 | 总 Token | 逐题耗时和 (ms) |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 文本 | 基线 | 6/6 | 4/4 | 16 / 5 | 30/30 | 35 | 9 | 11,474 | 161.570 |
| 文本 | 最终 | 6/6 | 4/4 | 16 / 5 | 30/30 | 35 | 9 | 11,474 | 167.934 |
| 内置索引 | 基线 | 5/6 | 1/4 | 0 / 21 | 8/8 | 24 | 7 | 10,138 | 184.960 |
| 内置索引 | 最终 | 6/6 | 4/4 | 0 / 21 | 13/13 | 27 | 9 | 12,109 | 205.171 |

内置索引新增命中：

- `kotlin-utils-004-call-001`：`LocationManagerUtil.instance.getLocation(...)`，第 92 行调用连到第 97 行声明。
- `kotlin-utils-005-call-001` 和 `kotlin-utils-005-call-002`：companion 内两次裸 `priceLabel()` 调用均连到第 23 行声明。
- `kotlin-utils-005` 的 `priceLable` 声明进入 outline，`target_qn_not_found` 消失。
- 原有 `kotlin-utils-006-call-002` 对照样本继续命中。

内置索引增加 3 次工具调用、2 页读取和 1,971 Token，来自新增候选及其实际源码回读。候选覆盖分母也从 8 增至 13，不能把 8/8 与 13/13 解读为同一批位置的覆盖率变化。耗时仅为单次运行记录，不是性能基准。

两种方法均未出现工具失败、项目源码正例漏召或扫描不完整标记。21 条外部声明未核实项仍单独统计，不计误报，不输出整体精确率。

## 实现改动

- `mcp_server/src/harmony_repo_mcp/builtin_index.py`
  - 新增共享的 Kotlin 类成员展开逻辑，让类体直接成员与 `companion_object.class_body` 成员共同进入 outline 和调用声明表，owner 保持外层类。
  - 支持 `ClassName.property.method()` 嵌套 navigation receiver。
  - 连边前要求类名与最终方法候选唯一、companion 属性唯一、属性显式 `user_type` 与该类一致，并沿用导入、局部遮蔽、private 与未解析声明检查。
  - 跨文件或跨 owner 的私有 companion 属性不连边；同类内部合法访问仍可连边。
  - 未加入样本名称、路径或行号特判。
- `mcp_server/tests/test_kotlin_backend.py`
  - companion 函数及多行声明进入 outline。
  - companion 内同类裸调用产生两条独立调用边。
  - 跨文件实例链只在属性类型匹配时连边；错误类型与跨文件私有属性不连边，同类内部私有属性访问可连边。

基线前已审核的运行器与评分改动继续沿用：补充候选声明/调用位置回读、退出校验后写成功标志，以及机器可读的候选位置覆盖。对应文件为 `run_kotlin_r2_eval.py`、`score_kotlin_r2_eval.py` 和 `experiments/code_index/tests/test_kotlin_r2_eval.py`。

## 验证证据

新增测试均先观察到预期失败，再实现并转绿：

- outline：空名称集合 → `label`、`render`。
- companion 裸调用：无 outbound 边 → 第 6、7 行两条边。
- 实例链：无边 → 只保留类型匹配且可访问的边。
- 同类私有属性用例曾因实现误读 modifiers 而无边，修正变量节点与可见性判断后转绿。

最终代码验证：

- `uv run --project mcp_server pytest -q mcp_server/tests/test_kotlin_backend.py`：28 passed（最终可见性增强后，focused 实例链测试及全套 840 项再次通过）。
- `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q mcp_server/tests experiments/code_index/tests`：840 passed。
- Ruff：All checks passed。
- 最终 raw/config 均为 `complete=true`、`source_unchanged=true`；两种方法各六目标齐全。
- 独立复核 15/15 源码哈希、标注/问题哈希、逐题预算及候选覆盖，结果通过。

## 剩余缺陷与证据边界

- 本样本只有 15 个 Kotlin 文件、六个目标和四条已确认项目源码边；4/4 不能外推为全仓或其他 Kotlin 代码的召回率。
- 新实例链仍是保守解析：要求简单的 `ClassName.property.method()`、唯一 classifier、companion 属性显式简单类型和唯一最终方法。类型推断、更多段 receiver、通配符导入提供的新实例链及重载选择仍可能不返回候选。
- 文本检索仍有 7 个未标注候选，保留待人工复核；外部未核实项不能据此计算误报或整体精确率。
- 自动生成的 `REPORT.md` 末句沿用评分器固定措辞“索引实现与评测样本均未修改”，这里指原始运行过程不修改输入；本次评测前实际修改了上述索引实现，冻结样本未修改。
- 本次未开展其余语言的跨语言验收，未 commit，也未进入最终提交准备，等待用户审核。
