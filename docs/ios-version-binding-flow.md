# iOS 版本绑定与组件解析流程

现场给一个 iOS 版本（+build），Agent 如何把它绑定到「壳工程 + 全部组件」的精确源码。
目标读者：需要理解或改动这条链路的工程师。

## 全景

```
现场版本+build
   │
   ▼
① 版本登记表精确命中？ ────────────── 是 ──▶ 壳仓库+tag+commit（含已登记组件）
   │ 否（version_not_registered / build_not_registered）
   ▼
② GitLab 发布 tag 扫描（壳仓库）       ◀── 旁证：分发索引（该版本是否真出过 Release 包）
   │ 找到 {prefix}{version}_{build}_{date} 精确 tag
   │ 命中后：分发索引 module_info 直接补全组件级精确 commit（免等壳快照）
   ▼
③ 壳快照物化：本地命中 → 复用；未命中 → GitLab archive 下载
   ▼
④ 组件解析：壳快照里的 Podfile + Podfile.lock
   │   Podfile.lock 存在 → 每组件精确版本/commit（全量锁定，含未更新组件）
   │   只有 Podfile      → 静态声明版本，降权为「实现对照」
   ▼
⑤ 组件仓库映射：dependency.git（限内网 GitLab host）或 ios-components.yaml 规则
   ▼
⑥ 组件 commit 落定：lockfile commit 直用；否则 tag/version 查 GitLab 精确 tag
   ▼
⑦ 分批物化（4 并发，上限 40 个）→ 按 mount_path 合成单一工作区
```

## 分阶段说明

### ① 版本登记表（version-registry/ios/\*.yaml）

按 product_line（xueersi/xuejiayun，取自 yaml 文件名）+ form_factor + version(+build) 精确匹配，
命中即得壳仓库 `repository_id` + `ref`（发布 tag）+ `expected_commit`（40 位 SHA）。
只加载 `verified: true` 的条目。命中后不再做任何远端发现。

代码：[version-registry.ts](../runtime/src/capabilities/version-registry.ts)

### ② 未登记兜底：GitLab tag 扫描

代码：[version-source.ts](../runtime/src/capabilities/version-source.ts)（`resolveVersionSource` ios 段）

- 从模板版本的 tag 名解析格式（如 `XesAppHD_v5.106.0_1_20261105` → 前缀 `XesAppHD_v`）
- 在壳仓库搜 `{前缀}{版本}_` 开头的 tag，按 `{build}_{yyyymmdd}` 解析构建号
- 给了 build 只认精确匹配；没给 build 取最新并在 limitations 声明「未确认与现场安装包一致」
- **组件补强**：tag 命中后用分发索引 module_info 按构建号对齐，组件级精确 commit 直接拼入
  （`enrichIosBuildsFromDistIndex`）——仓库 URL 校验归属配置 GitLab host，commit 必须是完整
  SHA，与壳同仓库的条目不重复挂载；多个应用命中同版本时放弃补强（清单不可混合）；
  补不上的构建仍由 ④ 的 Podfile.lock 解析兜底
- **分发索引旁证**（[dist-index.ts](../runtime/src/capabilities/dist-index.ts)）：
  报错/limitations 里区分「分发平台亦无该版本 Release 包记录，版本可能尚未发版」
  与「分发平台有 Release 包记录（分支、出包时间）但代码仓库无 tag」

### ③ 壳快照物化

本地快照缓存（`.data/workspaces`）按 commit 命中直接复用；未命中时
`GitLabArchiveClient.downloadArchive(repository_id, expected_commit)` 拉 tarball。
未配置 `HARMONY_AGENT_GITLAB_TOKEN` 时只复用已有快照，缺失即报错。

### ④ 组件解析：Podfile(.lock)

代码：[ios-components.ts](../runtime/src/capabilities/ios-components.ts)（`resolveIosComponents`）

- 壳快照内找唯一 Podfile（多份或缺失都记 limitation 并跳过组件）
- **Podfile.lock 是主证据**：PODS 段全量锁定每个组件的确切版本
  ——这就是「组件不随每个版本更新」的答案：lockfile 锁的是出包时刻全部组件的快照，
  没更新的组件版本原样保留，不存在缺口
- 附加精确性来自 `EXTERNAL SOURCES` / `CHECKOUT OPTIONS` 的 `:git` / `:commit` / `:tag`；
  只有 `:branch` 的视为可变引用，标记冲突不挂载
- 没有 Podfile.lock 时降级为 Podfile 静态声明解析（`pod` / `pod_xesapp` / `pod_cloudlearn_hd`
  等私有 helper 均识别），limitations 明确声明「不能确认是现场实际打包版本」
- 只解析文本，**永不执行 Podfile 里的 Ruby**

### ⑤ 组件仓库映射

每个组件映射到一个 GitLab 仓库，两条路：

1. `dependency.git` 直出：只接受配置的 GitLab host（`HARMONY_AGENT_GITLAB_BASE_URL`），
   外部 URL 直接拒绝（防凭据外泄）
2. 规则表 [runtime/contracts/ios-components.yaml](../runtime/contracts/ios-components.yaml)：
   组件名前缀 → namespace + 后缀，如 `XesApp*` → `peiyou_xueersiapp_XesAppModuleiOS/{名}Code`，
   `CloudLearning_*` → `peiyou_xueersiapp_cloudlearning_iOS/{名}`（`_HD` 后缀先剥离）

无映射的组件列入 limitations 不挂载。

### ⑥ 组件 commit 落定

- lockfile 给了完整 40 位 commit → 直接使用
- 否则用 tag（优先）或 version 调 GitLab 查精确 tag → 取 commit
- 4 个一批并发，总量上限 40（超出记入 limitations）
- 单组件失败只记缺口，不拖垮整批

### ⑦ 物化与合成

`materializeComponentSnapshots` 分批下载组件快照；
`materializeMultiRepositorySnapshot` 按 `mount_path`（`components/{组件名}`）
把壳 + 组件合成一个工作区供诊断工具使用。

## 数据源对照

| 证据 | 提供什么 | 强度 |
|---|---|---|
| version-registry yaml | 壳+已登记组件的精确 commit | 最高（人工核验 `verified: true`） |
| GitLab 发布 tag | 未登记版本的壳 commit | 高（tag→commit 精确） |
| Podfile.lock（壳快照内） | 全量组件版本/部分 commit | 高（出包时刻实际锁定） |
| Podfile 静态声明 | 组件版本声明 | 中（仅供实现对照） |
| 分发索引 module_info | 每包 ~42 组件的名称+版本+仓库+commit | 高（出包流水线记录），iOS 100% 覆盖 |

## 已知缺口与边界（下一步候选）

- **安卓组件双通道**：gradle.properties 钉版本为主，分发索引 module_info 的 Maven 坐标版本
  补未钉组件并交叉验证（不一致以钉版本为准、如实记录）；cloudlearning 聚合仓
  （peiyou_xueersiapp_cloudlearning_Android/cloudlearning）已登记进 repo_map。
  仍挂不上的剩余类：三方 SDK（如 sobot）与出包记录/映射表都没有的模块（subjectivequestion、
  discover、ahome），如实记缺口。
- **鸿蒙无组件清单是天然如此的，不是缺口**：鸿蒙各产品同仓库开发、组件以源码形式
  参与构建（无独立组件版本），出包时自然没有 module_info 可记录；绑定侧壳 commit
  即全量源码，`resolvePlatformComponents` 对鸿蒙本就不做组件挂载。
- 索引补强的组件 `ref` 取的是出包分支（部分流水线为 `master` 等移动分支），
  最终正确性由 `expected_commit` 校验兜底；分支被删除时按 commit 直接拉取 archive 仍可用。
