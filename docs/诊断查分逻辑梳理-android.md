# 诊断查分逻辑梳理（Android）

> 适用快照：学而思安卓 7.106.5 组合快照（只读）。
> 仓库根：`/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/multi/cc6ee177d9d8fbfa04d584ed227be10d`
> 壳仓 `xesApp_Android` 在根目录 `app/`；业务组件在 `components/XesApp_Business_Modules__<hash>/`。
> 三个 hash 切面（`__a336d318`、`__e94668de`、`__eda0812e`）经 `diff -rq` 两两比对**完全一致**，本文统一以 `__a336d318` 为准引用。
> 下文以 `COMP` 代指绝对路径前缀 `/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/multi/cc6ee177d9d8fbfa04d584ed227be10d/components/XesApp_Business_Modules__a336d318`。
>
> **核心边界**：诊断查分的业务本体（查分列表、成绩详情、考生绑定等）在 H5 域名 `evaluation.speiyou.com`，**不在本仓库**。本文只梳理原生侧入口链路：配置来源 / 展示条件 / 点击路由 / 参数注入 / WebView 容器 / 登录态 / 埋点 / 返回刷新。凡涉及 H5 内部逻辑，一律标注「H5 侧，本仓不可见」，不凭 URL 或命名猜测其行为。

---

## 1. 业务概念与边界

### 1.1 诊断查分是什么
「诊断查分」是学而思 App「我的」页（底部 Tab `TAB_MINE`）「课程服务」宫格中的一个入口（默认配置 `id=17`）。点击后原生打开一个通用 WebView 容器，加载服务端下发（或本地兜底）的 H5 地址 `https://evaluation.speiyou.com/h5/list/mylist?...`。**查分本身的业务逻辑全部在 H5 侧，本仓不可见。**

原生侧只负责：
- 拉取「我的」页菜单配置（含该入口的 name/icon/url/埋点字段）；
- 在宫格中渲染入口图标与文案；
- 点击时做登录态 / 完善信息校验；
- 通过 ARouter 把 URL 透传给通用 WebView 容器 `AppWebViewActivity`；
- 上报点击埋点；
- 返回「我的」页时重新拉取菜单刷新。

### 1.2 与「去诊断 / AI诊断 / 网络诊断」的边界（互不相同）

| 名称 | 触发位置 | 接口 / 路由 | 与诊断查分的关系 |
|---|---|---|---|
| **诊断查分** | 「我的」页宫格 `id=17` | `GET /backstage/xes/common/v2/menu` 下发 url → `/xes/app/AppWebViewActivity` 加载 `evaluation.speiyou.com/h5/list/mylist` | 本文主体 |
| **去诊断 / 前去诊断**（入学诊断） | 课程详情 / 报名支付 / 跨报流程中的弹窗按钮 | `GET /v1/py/diagnose/state` 返回 `EvauationUrl{state,title,content,url}`；`state=="1"` 走「去选课」(SchemeManager)，否则「去诊断」(AppWebView + `fromcard` 参数) | **无交集**。url 来自 `/v1/py/diagnose/state`，不是菜单 `id=17`；代码在 `ImmediatePayHelper`，与 `UserCenterFlowAdapter` 无调用关系 |
| **AI诊断** | 搜索模块搜索结果卡片 | `COMP/search/.../adapter/AiDiagnoseResultAdapter.kt`、`AiDiagnoseViewHolder`、布局 `search_ai_diagnose_item.xml`（按钮文案「去诊断」） | **无交集**，属搜索业务 |
| **网络诊断** | 登录模块 `XesQuestionDialog.java:129` 注释「网络诊断」 | 仅注释，属登录问题排查工具 | **无交集** |

「去诊断」三处同名实现（内容一致，分属不同模块）：
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/utils/ImmediatePayHelper.java`（815 行，`getEvaluationUrl` 在 348-410 行）
- `COMP/commonbusiness/src/main/java/com/xes/business/signup/helper/ImmediatePayHelper.kt`
- `COMP/course/src/main/java/com/tal/xes/business/course/mvvm/detail/util/ImmediatePayHelper.kt`

二次验证：全局搜索 `诊断查分` 仅命中两份 `mine_default.json`；`UserCenterFlowAdapter` / `UserCenterFragment` 中**无** `ImmediatePayHelper`、`diagnose/state`、`EvauationUrl` 引用。故诊断查分入口与「去诊断」支付流程**无代码交集**，边界清晰。

### 1.3 代码位置清单（绝对路径）

配置与模型
- `COMP/ucenter/src/main/res/raw/mine_default.json`（本地兜底配置，`id=17` 在 136-154 行）
- `COMP/apphome/src/main/res/raw/mine_default.json`（与上者**逐字节相同**的副本，见第 8 章）
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/model/UserCardFlowBean.java`（菜单数据模型）
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/utils/ValueMap.java`（`UserCenterFlowType` 219-230 行、`UserCenterFlowUrlType` 232-235 行）

网络
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/net/CenterApis.java`（`getUserCardFlow` 214-224 行）
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/net/CenterNetManager.java`
- `COMP/commonbusiness/src/main/java/com/xes/business/net/NetManager.java`、`RetrofitUtil.java`、`NetSubscriber.java`、`exception/ERROR.java`
- `COMP/commonbusiness/src/main/java/com/xes/business/Business.java`（`getHost()` 81-88 行）

 Presenter / View / Adapter
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/presenter/MyPresenter.java`
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/presenter/MyContract.java`
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/view/fragment/UserCenterFragment.java`
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/adapter/UserCenterFlowAdapter.java`
- `COMP/apphome/src/main/java/com/xes/jazhanghui/activity/mvp/home/HomeActivity.kt`（`TAB_MINE=3` → `UserCenterFragment`，215/584 行）

路由 / WebView 容器
- `COMP/common_ktx/src/main/java/com/tal/xes/app/common/ktx/constant/ARouterPath.kt`（`ACTIVITY_APP_WEBVIEW="/xes/app/AppWebViewActivity"` 95 行）
- `COMP/apphome/src/main/java/com/xes/jazhanghui/activity/mvp/web/AppWebViewActivity.java`（`@Route` 262 行）
- `COMP/apphome/src/main/java/com/xes/jazhanghui/activity/utils/WebViewUtil.java`（`appendTimeStamp`）
- `COMP/apphome/src/main/java/com/xes/jazhanghui/activity/mvp/web/helper/HomeWorkURL.java`
- `COMP/common_ktx/src/main/java/com/tal/xes/app/common/ktx/constant/H5HostHelper.kt`
- `COMP/apphome/src/main/java/com/xes/jazhanghui/activity/mvp/web/model/ClientInfoForH5.kt`、`ClientSafeInfoForH5.kt`
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/utils/AppWebUtil.java`

登录 / 完善信息 AOP
- `COMP/commonbusiness/src/main/java/com/xes/business/checklogin/CheckLogin.java`、`CheckLoginWithResult.java`
- `COMP/commonbusiness/src/main/java/com/xes/business/aop/cut/CheckLoginCut.java`、`CheckLoginWithResultCut.java`、`ToCompleteCityCut.kt`
- `COMP/xeslogin/src/main/java/com/tal/xes/xeslogin/model/GuestBean.java`（`isGuest()` 98-103 行）
- `COMP/ucenter/src/main/java/com/tal/xes/business/ucenter/widget/PrefKey.java`

埋点
- `COMP/commonbusiness/src/main/java/com/xes/business/inter/TrackKeys.java`（`Me_scores` 830 行）
- `COMP/apphome/src/main/assets/tracker.json`（`Me_scores` 2506-2512 行）

**AAR 依赖（源码不在本快照，相关内部逻辑标注「本仓不可见」）**
- `com.xes.basewebview:basewebview:7.106.0.5.1-SNAPSHOT`（`gradle.properties:76`、`config.gradle:281`）→ 基类 `com.tal.xes.app.web.XesWebViewActivity`：URL extra 解析、`loadUrl`、是否对 URL 追加 uid/token query、`isReadH5Title` 标题行为、返回 `goBack/finish`、登录态处理。
- `com.tal.xes.app:trackerSDK:1.3.50`（`config.gradle:169`）→ `TrackAgent`、`EventType`：`eventId` 中 `$0.0.6` 版本后缀的处理、`eventType` 0/2 语义、`field_name_en(Me_scores)` 与 `eventId(14-001-023)` 的映射。
- `com.google.code.gson:gson:2.8.1`（`config.gradle:101`）。
- `AppUtils.getAppClientType()`、`TokenUtil.getToken()/getLoginStatus()`、`ClickUtils.isFastClick()`、`BaseResponse`、`NetBusinessHelper.createRetrofit` 的 Gson 转换器、`XesCacheUtils.NET_CACHE_NO_PARAMS`：均在 common / talaccsdk / resource / netbusiness AAR，本仓不可见。

---

## 2. 入口与路由分发

### 2.1 入口的全部来源

「我的」页宫格入口（含诊断查分 `id=17`）只有**一个数据源**：菜单接口 `GET /backstage/xes/common/v2/menu`，失败/空时回退本地 `R.raw.mine_default`。没有发现其它页内嵌「诊断查分」入口（二次验证：全局搜索 `诊断查分` / `Me_scores` / `evaluation.speiyou` / `mylist`，除两份相同的 `mine_default.json`、`TrackKeys.Me_scores` 常量、`tracker.json` 注册项外，无其它渲染点）。

来源优先级（`MyPresenter.java`）：
1. **服务端下发**：`getUserCenterFlowInfo()`（127-178 行）请求 `v2/menu`，`onDataSuccess` 且 `data` 非空 → `applyUserCenterFlowList(list)`（185-194 行）→ 缓存 `cachedUserCenterFlowList` 并回调 `mView.getUserCenterFlowSucc(list)`。
2. **保留上次成功菜单**：刷新失败/空 → `onUserCenterFlowRefreshFailed()`（196-205 行）：若 `cachedUserCenterFlowList != null`，**保留上次成功菜单不覆盖**，直接 return。
3. **本地兜底**：仅当无缓存时 → `getDefaultUserCardFlowBeanList()`（406-414 行）→ `getJson()`（416-437 行）读 `R.raw.mine_default` → `new Gson().fromJson(...)` → `applyUserCenterFlowList`。
4. **切换学员**：`UserCenterFragment.refreshUserCenterFlow(UserFlowOtto)`（856-862 行，EventBus）调用 `mPresenter.clearUserCenterFlowCache()`（181-183 行）丢弃旧菜单，避免失败时仍展示上一学员布局。

触发时机：
- 首次进入：`initEventAndData()`（239-273 行）延迟 500ms 后 `getUserCenterFlowInfo()`（258-265 行）。
- 每次 `onResume()`（816-853 行）：**非游客且 `AppUtils.getAppType()==XES`** 时再次 `getUserCenterFlowInfo()`（827 行）。游客或非 XES 端不刷新菜单。→ **从诊断查分 H5 返回「我的」页即触发菜单重拉**（见第 5 章）。

### 2.2 渲染分发（`UserCenterFragment.getUserCenterFlowSucc` 559-769 行）

按组 `type` 分流：
- `type=="2"`(banner) → `bannerList`；
- `type=="1"`(normal) **或** `"5"`(customer) → `ItemList` → `mUserCenterAdapter.addData(ItemList)`（762 行）→ 宫格渲染；
- `type=="3"`(activity) → `activityList`（活动中心跑马灯）；
- `type=="9999"`(other) → 仅抽取 `id=="25"`（电子证书）存 `this.subModuleBean`，**不进宫格**；
- `type=="7"`(userid1) → 抽 `id=="1103"` 证书 `mineCertif`（`id=="1102"` 徽章逻辑整段被注释）；
- `type=="8"`(userid2) → 空实现（注释「沿用老逻辑」）；
- `type=="6"`(navigation) → 顶部图标（`1002` 消息 / `1003` 扫一扫 / `1004` 设置）；
- `type=="9"`(myclass) → `myclassList`（排除 `id=="1000"`）。
- 其它 `type`（如 `"4"` message）：fragment 循环中**无对应分支**，被忽略；adapter `onBindViewHolder` 对 message 也是空分支（137-138 行）。

诊断查分 `id=17` 位于默认配置「课程服务」组（组 `id=3`，`type="1"` normal）→ 进 `ItemList` → 宫格。

### 2.3 宫格渲染与点击（`UserCenterFlowAdapter.java`）

- 宫格一页 5 列 × 最多 2 行（`FLOW_COLUMNS=5`、`FLOW_MAX_ROWS=2`、`FLOW_PAGE_SIZE=10`，88-90 行），超出左右翻页（`bindFlowPages` 196-227 行）。
- 图标适配 `getFlowIconAdapter`（314-404 行）：`convert()`（319-377 行）加载 `icon`、设置 `name`；**仅对 `id` 7/8/11/19 显示数字角标、`id` 103 显示跨报提醒气泡**；`id=17` 无任何角标/提醒特殊处理。
- 点击 `onItemClick`（379-402 行）：
  ```
  if (ClickUtils.isFastClick()) {           // 实现见 resource AAR，本仓不可见
      if (subModuleBean.isSupportTourist()) {
          if (isNeedCompleteInfo()) check2CompleteCity(() -> myFolwItemClick(bean));
          else myFolwItemClick(bean);
      } else {
          userCenterLogin(bean);            // @CheckLogin AOP
      }
  }
  ```
  诊断查分默认 `support_tourist=false` → 走 `userCenterLogin`（739-746 行，`@CheckLogin`）。

### 2.4 mermaid：入口来源与路由分发

```mermaid
flowchart TD
    A["我的页 Tab TAB_MINE=3<br/>UserCenterFragment"] --> B["MyPresenter.getUserCenterFlowInfo()"]
    B --> C{"GET /backstage/xes/common/v2/menu"}
    C -->|"status==0 且 data 非空"| D["applyUserCenterFlowList<br/>缓存 cachedUserCenterFlowList"]
    C -->|"失败 / 空"| E{"cachedUserCenterFlowList 是否存在"}
    E -->|"存在"| F["保留上次成功菜单, 不覆盖"]
    E -->|"不存在"| G["读 R.raw.mine_default<br/>new Gson().fromJson"]
    G --> D
    D --> H["getUserCenterFlowSucc(list)"]
    H --> I{"按组 type 分流"}
    I -->|"type 1 normal / 5 customer"| J["ItemList -> UserCenterFlowAdapter 宫格"]
    I -->|"type 9999 other"| K["仅抽 id25 电子证书, 不进宫格"]
    I -->|"type 2/3/6/7/8/9"| L["banner / 活动 / 导航 / 用户栏 / 我的班级"]
    J --> M["点击 id17 诊断查分"]
    M --> N{"support_tourist?"}
    N -->|"false 默认"| O["userCenterLogin @CheckLogin"]
    N -->|"true"| P{"needCompleteInfo?"}
    O --> Q{"GuestBean.isGuest()?"}
    Q -->|"是 游客"| R["CheckLoginCut 弹 LoginActivity<br/>from=我的, 原方法不执行"]
    Q -->|"否 已登录"| S{"needCompleteInfo?"}
    S -->|"true"| T["check2CompleteCity @ToCompleteCity"]
    S -->|"false 默认"| U["myFolwItemClick(bean)"]
    P -->|"true"| T
    P -->|"false"| U
    T --> V{"城市默认且未完善?"}
    V -->|"是"| W["CompleteBusinessActivity, 原方法不执行"]
    V -->|"否"| U
    U --> X{"urlType==1 NATIVE_PAGE?"}
    X -->|"否 urlType=2 默认"| Y["ARouter /xes/app/AppWebViewActivity<br/>url 透传 + PAGEFROM=我的"]
    X -->|"是"| Z["talxesapp:// -> SchemeManager<br/>/ 开头 -> ARouter 原生<br/>其它 -> AppWebView PAGEFROM=空"]
    Y --> AA["userCenterTracker 上报点击"]
    Z --> AA
```

映射代码位置：`MyPresenter.java:127-205/406-437`、`UserCenterFragment.java:559-769/816-862`、`UserCenterFlowAdapter.java:314-404/564-746`、`CheckLoginCut.java`、`ToCompleteCityCut.kt`、`ValueMap.java:219-235`。

---

## 3. 路由表

诊断查分 `id=17` 点击涉及的全部跳转（参数名 + 取值来源 + 枚举值）：

| # | 触发条件 | 路由地址 / 目标 | 携带参数（名 ← 来源，枚举/取值） | 代码位置 |
|---|---|---|---|---|
| 1 | 游客点击（`support_tourist=false` → `@CheckLogin`） | `LoginActivity`（显式 Intent，非 ARouter） | `login_user_type` ← `GuestBean.TPYE_YOUKE=1`；`from` ← `CheckLoginCut.getSensorString("userCenterLogin")="我的"` | `CheckLoginCut.java:invoke/getSensorString`；`GuestBean.java:38-40` |
| 2 | `needCompleteInfo=true` 且城市默认且 `COMPLETE_INFO_PROCESS_IS_OP` 为空 | `/xeslogin/CompleteBusinessActivity` | `token` ← `TokenUtil.getToken()`（AAR） | `ToCompleteCityCut.kt`；`UserCenterFlowAdapter.java:748-751` |
| 3 | **主跳转**：已登录、`urlType!="1"`（默认 `"2"`） | `/xes/app/AppWebViewActivity`（`ARouterPath.ACTIVITY_APP_WEBVIEW`） | `url` ← `subModuleBean.getUrl()`（菜单下发/兜底，**原样透传**）；`title` ← `getName()="诊断查分"`；`isReadH5Title` ← 字面量 `false`；`THEME_TYPE` ← `AppWebUtil.ThemeType.blue`（枚举 white/blue）；`APP_PAGE_FROM` ← 字面量 `"我的"`；`share_bean` ← `null` | `UserCenterFlowAdapter.java:698-707`；`AppWebUtil.java:5-16`；`ARouterPath.kt:95` |
| 4 | WebView 加载 H5 | `https://evaluation.speiyou.com/h5/list/mylist?examineeCode=...&examineeName=...` | `examineeCode` / `examineeName` ← **菜单 url 自带**，原生不改写（兜底默认 `examineeCode=193010819681`、`examineeName=手机号`）。**H5 侧，本仓不可见** | `mine_default.json:140`；`AppWebViewActivity.java`（基类 `loadUrl` 在 basewebview AAR） |
| 5 | 返回 | `super.onBackPressed()`（基类）→ finish → `UserCenterFragment.onResume` | 无显式参数；`onResume` 重拉 `v2/menu` | `AppWebViewActivity.java:1075-1083`；`UserCenterFragment.java:816-853` |

对照：同组（课程服务）其它入口的路由（说明 `id=17` 为何走 H5 分支）：
- `id=101` 调课 / `102` 转班 / `103` 跨报：`myFolwItemClick` 命中 `"101"/"102"/"103"` 分支 → `ARouter.build(subModuleBean.getUrl()).navigation()`（url 为 `/adjust/AdjustCourseActivity` 等原生路径），**与 id17 不同分支**（`UserCenterFlowAdapter.java:613-618`）。
- `id=17` **不命中任何特殊 id 分支**（7/16/36/22/60/101/102/103/71/11/12/70），落到 `urlType` 判断；默认 `urlType="2"` → else H5 分支。

`myFolwItemClick` 的 `urlType` 分支全集（`UserCenterFlowAdapter.java:665-708`）：
- `urlType.equals("1")`（NATIVE_PAGE）：
  - url 以 `talxesapp://` 或 `xclapp://` 开头 → `/xes/app/SchemeManagerActivity`，`xes_url`=url，`tracker_from`="我的"（含 `CaptureModule/Capture/Jump` 题拍拍分支，两分支实现相同）；
  - url 以 `/` 开头 → `ARouter.build(url)`（若含 `PersonalEvaluationActivity` 额外上报 `14-001-010`）；
  - 其它 → `/xes/app/AppWebViewActivity`，`isReadH5Title=false`，`THEME_TYPE=blue`，`APP_PAGE_FROM=""`（空）。
- **else（`urlType` 为 `"2"`、`""`、null 经 getter 转 `""`、或任何其它字面量）** → `/xes/app/AppWebViewActivity`，`isReadH5Title=false`，`THEME_TYPE=blue`，`APP_PAGE_FROM="我的"`，`share_bean=null`。

> 注意：代码只判断 `equals(NATIVE_PAGE="1")`，**没有显式判断 `HTML_PAGE="2"`**；`ValueMap.UserCenterFlowUrlType.HTML_PAGE="2"` 常量定义了但在该分支未被引用，所有非 `"1"` 值统一进 H5 else 分支。

---

## 4. 接口清单

### 4.1 主流程接口（重点）

**菜单配置拉取**
- 功能名：「我的」页菜单（含诊断查分入口）
- 方法名：`CenterApis.getUserCardFlow`
- HTTP 方法：`GET`
- 完整 URL path：`/backstage/xes/common/v2/menu`
- 注解：`@Headers(XesCacheUtils.NET_CACHE_NO_PARAMS)`（常量在 AAR，本仓不可见）
- Host：`Business.getHost()`（81-88 行）——读 `PreferenceUtil` 的 `CURRENT_SERVERS`（`ChangeServers.url`），无则用初始化 host；即跟随「切换环境」。
- 入参（`@Query`，名 ← 来源）：

| 字段 | 来源 | 说明 |
|---|---|---|
| `stu_id` | `PreferenceUtil.getStr(PrefKey.STUDENT_ID)`（key=`student_id`） | 学生 id |
| `uid` | `PreferenceUtil.getStr(PrefKey.USER_UID)`（key=`uid`） | 用户 uid |
| `city` | `XesCityUtils.getUserCity().getCityCode()` | 城市码 |
| `grade` | `Integer.parseInt(PreferenceUtil.getStr(PrefKey.USER_GRADE_ID))`，`NumberFormatException` 时 `0` | 年级 id |
| `card_id` | `PreferenceUtil.getStr(PrefKey.USER_CARD_ID)`（key=`user_card_id`） | 学员卡 id |
| `user_name` | `URLEncoder.encode(PreferenceUtil.getStr(PrefKey.USER_NAME),"UTF-8")` | 用户名（URL 编码） |
| `v` | `PreferenceUtil.getStr("app_version")` | App 版本 |
| `client_type` | `AppUtils.getAppClientType()`（AAR，本仓不可见） | 客户端类型 |

  Header：`Content-Type: application/json`（`MyPresenter.java:129-130`）。
- 出参：`BaseResponse<List<UserCardFlowBean>>`。关键字段：`statusCode`（`==0` 成功，见 `NetSubscriber`）、`data`（菜单组列表）；每组 `id/type/name/subModule`，子项 `id/name/url/icon/urlType/supportTourist/needCompleteInfo/enabledTag/tagUrl/eventName/viewEventId/fieldNameEn/fieldNameCn/eventId/entryName/gif/top/subTitles/extra`（语义见第 6 章）。
- 代码：`CenterApis.java:214-224`、`MyPresenter.java:127-178`。

### 4.2 辅助接口（「我的」页角标 / 刷新 / 状态，与入口展示间接相关）

| 功能 | 方法名 | HTTP | 完整 path | 入参（来源） | 出参关键字段 |
|---|---|---|---|---|---|
| 购课单数量角标 | `getShoppingNum` | GET | `/backstage/xes/regist/v1/regist/num` | 无 | `CountBean.count` |
| 待付款数量角标 | `getLeftPayNum` | POST | `/backstage/xes/pay/v1/wait/num` | 无（源码注释旧 path `/v1/py/wait/num`） | `CountBean.generalCount/grouponCount` |
| 积分 | `getStudentPonits` | GET | `/v1/user/queryStudentPoints` | 无 | `Points.points` |
| 证书数量 | `getCertificateCount` | GET | `/backstage/xes/common/v2/certificateUserCount` | `userCardNo`←`USER_CARD_ID` | `CertificateUserCountBean` |
| 客服未读 | `getCustomerService` | POST | `/backstage/xes/common/v1/customerService/unread` | 无 | `CustomerServiceBean.unreadNum` |
| 跨报学期 | `getCrossReport` | POST | `/v1/py/kuaBao/term` | `gradeId`（`USER_GRADE_ID` 空时用 `DEFAULT_USER_GRADE_ID`） | `CrossReportEntrance.rt_kuabao_term` |
| 跨报提醒 | `getPreselectRemind` | POST | `/backstage/xes/kua/v1/myPage/kuaBaoTips` | `CrossListRequestBean{studentUid,termGroup}` | `PreselectRemindBean.kuaBaoOrPressStatus`（`"1"/"2"` 才提示） |
| 隐藏跨报气泡 | `recordUserCheckStatus` | POST | `/backstage/xes/kua/v1/myPage/recordUserCheckStatus` | `CrossListRequestBean` | `BaseResponse` |
| 消息未读总数 | `getUnReadContactCount` | POST | `/backstage/sharks/v1/im/chat/msg/unreadStatusCount` | `userid`←`STUDENT_ID` | `UnReadCountForMsgBean.count` |
| 轮播消息 | `getUnReadMessageRecent` | GET | `backstage/sharks/v1/im/card/laterUnread/{userId}` | `userId`←`STUDENT_ID`（path） | `List<UnReadMessageBean>` |
| VIP 状态 | `getVipState` | GET | `/backstage/xes/membership/v1/state` | 无 | `hasValidCard`（`"1"` 亮 / `"0"` 灰） |

代码：`CenterApis.java`（各方法）、`MyPresenter.java`。
> `getUnreadImportantMessage`（`MyPresenter.java:215-236`）与 `getPointAndAgio`（267-286 行）**方法体整段被注释**，对应接口 `/v1/user/queryPointAndAgio` 等不再被调用（见第 8 章）。

### 4.3 边界接口（「去诊断」，非诊断查分，仅用于划清边界）

- 功能名：入学诊断状态 / 评价 url（弹窗「去选课 / 去诊断」）
- 方法名：`CenterApis.getEvaluationUrl` / `SignupAPI.getEvaluationUrl`
- HTTP：`GET`
- 完整 path：`/v1/py/diagnose/state`
- 入参：`@QueryMap params`（由报名/跨报流程组装）
- 出参：`EvauationUrl{state,title,content,url,current_level}`；`state=="1"`→去选课，否则→去诊断（url 追加 `fromcard`）。
- 代码：`CenterApis.java:386-387`、`SignupAPI.kt:68-69`、`ImmediatePayHelper.java:348-410`、`EvauationUrl.java`。
- **与诊断查分无调用关系**（第 1.2 节已二次验证）。

---

## 5. 主流程图

```mermaid
flowchart TD
    S1["进入我的页 / onResume"] --> S2["MyPresenter.getUserCenterFlowInfo()"]
    S2 --> S3["GET /backstage/xes/common/v2/menu<br/>stu_id,uid,city,grade,card_id,user_name,v,client_type"]
    S3 --> S4{"NetSubscriber: statusCode==0 ?"}
    S4 -->|"是 且 data 非空"| S5["缓存菜单 + getUserCenterFlowSucc"]
    S4 -->|"否 / 空 / 网络错"| S6{"有 cachedUserCenterFlowList ?"}
    S6 -->|"有"| S7["保留上次菜单"]
    S6 -->|"无"| S8["读 mine_default.json + new Gson 解析"]
    S8 --> S5
    S5 --> S9["type=1 课程服务组进 ItemList"]
    S9 --> S10["UserCenterFlowAdapter 宫格渲染 id17 图标+文案"]
    S10 --> S11["点击诊断查分"]
    S11 --> S12{"support_tourist=false -> userCenterLogin @CheckLogin"}
    S12 --> S13{"GuestBean.isGuest() = TokenUtil.getLoginStatus()!=1 ?"}
    S13 -->|"游客"| S14["LoginActivity from=我的<br/>原点击不继续 (见第8章)"]
    S13 -->|"已登录"| S15{"needCompleteInfo ?"}
    S15 -->|"true"| S16["ToCompleteCityCut 城市完善校验"]
    S15 -->|"false 默认"| S17["myFolwItemClick"]
    S16 --> S17
    S17 --> S18{"urlType==1 ?"}
    S18 -->|"否 urlType=2"| S19["ARouter /xes/app/AppWebViewActivity<br/>url 透传, title=诊断查分, isReadH5Title=false,<br/>THEME_TYPE=blue, APP_PAGE_FROM=我的, share_bean=null"]
    S19 --> S20["userCenterTracker: TrackAgent.track(eventId, button_name=entryName)"]
    S20 --> S21["AppWebViewActivity onViewCreated"]
    S21 --> S22{"url 以 mobile()/h5 开头 ?"}
    S22 -->|"否 evaluation 域名"| S23["不追加 time 时间戳"]
    S22 -->|"是"| S24["WebViewUtil.appendTimeStamp"]
    S23 --> S25["bookSyncCookie: 非游客则 tal_token=TokenUtil.getToken()<br/>同步到 passport.100tal.com / test-passport.100tal.com"]
    S24 --> S25
    S25 --> S26["基类 XesWebViewActivity 解析 url extra 并 loadUrl<br/>(basewebview AAR, 本仓不可见)"]
    S26 --> S27["加载 evaluation.speiyou.com/h5/list/mylist<br/>H5 侧, 本仓不可见"]
    S27 --> S28["H5 可经 JSBridge 取登录态:<br/>getUserToken / xesApp_business_getClientInfo /<br/>openLoginVCOnGuestMode (本仓可见注册)"]
    S28 --> S29["用户返回 onBackPressed -> 基类 goBack/finish"]
    S29 --> S30["UserCenterFragment.onResume 再次 getUserCenterFlowInfo 刷新菜单"]
    S30 --> S3
```

代码出处：`MyPresenter.java:127-205/406-437`、`NetSubscriber.java:59-67/124-126`、`UserCenterFragment.java:559-769/816-853`、`UserCenterFlowAdapter.java:379-402/564-718/739-751`、`CheckLoginCut.java`、`ToCompleteCityCut.kt`、`AppWebViewActivity.java:262/808-858/978-1027/1075-1083/1105-1153/1206-1241`、`WebViewUtil.java`、`HomeWorkURL.java:16-18`、`H5HostHelper.kt:25-35`。

---

## 6. 关键状态字段语义

### 6.1 组 `type`（`UserCardFlowBean.type`，String；`ValueMap.UserCenterFlowType` 219-230 行）

| 值 | 常量 | fragment 分流（559-769） | adapter `getItemViewType`/`onBindViewHolder` |
|---|---|---|---|
| `"1"` | normal | → ItemList（宫格） | 普通 flow ViewHolder |
| `"2"` | banner | → bannerList | ViewHolderBanner |
| `"3"` | activity | → activityList（跑马灯） | （进 ItemList 才渲染，activity 不进） |
| `"4"` | message | **无分支，忽略** | message 空分支（137-138） |
| `"5"` | customer | → ItemList | ViewHolderCustomer（客服/服务中心，最多 2 个） |
| `"6"` | navigation | 顶部图标 1002/1003/1004 | — |
| `"7"` | userid1 | 抽 1103 证书（1102 徽章注释掉） | — |
| `"8"` | userid2 | 空（沿用老逻辑） | — |
| `"9"` | myclass | → myclassList（排除 1000） | — |
| `"9999"` | other | 仅抽 id25 电子证书，**不显示在宫格** | — |
| 其它/解析失败 | — | 忽略 | `Integer.parseInt` 抛 `NumberFormatException` → **返回 1**（461-470 行） |

诊断查分所在组默认 `type="1"`。

### 6.2 子项 `url_type`（`SubModuleBean.urlType`，String；`ValueMap.UserCenterFlowUrlType` 232-235 行）

| 值 | 常量 | `myFolwItemClick` 行为 |
|---|---|---|
| `"1"` | NATIVE_PAGE | 原生分支：`talxesapp://`/`xclapp://`→SchemeManager；`/`开头→ARouter；其它→AppWebView(`PAGEFROM=""`) |
| `"2"` | HTML_PAGE | **else 分支**：AppWebView(`PAGEFROM="我的"`)。常量定义了但分支未显式引用 |
| `""`（getter 对 null 的兜底，107-109 行） | — | 同 else，进 H5 |
| 任何其它字面量 | — | 同 else，进 H5（代码只判 `equals("1")`） |

诊断查分默认 `url_type="2"`。

### 6.3 子项显隐 / 校验布尔字段

| 字段 | 类型 | 默认配置值 | 语义 / 分支 |
|---|---|---|---|
| `support_tourist` | boolean | `false` | `true`→免登录直接走（仍受 needCompleteInfo 约束）；`false`→`userCenterLogin`(@CheckLogin)。诊断查分=false，**游客点击会先弹登录** |
| `needCompleteInfo` | boolean | 默认 JSON **无此字段**→Java 默认 `false` | `true`→`check2CompleteCity`(@ToCompleteCity)；`false`→直接 `myFolwItemClick` |
| `enabled_tag` | boolean | `false` | 模型有字段，但**宫格图标适配器 `convert()` 不读取**（角标仅 id 7/8/11/19/103）。即使服务端置 true，id17 也不显示图片角标 |
| `tag_url` | String | `https://static-xesapi.speiyou.com/1536117617071.png` | 同上，宫格不读取；仅 `goMyclassPage` 用 `getTagUrl()` |
| `top` | boolean | `false` | 模型有字段，宫格 id17 路径未使用 |
| `gif` | String | `null` | 宫格 id17 路径未使用 |

### 6.4 菜单响应状态码（`NetSubscriber.java`，`BaseResponse` 在 AAR）

| 分支 | 条件 | 行为 |
|---|---|---|
| 成功 | `getStatusCode()==0` | `onDataSuccess` → menu 非空则 apply，空则 `onUserCenterFlowRefreshFailed` |
| 业务失败 | `getStatusCode()!=0` | `onDataFailed` |
| 特殊业务码 | `statusCode==30001` 或 `30003` | `onDataFailed` **提前 return**，不弹错误 UI、**不调用 onFailed** → 既不刷新也不兜底（124-126 行） |
| 其它业务码 | 非 0 且非 30001/30003 | 按 errorAction 弹 toast/view，并 `onFailed(code,msg)` → menu 走 `onUserCenterFlowRefreshFailed` |
| 网络/解析异常 | `onError` → `ExceptionEngine` | `onNetFailed` → `onFailed`；ERROR 常量：`UNKNOWN=1000`、`PARSE_ERROR=1001`、`NETWORK_TIMEOUT=1002`、`HTTP_ERROR=1003`、`NETWORK_CONNECT_ERROR=1004`（`ERROR.java`；`MyPresenter.NETWORK_CONNECT_ERROR=1004`） |

> menu 请求用 `NetSubscriber.ACTION_NONE`（不处理 loading 弹窗）。`getStatusCode()` 为 int；另有接口用 `getStatus().equals("0")`（String），二者均来自 AAR `BaseResponse`，本仓不可见其内部统一逻辑。

### 6.5 客户端本地态 ↔ 服务端态映射

| 本地态 | 位置 | 映射 |
|---|---|---|
| `cachedUserCenterFlowList` | `MyPresenter.java:77` | 最近一次 `v2/menu` 成功 data；刷新失败时保留，不覆盖已展示内容 |
| `isUserCenterFlowInfoCache` | `MyPresenter.java:75` | apply/失败均置 true（标记已处理过一轮） |
| `GuestBean.isGuest()` | `GuestBean.java:98-103` | `TokenUtil.getLoginStatus()!=1`（0 未登录 / 1 已登录，AAR）；决定点击是否先弹登录、onResume 是否刷新菜单 |
| `XesCityUtils.isDefault()` | `ToCompleteCityCut.kt` | 城市未设置→可能拦截去完善信息 |
| `COMPLETE_INFO_PROCESS_IS_OP` | `ToCompleteCityCut.kt` | 为空且城市默认→跳 CompleteBusinessActivity；非空且城市默认→**直接 return null 拦截但不跳转** |

---

## 7. 不同业务入参差异（同一 WebView 容器 `/xes/app/AppWebViewActivity`）

诊断查分与其它入口共用同一容器，但传参不同。逐字段对比（来源均为源码字面量或菜单字段）：

| 入口 / 场景 | `url` 来源与 query | `title` | `isReadH5Title` | `THEME_TYPE` | `APP_PAGE_FROM` | 其它 | 代码 |
|---|---|---|---|---|---|---|---|
| **诊断查分 id17（宫格）** | 菜单 url 原样；兜底 `evaluation.speiyou.com/h5/list/mylist?examineeCode=193010819681&examineeName=手机号`；**原生不追加 query**（evaluation 域名不匹配 `mobile()/h5`，不加 time） | `getName()`="诊断查分" | `false` | `blue` | `"我的"` | `share_bean=null`；无 requestCode | `UserCenterFlowAdapter.java:698-707` |
| 电子证书 id25 / `onCertificateClick` | `USER_CERT="https://certchain.100tal.com/certificateList"`（无 query），或菜单 1103 url | `getName()` | `false` | `blue` | `"我的"` | `go2H5Page` 埋点 `track(eventId)` **无 button_name** | `UserCenterFragment.java:191/1299-1316/1508-1516` |
| 作业历史 id22 | 菜单 url | `getName()` | 未显式传（基类默认） | `white` | 未传 | `requestCode=REQUEST_CODE_OTHERS` | `UserCenterFlowAdapter.java:593-602` |
| 在线客服 id70 | `H5HostHelper.united()+"selfService/?uid="+USER_UID+"&stuId="+STUDENT_ID+"&from=我的&unread=0&ingress=7"`（**显式拼 uid/stuId**） | 未传 | 未传 | 未传 | 未传 | 与 id17 的「url 透传」形成对比 | `UserCenterFlowAdapter.java:648-663` |
| 活动中心 H5（fragment 级 `myFolwItemClick` else） | 菜单 url | `getName()` | **`true`**（与宫格 adapter 的 false 不同） | `blue` | `"我的"` | fragment 级埋点 `track(eventId)` 无 map | `UserCenterFragment.java:1104-1113` |
| 「去诊断」入学诊断（边界，非本入口） | `EvauationUrl.url`，`state!="1"` 时追加 `fromcard=选课信息` | `""` | `true` | 未传 | 未传 | `levelId`、`requestCode=REQUEST_CODE_EVALUATE` | `ImmediatePayHelper.java:370-392` |

诊断查分 URL 自身的参数（`examineeCode`/`examineeName`）：
- **仅存在于菜单 url 字符串中**，原生侧无拼接/替换代码（二次验证：全局搜索 `examineeCode`/`examineeName` 仅命中两份 `mine_default.json`，无任何 `.java/.kt` 引用）。
- 兜底默认值 `examineeCode=193010819681`（形似手机号的字面量）、`examineeName=%E6%89%8B%E6%9C%BA%E5%8F%B7`（解码为「手机号」占位文案）。**服务端下发时该 url 是否按用户替换，属服务端/H5 侧，本仓不可见**；原生只透传。
- H5 如何消费 `examineeCode/examineeName`、如何绑定考生：**H5 侧，本仓不可见**。

登录态注入差异：
- 诊断查分 url **不含** uid/token query；登录态通过两条可见通道传给 H5：① `bookSyncCookie` 把 `tal_token=TokenUtil.getToken()` 同步到 `passport.100tal.com`/`test-passport.100tal.com`（**注意：不是 evaluation.speiyou.com 域**）；② JSBridge `getUserToken`/`xesApp_business_getClientInfo`(含 token)/`openLoginVCOnGuestMode`(state 0 游客/1 已登录)。
- 基类 `XesWebViewActivity` 是否对任意 url 统一追加 uid/token query：**basewebview AAR，本仓不可见**。可见的 `AppWebViewActivity` 代码中无此通用拼接（仅 id70 客服、resource/lecture 等特定流程显式拼参）。

---

## 8. 仓库现状 / 注意点

逐条注明文件位置（均为源码可观察事实，不臆测运行时）：

1. **本地兜底 JSON 与模型字段命名不一致（疑似解析不匹配，需运行时验证）**
   - `mine_default.json` 子项用 snake_case：`sub_module/url_type/support_tourist/enabled_tag/tag_url/event_name/field_name_en/field_name_cn/event_id/entry_name/sub_titles`。
   - `UserCardFlowBean.java` 字段用 camelCase：`subModule/urlType/supportTourist/enabledTag/tagUrl/eventName/fieldNameEn/fieldNameCn/eventId/entryName/subTitles`，**无 `@SerializedName`**。
   - 兜底解析 `MyPresenter.getDefaultUserCardFlowBeanList()`（406-414 行）用 `new Gson().fromJson(...)`，**未设置任何 `FieldNamingPolicy`**（二次验证：全局搜索 `FieldNamingPolicy/setFieldNaming` 无命中）。
   - Gson 版本 `2.8.1`（`config.gradle:101`），默认 IDENTITY 策略按字段名精确匹配。据此，snake_case 的 `sub_module` 等键**不会绑定**到 camelCase 字段：组级 `id/type/name` 可绑定，`subModule` 将为 null → adapter `onBindViewHolder` 因 `ListUtils.isEmpty(subModule)` 走 `viewPager.setAdapter(null)`（184-189 行），**兜底态可能只渲染组标题而无入口图标**。
   - 对照：同仓 `ReportItem.java` 直接用 snake_case 公有字段（`rt_year/rt_term_id`）匹配服务端 JSON，说明本仓惯例是「模型字段镜像服务端 snake_case」，`UserCardFlowBean` 的 camelCase 属例外。
   - 服务端 `v2/menu` 响应的 Gson 转换器在 `NetBusinessHelper.createRetrofit`（netbusiness AAR，**本仓不可见**），是否配置 naming policy 未知；服务端究竟返回 camelCase 还是 snake_case 亦不可见。**此条为源码可观察的不一致 + Gson 默认语义推断，非已观测运行时结论。**

2. **`@CheckLogin` 登录成功后不自动续接原点击（与直觉不符）**
   - 宫格 `userCenterLogin` 用 `@CheckLogin`（`UserCenterFlowAdapter.java:739`）→ `CheckLoginCut.java`。
   - `CheckLoginCut.onLoginSucc` 仅当 `pendingMethodName.equals("needLogin")` 才 `toProceed()`；`userCenterLogin` 的方法名是 `"userCenterLogin"`≠`"needLogin"` → **游客点击诊断查分→登录成功后，原跳转不会自动继续**，需用户再次点击。
   - 对比：fragment 级 `userCenterLogin` 用 `@CheckLoginWithResult`（`UserCenterFragment.java:1048`）→ `CheckLoginWithResultCut.onLoginSucc` 无条件 `toProceed()`，会续接。两处同名方法注解不同，行为不同。
   - `CheckLoginCut.showBindPhone()` 恒返回 `false`（硬编码）。

3. **被注释掉的调用 / 死代码**
   - `MyPresenter.getUnreadImportantMessage()`（215-236 行）方法体整段注释，接口不再请求。
   - `MyPresenter.getPointAndAgio()`（267-286 行）方法体整段注释；`UserCenterFragment.getPointAndAgio()`（1209-1239 行）亦整段注释。
   - `MyPresenter.getClientType()`（207-213 行，返回 `"2"` 兜底）**定义但无调用**（二次验证：ucenter 内 grep `getClientType()` 仅命中定义行）；实际 menu 请求用 `AppUtils.getAppClientType()`（AAR）。
   - `UserCenterFragment.getUserCenterFlowSucc` 中 `id=="1102"` 徽章显隐逻辑整段注释（600-609 行）；`type=="8"` userid2 空实现（616-622 行）。
   - `UserCenterFlowAdapter.ViewHolderMessage` 整类注释（538-550 行）；`convert()` 中 `tv_tips_num` 相关 setText 注释（328/339-340/348-349/357-358/366-367 行），改用 `BPCommonIcon.setBadgeNumber`。

4. **`enabled_tag`/`tag_url` 对宫格入口无效**
   - 模型有 `enabledTag/tagUrl`，但宫格图标 `convert()`（319-377 行）不读取；角标仅对 id 7/8/11/19（数字）与 103（提醒气泡）生效。诊断查分 id17 即便服务端下发 `enabled_tag=true` 也不显示图片角标。`getTagUrl()` 仅在 `goMyclassPage`（1025-1030 行）使用。

5. **`HTML_PAGE="2"` 常量定义但分支未显式使用**
   - `ValueMap.UserCenterFlowUrlType.HTML_PAGE="2"`（234 行）定义；`myFolwItemClick` 只判 `equals(NATIVE_PAGE="1")`，其余统一 else。属「枚举外字面量也进 H5」的宽匹配。

6. **默认配置与服务端下发差异**
   - 兜底 `id17` url 含硬编码 `examineeCode=193010819681` 与占位 `examineeName=手机号`；服务端下发的真实 url 不可见。原生透传，无替换逻辑。
   - 兜底 JSON **无 `needCompleteInfo`/`viewEventId`/`extra` 字段**，模型中对应默认 false/null；服务端可下发这些字段改变校验/埋点/我的班级展示。
   - `event_id="14-001-023$0.0.6"` 在兜底中**被 id17 诊断查分与 id25 电子证书共用**，但 `event_name` 不同（`button_click_customer` vs `button_click_collect`）、`field_name_en` 不同（`Me_scores` vs `Me_e-certificate`）。

7. **埋点口径**
   - 宫格点击上报：`userCenterTracker`（713-718 行）`TrackAgent.getInstance().track(subModuleBean.eventId, {button_name: entryName})`，即 `track("14-001-023$0.0.6", {button_name:"诊断查分"})`。`eventId` 带 `$0.0.6` 版本后缀，其解析在 trackerSDK AAR（**本仓不可见**）。
   - `field_name_en="Me_scores"`：`TrackKeys.Me_scores`（830 行）常量**定义但代码无引用**（二次验证：全局 grep `Me_scores` 排除 TrackKeys 后仅命中 json）；`tracker.json` 注册 `Me_scores{desc:"查分",eventType:["0","2"]}`（2506-2512 行）。`eventType` 0/2 语义及 `Me_scores`↔`14-001-023` 映射在 trackerSDK AAR，**本仓不可见**。
   - 原生侧**未见诊断查分的曝光（view）埋点**：adapter 无 view 上报；fragment 的 view 埋点仅我的班级 `view_9EEEivQZ`、VIP `view_tTqXTA9E`。`tracker.json` 虽声明 eventType 含 2，但原生点击只发 eventId 点击。
   - 个人评价入口额外上报 `14-001-010`（含 citycode/city_name），与 id17 无关。

8. **WebView 容器注意点**
   - `bookSyncCookie`（843-849 行）把 `tal_token` 同步到 `passport.100tal.com`/`test-passport.100tal.com`，**非 evaluation 域**；evaluation H5 能否读到该 cookie 取决于 H5/passport 侧，**本仓不可见**。
   - `appendTimeStamp` 仅对 `url.startsWith(HomeWorkURL.getUrlHost())`（=`H5HostHelper.mobile()+"/h5"`，mobile-* 域）生效；`evaluation.speiyou.com` 不匹配，**诊断查分 url 不被追加 time**。
   - `url.contains("hiddenNavigationBar=1")` → 隐藏导航栏全屏（984-987 行）；诊断查分兜底 url 不含该参数。
   - `onBackPressed` 对 `sj.qq.com`（应用宝）特判 `goBack`，其余 `super.onBackPressed()`（基类，AAR）。
   - 基类 `XesWebViewActivity`（basewebview AAR `7.106.0.5.1-SNAPSHOT`）负责 url extra 解析、loadUrl、标题、返回、可能的统一参数注入——**本仓不可见**。
   - 鸿蒙 Android 且 `pageType=="report"` 时屏蔽全屏事件（837-840 行），与诊断查分无关。

9. **资源副本**
   - `ucenter` 与 `apphome` 各有一份 `res/raw/mine_default.json`，`diff` 确认**逐字节相同**。代码仅 `MyPresenter`（ucenter R）引用 `R.raw.mine_default`（二次验证：全局 grep `R.raw.mine_default` 仅 1 处）；apphome 副本无 apphome 代码引用，属冗余资源（Android 资源合并后同内容无冲突）。

10. **调试日志**
    - `MyPresenter.getUserCenterFlowInfo.onDataSuccess` 用 `logLong("UserCenterMenu", "v2/menu response: "+menuJson)` 分段打印完整菜单 JSON（160-162/532-544 行），注释含「断点打在本行，Evaluate: new Gson().toJson(response)」——属近期排查 instrumentation，原样记录。

11. **刷新与返回**
    - 诊断查分主跳转用 `.navigation(mContext)` **无 requestCode** → 无 `onActivityResult` 回调；返回刷新依赖 `UserCenterFragment.onResume` 重拉 `v2/menu`（827 行）。
    - `onResume` 仅在 **非游客且 AppType==XES** 时刷新菜单；游客/非 XES 端返回不重拉。
    - 切换学员经 EventBus `UserFlowOtto` → `clearUserCenterFlowCache()`，下次失败不再保留上一学员菜单。

---

## 文档自检

- **每个 URL/path/状态码是否有源码出处**：
  - `/backstage/xes/common/v2/menu` → `CenterApis.java:215`；`/v1/py/diagnose/state` → `CenterApis.java:386`、`SignupAPI.kt:68`；辅助接口 path 均出自 `CenterApis.java`（第 4.2 表）。
  - `evaluation.speiyou.com/h5/list/mylist?examineeCode=193010819681&examineeName=手机号` → `mine_default.json:140`。
  - `/xes/app/AppWebViewActivity` → `ARouterPath.kt:95`、`AppWebViewActivity.java:262`；`/xeslogin/CompleteBusinessActivity` → `ToCompleteCityCut.kt`；`/xes/app/SchemeManagerActivity` → `UserCenterFlowAdapter.java:633/641/670/675`。
  - 状态码 `0/30001/30003` → `NetSubscriber.java:63/124`；`1000-1004` → `ERROR.java`；`type 1-9/9999`、`url_type 1/2` → `ValueMap.java:219-235`；`state "1"` → `ImmediatePayHelper.java:366/372`；`hasValidCard "1"/"0"` → `MyPresenter.java:520`。均已标注出处。
- **每个「无/未」断言是否二次检索**：
  - 「无其它诊断查分入口」→ 全局搜 `诊断查分/Me_scores/evaluation.speiyou/mylist`，仅两份相同 json + TrackKeys 常量 + tracker.json。
  - 「examineeCode/examineeName 无替换代码」→ 全局搜该两词，仅 json。
  - 「getClientType 无调用」→ ucenter grep 仅定义行。
  - 「TrackKeys.Me_scores 无代码引用」→ 全局 grep 排除 TrackKeys 后仅 json。
  - 「无 FieldNamingPolicy」→ 全局 grep 无命中。
  - 「apphome mine_default 无代码引用 / R.raw.mine_default 仅 1 处」→ 全局 grep 确认。
  - 「诊断查分与 ImmediatePayHelper 无交集」→ adapter/fragment 无 diagnose/EvauationUrl 引用。
  - 「宫格无 enabled_tag/tag_url 读取、无 id17 曝光埋点」→ 通读 adapter convert/fragment 确认。
- **H5 侧内容是否都标注不可见**：查分列表/成绩详情/考生绑定/examineeCode 消费/evaluation 域 cookie 读取/服务端 url 是否按用户替换 → 均标「H5 侧/服务端，本仓不可见」。AAR 内部（basewebview 基类 loadUrl 与参数注入、trackerSDK eventId/eventType 解析、TokenUtil/AppUtils/ClickUtils/BaseResponse/NetBusinessHelper Gson）→ 均标「本仓不可见」。
- **未臆测修正**：snake_case/camelCase 不一致、`@CheckLogin` 不续接、注释死代码、`HTML_PAGE` 常量未显式使用、event_id 共用、cookie 同步到 passport 而非 evaluation 域、默认 examineeCode 字面量——均原样记录，未「修正」描述。
```