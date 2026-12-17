---
name: cross-report-settlement-sources
kind: mapping
description: 跨报成功记录的按钮显示与结算跳转
aliases:
  - CrossReportSucceedListItem
  - kuabaoStatus
  - CrossReportSucCardView
  - XesAppCRSuccessTableViewCell
domains: [order]
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-12-15
---

# 跨报成功记录的按钮显示与结算跳转

- 鸿蒙 xesapp 7.106.0（79b55e645）从 `XesOrder/src/main/ets/components/crossReport/` 下的 `view/CrossReportSucceedListItem.ets` 查 `goPaymentVisible`，在 `CrossReportSucceedListPage.ets` 查 `goChartClick`。
- Android XesApp_Business_Modules（eda0812ee）查 `atc_course/src/main/java/com/tal/xes/business/atc/widget/CrossReportSucCardView.kt` 的 `setData`。
- iOS XesAppCourseCenter（11a0988be）查 `Classes/CrossReport/CRSucceedRecord/View/XesAppCRSuccessTableViewCell.m` 的 `setModel:` 与 `Controller/XesAppCrossReportSucceedRecordVC.m` 的跳转处理。

逐端对照 `sourceClassPaied`、`kuabaoType`、`kuabaoStatus` 和 `orderCreated`。旧版本可能不同，尤其要核对数字与字符串转换。仅凭“跨报成功”无法判断付款状态。

以上为本地源码快照中的检索线索。组件提交与故障版本的对应关系及实际执行分支均需本轮核实。
