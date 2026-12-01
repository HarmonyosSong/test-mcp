# packageGitInfo 接口驱动的三端代码绑定设计

2026-12-01。状态：待评审（builder check 一轮后修订）。

## 意图与 why

现有三端绑定链路是「本地推导」：壳 commit 靠 registry/tag 扫描近似，组件靠
settings.gradle 声明 + gradle.properties 钉版本 + dist-index 出包记录回填 +
per-module tag 反查 commit。链长、近似、有静默缺口——ahome 案例（2026-11-30 排查）
实证了 dist artifact 名归一化 mismatch 导致组件整体未挂载且无症状。

分发平台新接口 `POST https://store.speiyou.com/v1/app/packageGitInfo`（签名
MD5(timestamp+secret)）直接给出**打包时刻的权威数据**：壳 repo + commit + branch +
build_num，以及 modules 的 module_name/module_version/branch/commit/gitRepoUrl。

### 实测响应结构（2026-12-01，原始样例节选）

```json
{
  "status": 200,
  "msg": "success！获取包 Git 信息成功",
  "data": {
    "package_id": "51804",
    "package_name": "com.xes.xuejiayun",
    "app_id": "com-xes-xuejiayun-ba68c82d-…",
    "app_platform": "android",
    "app_version": "7.106.0",
    "app_build_num": "1066",
    "app_package_branch": "origin/release/261105",
    "app_package_env": "Release",
    "app_git_url": "https://jiminghui@git.100tal.com/peiyou_xueersiapp_XesApp/xuejiayunapp_android.git",
    "commit": "2366f944dc665fdd2c6387b48515f263792e89c1",
    "modules": [
      { "module_name": "com.tal.xes.app:apphome", "module_version": "7.106.0.0",
        "branch": "release/261105", "commit": "f6044882…",
        "gitRepoUrl": "https://git.100tal.com/peiyou_xueersiapp_XesApp/XesApp_Business_Modules.git",
        "businessGroup": "", "enableModule": "", "quoteProjectName": "", "targetRepo": "" },
      { "module_name": "com.xes.home:home", "module_version": "7.106.0.0",
        "branch": "", "commit": "", "gitRepoUrl": "", "businessGroup": "",
        "enableModule": "", "quoteProjectName": "", "targetRepo": "" },
      { "module_name": "PY_IM_VERSION", "module_version": "1.1.3.24",
        "branch": "", "commit": "", "gitRepoUrl": "", … }
    ]
  }
}
```

无数据信号：HTTP 200 + `{"status":200, "msg":"success！无数据", "data":null}`。
**判定三分只认 `data` 是否非 null——不得靠 msg 文本**（文本可能变）。

### 12 组合实测命中矩阵（2026-12-01，版本取自 dist 在架 Release 记录）

| 产品线 | 安卓 | iOS | 鸿蒙 |
| --- | --- | --- | --- |
| 学而思（手机） | ✅ `com.xes.jazhanghui.activity` 7.106.0 → `xuesApp_Android.git` @ 1e0c12c6，52 modules / 14 带 git | ✅ `com.xes.jzh` 7.106.0 → `xuesApp_iOS.git` @ 8d29ad67，**51/41 带 git** | ✅ `com.xes.harmonyapp` 7.106.0 → `xesapp.git` @ 79b55e64，0 modules（monorepo） |
| 学而思 HD（Pad） | ✅ `com.xes.cloudlearning.hd` 5.106.0 → Pad_Android 壳 @ f268da89，40/3 | ✅ `com.xes.ipsapp` 5.106.0 @ 3e4b8ebc，52/39 | ✅ `com.xes.harmonyHD` 5.106.0 → 同上 79b55e64 |
| 学家云（手机） | ✅ `com.xes.xuejiayun` 7.106.0 → `xuejiayunapp_android.git` @ 2366f944，52/14 | ✅ `com.xes.cloudlearn` 7.106.0 @ fdd15de6，42/31 | ✅ `com.xes.xuejia.harmonyapp` 7.106.0 → 同上 79b55e64 |
| 学家云 HD（Pad） | ✅ `com.xes.xuejiayun.hd` 5.106.0 → pad 壳 @ 8c37f880，40/3 | ✅ `com.haibian.HBLiveHD` 5.106.0 → `XesApp_SeniorHD.git` @ 29b39dca，40/27（`com.xes.seniorHD` 为旧代号无数据） | ✅ `com.xes.xuejia.harmonyHD` 5.106.0 → 同上 79b55e64 |

结论：**iOS 组件覆盖率（74–80%）远超安卓（27%/7.5%）**；鸿蒙四条线同仓同
commit（monorepo）。注意 app_id 前缀 ≠ package_name（学家云 iOS app_id 是
`com-xes-senior-*`，真实 bundle id 是 `com.xes.cloudlearn`）。

**安卓/iOS「无 git 信息」条目的语义（用户拍板 2026-12-01）**：两端当前活跃组件
仓就是接口给出 git 信息的集合；modules 里其余无 git 信息的条目是**疑似过期/废弃**
的历史遗留，不再构成「平台录入缺口待补」。默认不为它们绑定源码——挂载废弃仓的
旧代码会误导诊断现场。例外：**已实测确认活跃但平台未录入**的组件（见下「活跃
例外清单」）仍走兜底链。

## 终态与路径（用户拍板 2026-12-01）

**终态 = 接口全量替代**：删除 settings.gradle/Podfile 组件解析链、tag 反查、dist
回填，接口成为唯一「版本 → 代码」数据源。

**路径 = 接口为主 + 现有链兜底，按覆盖率分段退出**。删链门槛（客观指标，每次
code-index 构建输出统计）：

1. 壳段：12 组合登记齐全且实测命中（**2026-12-01 已达成 12/12**——
   `com.haibian.HBLiveHD` 补齐学家云 HD iOS 缺口）→ tag 扫描链可删。
2. 组件段：按用户拍板（2026-12-01），**活跃组件 = 接口带 git 信息的集合**，安卓
   （14/14）与 iOS（jzh 41/41、ipsapp 39/39、cloudlearn 31/31）活跃覆盖均已实质
   达标。删链门槛仅剩：活跃例外清单（ahome/subjectivequestion）经实测迁移或确认
   仍活 → settings.gradle/Podfile 解析链、tag 反查、dist 回填可删，兜底链仅保留
   例外清单条目（届时重新评估是否还需要）。
   分母口径：**带有效 git 信息一律计入**（exact）；其余有冒号的进 noInfo（安卓平台未录入
   组件），无冒号的剔除（`PY_IM_VERSION` 类合成标记、iOS 三方/本地路径 Pod）。
   **不能按有无冒号判定合成条目**——安卓 module_name 是 `group:artifact` 带冒号，iOS 是
   Pod 名无冒号（2026-12-01 实测 cloudlearn 42 modules 全无冒号、31 带 git），按冒号剔除
   会误杀全部 iOS 组件（该 bug 已在线上复现并修复）。
3. dist-index 的「版本发现」职能（哪些版本存在）不在接口能力内，保留不受删链影响。

## 目标

- 运行时绑定与 code-index 构建同一条新链：接口数据优先，现有解析链兜底
- 壳绑定 commit 精确化（打包时刻真实 commit，不再近似）
- iOS 组件按接口 commit 绑定（覆盖率 74–80%，基本可替代 Podfile 链）；安卓主仓群
  14 个组件精确化
- 数据来源进 limitation 如实表述（「打包记录精确 commit」vs「tag 反查近似」）
- build 核对：接口返回 `app_build_num` 与请求 build 不一致时如实 limitation
  （打包记录 build=X，现场 build=Y），不静默

## 非目标 / 反目标

- 不做内测包（isRelease=0）绑定（本次拍板：白名单全是正式版本，内测后续按需）
- 不改 VersionRegistry 的「哪些版本可绑」登记职能；不改 version-scope.json 白名单模式
- 反目标：接口数据与 registry 冲突时静默用错源——接口 hit 永远为准；接口
  empty/error 回退 registry 时 limitation 必须如实标注近似来源（用户拍板
  2026-12-01）
- 不在本期删任何兜底链代码——删除由覆盖率门槛驱动，属后续运营动作

## 约束（接口实测事实）

- 签名：MD5(`${X-Timestamp}${secret}`)，secret 存 .env
  （`HARMONY_AGENT_PACKAGE_GIT_SECRET`），不进 git
- `app_git_url` 带打包人账号前缀（`https://jiminghui@...`）——解析时 strip userinfo
  归一化，且只信任配置内 GitLab host（复用 ios-components 的 `gitlabRepository()`
  校验思路）
- modules 含合成标记条目（`PY_IM_VERSION` 等）：无 `:` 且 git 字段恒空；iOS 三方/本地路径
  Pod 同样无 `:` 无 git 信息，两者一并剔除不进覆盖率分母。判定按「有无有效 git 信息 +
  有无冒号」组合，不按冒号一刀切（iOS Pod 名全部无冒号）；
  `businessGroup`/`enableModule`/`quoteProjectName`/`targetRepo` 四字段当前为空（预留）
- 限流未知——客户端保守设计（15s 超时 + 一次重试）；code-index 批量构建持久缓存；
  运行时低频实时调用（见运行时缓存节）

## 方案（已拍板：接口为主 + 现有链兜底，演进到全量替代）

### 1. 新能力 `package-git-info.ts`（runtime/src/capabilities）

- `fetchPackageGitInfo({ packageName, version, isRelease, secret, baseUrl?, signal })`
- 返回 `{ kind: 'hit', data }` / `{ kind: 'empty' }` / `{ kind: 'error', message }` 三分；
  判定只看 `data` 非 null
- data 模型：壳 `{ gitUrl(归一化), commit, branch, buildNum, packageEnv }` +
  modules（commit 非空且 40 位 hex 校验通过 → 「精确组件」集合；其余 → 「无数据」
  集合；合成条目单独剔除不计数）

### 2. 包名登记 `runtime/contracts/app-packages.yaml`

键 = (platform, product_line, form_factor)。registry 的鸿蒙条目 form_factor 是
universal——universal 命中后按会话 form_factor 查表（phone→手机包名、pad→HD 包名）；
会话 form_factor 也是 universal 时取 phone 包名并记 limitation「未分形态按手机
包名查打包记录」。完整 12 条（`seniorHD` 暂缺，等接口方确认）：

```yaml
# 学而思（手机）
- { platform: android, product_line: xueersi,  form_factor: phone, package_name: com.xes.jazhanghui.activity }
- { platform: ios,     product_line: xueersi,  form_factor: phone, package_name: com.xes.jzh }
- { platform: harmony, product_line: xueersi,  form_factor: phone, package_name: com.xes.harmonyapp }
# 学而思 HD（Pad）
- { platform: android, product_line: xueersi,  form_factor: pad,   package_name: com.xes.cloudlearning.hd }
- { platform: ios,     product_line: xueersi,  form_factor: pad,   package_name: com.xes.ipsapp }
- { platform: harmony, product_line: xueersi,  form_factor: pad,   package_name: com.xes.harmonyHD }
# 学家云（手机）
- { platform: android, product_line: xuejiayun, form_factor: phone, package_name: com.xes.xuejiayun }
- { platform: ios,     product_line: xuejiayun, form_factor: phone, package_name: com.xes.cloudlearn }
- { platform: harmony, product_line: xuejiayun, form_factor: phone, package_name: com.xes.xuejia.harmonyapp }
# 学家云 HD（Pad）
- { platform: android, product_line: xuejiayun, form_factor: pad,   package_name: com.xes.xuejiayun.hd }
- { platform: ios,     product_line: xuejiayun, form_factor: pad,   package_name: com.haibian.HBLiveHD }  # 注意：非 seniorHD（旧代号无数据）
- { platform: harmony, product_line: xuejiayun, form_factor: pad,   package_name: com.xes.xuejia.harmonyHD }
```

加载器合同与 h5-apps.yaml 同款：缺失归一为 []，畸形如实抛错。

### 3. 绑定链改造（runtime）

**壳绑定（version-source.ts）**：resolveVersionSource 选中 registry 条目后，若
app-packages.yaml 有对应 package_name，调接口——命中则以接口 commit/branch 钉壳，
并比对 `app_build_num` 与请求 build（不一致记 limitation，仍绑接口 commit）。
接口 empty（未录入）/error（故障）时**默认回退 registry 链**（用户拍板
2026-12-01）：历史版本覆盖服务端补齐前，白名单老版本只能靠 registry 近似绑定，
limitation 如实标注「接口未录入/不可用，按 registry tag 近似绑定」；接口 hit 永远
以接口为准（打包时刻权威）。无 package_name 登记的表项保持 registry 现状。

**组件合并（component-resolution.ts）**：resolvePlatformComponents 输入增加接口
结果。合并策略：

- 接口「精确组件」：gitRepoUrl 归一化 → repository_id，按 **repo+commit 分组**挂载
  （同仓同 commit 合并一份快照；同仓多 commit 分挂并加 commit 后缀，与 legacy 安卓链
  同款语义）——接口实测同仓模块确实携带多个 commit，保留全部精确 commit（2026-12-01
  真实链路验证后用户拍板，取代初稿的 repository_id 整仓 dedupe）
- 现有链解析出的组件：凡接口已给出该 repository_id 的 commit，整组以接口为准跳过
  （防接口与兜底链同仓双 commit 双挂）
- 接口「无数据」组件分两类：
  - **活跃例外清单**（contracts 登记，初值 `com.xes.home:home`（ahome）、
    subjectivequestion）：经实测确认活跃但平台未录入——ahome 有正式出包 tag
    `ahome-V7.106.0.0-290`（2026-11-30 排查实测），属平台录入缺口而非废弃。
    这些走既有兜底链（钉版本/tag 反查/dist 回填/别名映射）
  - **其余默认不挂载**：按用户拍板疑似过期/废弃，记 limitation「该模块不在打包
    记录 git 清单内（平台未录入或已废弃），未挂载」——不为死代码污染诊断现场
- limitation 分列来源：「commit 来自分发平台打包记录」与「tag 反查近似」

**工作区物化不变**：multi-repository-snapshot 按绑定结果重组，组件仍挂
`components/<组件名>`。

### 4. 本地 mirror 与物化（clone mirror 方案，用户拍板 2026-12-01，磁盘已确认允许）

- 长期活跃仓维护本地 mirror clone（`git clone --bare`，定期 `fetch`）：4 个壳
  （xuesApp_Android / xuejiayunapp_android / xuesApp_iOS / XesApp_SeniorHD 等 HD 壳）
  + 主仓群（XesApp_Business_Modules）+ 鸿蒙 monorepo（xesapp）+ iOS pod 群
  （XesAppModuleiOS 系等，随接口数据枚举）+ H5 登记仓 + **活跃例外清单仓**
  （cloudlearning 聚合仓等——per-module tag 反查随之本地化：`git tag -l 'ahome-*'`
  直查本地即可定位 `ahome-V7.106.0.0-290` 的 commit，不再调 API；SNAPSHOT 浮动
  组件如 buggeni 挂 master HEAD 近似，H5 滚动发布同款口径）
- 物化改走 `git worktree add <commit>` 到快照目录（替代 archive tar 物化）；
  锚定永远是 commit（40 位 hex 不可变），接口给的 branch 仅人类可读参考
- archive 链保留兜底：mirror fetch 失败、真正长尾/临时仓（未登记的一次性仓）
  仍走 archive 按需
- **附带能力**：`.git` 历史解锁跨版本 `git diff` / `git blame` 诊断姿势（archive
  快照无历史，此前不可得）
- **交付物**：`scripts/` 下 Docker 初始化脚本（部署时执行）：clone 列表两段——
  contracts 静态枚举（app-packages.yaml + h5-apps.yaml + android/ios-components.yaml +
  registry builds repos）+ **打包记录接口动态枚举**（secret 存在时对 registry 已登记
  版本 12 组合查询，hit 组件 gitRepoUrl 归一化并入；接口组件仓 id 只能从此枚举，
  静态 contracts 不可知——iOS pod 群「随接口数据枚举」的落地）；接口结果复用
  code-index 持久缓存（.data/package-git-info，卷上续用），逐个 mirror clone +
  首次全量物化白名单版本快照；脚本幂等可重跑（增量 fetch）
- 凭证：沿用 ANALYSIS_GIT_TOKEN（https clone 嵌入 URL），与 archive 客户端同配置

### 5. code-index 构建（code-index/prepare-sources.ts）

同一条新链；接口结果按 (package_name, version) 持久缓存到
`.data/package-git-info/*.json`（打包记录不可变，不设 TTL；重发版同版本覆盖写）。
每次构建输出**覆盖率统计**（真实组件条目总数/带 git 信息数/占比，合成条目剔除），
写入构建日志——删链门槛的度量来源。

### 6. 运行时缓存与故障行为

- 运行时（app.ts prepare_source）：进程内 Map 短缓存按 (package_name, version)
  记忆命中结果（进程重启即失效），**不持久化**；empty/error 不写缓存，故障时
  不读旧值——与「宁缺毋错」一致
- code-index 持久缓存只服务批量构建成本，不进入运行时路径

### 7. 提示词与知识库

- agent.ts 系统提示词的绑定口径描述同步（「打包记录精确 commit 优先，tag 反查
  兜底近似」）
- 知识库事实更新：绑定链路来源演进（保留 ahome 缺口事实，标注「接口侧同样未
  录入」的实测结论；登记 12 组合包名映射事实条目）

## 留给 builder 的

- 接口客户端的具体错误分类粒度（超时/限流/畸形响应的 limitation 文案细节）
- app-packages.yaml 的 schema 细节（不加 aliases：包名是机器键不是用户措辞）

## 验证

- 单测：签名生成、URL 归一化（含 userinfo strip + host 白名单）、响应三分（
  hit/empty/error，判定只认 data 非 null）、合成条目剔除、合并策略（接口整仓
  覆盖/无数据走兜底）、登记表加载合同、universal 匹配语义
- 真实链路：`com.xes.xuejiayun` 7.106.0 会话绑定——壳 commit = `2366f944`、
  build_num=1066 比对落 limitation；14 个组件挂 `components/` 且 commit 与接口
  一致；ahome 经活跃例外清单走兜底链并如实 limitation；其余无数据组件不挂载并
  落「未录入或已废弃」limitation
- iOS `com.xes.jzh` 7.106.0：41 个组件接口直绑；其余无数据组件默认不挂载并落
  「未录入或已废弃」limitation（不再走 Podfile 链）
- 鸿蒙 `com.xes.harmonyapp` 7.106.0：壳 commit = `79b55e64`
- code-index 构建输出覆盖率统计（分母剔除合成条目）
