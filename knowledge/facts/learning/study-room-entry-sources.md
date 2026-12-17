---
name: study-room-entry-sources
kind: mapping
description: iOS HD 学习工具菜单下发与网页跳转
aliases:
  - menu4HD
  - pushInfoCardByData
  - XCLMineHomeViewModel
domains: [learning, shared]
applies_to: [ios]
authority: auto
updated_at: 2026-12-15
---

# iOS HD 学习工具菜单下发与网页跳转

iOS HD 的候选入口见 CloudLearning_Study（78e991a8d）的 `XCLMine/`。

- 在 `ViewModel/XCLMineHomeViewModel.swift` 中查 `requestLayoutItems`、`kgetLayout` 和 `/backstage/xes/common/v1/menu4HD`，核对菜单数据来源与默认数据。
- 在 `Controller/XCLMineViewController.swift` 查 `pushInfoCardByData`，核对 `model.url`、`XesAppRouterTool.canOpen` 与 `OpenWebView`。

这些位置是通用菜单实现。需要用本次菜单响应或点击记录确认“我的书房”是否经此跳转。菜单接口成功无法证明网页已加载，检索不到书房字样也不能排除动态入口。

以上为本地源码快照中的检索线索。组件提交与故障版本的对应关系及实际执行分支均需本轮核实。
