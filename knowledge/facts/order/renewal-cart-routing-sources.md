---
name: renewal-cart-routing-sources
kind: mapping
description: 跨续报分组、报名参数与下单入口
aliases:
  - orderGroupType
domains: [order]
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-12-15
---

# 跨续报分组、报名参数与下单入口

- 鸿蒙 xesapp 7.106.0（79b55e645）从 `XesOrder/src/main/ets/components/shoppingCart/` 下的 `model/CartOrderListItemBean.ets` 查 `orderGroupType`。沿 `BuyClassListPager.ets` 的 `commitOrderList` 核对 `model/CartPrepareOrder.ets` 的 `type`，再看 `net/BuyClassListApi.ets` 的 `postOrderList` 与 `postOrderPrepareOrder`。
- Android XesApp_Business_Modules（eda0812ee）以 `purchase/src/main/java/com/tal/xes/business/purchase/` 为起点，查 `mvvm/cart/entity/CartOrderListItemBean.kt` 和 `api/PurchaseApis.java` 中 `createOrderScholarship` 的调用方。
- iOS XesAppOrder（5168ac208）查 `Classes/OrderBusiness/ShoppingCharts8.0/Model/XesAppShoppingModel.h` 的 `orderGroupType` 与同目录树 `Controller/XesAppShoppingListViewController.m` 的 `gotoConfirmOrderVC:`。

可用 `/order/v1/order/prepareOrder` 对照请求。涉及选班资格再查 [[renewal-cross-business-line]]，勿把历史资格政策套到路由问题。

以上为本地源码快照中的检索线索。组件提交与故障版本的对应关系及实际执行分支均需本轮核实。
