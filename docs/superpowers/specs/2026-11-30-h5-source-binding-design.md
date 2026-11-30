# H5 前端仓源码接入设计

2026-11-30。状态：待评审。

## 意图与 why

排查「App 内 H5 页面」问题（绘本白屏、磨耳朵播放卡住、答题页异常）时，诊断现场只有
App 侧代码，H5 侧是黑盒；JSBridge 调用、接口约定、页面路由都无法对照。接入三个与
App 有交集的 H5 仓，让同一会话的工作区能同时看到两端代码。

三仓（均为 master 滚动发布、今天仍活跃）：

| key | 仓 | 业务 | 工程形态 |
|---|---|---|---|
| `english_book` | peiyou_yingyu_xes_cloudlearning_English/cloud_learning_h5 | 英语绘本/绘本听书 | monorepo（packages/） |
| `grinding_ear` | peiyou_game/xes_grindingear_web_c | 磨耳朵 C 端 | 单包 Vite+TS |
| `app_h5` | peiyou_yingyu_xes_cloudlearning_English/xes-app-h5 | 通用答题 H5 | Vue2 + 华佗构建→OSS |

## 目标

- 模型判断问题涉及 H5 页面时，能把对应仓源码挂进当前诊断工作区（按需）
- `search_code_index` 能检索三仓代码（master HEAD，定期刷新）
- 挂载口径与证据限制如实进会话 limitations（滚动发布、无版本对齐）

## 非目标 / 反目标

- 不接 H5 部署流水线取「真实线上版本」——无开放 API，master HEAD 是可用最近似
- 不改 App 侧版本绑定链路（registry/tag 扫描/索引补强原样）
- 不默认随 App 绑定全挂 H5 仓（噪音与成本）；不在本期接更多 H5 仓（加登记条目即可，属运营动作）
- 反目标：把 master HEAD 表述成「现场版本」误导诊断结论

## 核心约束（侦察结论）

- 三仓**均无 tag**（xes-app-h5 仅 2023 年老 tag），package.json version 是摆设（1.0.0/0.0.0）；
  H5 独立部署滚动发布——**不存在「App 版本 → H5 代码」映射**。绑定口径 = 分支 HEAD，
  现场对齐靠「问题时间 vs 提交历史」由模型推理。
- Mastra toolsets 轮首固定、轮内不可热插拔——现有 `LazySourceHolder` 懒代理机制
  （prepare_source 绑定后轮内热替换）直接复用。
- 快照缓存按 commit 寻址：HEAD 没变时重复挂载零下载成本。

## 方案（挂载时机已经在对话中拍板：按需挂载）

1. **登记**：`runtime/contracts/h5-apps.yaml`——key / name / repository_id / branch / aliases
   （aliases 供模型把「绘本」「磨耳朵」「答题」等措辞路由到 key）。
2. **GitLab 客户端**加 `resolveBranch(repositoryId, branch)`：分支 → HEAD commit
   （40 位校验，404/响应畸形如实报错）。
3. **新能力 `h5-source.ts`**：`prepareH5Snapshot` = ensureRegistryRepository →
   getPreparedSnapshot（缓存命中直接复用）→ downloadArchive + prepareArchiveSnapshot 兜底。
4. **H5 挂载状态独立槽位**（builder check 修正：不得混入 source_repositories——
   轮首完整性校验会抹掉无 shell 的绑定、App 重绑会静默丢 H5、组件解析链会误食 h5 条目）：
   - `conversation.h5_sources` 独立数组：key / repository_id / branch / resolved_commit /
     committed_date / mount_path（`h5/<key>`）/ bound_at
   - 工作区物化 = App 组合（若有）+ 全部已挂 H5 重组；**App 绑定/换绑后自动重组保留 H5**；
     先挂 H5 后绑 App 同样成立（先单仓工作区，App 到位后重组）
   - limitation 随挂载写入：滚动发布口径 + HEAD commit 时间；saveConversation 持久化
5. **新工具 `prepare_h5_source`**：参数 `app: enum(english_book|grinding_ear|app_h5)`；
   成功后重组工作区并 `holder.bind` 热替换 incident 槽位，
   read_project_file/search_project_text 立即可用；
   返回 HEAD commit 与提交时间，提示模型按问题时间核对「是否近似现场」。
   run-round 装配在 prepare_source 旁。
6. **code-index**：prepare-sources 加 H5 段——三仓 resolveBranch → 快照 → 入索引。
   **版本维度处理（builder check 修正）**：`IndexEntry.version` 合成常量 `"master"`
   （服务端对 platform=h5 免白名单的特例方案被否——改 Python 服务端不值）；
   `code-index/version-scope.json` 手工登记 h5 platform + `"master"`（与现有人工维护模式一致）；
   「HEAD 即版本」的诚实口径由 entry 的 commit 字段承担。
   **刷新节奏**：沿用现有手动构建节奏（跟 App 发版走），不加 cron/CI；
   时效敏感排查由 prepare_h5_source 实时挂 HEAD 兜底，code-index 只做导航线索。
7. **知识库**：新增事实条目（三仓路由映射 + 滚动发布特性 + JSBridge 两端对照排查姿势），
   遵守 knowledge/AGENTS.md 与 _schema.md。

## 已先行的两件原子件（流程纠偏前已写，方案被否可回退）

- `runtime/contracts/h5-apps.yaml`（登记文件，未接线）
- `gitlab-archive.ts` 的 `resolveBranch`（纯增量 API，未接线）

## 验证

- 单测：resolveBranch（正常/404/畸形响应）、h5-apps.yaml 加载、补挂组合（已绑 App /
  未绑 App 两路）、缓存命中不重复下载。
- 真实链路：web 端提问「学而思App 里英语绘本页面白屏」→ 模型调 prepare_h5_source →
  工作区 grep 到 H5 代码并能与 App 侧 JSBridge 对照。
- code-index 重建后 search_code_index 命中三仓代码。
