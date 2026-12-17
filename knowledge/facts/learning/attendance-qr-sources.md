---
name: attendance-qr-sources
kind: mapping
description: 从我的页签到入口追到考勤二维码请求
aliases:
  - sign/get_code
  - go2Zcode
  - QRNewActivity
  - getStuSignQRCode
domains: [learning, account]
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-12-15
---

# 从我的页签到入口追到考勤二维码请求

- Android XesApp_Business_Modules（eda0812ee）在 `ucenter/src/main/java/com/tal/xes/business/ucenter/` 追 `view/fragment/UserCenterFragment.java` 的 `go2Zcode`、`view/activity/QRNewActivity.kt` 的 `getNewQrCode` 调用与 `net/CenterApis.java` 的 `getQrNewCode`。
- 鸿蒙 xesapp 7.106.0（79b55e645）在 `XesMine/src/main/ets/components/` 查 `mainpage/MineTabViewModel.ets` 的 `handleMineItemClick`、`student/SignQRCode.ets` 和 `network/MineNetApi.ets` 的 `getStuSignQRCode`。
- iOS XesAppMain（fb589b1ed）查 `XesAppMain/Class/Mine/ViewModel/QRCode/XesAppQRCodeViewModel.m` 的 `qRCodeImageApi`。

三端均可用 `/sign/get_code` 查考勤码请求。需分别核对目标产品的菜单、页面到达和接口结果。

以上为本地源码快照中的检索线索。组件提交与故障版本的对应关系及实际执行分支均需本轮核实。
