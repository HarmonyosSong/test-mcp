# Android Kotlin 大仓库调用导航验证

2026 年 12 月 16 日。本轮使用真实 Android 业务模块的固定源码快照，验证调用导航、源码回读和证据归属。没有调用诊断模型，也没有向业务仓库写入文件。

## 发现的问题

快照包含 1,186 个可索引文件。Kotlin 调用关系解析原先按快照文件顺序扫描，达到单次 64 文件解析预算后停止。目标 `CourseCartRemoteRepository.kt` 排在预算之外，因此大纲能够找到声明，后续四个反查却全部为空。

失败记录保存在 [android-cart-before-2026-12-16.json](android-cart-before-2026-12-16.json)。这说明小工程单测通过，仍可能在大仓库中漏掉同文件调用。

## 修复与第一次复测

先调整扫描顺序，让目标声明文件先于其他普通文件进入解析预算，保留用户指定调用文件的优先级。第一次回放恢复了四处调用，但仍只解析 64 个文件。随后将 Kotlin 候选解析顺序扩展为按目标、指定调用文件、显式导入、关联声明及直接调用线索安排，并在预算之外发现潜在的同包声明时保守阻止歧义边。出向导航沿目标函数体和导入继续安排候选。解析数量与字节上限保持不变。无法解析和扫描不完整的提示继续返回。

使用同一原始快照，经产品的 stdio 客户端调用大纲与调用导航，再由 Runtime 的 `graphCallerPages` 规划读取，使用 `read_project_file` 回读实际源码。预期行号仅用于评分，没有用于规划读取。导航本身不登记为源码证据。

| 目标函数 | 调用方 | 调用行 | 修复前找到并回读 | 调整顺序后找到并回读 |
| --- | --- | ---: | --- | --- |
| `requestClassConflict` | `requestCartAmount` | 93 | 否 | 是 |
| `postCouponVirtualCancel` | `requestPrepareOrder` | 227 | 否 | 是 |
| `getDetailedSelectedInfo` | `requestPrepareOrder` | 232 | 否 | 是 |
| `getClassId` | `requestPrepareOrder` | 277 | 否 | 是 |

四个调用方的函数声明也全部读到。五次导航请求后，执行五次源码读取，交付 14,372 个内容字符并登记五条源码观测。每条观测核对 Android 平台、仓库 ID、commit、路径与实际交付行号，并核对调用表达式的 UTF-8 字节列。

调整扫描优先级前后的对照保存在 [android-cart-priority-2026-12-16.json](android-cart-priority-2026-12-16.json) 和 [android-cart-final-2026-12-16.json](android-cart-final-2026-12-16.json)，与失败记录使用相同快照 ID。最终复测四处仍全部找回并完成回读。commit 为 `f604488268683e40fbed8d25c697969d6f8af3a2`。

## 结果边界

最终复测仍解析 64 个文件，且报告扫描受限与一个解析错误。候选相关性使用词法线索安排扫描，不会单独据此确立调用边。预算外声明检查也使用词法线索，可能漏掉罕见写法。4/4 仅表示这四处已知同文件调用找回并读到原文。它不能证明全仓调用已找全，也没有衡量最终回答质量、线上耗时或整体成本收益。

随后已增加 Kotlin 单例 object 显式导入及别名解析，并针对参数、局部变量、构造参数、继承、私有成员、重载和未解析分类器保持保守边界。2026 年 12 月 16 日另一组真实跨文件样本首次复测为 0/2，失败记录见 [跨文件样本记录](../code_index/kotlin-crossfile-review-2026-12-16.json)。

## 2026 年 12 月 17 日跨文件复测

本轮补上继承类中唯一显式导入函数的候选解析、唯一 Kotlin 星号导入解析，以及重载方法的独立声明定位。沿用相同 Android 固定快照后，先前两处调用均找回并完成已知行回读：

| 目标函数 | 调用方 | 调用行 | 导入行 | 结果 |
| --- | --- | ---: | ---: | --- |
| `getFirstYoungModeDialog` | `HomeActivity.showYoungModeDialog` | 1282 | 118 | 找到并回读 |
| `getTypeface` | `TransfClassConfirmCardView.showCouponInfo` | 210 | 14 | 找到并回读 |

完整响应、读取内容及源码哈希保存在 [kotlin-crossfile-2026-12-17.json](../code_index/kotlin-crossfile-2026-12-17.json)。本次共 6 次导航请求、9 次源码读取，交付 3,199 个源码字符，用时约 6.34 秒。快照仍为 `f604488268683e40fbed8d25c697969d6f8af3a2`，源文件哈希前后相同。

两条新增关系均附带 `lexical_candidate` 和 `supertype_resolution: unknown`。这说明固定源码快照没有提供足够信息确认 Android 依赖图中的所有父类型，也没有证明 Kotlin 编译器最终绑定。测试覆盖了唯一导入、星号导入冲突、已知父类型同名方法遮蔽、参数遮蔽、歧义导入和重载方法中的独立调用位置。有限样本通过只证明这些目标关系可被发现并回读，不代表全仓召回率。扫描依然受每次最多 64 个文件、1,000,000 字节和每文件 128,000 字节的预算限制。本轮没有更改默认索引开关，也没有部署。

## 复现

`ROOT` 指向对应 Android 业务模块的固定快照。输出文件需要使用尚不存在的路径，以保留历史结果。

```sh
cd runtime
node --import tsx scripts/verify-android-cart.mjs "$ROOT" "$OUTPUT"
```
