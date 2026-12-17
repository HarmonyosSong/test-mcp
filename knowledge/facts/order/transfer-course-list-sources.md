---
name: transfer-course-list-sources
kind: mapping
description: 转班首屏的原班请求、解析与空态
aliases:
  - changeClass/v1/course/list
  - ClassChangePage
  - myCourseListApiStr
domains: [order, learning]
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-12-15
---

# 转班首屏的原班请求、解析与空态

- 鸿蒙 xesapp 7.106.0（79b55e645）查 `XesCourseCenter/src/main/ets/classChange/View/ClassChangePage.ets` 的 `getChangeList`、`courseList` 和 `isEmpty`，沿 `ViewModel/ClassChangePageViewModel.ets` 的 `requestClassChangeList` 核对 `classList`。
- Android XesApp_Business_Modules（eda0812ee）查 `atc_course/src/main/java/com/tal/xes/business/atc/api/API.kt` 的 `getCourseList` 与 `TransfClassesBean`。
- iOS XesAppCourseCenter（11a0988be）从 `Classes/TransferClass/XesAppTransferClassMacro.h` 的 `myCourseListApiStr` 追到调用方。

请求路径可搜 `/backstage/xes/changeClass/v1/course/list`。区分字段缺失、空数组和有值但页面没显示。若已能选原班，仅目标班不可选，再核对 [[course-swap-restrictions]]。

以上为本地源码快照中的检索线索。组件提交与故障版本的对应关系及实际执行分支均需本轮核实。
