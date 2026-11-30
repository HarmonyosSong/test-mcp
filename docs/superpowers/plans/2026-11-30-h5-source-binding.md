# H5 前端仓源码接入 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 三个 H5 仓（绘本/磨耳朵/通用答题）可按需挂进诊断工作区并进入 code-index，口径为 master HEAD 快照。

**Architecture:** H5 挂载状态独立槽位 `conversation.h5_sources`（不混入 App 的 source_repositories）；工作区物化 = App 组合（若有）+ 全部已挂 H5 重组，App 换绑后自动重组保留 H5；新工具 `prepare_h5_source` 按需挂载并经 LazySourceHolder 轮内热替换生效；code-index 以合成版本 `"master"` 入索引。

**Tech Stack:** TypeScript runtime（Mastra 工具）、node:test、Python code-index 生成器、YAML 契约。

**Spec:** [`../specs/2026-11-30-h5-source-binding-design.md`](../specs/2026-11-30-h5-source-binding-design.md)

## Global Constraints

- H5 仓无 tag、滚动发布：绑定口径一律 `resolveBranch` 分支 HEAD，禁止把 HEAD 表述为「现场版本」
- `IndexEntry.version` 必填：H5 条目合成常量 `"master"`；`code-index/version-scope.json` 的 `default` 与 `hd` 两组都手工加 `"master"`
- H5 挂载点路径统一 `h5/<key>`；同会话多 H5 仓 append，重挂同 key 幂等
- role 枚举不改动现有 `['shell','component','config']`；H5 槽位用独立 schema
- 挂载/下载失败一律降级为说明文本返回，不向模型抛错
- 提交信息结尾带 `Co-Authored-By: Claude Code <noreply@anthropic.com>`；未经用户发话不推远端

## Review Focus

1. H5 仓 archive 下载失败（GitLab 故障/超时）→ 工具返回降级说明文本，会话状态不变脏（Task 3 测试）
2. master HEAD 在挂载后移动（会话里的快照变旧）→ 工具返回与 limitation 都携带绑定时刻 commit+提交时间，模型按问题时间核对（Task 2 测试锁定返回字段）
3. 重复挂载同一 key → 幂等返回已挂载信息，不重复物化、不重复追加（Task 2 测试）
4. App 换绑/重绑后重组时 H5 快照目录已被清理 → 该 H5 条目从 h5_sources 移除并记 limitation，不阻塞 App 绑定（Task 2 测试）
5. `contracts/h5-apps.yaml` 缺失或畸形 → 工具不挂载并在调用时返回不可用说明（Task 1 测试）

---

### Task 1: H5 登记加载器 + resolveBranch 测试收尾

`runtime/contracts/h5-apps.yaml` 与 `gitlab-archive.ts` 的 `resolveBranch` 已先行写好（未接线）；本任务补规则加载器与测试。

**Files:**
- Create: `runtime/src/capabilities/h5-source.ts`（本任务只写规则加载部分）
- Test: `runtime/test/h5-source.test.ts`、`runtime/test/gitlab-archive.test.ts`

**Interfaces:**
- Produces:
  - `export type H5AppRule = { key: string; name: string; repository_id: string; branch: string; aliases: string[] }`
  - `export async function loadH5AppRules(contractsDir: string): Promise<H5AppRule[]>` — 读 `<contractsDir>/h5-apps.yaml`；文件不存在返回 `[]`；条目缺 key/repository_id 或 branch 为空抛错
  - `GitLabArchiveClient.resolveBranch(repositoryId: string, branch: string, signal?): Promise<GitLabCommit>`（已存在）

- [ ] **Step 1: 写失败测试**

`runtime/test/h5-source.test.ts`：
```ts
// 加载 contracts/h5-apps.yaml 得到 3 条规则，key 为 english_book/grinding_ear/app_h5，
// english_book 的 aliases 含「英语绘本」；不存在目录时返回 []；畸形条目抛错
```

`runtime/test/gitlab-archive.test.ts` 追加：
```ts
// resolveBranch：正常返回 40 位 commit（mock 分支响应）；
// 404 → GitLabArchiveError code=archive_unavailable 且消息含分支名；
// commit.id 非 40 位 hex → invalid_response
```

- [ ] **Step 2: 运行确认失败**

Run: `cd runtime && node --import tsx --test test/h5-source.test.ts test/gitlab-archive.test.ts 2>&1 | grep -E "^# (pass|fail)"`
Expected: h5-source 测试失败（模块不存在）；gitlab-archive 新用例失败（方法不存在——若 resolveBranch 已在工作区则跳过本步直接验证通过）

- [ ] **Step 3: 实现 `loadH5AppRules`**

`h5-source.ts`：用 `yaml` 包（runtime 既有依赖，参考 android-components.ts 的 `loadAndroidComponentRules`）解析并 zod 校验；文件不存在（ENOENT）返回 `[]`。

- [ ] **Step 4: 运行确认通过**

Run: `cd runtime && node --import tsx --test test/h5-source.test.ts test/gitlab-archive.test.ts 2>&1 | grep -E "^# (pass|fail)"`
Expected: 全 PASS

- [ ] **Step 5: Commit**

```bash
git add runtime/contracts/h5-apps.yaml runtime/src/capabilities/h5-source.ts runtime/src/capabilities/gitlab-archive.ts runtime/test/h5-source.test.ts runtime/test/gitlab-archive.test.ts
git commit -m "feat(runtime): H5 仓登记契约与分支 HEAD 解析（resolveBranch + h5-apps.yaml）"
```

### Task 2: h5_sources 槽位 + 快照准备与重组挂载

**Files:**
- Modify: `runtime/src/domain/schemas.ts`（ConversationRecord 加 `h5_sources`）
- Modify: `runtime/src/capabilities/h5-source.ts`（加 prepareH5Snapshot / mountH5ToConversation）
- Test: `runtime/test/h5-source.test.ts`

**Interfaces:**
- Consumes: Task 1 的 `H5AppRule`；`RepositoryCapability.ensureRegistryRepository/getPreparedSnapshot/prepareArchiveSnapshot`；`GitLabArchiveClient.resolveBranch/downloadArchive`；`materializeMultiRepositorySnapshot({snapshotRoot, repositories: [{snapshot, role, mountPath}]})`
- Produces:
  - `H5SourceBindingSchema`（zod）：`{ key, name, repository_id, branch, resolved_commit, committed_date: string|null, mount_path, bound_at: isoDateTime }`
  - `export async function prepareH5Snapshot(options: { rule: H5AppRule; client: GitLabArchiveClient; repositories: RepositoryCapability; gitlabBaseUrl: string; signal?: AbortSignal }): Promise<{ commit: GitLabCommit; snapshot: RepositorySnapshot }>` — 缓存命中（getPreparedSnapshot）不重复下载
  - `export async function rematerializeWorkspaceWithH5(options: { conversation: ConversationRecord; repositories: RepositoryCapability; snapshotDir: string; signal?: AbortSignal }): Promise<string | null>` — App 组合（若有）+ 全部已挂 H5 重组物化，更新 `conversation.workspace_path` 并返回新路径；h5_sources 为空时返回 null 不动物化；快照目录已被清理的条目从 h5_sources 移除并记 limitation
  - `export async function mountH5ToConversation(options: { conversation: ConversationRecord; rule: H5AppRule; commit: GitLabCommit; snapshot: RepositorySnapshot; repositories: RepositoryCapability; snapshotDir: string; signal?: AbortSignal }): Promise<{ workspace_path: string; rematerialized: boolean }>` — 追加/幂等更新 h5_sources 与口径 limitation，内部委托 `rematerializeWorkspaceWithH5` 完成物化

- [ ] **Step 1: 写失败测试**

`test/h5-source.test.ts` 追加（用临时目录与 mock client，参照 archive-snapshot.test.ts 的夹具模式）：
```ts
// a) prepareH5Snapshot：第二次调用命中缓存（downloadArchive 只调一次）
// b) 未绑 App 的会话挂载 english_book → conversation.h5_sources 长度 1、
//    workspace_path 指向含 h5/english_book 的工作区、source_limitations 含「滚动发布」口径
// c) 已绑 App（先物化 shell+component 组合）再挂 grinding_ear → 工作区同时含
//    壳内容与 h5/grinding_ear，App 的 source_repositories 不动
// d) 重复挂载同 key → 幂等：h5_sources 仍 1 条，返回信息一致
// e) App 换绑模拟：conversation.source_repositories 整体替换为新组合后调用
//    rematerializeWorkspaceWithH5 → 新工作区 = 新 App 组合 + 已挂 H5；
//    H5 快照目录被删时该条从 h5_sources 移除并记 limitation，不阻塞
// f) rematerializeWorkspaceWithH5 在 h5_sources 为空时返回 null 且不动 workspace_path
```

- [ ] **Step 2: 运行确认失败** — 上述用例全部 FAIL

- [ ] **Step 3: 实现**

schemas.ts：`ConversationRecordSchema` 加 `h5_sources: z.array(H5SourceBindingSchema).default([])`（老会话缺省空数组，无需迁移）；h5-source.ts 实现两函数。重组时 App 侧条目用 `registryRecordId` 同款确定性 id 恢复快照（参照 app.ts 的 prepareRepository 闭包用法）。

- [ ] **Step 4: 运行确认通过** — 全 PASS

- [ ] **Step 5: Commit**

```bash
git add runtime/src/domain/schemas.ts runtime/src/capabilities/h5-source.ts runtime/test/h5-source.test.ts
git commit -m "feat(runtime): H5 挂载独立槽位与组合物化重组（h5_sources）"
```

### Task 3: prepare_h5_source 工具与装配

**Files:**
- Create: `runtime/src/capabilities/prepare-h5-source-tool.ts`
- Modify: `runtime/src/capabilities/prepare-source-tool.ts`（App 绑定/换绑成功后自动重组保留 H5）
- Modify: `runtime/src/diagnosis/run-round.ts`（roundTools 装配，紧邻 prepare_source）
- Modify: `runtime/src/app.ts`（RunDiagnosisRoundOptions 加 `prepareH5Source` 工厂并传入，闭包捕获 gitlabArchiveClient/config/contractsDir）
- Test: `runtime/test/prepare-h5-source-tool.test.ts`、`runtime/test/prepare-source-tool.test.ts`（若不存在则并入前者）

**Interfaces:**
- Consumes: Task 2 全部（含 `rematerializeWorkspaceWithH5`）；`LazySourceHolder.bind(path)`；`saveConversation`
- Produces:
  - `export function createPrepareH5SourceTool(options: { conversation: ConversationRecord; holder: LazySourceHolder; saveConversation: (c: ConversationRecord) => Promise<void>; deps: { client: GitLabArchiveClient; repositories: RepositoryCapability; gitlabBaseUrl: string; contractsDir: string; snapshotDir: string }; abortSignal?: AbortSignal }): ReturnType<typeof createTool>`
  - 工具 id `prepare_h5_source`；input `app: z.enum(['english_book','grinding_ear','app_h5'])`（枚举值与 h5-apps.yaml 的 key 一致，描述里带 aliases 路由）
  - execute 返回 `{ status: 'bound', app, repository_id, resolved_commit, committed_date, workspace_path }` 或降级 `{ status: 'unavailable'|'failed', limitation }`
  - `prepare_source` 的事故端绑定路径（`prepareConversationSource` 与 `bindExplicitSlot` 成功分支）在 `holder.bind` **之前**：若 `conversation.h5_sources.length > 0`，先 `rematerializeWorkspaceWithH5` 再 bind 返回的新路径；重组抛错捕获后记 limitation 并继续 bind App 工作区（H5 不阻塞 App 绑定）

- [ ] **Step 1: 写失败测试**

```ts
// a) 成功路径：mock deps（resolveBranch+快照就绪）→ 返回 bound 且含 commit/提交时间，
//    holder.bind 被调到新工作区，saveConversation 被调
// b) 下载失败 → status=failed、limitation 含原因，conversation.h5_sources 仍为空
// c) h5-apps.yaml 缺失（contractsDir 指空目录）→ status=unavailable
// d) 未知 app key 被 zod 拒（schema 层）
```

App 侧自动重组（prepare-source-tool）：
```ts
// e) 已挂 english_book 的会话调 prepare_source 绑定 App → holder.bind 收到的路径
//    同时含 App 壳内容与 h5/english_book；conversation.h5_sources 保持 1 条
// f) 重组抛错（H5 快照目录被删）→ App 绑定照常成功，h5_sources 清空并记 limitation
```

- [ ] **Step 2: 运行确认失败**

- [ ] **Step 3: 实现工具与装配**

工具描述写明：何时调用（问题涉及 App 内 H5 页面：绘本/磨耳朵/答题）、口径（master HEAD 快照=近似现场，按提交时间与问题时间核对）、挂载后可与 App 侧 JSBridge 对照。run-round 仅在 `options.createConversationSource` 存在时装配（与 prepare_source 同条件）。prepare-source-tool 的两处事故端成功分支按 Interfaces 所述插入重组调用。

- [ ] **Step 4: 运行确认通过** — 全 PASS；再跑 `cd runtime && npx tsc --noEmit` 干净

- [ ] **Step 5: Commit**

```bash
git add runtime/src/capabilities/prepare-h5-source-tool.ts runtime/src/capabilities/prepare-source-tool.ts runtime/src/diagnosis/run-round.ts runtime/src/app.ts runtime/test/prepare-h5-source-tool.test.ts
git commit -m "feat(runtime): prepare_h5_source 工具——H5 仓按需挂载进诊断工作区"
```

### Task 4: code-index H5 段

**Files:**
- Modify: `code-index/prepare-sources.ts`（尾部加 H5 段）
- Modify: `code-index/version-scope.json`（`default` 与 `hd` 数组各加 `"master"`）
- Modify: `code-index/sources.json`（profiles 不动；H5 不经 profiles 驱动，由 prepare-sources 直接读契约——在脚本内 const 引入 contracts 路径）

**Interfaces:**
- Consumes: Task 1 的 `loadH5AppRules`（code-index 直接 import runtime 源码，参照其既有用法）、`resolveBranch`、`RepositoryCapability`
- Produces: `.data/code-index/sources.json` 的 sources 追加 `{ platform: 'h5', product_line: null, form_factor: null, version: 'master', build: null, repository_id, ref: branch, resolved_commit, workspace, components: [], limitations: [] }`

- [ ] **Step 1: 实现 H5 段**

profiles 循环之后：loadH5AppRules → 每仓 resolveBranch → RepositoryCapability（snapshotDir=`.data/code-index/workspaces/h5/<key>`）缓存优先取快照 → push sources 条目；单仓失败进 failures 不阻塞。

- [ ] **Step 2: 真实运行验证**

Run: `cd /Users/tal/Desktop/HarmonyOS_Agent && npx tsx code-index/prepare-sources.ts 2>&1 | tail -6`
Expected: 输出含三条 `h5/...` prepared（复用快照缓存则秒回）

- [ ] **Step 3: 重建索引并验证条目**

Run: `cd /Users/tal/Desktop/HarmonyOS_Agent && python3 -I code-index/generate.py 2>&1 | tail -3`，然后 `grep -c '"platform": "h5"' code-index/index.jsonl`
Expected: 条目数 > 0；`python3 -c` 抽查一条 h5 条目 version=='master' 且 resolved_commit 为 40 位 hex

- [ ] **Step 4: Commit**

```bash
git add code-index/prepare-sources.ts code-index/version-scope.json code-index/index.jsonl code-index/coverage.json
git commit -m "feat(code-index): H5 三仓 master HEAD 入索引（合成版本 master）"
```

### Task 5: 知识库路由条目

**Files:**
- Create: `knowledge/facts/<domain>/h5-app-source-repos.md`（domain 先读 `knowledge/AGENTS.md` 与 `knowledge/_schema.md` 定，遵循全局唯一稳定 ID 与跨域引用规则）

- [ ] **Step 1: 读 knowledge/AGENTS.md 与 _schema.md**，按 schema 写条目：三仓 key→仓→业务→aliases 映射；滚动发布特性（无版本对齐，master HEAD 口径）；JSBridge 两端对照排查指引（H5 侧 grep 桥接调用 ↔ App 侧组件实现）；与其他条目互链

- [ ] **Step 2: 校验**

Run: `cd /Users/tal/Desktop/HarmonyOS_Agent && make knowledge-validate`
Expected: PASS

- [ ] **Step 3: Commit**

```bash
git add knowledge/
git commit -m "feat(knowledge): H5 三仓路由与滚动发布口径事实条目"
```

### Task 6: 端到端验证（无新代码）

- [ ] **Step 1: 重启 runtime**

Run: `pkill -f "tsx src/server.ts"; cd runtime && nohup npm run dev > /tmp/harmony-runtime.log 2>&1 & sleep 6; curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8000/xesapp-agent/api/health`
Expected: 200

- [ ] **Step 2: web 端真实提问验证**

向本地 web 端发：「学而思App 里英语绘本页面打不开，帮忙看看」→ 观察模型调用 prepare_h5_source、工作区含 h5/english_book、答复引用 H5 代码并声明 master HEAD 口径

- [ ] **Step 3: search_code_index 命中验证**

同会话或直接向模型要求检索绘本相关实现 → 确认 h5 条目命中且 version 显示 master

- [ ] **Step 4: 全量测试收尾**

Run: `cd runtime && npm test 2>&1 | grep -E "^# (tests|pass|fail)"`
Expected: 全 PASS；向用户汇报实测现象，用户发话后才提交推送
