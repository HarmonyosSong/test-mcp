# Kotlin 六目标样本冻结草案说明（r2）

日期：2026-12-17

## 状态与复核边界

- 标注身份：**模型标注，待人工复核**。
- `human_review.status`：**`pending`**；六个目标及所有调用标注均未标记为人工确认。
- 当前产物是**待人工复核的冻结草案**。SHA-256 只证明文件内容和标注行未变化，不证明标注语义正确，也不替代人工复核。
- 尚未运行文本检索或 AST 对照，因此没有计算或宣称召回率。

r2 根据首轮审核意见修订：r1 的三个目标只有 Android API 等外部依赖调用，不能单独承担项目源码调用边评测。r2 保留它们为外部依赖边界样本，并补充三个具有范围内已知正例的目标。

## 范围与来源

- 仓库：`peiyou_xueersiapp_XesApp/XesApp_Business_Modules`
- 固定 commit：`f604488268683e40fbed8d25c697969d6f8af3a2`
- 请求版本：`apphome-V7.106.0.0-2831`
- 限定目录：`common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils`
- 范围：交接清单中的同一组 15 个 Kotlin 文件，未读取其他候选源码文件扩大范围

这是参与过开发的快照中的新增样本，不是严格独立 holdout。独立性仅按交接清单可核查的记录披露：15 个文件均未命中已知开发、修复、审核、回归记录或排除文件的相同内容哈希，不承诺无法证实的全部历史。

## 选择方法

r1 按相对路径、声明行顺序选择三个非重载具名函数或方法，优先保留函数体内存在显式调用的目标。选择前未查看文本检索或 AST 索引结果。

r2 只从已经阅读的同一 15 文件中补充三个非重载目标，分别覆盖跨文件调用、同类重复调用和同类私有函数调用；每个目标至少有一个能在限定范围内确认声明的直接调用。补充过程同样未使用索引结果。

## 样本角色与已知正例

| 目标 | 声明位置 | 样本角色 | 范围内已知正例 |
| --- | --- | --- | --- |
| `ClipboardUtil.clipboardCopyText` | `ClipboardUtil.kt:8` | 外部依赖边界 | 无 |
| `ClipboardUtil.clipboardTextLength` | `ClipboardUtil.kt:15` | 外部依赖边界 | 无 |
| `ClipboardUtil.toWX` | `ClipboardUtil.kt:26` | 外部依赖边界 | 无 |
| `LatLngEncryptUtil.refreshLocation` | `LatLngEncryptUtil.kt:91` | 项目源码正例 | 第 92 行 → `LocationManagerUtil.getLocation`，声明于 `LocationManagerUtil.kt:97` |
| `SymbolUtils.priceLable` | `SymbolUtils.kt:42–49` | 项目源码正例 | 第 52、54 行 → `SymbolUtils.priceLabel`，声明于 `SymbolUtils.kt:23` |
| `TalUriParamsUtil.urlSplit` | `TalUriParamsUtil.kt:141` | 项目源码正例 | 第 145 行 → `TalUriParamsUtil.TruncateUrlPage`，声明于 `TalUriParamsUtil.kt:118` |

前三个目标的 7 个直接显式调用全部指向限定范围外的声明，继续保留为 `undetermined_external_declaration`，不再被表述为能够衡量项目源码调用边的样本。

## 项目源码调用边召回率分母

后续若运行对照，项目源码调用边召回率只使用以下 4 个冻结草案正例：

| call_id | 调用位置 | 目标声明 |
| --- | --- | --- |
| `kotlin-utils-004-call-001` | `LatLngEncryptUtil.kt:92` | `LocationManagerUtil.kt:97` |
| `kotlin-utils-005-call-001` | `SymbolUtils.kt:52` | `SymbolUtils.kt:23` |
| `kotlin-utils-005-call-002` | `SymbolUtils.kt:54` | `SymbolUtils.kt:23` |
| `kotlin-utils-006-call-002` | `TalUriParamsUtil.kt:145` | `TalUriParamsUtil.kt:118` |

两个 `priceLabel()` 调用是不同调用点，分别计数。外部依赖调用不进入该分母，单独报告为边界项。上述分母仍须人工确认后才能作为正式基准。

## 全部调用与外部边界统计

- 目标数：6，其中外部依赖边界目标 3 个、含项目源码正例目标 3 个。
- 直接显式调用表达式：25 个。
- 能对应到限定 15 文件内声明的正例：4 个。
- 外部声明未核实项：21 个，均标为 `undetermined_external_declaration`。
- 上述外部项包括 Android API、Java / Kotlin 标准库和限定范围外的项目工具类，不混入项目源码调用边召回率分母。
- 属性读取、属性赋值、字符串运算符和数组下标运算符未计作显式函数调用。

`priceLable` 与 `priceLabel` 是相似但不同的名称：查找 `priceLable` 声明时，`priceLabel` 是干扰项；分析 `priceLable` 第 52、54 行的调用边时，`priceLabel` 是正例目标。JSON 按任务记录这一上下文角色，避免双重判定。六个入选目标均未找到完全同名干扰。

## 完整性校验

- 15 / 15 文件的 SHA-256 与 `next-kotlin-source-manifest-2026-12-17.json` 一致。
- 交接清单 SHA-256：`c1ea14cb1a5d2a442f7fd451d07f3406aaccd3fa912baea25c7d7655046f9616`。
- r1 标注 JSON SHA-256：`8667babf91ec33bb6d4163e7170ffa39dc5a21d82c3f7b348a5155d73b3bfb10`，仅用于追溯，已由 r2 取代。
- r2 标注 JSON SHA-256：`d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`。
- r2 校验确认 6 个声明、25 个显式调用及 4 个正例目标声明的路径、行号和内容哈希均与当前源码匹配。
- 多行声明和调用同时保存首行哈希与范围哈希；范围哈希按范围内各行以 `\n` 连接后的 UTF-8 内容计算。
- 文件哈希按原始字节计算；行哈希按不包含换行符的 UTF-8 行内容计算。

机器可读标注及全部 15 文件哈希见 `kotlin-sample-labels-2026-12-17-r2.json`；当前草案哈希另存于 `kotlin-sample-labels-2026-12-17-r2.json.sha256`。

## 本节点未做事项

未运行文本检索或 AST 对照，未调用诊断模型，未计算精确率、召回率、Token 或耗时，未修复索引，未修改默认配置，未部署，未将任何标注标记为人工确认。
