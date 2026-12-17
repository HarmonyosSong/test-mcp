# 诊断查分逻辑梳理（iOS）

> 仓库快照根目录（下文引用路径均相对此根，只读快照，未做任何修改）：
> `/Users/tal/Desktop/HarmonyOS_Agent/.data/workspaces/multi/320e902c49219b5f36f82fcada50e863`
> 壳仓 `XesApp/`（releaseV/20261103），41 个业务组件位于 `components/<组件名>/`。
> 本文聚焦原生侧入口链路；诊断查分业务本体在 H5（evaluation.speiyou.com），凡 H5 内部逻辑一律标注「H5 侧，本仓不可见」。

---

## 1. 业务概念与边界

### 1.1 诊断查分是什么

「诊断查分」是学而思 App「我的」页「课程服务」分组下的一个入口，点击后在 App 内 WebView 中打开 H5 页面 `https://evaluation.speiyou.com/h5/list/mylist`（考试/诊断成绩查询列表）。**成绩列表、查分业务逻辑全部在 H5 侧实现，本仓不可见**；原生侧只负责：入口配置拉取与兜底、入口渲染、点击拦截（登录/游客/完善信息）、打开 WebView 容器、向 H5 提供登录态与设备信息（JSBridge/UA）、埋点。

iOS 侧关键事实（与任务起点线索不同，已全局核实）：

- 「我的」页控制器 **不在 XesAppUserCenterCode，而在 XesAppMainCode**：`components/XesAppMainCode/XesAppMain/XesAppMain/Class/Mine/Mine/Controller/XesAppMineController.m`。XesAppUserCenterCode 只提供登录、账号、用户信息、游客拦截等能力（`Classes/ViewController/` 下仅 Account/Login/MorePage/ShoppingAddress/TouristAlertView）。
- iOS **存在本地默认配置**，且默认配置中含「诊断查分」：`XesAppMineViewModel.m:148-169`（`getDefaultMineData`）。入口主来源是服务端接口 `/backstage/xes/common/v2/menu`，本地默认仅作兜底（接口无数据时）。
- 全仓（壳 + 全部 components，含 JSON/plist/strings）搜索「诊断查分 / Me_scores / evaluation.speiyou / 14-001-023」，命中仅两个文件：
  - `components/XesAppMainCode/XesAppMain/XesAppMain/Class/Mine/Mine/ViewModel/XesAppMineViewModel.m`（注释行 154 + 默认 JSON 行 156；行 158 学家云默认 JSON 复用同一 eventId）
  - `components/XesAppKitCode/XesAppKit/XesAppKit/Statistical/XesAppBPHeader.h:816-817`（常量 `kXesAppBPMe_scores`，**无任何调用方**，见第 8 章）

### 1.2 与易混淆业务的边界（均已读源码核实）

| 业务 | 代码位置 | 与诊断查分的关系 |
|---|---|---|
| 登录网络诊断 | `components/XesAppUserCenterCode/XesAppUserCenter/Classes/Networking/XesAppNetDiagnosisManager.h`（仅 `setDomainArray:complete:`，对域名数组做网络探测） | **无关**。纯网络连通性诊断，不涉及成绩 |
| 我的积分/勋章/作品 | `components/XesAppMainCode/.../Mine/Mine/Model/XesAppMineScoreModel.h`（score_number/honor_number/opus_number） | **无关**。名字含 Score 但是积分体系，接口 `/v1/user/queryStudentPoints` |
| 入学诊断（在线测） | `XesAppBSBrowserHeader.h:22-28` 的 `XesAppURLFromHomePageDiagnose` 等枚举；`XesAppMainBrowserVC.m:458-479` 的 `onLineTestFinished`/`onLineTestResult` bridge | **无关**。是报名前的水平测试，另一套 H5 与通知（`kXesAppOnlineDiagnoseFinished`） |
| 个人评价 | `components/XesAppMainCode/.../Mine/PersonalEvaluation/Controller/XesAppPersonalEvaluationController.m`；接口 `/backstage/leona/evaluation/save`（XesAppUserCenterNetworking.m:900） | **无关**。域名/接口均不同；只是同为 /v2/menu 下发入口，且埋点有特判（见 6.4） |
| 小思 AI 开关 | `XesAppMineViewModel.m:413-427`（`/backstage/xes/xiaosi/switch/set`） | **无关**。AI 助手隐私开关 |
| 老「查分」H5 | `XesAppMainMacro.h:40-41` 定义 `XesAppCheckScoreUrl = https://wxcf.speiyou.com/wxchafen/login!loginForAPP.action` | 历史遗留宏，**全仓无调用**（二次检索 `wxcf`/`loginForAPP` 仅命中定义行），与现行业务无关，见第 8 章 |

### 1.3 原生侧 / H5 侧职责划分

- 原生侧（本仓可见）：菜单配置拉取/缓存/兜底 → 宫格渲染 → 点击拦截 → `XesAppMainBrowserVC`（WKWebView 容器）加载 URL → JSBridge 提供 token/用户信息/设备信息 → 点击埋点 → 返回。
- H5 侧（**本仓不可见**）：`evaluation.speiyou.com/h5/list/mylist` 页面内部的成绩列表渲染、查分接口、`examineeCode/examineeName` 参数的实际消费方式、H5 内部路由与交互。禁止凭 URL 或命名猜测其行为。

### 1.4 代码位置清单（核心五类）

| 类别 | 文件（相对快照根） |
|---|---|
| 配置模型 | `components/XesAppMainCode/XesAppMain/XesAppMain/Class/Mine/Mine/Model/XesAppMineListModel.h`（模块/条目模型、type 枚举）；解析基类 `components/XesAppToolsCode/XesAppTools/XesAppTools/Class/BaseModel/XesAppBaseModel.m` |
| 配置拉取/兜底 | `components/XesAppMainCode/XesAppMain/XesAppMain/Class/Mine/Mine/ViewModel/XesAppMineViewModel.m` |
| 入口渲染 | `.../Mine/Mine/View/XesAppMineCell.m`（宫格分页容器）、`.../Mine/Mine/View/XesAppMineCollectionViewCell.m`（单个入口图标） |
| 点击/路由 | `.../Mine/Mine/Controller/XesAppMineController.m`；路由层 `components/XesAppMainCode/XesAppMain/XesAppMain/Common/LightTower/XesAppLightTower.m`、`components/XesAppMediatorCode/XesAppMediator/Classes/XesAppMediatorManager+Extension.m`、`components/XesAppKitCode/XesAppKit/XesAppKit/RouterTool/XesAppRouterTool.m` |
| WebView 容器 | `components/XesAppBusinessServiceCode/XesAppBusinessService/Classes/WebView/XesAppMainBrowserVC.m`（+OfflineLoad 分类）；基类 `components/XesAppUIKitCode/XesAppUIKit/XesAppUIKit/XesAppUIKit/VCKit/WebView/XesAppBrowserViewController.m`；UA 配置同目录 `XesAppBrowserConfig.m`；登录态 bridge `.../WebView/Hybrid/XesAppBrowserUserPlugin.m` |
| 埋点 | `components/XesAppKitCode/XesAppKit/XesAppKit/Statistical/XesAppAnaManager.m`、`components/TALAnalytics/TALAnalytics/Classes/TALAnalyticsManager.m`、`components/XesAppMainCode/.../Common/BaseVC/XesAppBaseViewController+XesAppTrack.m` |

---

## 2. 入口与路由分发

### 2.1 「我的」页入口的全部来源

1. **服务端配置（主来源）**：`XesAppMineViewModel.m:233-281` `getMineNewPageListSuccess:fail:`，GET `/backstage/xes/common/v2/menu`，返回模块数组（含「课程服务」模块下的诊断查分条目）。服务端下发的具体条目内容（含真实 examineeCode/examineeName 的 URL）**本仓不可见**，只能确认模型字段与解析方式。
2. **本地默认配置（兜底）**：`XesAppMineViewModel.m:148-169` `getDefaultMineData`。当 `dataArr` 为空时由 `getMineDataSource`（行 104-110）回退使用。学而思 App 默认 JSON（行 156）含「课程服务」模块：调课(id 101)、转班(id 102)、跨报(id 103)、**诊断查分(id 17)**。学家云（`[XesAppAccSDK isSeniorApp]`，行 157-159）默认 JSON 只有「设置」「日历」，**不含诊断查分**。
3. **本地缓存**：`XesAppMineViewModel.m:68-93`，key `mineModularizeDataNew_<userInfo.ID>`（`XesAppUserDefaultManager`，module Main），带 `app_Version` 版本门（与 `CFBundleShortVersionString` 不一致即清除）。缓存是上一次服务端数据的落盘，不是独立来源。
4. **其他页内嵌**：全仓二次检索「诊断查分 / evaluation.speiyou / Me_scores / 14-001-023」，**未发现**首页、banner、push 等其他原生入口内嵌诊断查分。banner/活动中心虽也可下发 H5（`XesAppMineController.m:1310-1327`，urlType==2 同样走 `openBrowserVC`），但是否下发诊断查分 URL 属服务端行为，本仓不可见。

### 2.2 配置刷新触发点（均已核实）

| 触发 | 代码位置 |
|---|---|
| App 启动（TabBar 初始化） | `XesAppTabBarController.m:205` `[[XesAppMineViewModel shareManager] requestMineListData]` |
| 「我的」页 viewDidLoad | `XesAppMineController.m:129` `refreshMineList`（仅渲染 VM 数据，不发网络） |
| 登录成功 / 登出 / 切换城市 / 切换年级 / 游客登录成功 | `XesAppMineViewModel.m:46-58` 通知观察 → `requestMineListData` |
| VM 数据就绪通知 | `kXesAppMineVMRequestDataNotification`（`XesAppNotificationHeader.h:53`）→ `XesAppMineController.m:154` → `refreshMineList` |
| 配置中心更新 | `XesAppMineController.m:157` `kXesAppConfigUpdateNotification` → `configUpdate` → `updateUserInfo` → `refreshMineList` |
| 从 H5 返回「我的」 | `viewWillAppear`（行 187-231）→ `updateUserInfo` → `refreshMineList`（**只重渲染，不重拉菜单**）；`viewDidAppear`（行 232-258）仅当菜单数据为空或 `isEnterHonor==YES`（徽章页标记）才重新 `requestMineListData`。**诊断查分返回不触发菜单重拉** |

### 2.3 入口渲染

- `XesAppMineController.m:722-771` `cellForRowAtIndexPath`：模块 `type==1`（Normal）→ `XesAppMineCell`；type 4 消息、type 5 客服&服务中心、type 9 我的班级各有专用 cell；**default 分支**返回空白 `UITableViewCell`。
- `XesAppMineViewModel.m:125-146` `handleDataArrayFromDataArr`：仅 type 1/4/5/9 进入列表；type 1 按 `XesAppMineCell preferredCellHeightForItemCount:` 计高。
- `XesAppMineCell.m:14-19`：每行 5 列、最多 2 行、每页 10 个，超出横向分页（`XesAppMineMenuPageCell`）。点击经 `itemTapped:`（行 128-133）→ `selectBlock`（行 322-327）→ delegate `XesAppMineCellClickWithModel:`。
- `XesAppMineCollectionViewCell.m:20-34`：渲染 `icon`（网络图）、`name`、`pointNumber` 红点气泡（>99 显示「···」）。**`enabledTag`/`tagUrl`（热标签）在该宫格 cell 中未渲染**；`tipsInfo` 气泡仅 id=="103"（跨报）展示（行 36-47）。诊断查分默认 `enabledTag=false`。

### 2.4 点击分发（诊断查分 id=17 的实际路径）

`XesAppMineController.m:887-903` `XesAppMineCellClickWithModel:`：

1. 埋点 `xesAppAnaTrackWithModel:`（行 1049-1063）：诊断查分不命中「个人评价」特判 → `trackEventID:model.eventId eventDict:@{@"button_name": model.entryName}`。
2. 游客拦截（行 892-896）：`supportTourist==false` → `checkTouristRoleAndShowLoginFromDict:`（`XesAppUserCenterManager+Helper.m:199-203`）。**注意：该方法只拦截「游客角色」，返回 isTourist；「非用户非游客」(RoleDefault) 返回 NO 不会被拦截**（原样记录，见第 8 章）。
3. 完善信息拦截（行 897-900）：`stu_id` 为空且 `needCompleteInfo.boolValue==YES` 才拦截。诊断查分默认 JSON **无 needCompleteInfo 字段**（nil → NO），不拦截；服务端若下发 true 则走完善信息组件。
4. `didClickSelectBarAtWithModel:`（行 1066-1129）：id 17 **不在** `XesAppMineItemClickStyle` 枚举（`XesAppMineViewModel.h:16-34`，枚举个值 0/7/8/9/10/11/13/16/36/70/71/1002/1003/1004/1102/1103/1202）→ 落入 **else 分支**（行 1100-1128）：
   - id != 103，不记录跨报 tips；
   - `urlType.integerValue==2` 且 url 不含 `openMiniProgram` → `openBrowserVC:`（行 1106-1107）；
   - **否则**（urlType 为 1 或任何其它值，或 urlType==2 但含 openMiniProgram）→ `XesAppLightTower openURL:`（行 1118）。
5. `openBrowserVC:`（行 1131-1147）：直接 `[[XesAppMainBrowserVC alloc] initWithURL:model.url]`，设置 `title=model.name`、`autoGoBack=YES`、`autoTitle=NO`、`trackScreenName=model.name`、`urlFrom=XesAppURLFromMine`；仅当 `_invalid__id=="18"` 才查离线包开关（诊断查分 id=17，`isEnableOffline` 保持默认 NO）；`pushToVC:` 入栈。**不经过任何 scheme 路由**。

### 2.5 mermaid：入口来源与分发

```mermaid
flowchart TD
    A["App 启动 / 登录 / 登出 / 切城市 / 切年级 / 游客登录"] --> B["XesAppMineViewModel requestMineListData (VM:61)"]
    B --> C{"已登录或游客?"}
    C -- "否" --> D["不请求; getMineDataSource 回退本地默认 JSON (VM:104-110,148-169)"]
    C -- "是" --> E["读缓存 mineModularizeDataNew_userID (版本门)"]
    E --> F["GET /backstage/xes/common/v2/menu (VM:233-281)"]
    F -- "成功" --> G["写缓存 + dataArr + 通知 kXesAppMineVMRequestDataNotification"]
    F -- "失败(fail:nil)" --> H["保持缓存/默认数据"]
    G --> I["XesAppMineController refreshMineList (行625)"]
    D --> I
    H --> I
    I --> J["type==1 模块 → XesAppMineCell 宫格 (5列x2行, 10/页)"]
    J --> K["点击 诊断查分 (id=17, urlType=2)"]
    K --> L["埋点 eventId + button_name=entryName (行1049-1063)"]
    L --> M{"supportTourist==false 且 当前是游客角色?"}
    M -- "是" --> N["弹登录页, 中止"]
    M -- "否(含 RoleDefault)" --> O{"stu_id 为空 且 needCompleteInfo==true?"}
    O -- "是" --> P["完善信息组件, 中止"]
    O -- "否" --> Q["didClickSelectBarAtWithModel else 分支 (行1100)"]
    Q --> R{"urlType==2 且 url 不含 openMiniProgram?"}
    R -- "是" --> S["openBrowserVC: 直接 push XesAppMainBrowserVC (行1131)"]
    R -- "否" --> T["XesAppLightTower openURL (行1118)"]
    S --> U["WKWebView 加载 https://evaluation.speiyou.com/h5/list/mylist?... (H5 侧, 本仓不可见)"]
```

映射代码位置汇总：配置拉取 `XesAppMineViewModel.m:233-281`；兜底 `XesAppMineViewModel.m:148-169`；渲染 `XesAppMineController.m:722-771` + `XesAppMineCell.m`；点击 `XesAppMineController.m:887-903,1066-1129`；容器 `XesAppMainBrowserVC.m:277-295`。

---

## 3. 路由表

诊断查分入口本身**不走 scheme 路由**（直接实例化 push）。下表列出该入口链路实际涉及的跳转，以及同容器/同分发的相邻路由（供对照，均核实源码）。

| # | 路由地址 | 目标页面 | 携带参数（参数名 ← 取值来源） | 代码位置 |
|---|---|---|---|---|
| 1 | 无 scheme，直接 `initWithURL:` + `pushToVC:` | `XesAppMainBrowserVC`（WKWebView 容器） | `url` ← `model.url`（服务端 /v2/menu 下发；兜底为默认 JSON 的 `https://evaluation.speiyou.com/h5/list/mylist?examineeCode=202010805254&examineeName=%E7%90%89%E7%92%83%E6%B2%B3`，examineeName 解码为「琉璃河」）；`title` ← `model.name`；`trackScreenName` ← `model.name`；`urlFrom` ← 常量 `XesAppURLFromMine`；`autoGoBack=YES`、`autoTitle=NO` 为硬编码 | `XesAppMineController.m:1131-1147` |
| 2 | `talxesapp://BusinessService/BrowserVC/OpenWebView` | 同上容器（通用 H5 打开服务） | `url` ← 调用方 param；可选 `isEnableOffline`/`businessType`（"1"=人文，其它=商城离线开关）、`isBackTop`、`isShowPrintBtn`、`resource_type/resource_id/lecture_type/lecture_id`、`isGroupPaySuccess`；url 含 `hiddenNavigationBar=1` 时隐藏导航栏。**诊断查分宫格点击不走此路由**；「我的班级」tagUrl 点击走此路由（`XesAppMineController.m:906-912`） | 注册 `XesAppMainBrowserVC.m:119-123`；分发 `XesAppMainBrowserVC.m:129-165` |
| 3 | `talxesapp://BusinessService/BrowserVC`（init） | 返回容器实例（不自动 push） | `url` ← param[@"url"] | `XesAppMainBrowserVC.m:125-128` |
| 4 | `http://` / `https://` 任意 URL 经 `XesAppLightTower openURL:` | `XesAppMainBrowserVC`（`getExistPath` 返回 "web" → `browserWithURL:dict:`） | `title`/`shareState`/`shareImage`/`shareContent`/`isBackTop`/`isShowPrintBtn`/`resource_*`/`lecture_*`/`isEnableOffline`/`businessType`/`from` ← dict 参数字段；`urlFrom` 由 `from` 映射 | `XesAppLightTower.m:241-282`（openURL）、`getExistPath`（http/https→web）、`browserWithURL:dict:` |
| 5 | `talxesapp://current/openMiniProgram?id=...&path=...&miniType=...` | 微信小程序（非 H5） | `id`/`path`/`miniType` ← URL query。诊断查分若 url 含 `openMiniProgram` 会被行 1106 排除出浏览器分支而转 LightTower | `XesAppLightTower.m:115,444-470`；排除逻辑 `XesAppMineController.m:1106` |
| 6 | `talxesapp://CourseCenter/CCMyCourse` / `TCMyCourse` / `CrossReport`（默认 JSON 中调课/转班/跨报的 url，urlType=1） | 调课/转班/跨报原生页 | LightTower HostList 不含 CourseCenter → `getExistPath` 返回 nil → 转 `XesAppRouterTool`（query 转 param）→ Mediator 注册表命中 | 默认 JSON `XesAppMineViewModel.m:156`；注册 `XesAppCCMyCourseController.m:36`、`XesAppTCMyCourseController.m:41`、`XesAppCrossReportVC.m:77`；转发 `XesAppLightTower.m:253-269`、`XesAppRouterTool.m:228-231` |
| 7 | `talxesapp://mine/personal_evaluation`（服务端下发示例，urlType=1） | 个人评价原生页（对照项，非诊断查分） | 无额外参数 | `XesAppPersonalEvaluationController.m:53-59` |

路由机制说明（均核实）：

- `XesAppMediatorManager`：scheme 白名单 `@[@"talxesapp",@"talxessaas"]`（`XesAppMediatorManager+Private.h:11`）；`url.host`=模块名、path 第一段=类名、第二段=服务名；无服务名或 "init" → `invokeInitWithParam` 创建 VC 并 push/present（`XesAppMediatorManager+Extension.m:51-151`）。
- `XesAppRouterTool`：先查 ODR（按需资源）注册表，资源缺失先下载；最终 `talxesapp` → Mediator；其它 scheme → XESRouter；**http/https 兜底** → `talxesapp://BusinessService/BrowserVC/OpenWebView`（`XesAppRouterTool.m:146-245`，兜底行 239-241）。
- `XesAppLightTower`：旧协议路由（host 白名单 course/business/discovery/chats/mine/current，`XesAppLightTower.m:28-44`）；未知 host 转 RouterTool；http/https 直接开浏览器。

---

## 4. 接口清单

域名来源（均核实）：`URL_REQUEST(url)` = `XesAppNetworkHosts + url`（`XesAppBSHeader.h:36-40`）→ `XesAppKitConfig.networkHostString`（`XesAppKitConfig.m:68-70`）→ `XesAppNetworkHostManager getNetworkHost`（release/grayscale 取固定值，`XesAppNetworkHostManager.m:74-80`）→ `XesAppNetworkHostConfig.m:178-188` 按 buildMode 拼 `https://[前缀-]<host>`，host 来自 `XesAppAccSDK getHostString`（`XesAppAccSDK.m:378-388`）：学而思/学而思科学=`xesapi.speiyou.com`，学家云=`xesapi.vdyoo.com`，STEAM=`xesapi.xpeiyou.com`。前缀：Release 无、GrayScale `grayscale-`、Debug/Gamma `gamma-`、Gamma2 `gamma2-`、PreRelease `pre-master-`。

**下文完整 URL 以学而思 App Release 为例：`https://xesapi.speiyou.com`。**

### 4.1 主流程接口

#### ① 「我的」页菜单配置拉取（诊断查分入口的配置来源，重点）

- 功能名：我的页模块化菜单（含诊断查分入口）
- 方法名：`-[XesAppMineViewModel getMineNewPageListSuccess:fail:]`（`XesAppMineViewModel.m:233-281`），经 `+[XesAppNetworkMainApi GET:param:model:finishBlock:successBlock:failBlock:]`
- HTTP 方法：GET
- 完整 URL path：`https://xesapi.speiyou.com/backstage/xes/common/v2/menu`
- 入参（query，字段 ← 来源，`XesAppMineViewModel.m:237-242`）：

| 字段 | 来源 |
|---|---|
| `stu_id` | `[XesAppUserCenterManager shareManager].userInfo.user.stu_id` |
| `uid` | `userInfo.user.uid` |
| `city` | `userInfo.cityCode` |
| `grade` | `userInfo.gradeID` |
| `card_id` | `userInfo.user.card` |
| `user_name` | `userInfo.user.username` 经 `stringWithUrlEncode` |

  公共 header（`XesAppNetworkMainApi.m:360-437`）：`Authorization: Bearer <token>`（游客为 `TouristBearer <token>`，无 token 为空串；token 来源 `XesAppUserInfo.m:77-85`：游客取 tourist.token，用户取 `XesAppAccSession getToken`）、`client_type`、`dv`/`distinct_id`（加密设备号）、`stu_id`（非用户角色为 "--"）、`v`（版本）、`area`（cityCode）、`gradeId`、`timestamp`（含服务器时差校正）、`accessid`/`algorithm`/`sign`（HMAC-SHA1 签名，`signParament:` 行 468-514）、`seq_id`/`session_id`/`page_id`/`ansid`（埋点链路）、`client-traceid`、`Accept-Language`（zh-CN / zh-HK）。
- 出参（关键结构，解析自 `XesAppMineListModel` + `XesAppBaseModel`）：

| 字段 | 语义 |
|---|---|
| `status` | 业务状态码（见下方穷举） |
| `msg` | 错误文案 |
| `data.data[]` | 模块数组（`XesAppMineListModel.data`；外层 data 是对象，内层 data 是数组） |
| `data.data[].id` | 模块 id（模型属性 `_invalid__id`，解析时剥前缀，见 6.1） |
| `data.data[].name` | 模块名（如「课程服务」） |
| `data.data[].type` | 模块样式（枚举见 6.2） |
| `data.data[].subModule[]` | 入口条目数组 |
| `subModule[].id/name/icon/gif/url/urlType/supportTourist/needCompleteInfo/enabledTag/tagUrl/top/subTitles/pointNumber/extra` | 条目字段，语义见第 6 章 |
| `subModule[].eventName/fieldNameEN/fieldNameCN/eventId/viewEventId/entryName` | 埋点字段；原生实际只消费 `eventId` 与 `entryName`（见 6.4） |

- 响应 status 穷举（`XesAppNetworkMainApi.m:610-716` + `XesAppNetworkMainApi.h:77-91`，含 default）：

| status | 枚举 | 客户端处理 |
|---|---|---|
| 0 | Success | 成功；**特判**：status 字段字符串形式不等于 `"0"` 时改判 1001 DataError（行 619-624）；解析 `data` 为模型，回调 success |
| 1001 | DataError | 数据格式不符（含上述特判与 JSON 解析失败分支，行 717-720）→ fail |
| 30001 | TokenInvalid | token 失效 → fail；`requestFail`（行 753-770）对普通用户发 `kXesAppTokenInvalidNotification` |
| 30002 | TokenPast | token 过期 → 同上 |
| 30006 | MutiLoginTokenInvalid | 多设备 token 失效 → 同上 |
| 30007 | MutiLoginTALTokenInvalid | 集团 token 解析失败 → 同上 |
| 401003 | TouristTokenInvalid | 游客 token 失效 → 发 `kXesAppTouristTokenInvalidNotification` |
| 30003 | BlackUser | 黑名单 → 发 `kXesAppBlackUserNotification` |
| 505001 | NeedUpgradeApp | 需升级 → fail |
| 999999 | ServiceError | 服务错误 → fail |
| 290001 | Anti | 防爬 → fail |
| 4011002 | StuidNullError | stuid 为空 → fail |
| 其它任意值 | default | 以返回 code 构造 error（缺省 `XesAppNetworkStatusCodeUnknownError = -8888`）→ fail |

  菜单接口自身 `fail:nil`（`XesAppMineViewModel.m:100`）：失败时不清数据、不提示，界面维持缓存或本地默认。
- 缓存：成功后写 `mineModularizeDataNew_<userInfo.ID>` = `{app_Version, data}`（行 256-270）。
- **可疑实现（原样记录）**：成功回调内有一段 DEBUG 代码，把 /v2/menu 完整返回 JSON 用 `NSLog` 打印（`XesAppMineViewModel.m:247-253`，注释「断点打在下一行」），Release 亦会执行。

#### ② 诊断查分 H5 页面加载

- 完整 URL：`https://evaluation.speiyou.com/h5/list/mylist?examineeCode=...&examineeName=...`（兜底默认值见第 3 章 #1；服务端下发的真实参数值**本仓不可见**）
- 方法：WKWebView GET（`XesAppBrowserViewController.m:778-786`，`cachePolicy=NSURLRequestReloadIgnoringLocalCacheData`）
- 入参：URL query 原样来自配置 `model.url`，**原生不追加 uid/token**（详见第 7 章）；仅当 URL 前缀命中 `XesAppOfficialHostKey`（=API host）时追加 `t=<时间戳>`（`XesAppBrowserViewController.m:197-202`）——evaluation.speiyou.com 不命中，不追加。
- 出参：HTML，**H5 侧，本仓不可见**。

### 4.2 辅助接口（「我的」页同屏其它能力，非诊断查分链路必需，列出以划清边界）

| 功能 | 方法名 | HTTP | 完整 URL path（Release 学而思） | 入参（字段←来源） | 出参关键字段 |
|---|---|---|---|---|---|
| 待付款数量 | `+[XesAppMineViewModel getPYCourseUnpayListCount:]`（VM:283-303） | POST | `https://xesapi.speiyou.com/backstage/xes/pay/v1/wait/num` | 无业务参数（`@{}`）+公共 header | `data.generalCount` 普通待付数、`data.grouponCount` 拼团待付数；失败回调 (0,0) |
| 会员卡状态 | `-[XesAppMineViewModel requestMembershipStateWithSuccessBlock:]`（VM:308-325） | GET | `https://xesapi.speiyou.com/backstage/xes/membership/v1/state` | 公共 header | `hasValidCard`（缺省 "-1"）；-1 不展示标签；0 置灰 / 1 高亮（Controller:654-667） |
| 未读消息卡片 | `-[XesAppMineViewModel requestUnreadMessageCardWithSuccessBlock:failBlock:]`（VM:330-348） | GET | `https://xesapi.speiyou.com/backstage/sharks/v1/im/card/laterUnread/<stu_id>`（stu_id←userInfo.user.stu_id，空则 ""） | path 参数 stu_id | `XesAppMineMessageModel` 数组（isArrayData=YES） |
| 学生积分 | `-[XesAppMineViewModel requestStudentPointsWithSuccessBlock:failBlock:]`（VM:359-373） | GET | `https://xesapi.speiyou.com/v1/user/queryStudentPoints`（**原样记录：无 /backstage 前缀**） | 公共 header | `data.points` |
| 跨报学期列表 | `queryCrossReportTermListWithSuccess:fail:`（VM:430-444） | POST | `https://xesapi.speiyou.com/v1/py/kuaBao/term`（常量 `XesAppMainNetAPI.m:24`，无 /backstage 前缀） | `gradeId`←userInfo.user.gradeID | `rt_kuabao_term[]`（rt_year/rt_term_id） |
| 跨报气泡提醒 | `queryKuaBaoTipsWithTermGroup:success:failure:`（VM:447-459） | POST | `https://xesapi.speiyou.com/backstage/xes/kua/v1/myPage/kuaBaoTips`（`XesAppMainNetAPI.m:23`） | `termGroup[]`←学期列表 | `kuaBaoOrPressStatus`/`kuaBaoOrPressStatusName` |
| 跨报点击记录 | `recordKuaBaoTipsStatusWithTermGroup:success:fail:`（VM:462-468） | POST | `https://xesapi.speiyou.com/backstage/xes/kua/v1/myPage/recordUserCheckStatus`（`XesAppMainNetAPI.m:25`） | `termGroup[]` | 无关键字段 |
| 个性化推荐开关读/写 | `getPersonaliseSwitchWithParam:...` / `updatePersonaliseSwitchWithParam:...`（VM:378-411,489-504） | GET / POST | `https://xesapi.speiyou.com/backstage/leona/v1/user/personalise/getSwitch` / `.../updateSwitch` | 读：nil；写：调用方 params | `location_switch`/`user_record_switch` |
| 小思 AI 开关 | `updateXiaosiSwitchSwitchWithParam:...`（VM:413-427） | POST | `https://xesapi.speiyou.com/backstage/xes/xiaosi/switch/set` | 调用方 params | — |

诊断查分 H5 内部的成绩查询接口：**H5 侧，本仓不可见**。

---

## 5. 主流程图

```mermaid
flowchart TD
    A["触发: 启动/登录/登出/切城市/切年级/游客登录 (VM:46-58, TabBar:205)"] --> B["requestMineListData (VM:61)"]
    B --> C{"isLogined 或 isTouristRole?"}
    C -- "否" --> Z["dataArr 为空 → getMineDataSource 回退默认 JSON (含诊断查分 id=17)"]
    C -- "是" --> D["读缓存 mineModularizeDataNew_userID; 版本不符则清除 (VM:68-93)"]
    D --> E["GET https://xesapi.speiyou.com/backstage/xes/common/v2/menu (stu_id/uid/city/grade/card_id/user_name + Bearer header)"]
    E -- "status==0" --> F["写缓存{app_Version,data}; dataArr=模型; 发通知 (VM:255-275)"]
    E -- "其它 status / 网络失败" --> G["fail:nil 静默; 维持缓存或默认"]
    F --> H["Controller refreshMineList → tableView reloadData (行625-652,722-771)"]
    Z --> H
    G --> H
    H --> I["课程服务模块(type=1) → XesAppMineCell 宫格 → 诊断查分图标+名称 (CollectionViewCell:20-34)"]
    I --> J["点击 → XesAppMineCellClickWithModel (行887)"]
    J --> K["埋点: eventId '14-001-023$0.0.6' → 拆 '$' 上报 '14-001-023', button_name=entryName '诊断查分' (AnaManager:306-326)"]
    K --> L{"游客角色? (supportTourist=false)"}
    L -- "是" --> M["present 登录页 → 中止"]
    L -- "否" --> N{"stu_id 空 且 needCompleteInfo?"}
    N -- "是" --> O["完善信息组件 → 中止"]
    N -- "否" --> P["else 分支: urlType==2 → openBrowserVC (行1106-1107,1131)"]
    P --> Q["XesAppMainBrowserVC initWithURL(model.url); title=name; urlFrom=XesAppURLFromMine; isEnableOffline=NO"]
    Q --> R["基类 viewDidLoad: 设置 UA(XesAppBrowserConfig); officialHost 前缀不命中 → 不拼 t (基类:197-202)"]
    R --> S["loadH5ResourceRequest: 按需资源名匹配, 未命中 → manageRemoteUrlResourceLoad (OfflineLoad:16-60,130-147)"]
    S --> T["registerGroupLoginCookieWithRequest: 仅 passport.100tal.com 域注 tal_token; evaluation 域不注 cookie (MainBrowserVC:307-330)"]
    T --> U["WKWebView loadRequest: https://evaluation.speiyou.com/h5/list/mylist?examineeCode=...&examineeName=..."]
    U --> V["H5 通过 JSBridge 取登录态: getUserInfo/getUserToken/getClientInfo/getSafeClientInfo (UserPlugin:23-67) — H5 内部逻辑本仓不可见"]
    V --> W["用户点返回 → navigationControllerPopBack: backConfirm state -1 原生 / 1,2 交 H5 (基类:1074-1126)"]
    W --> X["autoGoBack=YES: webView.canGoBack 且左按钮>1 → goBack; 否则 pop 回我的页"]
    X --> Y["我的页 viewWillAppear → refreshMineList 仅重渲染; viewDidAppear 仅数据空或 isEnterHonor 才重拉菜单 → 诊断查分返回不重拉 (行187-258)"]
```

---

## 6. 关键状态字段语义

### 6.1 条目模型字段（`XesAppMineListModel.h:60-92`，服务端 JSON 键）

| 字段（JSON 键） | 模型属性 | 类型 | 语义与取值 |
|---|---|---|---|
| `id` | `_invalid__id` | NSString | 条目 id。诊断查兜底 id="17"。**命名机制**：`XesAppBaseModel.m:203-205` 解析时把属性名中 `_invalid__` 前缀剥掉再查 JSON 键，故服务端键为 `id`；序列化同理（行 57-59）。**例外**：本地默认 JSON 直接写 `_invalid__id` 键，走 YYKit `modelWithJSON:`（同名精确匹配）解析；且 `XesAppMineViewModel.m:165` 随后用 `moduleDict[@"id"]` 覆盖**模块级** `_invalid__id`——默认 JSON 无 `id` 键，模块级 id 被置 nil（条目级不受影响）。原样记录 |
| `name` | `name` | NSString | 入口名（「诊断查分」），渲染标题与 WebView title |
| `icon` | `icon` | NSString | 图标 URL（兜底 `https://static-xesapi.speiyou.com/mine/iconv2/diagnosticscore.png`） |
| `gif` | `gif` | NSString | gif 图标，注释称 type=2 banner 才有 |
| `url` | `url` | NSString | urlType=2 时为 H5 URL；urlType=1 时为原生路由 |
| `urlType` | `urlType` | NSNumber | 注释「1:原生页面 2:h5页面」。**代码实际分支**：`==2` 且不含 openMiniProgram → 浏览器；**其它一切值（含 1、0、nil、枚举外值）** → LightTower（`XesAppMineController.m:1106-1127`）。banner 点击仅判 `==2`（行 1320），**无 else 跳转**（只埋点） |
| `supportTourist` | `supportTourist` | NSNumber | true 游客可用；false 时点击拦截**仅对游客角色**弹登录（RoleDefault 不拦，见 8.3）。诊断查分兜底 false |
| `needCompleteInfo` | `needCompleteInfo` | NSNumber | true 且 stu_id 为空 → 完善信息组件。诊断查分兜底 JSON **缺省该字段**（nil→NO） |
| `enabledTag` | `enabledTag` | NSNumber | 注释「是否有热标签」。**宫格 cell 未消费**（`XesAppMineCollectionViewCell.m` 全文无 enabledTag/tagUrl 渲染）；tagUrl 仅在「我的班级」cell 点击时打开（Controller:906-912） |
| `tagUrl` | `tagUrl` | NSString | 热标签图 URL（兜底 `https://static-xesapi.speiyou.com/1536117617071.png`，但 enabledTag=false） |
| `top` | — | — | 默认 JSON 含 `top:false`，**模型无对应属性，未解析未消费**（二次检索模型与控制器无 top 字段） |
| `subTitles` | `subTitles` | NSArray | 注释「上下滚动标签，type=3 才有」 |
| `pointNumber` | `pointNumber` | NSNumber | 红点数：>0 显示气泡，>99 显示「···」（CollectionViewCell:24-33）；拼团条目(id 11)点击时若 >0 附带 `currentIndex="1"`（Controller:1113-1115） |
| `extra` | `extra` | XesAppMineClassExtraModel | 我的班级埋点字段（course_id/class_id 等） |
| `eventName` | `eventName` | NSString | 兜底值「button_click_customer」。**无消费方**（二次检索仅模型与默认 JSON） |
| `fieldNameEN` | `fieldNameEN` | NSString | 兜底值「Me_scores」。**无消费方**；`XesAppBPHeader.h:817` 另有同值常量 `kXesAppBPMe_scores` 亦无调用 |
| `fieldNameCN` | `fieldNameCN` | NSString | 兜底值「诊断查分」。**无消费方** |
| `eventId` | `eventId` | NSString | 点击埋点 id，兜底「14-001-023$0.0.6」。消费：`xesAppAnaTrackWithModel:`（Controller:1062） |
| `viewEventId` | `viewEventId` | NSString | 注释「曝光埋点id」。**全仓无消费方**（二次检索仅模型声明与学家云默认 JSON 的 null 值）→ 原生侧无入口曝光埋点 |
| `entryName` | `entryName` | NSString | 兜底「诊断查分」；作为 `button_name` 上报（Controller:1062） |

### 6.2 模块 type 枚举穷举（`XesAppMineListModel.h:20-31`）与渲染去向

| type | 枚举 | 渲染去向（核实） |
|---|---|---|
| 1 | Normal | 列表宫格 XesAppMineCell（诊断查分所在「课程服务」模块兜底 type="1"） |
| 2 | Banner | header 轮播（`getActivityBannerDataSource` VM:171-185） |
| 3 | ActivityCenter | header 活动中心（VM:187-200） |
| 4 | Message | XesAppMineMessageViewCell（Controller:742-750） |
| 5 | OnlineAndService | XesAppMineServiceTableViewCell（Controller:752-758） |
| 6 | NavigationButton | 导航栏按钮（`getButtonDataSourcewithType:`，设置/消息/扫一扫） |
| 7 | UserPart1 | 注释「徽章/证书」；**代码未消费**（二次检索仅 UserPart2 被 header 使用，HeaderView.m:409） |
| 8 | UserPart2 | header 二维码区（HeaderView.m:409） |
| 9 | MyClass | XesAppMineClassTableViewCell（Controller:726-732） |
| 9999 | DigitalCertificate | 注释「电子证书」；**代码未消费**（二次检索无引用） |
| 其它 | — | `handleDataArrayFromDataArr` 不收入列表；cellForRow default → 空白 cell |

### 6.3 客户端本地态 ↔ 服务端态映射

| 本地态 | 来源/判定 | 与服务端态关系 |
|---|---|---|
| 用户角色 | `XesAppUserInfoRole`：0 Default（非用户非游客）/1 Normal/2 Tourist（`XesAppUserInfo.h:19-27`）；`isLogined`=`userInfo.isLogined`（UserCenterManager.m:218-228），`isTouristRole`=role==Tourist（行 316-318） | 登录态由登录接口/token 决定；菜单接口按角色带 `Authorization: Bearer/TouristBearer` |
| token | `XesAppUserInfo.m:77-85`：Tourist→tourist.token；Normal→`XesAppAccSession getToken`；Default→"" | 服务端 30001/30002/30006/30007/401003 → 通知登出/刷新（MainApi:753-790） |
| 菜单数据版本 | 缓存 `app_Version` == `CFBundleShortVersionString` 才可用（VM:74-92） | App 升级即弃缓存，重新拉服务端 |
| 完善信息态 | `stu_id.length==0` 视为未完善（Controller:897） | 与条目 needCompleteInfo 联合判定 |
| 离线包开关 | `TALWebOfflineManager.needInterceptMap`（"1" 开）仅 id=="18" 条目查询（Controller:1139-1144） | 诊断查分 id=17 恒 NO |
| H5 登录态回传 | `tokeninvalid` bridge → `kXesAppTokenInvalidNotification`（UserPlugin:270-272） | H5 发现 token 失效可反向驱动原生登出流程 |

### 6.4 埋点口径（核实）

- 点击：`[XesAppAnaManager trackEventID:model.eventId eventDict:@{@"button_name": model.entryName}]`（Controller:1062），默认事件类型 ButtonClick（AnaManager:134-136）。
- eventId 含 `$` 时按 `SEPARATED_TAG @"$"` 拆分，**只取第一段上报**（AnaManager:22,113-125,306-326）：`14-001-023$0.0.6` → 上报 `14-001-023`，版本标签 `0.0.6` 被丢弃（TALAnalyticsManager.m:466-471 的 H5 桥接埋点同样只取首段）。
- 「个人评价」特判：url 含 `personal_evaluation` 或 name==「个人评价」时改报固定事件 + citycode/city_name（Controller:1050-1060）——诊断查分不命中。
- 页面级：我的页 `trackScreenName=@"我的首页"`（Controller:126）、`pageNameInTracker=@"013"`（行 1424-1426）、`getTrackCIDName=@"61_041"`（行 1429-1431，TALAnaBase 自动页面埋点消费，`UIViewController+TALAnaBaseTrack.m:57-58`）；WebView `trackScreenName=model.name`（「诊断查分」），经 `getTrackProperties` 上报 `$screen_name`/`$title`（`XesAppBaseViewController+XesAppTrack.m:13-19`）。`XesAppMainBrowserVC` **未实现** pageNameInTracker（二次检索无），不进场景轨迹栈。
- 入口曝光：原生侧**无**（viewEventId 无消费方，见 6.1）。

---

## 7. 不同业务入参差异

### 7.1 诊断查分 URL 参数：兜底 vs 服务端

| 参数 | 本地兜底默认 JSON（VM:156，本仓可见） | 服务端 /v2/menu 下发（本仓不可见实际值） |
|---|---|---|
| `examineeCode` | **硬编码 `202010805254`** | 由服务端决定（推测与考生绑定，但**无源码证据，不作断言**） |
| `examineeName` | **硬编码 `%E7%90%89%E7%92%83%E6%B2%B3`（解码「琉璃河」）** | 同上 |
| uid/token 等登录参数 | **不追加** | **不追加**（原生对 model.url 零改动，见 7.2） |

全仓二次检索 `examineeCode/examineeName`：仅命中默认 JSON 一行，**原生没有任何动态拼接考生参数的代码**。兜底 URL 携带固定考生参数这一事实原样记录（疑似测试数据遗留，见 8.2）。

### 7.2 原生对 H5 URL 的注入行为（逐条核实）

| 注入项 | 是否作用于诊断查分 URL | 证据 |
|---|---|---|
| uid/token query 追加 | **否**。`openBrowserVC:` 与 `initWithURL:` 原样透传 model.url | Controller:1131-1147；MainBrowserVC:277-295 |
| `t=<时间戳>` | **否**。仅 URL 前缀==`XesAppOfficialHostKey`（=API host xesapi.speiyou.com）才追加；evaluation.speiyou.com 不命中 | 基类:197-202；officialHost 写入 `XesAppNetworkHostManager.m:93-97` |
| Cookie `tal_token` | **否**。仅 `passport.100tal.com` / `test-passport.100tal.com` 域注入/删除；evaluation 域不处理 | MainBrowserVC:307-396 |
| UserAgent | **是**（全局 UA，非 URL 参数）：`XesApp/<版本>/XesApp_iOS`、`lang=ZH|HK`、`dv=<设备号>`、`version`、`systemVersion`、`clientType=1`（学而思）/3/11/12/26/29、`cityCode=<城市>`（ConfigManager.m:414-419 注入） | XesAppBrowserConfig.m:102-151；基类:177-179 |
| JSBridge 登录态 | **是**（H5 主动调用）：`getUserInfo`（stu_id/uid/sex/isLogin/user_name/avatar/local_city/card/city/cityName/grade/gradeName/homepageGradeId/abtest，游客仅 isLogin=NO+gid）、`getUserToken`（token 字符串）、`getClientInfo`/`xesApp_business_safe_getClientInfo`（token/dv/clientVersion/clientType/accessId/clientId[/systemVersion]）；均有 `xesApp_business_*` 统一名备份注册 | XesAppBrowserUserPlugin.m:23-67,173-268 |
| `hiddenNavigationBar=1` | 兜底 URL 不含；若服务端 URL 含则隐藏导航栏 | MainBrowserVC:287-289 |
| `ingress=7` | 兜底 URL 不含；若含则临时关闭护眼模式 | MainBrowserVC:280-286 |

### 7.3 同一 WebView 容器在不同入口下的差异（urlFrom 等）

| 入口 | urlFrom | getPageFrom bridge 返回 | title 行为 | 离线开关 |
|---|---|---|---|---|
| 我的-诊断查分（宫格） | `XesAppURLFromMine`（硬编码） | 「我的入口」（MainBrowserVC:1155-1156） | title=model.name，autoTitle=NO | NO（仅 id=="18" 才查开关） |
| 我的-班级 tagUrl | 默认 None（OpenWebView 服务不设 urlFrom） | ""（default 分支返回 ""，行 1161-1167） | autoTitle 默认 YES | 由 param isEnableOffline/businessType 决定（行 136-148） |
| 我的-banner | 经 openBrowserVC 同为 Mine | 「我的入口」 | title=model.name | 同上仅 id18 |
| 首页入学诊断等 | `XesAppURLFromHomePageDiagnose`/`CourseDetail`/`ShoppingCart` 等（枚举 12-28） | default → ""（pageFromStr 未覆盖这些枚举，行 1164-1167） | 各异 | 各异 |
| LightTower 打开的 H5 | 由 param `from` 映射（browserWithURL） | 按映射 | dict[@"title"] 有值则 autoTitle=NO | dict isEnableOffline/businessType |

`XesAppURLFrom` 枚举穷举见 `XesAppBSBrowserHeader.h:12-31`（None=0, Groups, Banner, TuiJian, More, Column, H5, Push, Mine, HomePageDiagnose, CourseDetail, CourseDetailApply, ShoppingCart, CourseList, CourseDetailPreselect, BusinessRemind, SignContract, Other）。`pageFromStr`（MainBrowserVC:1132-1168）仅映射 H5/push/banner/专栏/今日推荐/首页选课/更多服务/我的入口/其他/None，**其余枚举走 default 返回 ""**——原样记录。

---

## 8. 仓库现状 / 注意点

逐条注明文件位置（相对快照根）；所有「无/未」断言均经二次全仓检索。

1. **死常量 `kXesAppBPMe_scores`**：`components/XesAppKitCode/XesAppKit/XesAppKit/Statistical/XesAppBPHeader.h:816-817` 定义「//查分 Me_scores」，全仓 .m/.swift 无调用（二次检索 `kXesAppBPMe_scores` 与 `Me_scores` 仅命中该头文件与默认 JSON）。埋点实际走服务端/兜底 JSON 的 `eventId` 字符串，不经该常量。
2. **兜底 URL 硬编码考生参数**：`XesAppMineViewModel.m:156` 诊断查分兜底 URL 带 `examineeCode=202010805254&examineeName=琉璃河(URL编码)`。全仓无动态拼接 examinee 参数的代码（二次检索仅此一命中）。接口失败且无缓存时，用户会打开带固定考生参数的 H5——其后果属 H5 侧，本仓不可见；原生侧事实原样记录。
3. **游客拦截不覆盖 RoleDefault**：`XesAppMineController.m:892-896` 仅当 `checkTouristRoleAndShowLoginFromDict:` 返回 YES（当前是游客角色）才中止；`XesAppUserCenterManager+Helper.m:199-203` 对「非用户非游客」返回 NO 且不弹登录 → supportTourist=false 的条目对 RoleDefault 不拦截。原样记录（实际能否到达该状态取决于 App 启动登录流程，未在本链路内核验）。
4. **id=17 不在点击枚举内**：`XesAppMineViewModel.h:16-34` 枚举无 17；诊断查分靠 `didClickSelectBarAtWithModel:` 的 else 泛化分支（urlType==2）打开浏览器。服务端若改 id 不影响该入口（只要 urlType=2）；但若 urlType 误发 1，https URL 会经 LightTower "web" 分支仍开浏览器（`XesAppLightTower.m` getExistPath），**不会**走原生路由注册表。
5. **eventId 复用**：学家云默认 JSON 的「日历」条目（`XesAppMineViewModel.m:158`）与诊断查分共用 `14-001-023$0.0.6`；同学而思默认 JSON 内「课程服务」的调课/转班/跨报共用 `14-001-020$0.0.6`、「我的订单」共用 `14-001-022$0.0.6`。区分靠 `button_name=entryName`。埋点口径：`$` 后版本段被丢弃（AnaManager:321-325）。
6. **被注释的调用/代码**：
   - `XesAppMineController.m:173-185` 整段 `viewDidFirstAppear`（引导图+浮窗）被注释；
   - `XesAppMineController.m:1008-1014` 二维码页完善信息校验被注释；
   - `XesAppMainMacro.h:29` 旧 `URL_REQUEST` 宏被注释（生效定义在 `XesAppBSHeader.h:40`，经 `XesAppMainHeader.h:37` 引入）；
   - `XesAppUserCenterManager.m:219-226` isLogined 旧 token 判定被注释，现直接取 `userInfo.isLogined`；
   - `XesAppMainBrowserVC+OfflineLoad.m:211-214`、`XesAppCloudBrowserVC.m:228-231` 等 UA 追加被注释。
7. **死宏 `XesAppCheckScoreUrl`（老查分 H5）**：`XesAppMainMacro.h:40-41`，`https://wxcf.speiyou.com/wxchafen/login!loginForAPP.action`，全仓无引用（二次检索 `wxcf`/`loginForAPP` 仅定义行与一处无关拼音注释）。
8. **死本地化键**：`components/XesAppMainCode/XesAppMain/Resource/XesAppMainBundle.bundle/zh-Hant-HK.lproj/XesAppMain.strings:824-825` 「查分」「查分列表页」，全仓代码无 `XesAppLocalizedString(@"查分"...)` 等引用（二次检索仅 strings 文件命中）。
9. **模型字段无消费方**：`viewEventId`（曝光）、`eventName`、`fieldNameEN`、`fieldNameCN`、默认 JSON 的 `top` 字段均无原生消费（二次检索见 6.1）；模块 type 7/9999 无渲染消费。`enabledTag/tagUrl` 不在宫格渲染（仅「我的班级」tagUrl 可点）。
10. **`_invalid__id` 双解析路径不一致**：服务端数据走 `XesAppBaseModel`（剥 `_invalid__` 前缀查 `id` 键），本地默认 JSON 走 YYKit `modelWithJSON:`（键名即 `_invalid__id`）；`XesAppMineViewModel.m:165` 用 `moduleDict[@"id"]` 覆盖模块级 id，在默认 JSON 下取到 nil。条目级 id 不受影响，点击分发正常。原样记录。
11. **DEBUG 日志泄露完整菜单 JSON**：`XesAppMineViewModel.m:247-253` 成功回调 NSLog 全量响应（含用户相关配置），无 DEBUG 宏包裹。
12. **接口前缀不统一（双接口族混用迹象）**：菜单/待付款/会员/跨报 tips 走 `/backstage/...`，而积分 `/v1/user/queryStudentPoints`、跨报学期 `/v1/py/kuaBao/term` 无 `/backstage` 前缀（VM:362,431；常量 XesAppMainNetAPI.m:23-25）。原样记录，未做"修正"。
13. **返回不重拉菜单**：`XesAppMineController.m:232-258` viewDidAppear 仅在数据空或徽章标记时重拉；诊断查分 H5 返回后菜单配置不刷新（登录/切城市等通知才会重拉）。H5 内若发生绑定考生等变更，原生入口配置不会即时感知——H5 侧行为本仓不可见。
14. **iOS 与安卓入口配置差异（基于任务提供的安卓线索对照）**：安卓默认配置有诊断查分（url `https://evaluation.speiyou.com/h5/...`、Me_scores、14-001-023$0.0.6）；iOS 兜底默认同样有该入口且三标识一致，但 **iOS 兜底 URL 额外硬编码 examineeCode/examineeName**（安卓线索未提及）；iOS 学家云默认配置**无**诊断查分。服务端下发内容两端是否一致本仓不可见。
15. **「我的」页归属与任务线索不符**：入口渲染/配置在 XesAppMainCode（Mine 目录），XesAppUserCenterCode 仅提供登录/用户信息/游客拦截/网络诊断。已全仓核实，非猜测。
16. **离线包与诊断查分无关**：`isEnableOffline` 仅 id=="18" 条目查询人文离线开关（Controller:1139-1144）；`XesAppBreakPointContinueDemandResourceTool.m:68` 注释「区分全量包和查分包」属按需资源下载工具措辞，与诊断查分 H5 无代码关联（该工具无 evaluation 引用，二次检索确认）。
17. **WebView 白屏检测**：基类 `xes_setupWhiteScreenURLObserverIfNeeded`（基类:204,1559-1680）对加载做白屏探测，属容器通用能力，诊断查分无特判。

---

## 自检

- **URL/path 出处**：
  - `/backstage/xes/common/v2/menu` → XesAppMineViewModel.m:235；域名拼接链 XesAppBSHeader.h:36-40 → XesAppKitConfig.m:68-70 → XesAppNetworkHostManager.m:74-80 → XesAppNetworkHostConfig.m:178-188 → XesAppAccSDK.m:378-388。
  - `https://evaluation.speiyou.com/h5/list/mylist?examineeCode=202010805254&examineeName=%E7%90%89%E7%92%83%E6%B2%B3` → XesAppMineViewModel.m:156（唯一命中）。
  - 辅助接口 path → XesAppMineViewModel.m:285,334,362,400,416,493,501,510；XesAppMainNetAPI.m:23-25。
  - 路由 `talxesapp://BusinessService/BrowserVC(/OpenWebView)` → XesAppMainBrowserVC.h:20-32、.m:119-165；`talxesapp://CourseCenter/*` → 默认 JSON + 各控制器注册行；`talxesapp://mine/personal_evaluation` → XesAppPersonalEvaluationController.m:53-59；`talxesapp://current/openMiniProgram` → XesAppLightTower.m:115,444。
  - 老查分 `https://wxcf.speiyou.com/wxchafen/login!loginForAPP.action` → XesAppMainMacro.h:41。
- **状态码穷举**：网络 status 全枚举含 default（4.1①，MainApi.h:77-91 + MainApi.m:610-716）；type 枚举含未消费值与 default（6.2）；urlType 分支含 else（6.1）；backConfirm state -1/1/2 含 else（5 图、基类:1074-1100）；pageFromStr 含 default（7.3）。
- **「无/未」断言二次检索**：kXesAppBPMe_scores 无调用、XesAppCheckScoreUrl 无调用、「查分/查分列表页」本地化键无引用、viewEventId/eventName/fieldNameEN/fieldNameCN/top 无消费、type 7/9999 无消费、examinee 参数无动态拼接、其它页无诊断查分内嵌、BrowserVC 未实现 pageNameInTracker、宫格未渲染 enabledTag/tagUrl——均执行了第二次全仓 grep 确认。
- **H5 侧标注**：成绩列表逻辑、查分接口、examinee 参数消费、服务端下发真实 URL 值、H5 内部路由——全部标注「H5 侧/服务端，本仓不可见」，未凭 URL 或命名猜测。
- **路由参数来源**：第 3 章每条参数均注明来源字段/常量；第 7 章逐字段对比兜底与服务端、各入口容器差异。