/** 历史会话 conv-2ce81e6cc2 的只读摘录：用于离线回归，不代表历史记录被修改。 */
export const CONV_2CE81E6CC2_REGRESSION = {
  "conversationId": "conv-2ce81e6cc2",
  "questionMessageId": "msg-cc8d36194c",
  "preliminaryMessageId": "msg-55fc61e877",
  "supplementMessageId": "msg-39a1fd0cf3",
  "consultationId": "consult-74ec4073285d",
  "question": "鸿蒙端7.105.0学而思app 点击跨报---成功记录---多退少补情况下，应该展示「去结算」按钮，实际上没有展示",
  "historicalPreliminaryText": "判定：可能定位\n\n鸿蒙 7.105.0 的成功记录页里，「去结算」的显示由 `goPaymentVisible` 控制，判断依据与普通跨报列表用的不是同一套字段，因此在「多退少补」下很容易不命中。\n\n**已确认的源码事实（harmony 7.105.0，commit 0a85dc817b3bde9）**\n\n- 按钮显隐开关在 `CrossReportSucceedListItem.ets` 的 aboutToAppear 里赋值：`goPaymentVisible = !sourceClassPaied || (kuabaoType === 3 && kuabaoStatus === \"4\")`（ev-e5b2fca2e2a7ba71）。按钮 `Text(\"去结算\")` 和它左侧的分隔线都绑定这个开关，为 false 时直接 `Visibility.None`（ev-1bc7d9a03e93e04c）。\n- 也就是说，只有「原班未缴费」，或「`kuabaoType` 为 3 且 `kuabaoStatus` 为字面量 `\"4\"`」这两种情况才会出现按钮。`kuabaoType`、`kuabaoStatus` 在模型里只有默认值 `0` / `''`，没有类型枚举，代码里也没有对 `\"4\"`、`3` 的语义说明（ev-4765d7dfebbb6451、ev-75645f7116248dbf）。\n- 作为对照，普通跨报列表 `CrossReportListItem.ets` 用的是 `pendingPayment`：等于 `crossPayment(\"0\")` 时隐藏，等于 `crossPendingPayment(\"1\")` 时展示（ev-6fa5d655805210d9、ev-75645f7116248dbf）。两处判定字段不同，成功记录页没有复用 `pendingPayment`。\n- 成功记录页 `changeListData` 只补了 `showTitle`，没有对 `sourceClassPaied`、`kuabaoType`、`kuabaoStatus` 做任何转换或补齐（ev-c7f6c79b4e6de2cc），所以卡片上看到的是接口原值。\n\n**当前最有依据的判断**\n\n多退少补这类记录在成功记录接口里如果返回 `sourceClassPaied = true`（原班已缴费），且 `kuabaoType/kuabaoStatus` 不是 3 和 `\"4\"`，条件整体为 false，按钮就会被隐藏 —— 这正是现象对应的分支。这也解释了为什么同一笔记录在普通跨报列表（走 `pendingPayment`）能看到入口、在成功记录页看不到。\n\n**尚未核实**\n\n服务端成功记录接口在多退少补场景下 `sourceClassPaied`、`kuabaoType`、`kuabaoStatus`、`pendingPayment` 的实际返回值，以及 `kuabaoType === 3`、`kuabaoStatus === \"4\"` 的服务端定义，本地源码无法证明。已把这些问题提交服务端协查，结果由系统另行推送。\n\n因为用户没给学员 uid 和版本内日志，这轮只做到源码条件定位；如果你能提供具体学员编号和复现时间，可以进一步核对这笔记录接口返回的原始字段值，确认是字段缺失还是判断条件漏了「多退少补」这一支。",
  "historicalSupplementText": "判定：已定位\n\n鸿蒙 7.105.0「多退少补」成功记录不显示「去结算」，根因是 `kuabaoStatus` 的**类型不匹配**：服务端成功记录接口返回的是数字 `4`，客户端却用字符串 `\"4\"` 做严格比较，第二个显示条件永远不成立（ev-e5b2fca2e2a7ba71）。\n\n- **显示条件**：`goPaymentVisible = !sourceClassPaied || (kuabaoType === 3 && kuabaoStatus === \"4\")`，按钮绑定该开关，为 false 时直接不渲染（ev-e5b2fca2e2a7ba71、ev-1bc7d9a03e93e04c）。\n- **为什么多退少补走第二个条件**：该场景原班已缴费，`sourceClassPaied = true`，`!sourceClassPaied` 为 false，只能靠 `kuabaoType === 3 && kuabaoStatus === \"4\"` 点亮；而接口返回的 `kuabaoStatus` 是数字 `4`，`4 === \"4\"` 为 false，按钮就不展示。普通未缴费记录走第一项仍能显示，所以现象集中在多退少补。\n- **服务端字段类型**：`/backstage/xes/kua/v1/class/successRecord` 返回的 `KuaBaoSuccessRecordDataDto.ClassGroup` 中 `kuabaoStatus`、`kuabaoType` 均为 `Integer`，聚合层只透传、不做类型转换；上游 `/kuabao/list` 虽是字符串 `\"4\"`，经聚合服务反序列化后再输出即为数字。\n- **客户端模型不一致**：`ClassGroupsBean` 把 `kuabaoStatus` 声明为 `string`（初始 `''`）、`kuabaoType` 声明为 `number`，clone 直接赋值不做转换（ev-afbbc34d4a6ecf5c、ev-537f010070f390ab），所以数字 4 会被原样带进严格比较。\n\n**修复建议**：客户端改为数字比较（`kuabaoStatus === 4` 或 `Number(kuabaoStatus) === 4`），并同步核对 7.105.0 安装包内反序列化模型是否已把该字段转成 string；若会转，需统一服务端输出类型或客户端比较方式。\n\n**未核实边界**：尚无该学员的现场请求日志和 uid，未核对本次实际响应报文；以上结论基于生产部署源码和客户端 7.105.0 源码，不能确认安装包内反序列化模型的具体定义。",
  "receiptEvidenceId": "ev-9883c67a9e0e15e1",
  "sourceEvidenceIds": [
    "ev-e5b2fca2e2a7ba71",
    "ev-1bc7d9a03e93e04c",
    "ev-4765d7dfebbb6451",
    "ev-75645f7116248dbf",
    "ev-6fa5d655805210d9",
    "ev-c7f6c79b4e6de2cc",
    "ev-afbbc34d4a6ecf5c",
    "ev-537f010070f390ab"
  ]
} as const;
