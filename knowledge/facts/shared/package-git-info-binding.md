---
name: package-git-info-binding
domains: [shared]
kind: mapping
description: 分发平台 packageGitInfo 接口的包名矩阵与绑定口径——壳/组件 commit 以打包记录为准，接口未录入组件按疑似废弃默认不挂载（ahome 等例外除外）
applies_to: [harmony, ios, android]
authority: code
updated_at: 2026-12-01
aliases:
  - 打包记录接口
  - packageGitInfo
  - 绑定来源
  - 包名矩阵
  - 组件未挂载
  - 未录入或已废弃
  - 疑似废弃组件
  - ahome 例外
  - 活跃例外清单
  - mirror 快照
  - worktree 物化
---

# packageGitInfo 绑定口径

## 接口

`POST https://store.speiyou.com/v1/app/packageGitInfo`，入参 `package_name`（点分 applicationId）、
`version`、`isRelease=1`，签名 `MD5(X-Timestamp + secret)` 放 `X-Sign` 头（secret 在项目 `.env` 的
`HARMONY_AGENT_PACKAGE_GIT_SECRET`，不进 git）。命中判定只认 `data` 非 null，不看 msg 文本；
`data: null` = 未录入（empty）。响应含壳的 `app_git_url`/`commit`/`app_package_branch`/`app_build_num`
与 `modules[]`。`module_name` 形态按端不同：**安卓是 `group:artifact` 带冒号，iOS 是 Pod 名
无冒号**（实测 com.xes.cloudlearn@7.106.0：42 modules 全无冒号、31 个带 git 信息）。
合成标记剔除判定（`PY_IM_VERSION` 型）：带有效 gitRepoUrl+commit 一律是真实组件；否则有冒号
进 noInfo 集合（平台未录入的安卓组件），无冒号剔除（合成标记、iOS 三方/本地路径 Pod）。
**不能按有无冒号剔除**——那会误杀全部 iOS 组件（2026-12-01 修复的线上 bug）。
实现见 `runtime/src/capabilities/package-git-info.ts` 的 `fetchPackageGitInfo`。

## 包名矩阵（登记表 runtime/contracts/app-packages.yaml，12 组合）

| 产品线 | 形态 | 安卓 | iOS | 鸿蒙 |
| --- | --- | --- | --- | --- |
| 学而思 | phone | com.xes.jazhanghui.activity | com.xes.jzh | com.xes.harmonyapp |
| 学而思 | pad | com.xes.cloudlearning.hd | com.xes.ipsapp | com.xes.harmonyHD |
| 学家云 | phone | com.xes.xuejiayun | com.xes.cloudlearn | com.xes.xuejia.harmonyapp |
| 学家云 | pad | com.xes.xuejiayun.hd | com.haibian.HBLiveHD | com.xes.xuejia.harmonyHD |

注意 `app_id` 前缀 ≠ package_name（学家云 iOS 前缀 com-xes-senior，实际 com.xes.cloudlearn）；
`com.xes.seniorHD` 是旧代号，接口无数据，学家云 HD 用 `com.haibian.HBLiveHD`。

## 绑定三分合并口径（runtime/src/capabilities/version-source.ts + component-resolution.ts）

接口 hit 永远为准（含登记表已登记版本，接口覆盖 registry commit）；合成 selection 后不再做
dist 索引补强。推断组件（Podfile/settings.gradle 解析链）三分：

1. repository_id 在接口精确集合内 → 跳过（防接口与兜底链同仓双挂），commit 来自打包记录；
   接口自身同仓模块按 repo+commit 分组挂载（同 commit 合并一份，多 commit 分挂加后缀），
   保留全部精确 commit；
2. 模块名在活跃例外清单（安卓 contracts/android-components.yaml 的 `active_exceptions`：
   ahome、subjectivequestion）→ 放行走 tag 反查兜底，标注「tag 反查近似」；
3. 其余 → 不挂载 + limitation「不在打包记录 git 清单内（平台未录入或已废弃）」。

接口 empty/error → 回退登记表/tag 现状链，limitation 标注「按 registry/tag 近似绑定」。
现场 build 与打包记录 buildNum 不一致时仍按打包记录绑定并如实标注。

## ahome 的特别说明

ahome（学家云 App 首页组件，cloudlearning 聚合仓 `ahome/` 模块）在接口侧同样未录入 git 信息，
但 tag 实测活跃（如 `ahome-V7.106.0.0-290`），属活跃例外清单而非废弃——平台打包记录漏录，
已建议接口方补录。判定接口未录入组件是否真废弃前，先查例外清单。

## 快照物化（runtime/src/capabilities/mirror.ts）

`git clone --mirror`（非 --bare：bare 的 fetch 只同步 refs/remotes 且 HEAD symref 不跟进）+ 增量
fetch + `git worktree add --detach` 物化到快照目录（source:'git' 元数据），与 archive 快照同布局，
`getPreparedSnapshot` 二次命中；mirror 失败静默回退 archive。Docker 初始化跑
`scripts/mirror-init.mjs`（幂等增量）。初始化仓集合两段：**contracts 静态枚举**（android repo_map +
h5-apps + registry builds repos）+ **打包记录接口动态枚举**（secret 存在时对 registry 已登记版本
12 组合查询，hit 组件 gitRepoUrl 归一化并入——iOS/安卓接口组件仓只能从此枚举，静态 contracts
枚举不到；实测补充 47 仓）。接口缓存复用 code-index 持久缓存（.data/package-git-info，卷上续用）。
clone 凭证 URL 不进日志与 limitation。

相关：H5 前端仓归属见 [[h5-app-source-repos]]。
