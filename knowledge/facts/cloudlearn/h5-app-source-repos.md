---
name: h5-app-source-repos
domains: [cloudlearn]
kind: mapping
description: 与 App 有交集的七个 H5 前端仓的 Git 归属与滚动发布口径；诊断工作区可按需挂载其源码
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-12-01
aliases:
  - 前端仓库
  - H5 源码在哪
  - 绘本仓库
  - 绘本前端代码
  - 磨耳朵仓库
  - 磨耳朵前端
  - 答题仓库
  - 通用答题前端
  - 任务答题 H5
  - 个性化作业前端
  - 口语岛
  - 口语岛仓库
  - 认字识字
  - 认字仓库
  - 换装商城
  - 虚拟商城
  - AI聊天
  - AI聊天仓库
  - 小思AI
  - 蛋君
  - cloud_learning_h5
  - xes_grindingear_web_c
  - xes-app-h5
  - new_oral_lsland
  - learn-word-fe
  - xes-dress-up-mall-h5
  - xes_ai_chat_web
---

# App 内嵌 H5 页面的前端源码仓

排查「App 里某个 H5 页面」的问题（绘本白屏、磨耳朵卡住、答题页异常）时，现场通常只有
App 侧代码，H5 侧是黑盒。下面七个仓与 App 有交集（JSBridge 调用、接口约定），同一套
H5 代码三端 WebView 共用：

| 业务 | 用户措辞 | Git 仓（git.100tal.com） | 工程形态 |
| --- | --- | --- | --- |
| 英语绘本 / 绘本听书 | 绘本、听书、云学习 | `peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5` | monorepo（packages/） |
| 磨耳朵 C 端 | 磨耳朵 | `peiyou_game/xes_grindingear_web_c` | 单包 Vite+TS |
| 通用答题 H5 | 答题、任务答题、个性化作业 | `peiyou_yingyu_xes_cloudlearning_English/xes-app-h5` | Vue2，构建产物发 OSS |
| 口语岛（新） | 口语岛、口语 | `peiyou_yingyu_xes_cloudlearning_English/new_oral_lsland` | 单包 Vite+TS |
| 认字识字 | 认字、识字、学单词 | `peiyou_yingyu_xes_cloudlearning_English/learn-word-fe` | 单包 Vue（vue.config） |
| 换装商城 | 换装、商城、虚拟商城 | `peiyou_game/xes-dress-up-mall-h5` | pnpm monorepo + Vite |
| 小思AI（AI 聊天） | 小思、AI聊天、AI对话、蛋君 | `peiyou_game/xes_ai_chat_web` | pnpm monorepo + Vite |

## 滚动发布口径（重要）

七仓均**无可用 tag**（learn-word-fe、xes-dress-up-mall-h5 仅有零星老 tag，不构成版本对齐手段），
滚动发布，package.json 的 version 是摆设；H5 独立部署，**不存在「App 版本 → H5 代码」的映射**。
任何「H5 当时现场代码」的表述只能用分支 HEAD 快照近似：拿到 HEAD 的提交时间，与用户问题
发生时间比对后再下结论，结论按「近似现场」表述，不得写成精确现场版本。

注意 learn-word-fe 的 GitLab 默认分支是 `develop`，但该分支 2020 年已停更，实际发布走
`master`（release 分支合入）——挂载绑定的是 `master`，不要被默认分支误导。

## 诊断设施怎么取这些代码

- 会话内按需挂载：调用 `prepare_h5_source`（参数 `app` 取 `english_book` /
  `grinding_ear` / `app_h5` / `oral_island` / `learn_word` / `dress_up_mall` / `ai_chat`），
  源码挂进当前工作区 `h5/<key>/` 目录，可与 App 侧代码同屏对照；
  挂载结果带 HEAD commit 与提交时间。
- 代码索引：`search_code_index` 可检索各仓，条目为 `platform=h5`、`version=master`
  （合成常量），`resolved_commit` 是索引构建时刻的真实 HEAD；新仓在下次索引重建后生效。
- 新增 H5 仓：改 `runtime/contracts/h5-apps.yaml` 加登记条目，并扩展
  `prepare-h5-source-tool.ts` 的 `app` 枚举与路由文案（枚举目前写死在代码里）。

## 两端对照排查姿势

H5 侧的能力调用（录音、上传、提交、拍照）经 JSBridge 落在 App 侧实现。在挂载后的工作区里：
H5 侧 grep handler 名（如 `xesApp_nativeAbility_*`）找调用点，App 侧对照注册实现——
契约与三处注册点见 [[classlearn-h5-bridge-contract]]；页面→站点→容器文件的挂载面见
[[cloudlearn-h5-surfaces]]。

## 例外

- HEAD 快照与真实线上版本之间可能有部署延迟（构建产物发 OSS/CDN 还有一层），
  时间接近的发布窗口内尤其不要把 HEAD 当作唯一嫌疑现场。
- 本条目信息来自仓库侦察与口头提供，未逐仓核对其 CI/CD 配置；仓路径或归属变更时请更新
  `runtime/contracts/h5-apps.yaml` 与本条目。新四仓（口语岛/认字识字/换装商城/小思AI）
  的业务归属与别名为 2026-12-01 按 GitLab 描述与仓名登记，未经逐仓人工核对；
  小思AI 之名取自仓内页面标题 `<title>小思AI</title>`，「蛋君」为团队口头称呼（仓内无代码痕迹）。
