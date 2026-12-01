# packageGitInfo 接口驱动绑定 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 三端代码绑定链路切换为分发平台 packageGitInfo 接口驱动（壳/组件精确 commit），现有 settings.gradle/Podfile/tag 反查链降级为「活跃例外清单」兜底。

**Architecture:** 接口客户端 + 包名登记表（contracts）先就位；绑定链在 version-source.ts 注入接口数据（壳为准 + build 核对 + empty/error 回退 registry），组件按「接口精确/例外清单/其余」三分合并；本地 bare mirror + worktree 物化替代 archive 按需（archive 兜底长尾）；code-index 构建共用新链并输出覆盖率统计。

**Tech Stack:** TypeScript（runtime，tsx 运行）、node:test、git CLI（bare clone/worktree）、bash（初始化脚本）。

**Spec:** docs/superpowers/specs/2026-12-01-package-git-info-binding-design.md

## Global Constraints

- 中文注释与 limitation 文案；commit 结尾 `Co-Authored-By: Claude Code <noreply@anthropic.com>`
- 接口 secret 存 .env（`HARMONY_AGENT_PACKAGE_GIT_SECRET`），不进 git；命令/日志/limitation 不打印 token 或 secret 本体；clone 凭证嵌入的 URL 不得出现在任何输出
- 接口命中判定只认 `data` 非 null，不靠 msg 文本；接口锚定永远 commit（40 位 hex），branch 仅人类可读参考
- URL 归一化：strip userinfo，且只信任 config 内 GitLab host（复用 ios-components.ts 的 `gitlabRepository(url, origin)` 校验思路）
- knowledge/ 改动遵守 knowledge/AGENTS.md 与 _schema.md，改完跑 `make knowledge-validate`
- runtime 测试：`npx tsx --test test/<file>.test.ts`；全量 `npm test`（cwd=runtime）

## Review Focus

1. 服务端正在改接口，响应字段拼写/嵌套可能漂移 → Task 1 用 2026-12-01 实测样例 JSON 固定解析合同（壳字段、modules 字段全名）
2. 凭证随 clone URL 泄露进日志/limitation → Task 4 测试物化错误文案不含 token
3. 两个会话并发对同一 commit 物化 worktree → Task 4 并发物化测试（锁 + 幂等复用）
4. 接口数据比 registry 全（新版本刚发、registry 未登记）时 registry.select 抛错 → Task 5 测试：接口 hit 即使 registry 无登记也合成 selection 绑定
5. iOS 现有 dist enrich 与接口注入叠加重复挂载 → Task 5 测试：接口 hit 后 dist enrich 不再追加

---

### Task 1: 接口客户端 package-git-info.ts + 配置

**Files:**
- Create: `runtime/src/capabilities/package-git-info.ts`
- Modify: `runtime/src/config.ts`（加 `packageGitSecret` / `packageGitBaseUrl`，env 键 `HARMONY_AGENT_PACKAGE_GIT_SECRET` / `HARMONY_AGENT_PACKAGE_GIT_BASE_URL`，baseUrl 默认 `https://store.speiyou.com`）
- Test: `runtime/test/package-git-info.test.ts`

**Interfaces:**
- Consumes: 无（独立起点）
- Produces:
  - `type PackageGitResult = { kind: 'hit', data: PackageGitData } | { kind: 'empty' } | { kind: 'error', message: string }`
  - `type PackageGitData = { shell: { gitUrl: string; commit: string; branch: string; buildNum: string; packageEnv: string }; exactComponents: Array<{ moduleName: string; version: string; repositoryId: string; commit: string; branch: string }>; noInfoComponents: string[] }`（gitUrl 已归一化；repositoryId 经 gitlabRepository 校验；exactComponents 只含 commit 40 位 hex 且非合成条目；noInfoComponents 为剔除合成条目后的无信息 module_name 列表；合成判定 = module_name 不含 `:`）
  - `fetchPackageGitInfo(options: { packageName: string; version: string; isRelease: 1; secret: string; baseUrl: string; fetchFn?: typeof fetch; signal?: AbortSignal }): Promise<PackageGitResult>`（签名头 X-Timestamp/X-Sign=MD5(ts+secret)；15s 超时 + 一次重试；判定只认 data 非 null；进程内 Map 按 `${packageName}@${version}` 缓存 hit 结果，empty/error 不缓存）

- [ ] **Step 1: 写失败测试**——签名头生成（固定 ts 断言 MD5 值）、三分返回（hit 用 spec 实测样例 JSON 解析出 shell/exactComponents/noInfoComponents；empty 认 `{"status":200,"data":null}`；error 认 HTTP 非 200/超时/畸形 JSON）、URL userinfo strip（`https://jiminghui@git...`→`https://git...`）、非配置 host 拒绝、合成条目剔除（`PY_IM_VERSION` 不进 noInfoComponents）、commit 非 40 位 hex 不进 exactComponents
- [ ] **Step 2: 运行确认失败** `npx tsx --test test/package-git-info.test.ts` → 模块不存在
- [ ] **Step 3: 实现 package-git-info.ts + config.ts 两个 env 读取**
- [ ] **Step 4: 运行确认通过**
- [ ] **Step 5: Commit** `feat(runtime): packageGitInfo 接口客户端——签名/三分返回/URL 归一化/组件分类`

### Task 2: 包名登记表 app-packages.yaml + 加载器

**Files:**
- Create: `runtime/contracts/app-packages.yaml`（spec 第 2 节 12 条全量，含 `com.haibian.HBLiveHD` 注释）
- Modify: `runtime/src/capabilities/package-git-info.ts`（追加加载器）
- Test: `runtime/test/package-git-info.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 文件位置
- Produces:
  - `type AppPackageRule = { platform: 'harmony'|'android'|'ios'; productLine: 'xueersi'|'xuejiayun'; formFactor: 'phone'|'pad'; packageName: string }`
  - `loadAppPackageRules(contractsDir: string): Promise<AppPackageRule[]>`（文件缺失归一 []；畸形如实抛错——h5-apps.yaml 同款合同）
  - `resolvePackageName(rules: AppPackageRule[], input: { platform; productLine?; formFactor? }): { packageName: string; note?: string } | null`（universal 匹配：formFactor=phone/pad 直查；formFactor 缺失或 universal 时取 phone 条目并给 note「未分形态按手机包名查打包记录」）

- [ ] **Step 1: 写失败测试**——真实 yaml 加载 12 条齐全；`com.haibian.HBLiveHD` 归属 ios/xuejiayun/pad；phone/pad 直查；universal 取 phone 带 note；缺失目录返回 []；畸形条目抛错
- [ ] **Step 2-5:** 失败确认 → 实现 → 通过 → Commit `feat(runtime): 包名登记表 app-packages.yaml（12 组合）与 universal 匹配`

### Task 3: 活跃例外清单（android-components.yaml 扩展）

**Files:**
- Modify: `runtime/contracts/android-components.yaml`（加 `active_exceptions: [home, subjectivequestion]`——module 名即 settings.gradle 声明名；注释「接口无 git 信息但实测活跃（ahome 有 tag `ahome-V7.106.0.0-290`），走兜底链；其余无信息组件默认不挂载」）
- Modify: `runtime/src/capabilities/android-components.ts`（`loadAndroidComponentRules` 解析新字段）
- Test: `runtime/test/android-components.test.ts`（追加）

**Interfaces:**
- Produces: `AndroidComponentRules` 增加 `activeExceptions: string[]`（缺省 []）

- [ ] **Step 1: 写失败测试**——解析出两个例外；缺字段时为空数组
- [ ] **Step 2-5:** 失败 → 实现 → 通过 → Commit `feat(runtime): 安卓组件例外清单登记（ahome/subjectivequestion）`

### Task 4: mirror 设施 mirror.ts（bare clone + worktree 物化）

**Files:**
- Create: `runtime/src/capabilities/mirror.ts`
- Test: `runtime/test/mirror.test.ts`（用临时目录 git init 真实小仓做集成测试）

**Interfaces:**
- Consumes: `withRepositoryLock` 同款锁思路（repository.ts 内部锁，导出或复刻）
- Produces:
  - `ensureMirror(options: { mirrorDir: string; repositoryId: string; cloneUrl: string; signal?: AbortSignal }): Promise<{ mirrorPath: string }>`——已存在则 `git fetch --all`，不存在则 `git clone --bare`；cloneUrl 凭证由调用方注入，本函数输出的任何错误文案必须脱敏（替换 URL 为 repositoryId）
  - `materializeWorktree(options: { mirrorPath: string; commit: string; destDir: string; signal?: AbortSignal }): Promise<{ workspacePath: string }>`——`git worktree add --detach destDir commit`；destDir 已是该 commit 的 worktree 时幂等复用；并发同一 commit 靠锁串行
  - `listModuleTagCommit(options: { mirrorPath: string; tagPattern: string }): Promise<{ tag: string; commit: string } | null>`——本地 `git tag -l` + `rev-parse`（tag 反查本地化，替代 API findTag/searchTags 的 per-module 场景）

- [ ] **Step 1: 写失败测试**——临时源仓（git init + 两提交）bare clone、再次 ensure 走 fetch 增量、worktree 物化两 commit 各一份、并发两次物化同 commit 结果一致、错误文案不含 cloneUrl 里的假 token、listModuleTagCommit 命中
- [ ] **Step 2-5:** 失败 → 实现 → 通过 → Commit `feat(runtime): 本地 mirror 设施——bare clone/fetch 与 worktree 物化`

### Task 5: version-source.ts 接口注入 + app.ts 接线

**Files:**
- Modify: `runtime/src/capabilities/version-source.ts`
- Modify: `runtime/src/app.ts`（装配 packageGit 客户端传入）
- Test: `runtime/test/version-source.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 `fetchPackageGitInfo`/`PackageGitData`，Task 2 `loadAppPackageRules`/`resolvePackageName`，Task 4 `materializeWorktree`/`ensureMirror`
- Produces（签名扩展，位置参数追加可选尾参）:
  - `resolveVersionSource(registry, client, input, signal?, distIndex?, packageGit?: { rules: AppPackageRule[]; secret: string; baseUrl: string }): Promise<{ selection; limitations }>`
  - 注入规则：
    1. 先查 rules 得 packageName（无条目保持现状链）
    2. `fetchPackageGitInfo` hit → **合成 selection**：shell = `{ repository_id: gitlabRepository(data.shell.gitUrl, origin), role: 'shell', mount_path: '', ref: data.shell.branch, expected_commit: data.shell.commit }`；组件 = data.exactComponents 映射 `{ repository_id, role: 'component', mount_path: 'components/<moduleName 冒号后 artifact>', ref: branch || commit, expected_commit: commit }`；build.source = `'package-git-info'`；registry 无该版本登记也照样合成（Review Focus #4）
    3. hit 且 input.build 与 data.shell.buildNum 不同 → limitation「打包记录 build=X，现场 build=Y，按打包记录绑定」；hit 时**不再执行** enrichIosBuildsFromDistIndex（Review Focus #5）
    4. empty/error → 回退现有 registry 链（现状逻辑原样），追加 limitation「打包记录接口未录入/不可用（msg），按 registry/tag 近似绑定」
  - app.ts 两处接线：
    1. loadRuntimeConfig 的 packageGitSecret 存在时装配 `packageGit` 传入 createConversationSource → resolveVersionSource；缺失时整体跳过（现状链）
    2. `prepareRepository`（app.ts:196-222）快照准备切换：getPreparedSnapshot miss 时**先** `materializeWorktree`（Task 4，mirrorDir 进 config `mirrorDir`，未配置 mirrorDir 或 fetch/worktree 失败则落现状 archive 兜底分支），成功产物同样经 store.saveSnapshot 登记
  - 新增 config 键：`HARMONY_AGENT_MIRROR_DIR`（本地 bare mirror 根目录；缺省 = mirror 链路整体关闭，prepareRepository 回落现状 archive-only）

- [ ] **Step 1: 写失败测试**——hit 合成 selection（壳 commit=接口值、组件 mount_path artifact 名、source='package-git-info'）；build 不一致 limitation；empty 回退 registry 且 limitation 标注近似；error 同回退；hit 时 registry 未登记仍绑定；**registry 已登记不同 commit 时接口仍覆盖（接口永远为准）**；hit 后 dist enrich 不追加；无 rules 条目走现状链；prepareRepository 快照 miss 时 mirror 优先、mirror 失败回退 archive、mirrorDir 未配置 archive-only
- [ ] **Step 2-5:** 失败 → 实现 → 通过 → Commit `feat(runtime): 绑定链接入 packageGitInfo——壳为准/build 核对/回退近似标注`

### Task 6: component-resolution.ts 三分合并

**Files:**
- Modify: `runtime/src/capabilities/component-resolution.ts`
- Test: `runtime/test/component-resolution.test.ts`（追加）

**Interfaces:**
- Consumes: Task 1 `PackageGitData`（经 selection.repositories 间接携带），Task 3 `activeExceptions`
- Produces: `resolvePlatformComponents` 选项追加 `packageExactRepoIds?: ReadonlySet<string>`（Task 5 注入组件的 repository_id 集合）与 `activeExceptions?: string[]`；合并规则：
  - 推断组件 repository_id ∈ packageExactRepoIds → **跳过**（接口已注入，防同仓双 commit）
  - module 名 ∈ activeExceptions → **放行**走兜底链（tag 反查/钉版本）
  - 其余 → **丢弃** + limitation「该模块不在打包记录 git 清单内（平台未录入或已废弃），未挂载」
  - limitation 来源分列：「commit 来自分发平台打包记录」与「tag 反查近似」

- [ ] **Step 1: 写失败测试**——三分各自命中；同 repository_id 不重复挂载；limitation 文案三分齐
- [ ] **Step 2-5:** 失败 → 实现 → 通过 → Commit `feat(runtime): 组件三分合并——接口精确跳过/例外放行/其余不挂载`

### Task 7: code-index prepare-sources.ts 同步 + 持久缓存 + 覆盖率统计

**Files:**
- Modify: `code-index/prepare-sources.ts`
- Create: `runtime/src/capabilities/package-git-cache.ts`（`.data/package-git-info/<packageName>@<version>.json` 读写；打包记录不可变不设 TTL）
- Test: `runtime/test/package-git-cache.test.ts`

**Interfaces:**
- Consumes: Task 5/6 全部接口；code-index 自己的 prepareRepository 同样切换 mirror 优先（口径同 Task 5 接线 2）
- Produces: `readPackageGitCache(cacheDir, packageName, version)` / `writePackageGitCache(...)`；prepare-sources.ts 每个 profile 结束输出一行统计：`[coverage] <profile>: 真实组件 N，带 git 信息 M（占比%）`（分母剔除合成条目，口径同 Task 1）

- [ ] **Step 1: 写失败测试**——缓存读写往返；损坏 JSON 返回 miss
- [ ] **Step 2-5:** 失败 → 实现 → 通过 → Commit `feat(code-index): 构建链接入 packageGitInfo——持久缓存与覆盖率统计`

### Task 8: Docker 初始化脚本 scripts/mirror-init.mjs

**Files:**
- Create: `scripts/mirror-init.mjs`（tsx 运行）+ `scripts/README.md` 一段用法
- Test: 无单测（运营脚本）；验证 = 脚本幂等性手动跑两遍（见 Step 4）

**Interfaces:**
- Consumes: Task 4 `ensureMirror`、contracts 各加载器（app-packages/h5-apps/android-components/ios-components + version-registry 的壳 repository_id）
- Produces: 脚本行为——派生全量仓列表（登记表 repository_id + repo_map + iOS namespace 枚举 + registry 壳 + h5-apps）→ 逐个 `ensureMirror`（已存在走 fetch）→ 输出汇总（成功/失败/磁盘占用）；`--worktree-warm` 可选物化白名单版本快照预热

- [ ] **Step 1:** 实现脚本（幂等：第二次运行全部走 fetch 分支）
- [ ] **Step 2:** 手动验证——`npx tsx scripts/mirror-init.mjs --mirror-dir /tmp/mirror-test` 跑两遍，第二遍输出全 fetch 无 clone；`du -sh` 记录占用
- [ ] **Step 3:** Commit `feat(scripts): Docker 初始化脚本——contracts 派生 mirror 列表，幂等增量`

### Task 9: 提示词 + 知识库

**Files:**
- Modify: `runtime/src/diagnosis/agent.ts`（绑定口径段：打包记录精确 commit 优先、tag 反查近似兜底、废弃组件不挂载如实说明）
- Create: `knowledge/facts/shared/package-git-info-binding.md`（接口数据模型/包名矩阵/三分合并口径/例外清单，引用 [[h5-app-source-repos]]）
- Modify: ahome 相关现有事实条目（标注「接口侧同样未录入，属活跃例外清单」）
- Test: `runtime/test/single-loop-round.test.ts`（系统指令断言同步）

**Interfaces:**
- 无新增代码接口

- [ ] **Step 1:** 更新系统指令断言失败 → 修改提示词 → 通过
- [ ] **Step 2:** 写知识库条目 → `make knowledge-validate` 通过
- [ ] **Step 3:** Commit `docs(runtime,knowledge): 绑定口径提示词与 packageGitInfo 事实条目`

---

## 收尾验证（全部任务完成后）

- `npm test`（runtime）全绿
- 真实链路：`com.xes.xuejiayun` 7.106.0 会话绑定——壳 commit `2366f944`、14 组件挂 components/、ahome 经例外走兜底、其余无信息组件落「未录入或已废弃」limitation
- `make knowledge-validate` 通过
