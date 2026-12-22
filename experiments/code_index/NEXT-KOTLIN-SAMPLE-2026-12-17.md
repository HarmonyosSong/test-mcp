# 下一节点交接，仅 Kotlin 三个目标的样本标注

2026 年 12 月 17 日。上一份任务同时要求五语言评测，范围过大。本节点缩小为一个缓存快照、一个目录、三个目标的标注与冻结，完成后先交给审核。

## 已核实的源码位置

本机绝对路径如下。

```text
/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/registry-535a93b85d26852d7c15/f604488268683e40fbed8d25c697969d6f8af3a2
```

仓库地址如下。

```text
https://git.100tal.com/peiyou_xueersiapp_XesApp/XesApp_Business_Modules.git
```

固定 commit 为 `f604488268683e40fbed8d25c697969d6f8af3a2`，请求版本为 `apphome-V7.106.0.0-2831`。这些信息来自快照根目录的 `.harmony-agent-snapshot.json`。当前目录是 GitLab archive 导出的源码，不依赖目录中存在 `.git`。

## 本节点只做这些

1. 只阅读下列 15 个文件，在此目录内按相对路径、声明行顺序选择三个非重载具名函数或方法，优先选函数体内存在显式调用的目标。可包含无调用目标，不为凑齐某种关系扩大范围。
2. 为三个目标标注声明路径、声明行、直接调用表达式与行号，以及仅在当前 15 文件范围内能核实的目标声明。外部依赖、动态绑定或不能确定的目标单列为无法判定，保留理由。
3. 在这 15 文件范围内标出可见的同名干扰。没有真实负例时写明未找到，不编造负例。
4. 保存 `kotlin-sample-labels-2026-12-17.json` 和一份简短 Markdown 说明，放到本目录。标注文件记录被读文件的 SHA-256、源码行和标注者身份。模型生成的标注注明待人工复核。
5. 完成后先交给我 review。本节点不跑文本与 AST 对照，不调用诊断模型，不修复索引，不改默认配置，不部署，也不需要寻找其他语言或外部仓库。路径与文件哈希清单已由本次交接生成。

## 限定目录及文件

以下目录相对于上面的快照根目录。

```text
common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils
```

- `AlphaConvertUtil.kt`
- `CheckPageUtil.kt`
- `ClipboardUtil.kt`
- `CommonTrackUtil.kt`
- `FileUtils.kt`
- `FloatWindowUtils.kt`
- `HighlightStrUtil.kt`
- `IChangeStudentHelper.kt`
- `IntentMapUtils.kt`
- `LatLngEncryptUtil.kt`
- `LocationManagerUtil.kt`
- `SymbolUtils.kt`
- `TalUriParamsUtil.kt`
- `TeacherImageHelper.kt`
- `WsAccessUtil.kt`

## 已知开发与验证排除文件

下列路径同样相对于快照根目录。每个文件均已核实存在。

- `purchase/src/main/java/com/tal/xes/business/purchase/mvvm/cart/repository/CourseCartRemoteRepository.kt`
  已知使用记录见 `experiments/runtime_audit/REPORT-ANDROID-CART-2026-12-16.md`。
- `apphome/src/main/java/com/xes/jazhanghui/activity/mvp/navigator/view/dialog/YoungModeDialogUtil.kt`
  已知使用记录见 `scripts/verify_kotlin_crossfile.py`。
- `apphome/src/main/java/com/xes/jazhanghui/activity/mvp/home/HomeActivity.kt`
  已知使用记录见 `scripts/verify_kotlin_crossfile.py`。
- `common_ktx/src/main/java/com/tal/xes/app/common/ktx/ext/view/FontView.kt`
  已知使用记录见 `scripts/verify_kotlin_crossfile.py`。
- `atc_course/src/main/java/com/tal/xes/business/atc/widget/TransfClassConfirmCardView.kt`
  已知使用记录见 `scripts/verify_kotlin_crossfile.py`。

完整的保守排除清单见同目录 `next-kotlin-source-manifest-2026-12-17.json` 的 `excluded_files`，每项包含源码路径、SHA-256 和引用记录。扫描覆盖 `experiments/`、`scripts/`、`docs/`、`runtime/scripts/`、`runtime/src/evaluation/`、`runtime/test/`、`mcp_server/tests/` 中的文本产物，使用文件名匹配，可能因同名而多排除。本轮共扫描 574 份记录，排除 38 个 Kotlin 文件。限定目录 15 个文件均未命中记录，也未与本轮排除文件的内容哈希相同。

## 独立性与审核边界

这是参与过开发的快照中的新增样本，不能称为严格独立 holdout。当前只确认在上述记录范围内未找到这 15 个文件名，不能证明历史上从未被使用。后续对照应按新增样本统计，结论限定在冻结目录内。本次交接只检查了候选路径、文件大小、哈希和历史文件名引用，未读取候选源码正文挑题，也未执行导航评测。

## 交给审核的内容

- 三个目标的标注 JSON。
- 简短说明，列出确认与无法判定项、真实负例是否存在，以及标注由谁完成。
- 对照本交接清单核实文件哈希未变。

不要求在这个节点交付精确率、召回率、Token 或五语言结论。标注审核后，再按同一批冻结样本确定运行预算和对照步骤。
