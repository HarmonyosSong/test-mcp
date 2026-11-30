---
name: h5-app-source-repos
domains: [cloudlearn]
kind: mapping
description: 与 App 有交集的三个 H5 前端仓的 Git 归属与滚动发布口径；诊断工作区可按需挂载其源码
applies_to: [harmony, ios, android]
authority: auto
updated_at: 2026-11-30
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
  - cloud_learning_h5
  - xes_grindingear_web_c
  - xes-app-h5
---

# App 内嵌 H5 页面的前端源码仓

排查「App 里某个 H5 页面」的问题（绘本白屏、磨耳朵卡住、答题页异常）时，现场通常只有
App 侧代码，H5 侧是黑盒。下面三个仓与 App 有交集（JSBridge 调用、接口约定），同一套
H5 代码三端 WebView 共用：

| 业务 | 用户措辞 | Git 仓（git.100tal.com） | 工程形态 |
| --- | --- | --- | --- |
| 英语绘本 / 绘本听书 | 绘本、听书、云学习 | `peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5` | monorepo（packages/） |
| 磨耳朵 C 端 | 磨耳朵 | `peiyou_game/xes_grindingear_web_c` | 单包 Vite+TS |
| 通用答题 H5 | 答题、任务答题、个性化作业 | `peiyou_yingyu_xes_cloudlearning_English/xes-app-h5` | Vue2，构建产物发 OSS |

## 滚动发布口径（重要）

三仓**均无 tag、master 滚动发布**，package.json 的 version 是摆设；H5 独立部署，
**不存在「App 版本 → H5 代码」的映射**。任何「H5 当时现场代码」的表述只能用
master 分支 HEAD 快照近似：拿到 HEAD 的提交时间，与用户问题发生时间比对后再下结论，
结论按「近似现场」表述，不得写成精确现场版本。

## 诊断设施怎么取这些代码

- 会话内按需挂载：调用 `prepare_h5_source`（参数 `app` 取 `english_book` /
  `grinding_ear` / `app_h5`），源码挂进当前工作区 `h5/<key>/` 目录，可与 App 侧代码同屏对照；
  挂载结果带 HEAD commit 与提交时间。
- 代码索引：`search_code_index` 可检索三仓，条目为 `platform=h5`、`version=master`
  （合成常量），`resolved_commit` 是索引构建时刻的真实 HEAD。
- 新增 H5 仓：改 `runtime/contracts/h5-apps.yaml` 加登记条目即可，属运营动作。

## 两端对照排查姿势

H5 侧的能力调用（录音、上传、提交、拍照）经 JSBridge 落在 App 侧实现。在挂载后的工作区里：
H5 侧 grep handler 名（如 `xesApp_nativeAbility_*`）找调用点，App 侧对照注册实现——
契约与三处注册点见 [[classlearn-h5-bridge-contract]]；页面→站点→容器文件的挂载面见
[[cloudlearn-h5-surfaces]]。

## 例外

- HEAD 快照与真实线上版本之间可能有部署延迟（构建产物发 OSS/CDN 还有一层），
  时间接近的发布窗口内尤其不要把 HEAD 当作唯一嫌疑现场。
- 本条目信息来自仓库侦察与口头提供，未逐仓核对其 CI/CD 配置；仓路径或归属变更时请更新
  `runtime/contracts/h5-apps.yaml` 与本条目。
