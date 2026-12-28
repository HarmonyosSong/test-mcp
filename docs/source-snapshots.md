# 源码快照绑定、多仓合并工作区与证据身份

## 1. 版本到 commit 的解析权威文档

版本登记与 tag/commit 解析规则**以 [`version-registry/README.md`](../version-registry/README.md) 为唯一权威来源**（本文不再复制一套易过期的细则）。要点回顾：

- 登记目录默认 `<仓库根>/version-registry/<platform>/<product-line>.yaml`（`HARMONY_AGENT_VERSION_REGISTRY_ROOT` 可配置），只接受 `verified: true` 的登记行作为精确映射。
- 显式给出精确版本时按版本匹配；鸿蒙未登记时查壳仓精确版本 tag（不继承其他版本组件映射），安卓查 `V<版本>-<构建号>-<类型>` tag，iOS 查发布 tag 后解析同快照 `Podfile.lock`（优先 `CHECKOUT OPTIONS` 的固定 commit，仅 `Podfile` 字面声明只作对照并标注）。
- 未提供版本时在平台/产品线/形态唯一确定的范围内取最新 `verified: true` 构建；无法唯一消歧时不跨端/跨产品线猜测，由助手追问。
- iOS 组件仓库映射契约在 `runtime/contracts/ios-components.yaml`；解析成功的组件按各自精确 tag/commit 缓存并挂载。

## 2. 绑定入口与工作区形态

- **Web / IM 轮首自动准备**：用户消息触发 `runDiagnosisRound` 的源码准备流程；首帧 SSE 先建立流式连接并发送心跳，快照下载/挂载完成后继续诊断。
- **模型按需工具 `prepare_source`**（非 Ontology 模块模式下可见）：传入可选 `platform`、`version`、`form_factor` 等触发精确快照绑定；产品线路未指定时默认学而思产品线（学家云需指明）；绑定失败/版本歧义返回结构化缺口而不是换绑其它版本。H5 仓使用 `prepare_h5_source`（与客户端快照分开）。
- **多仓合并工作区**：绑定成功后 `source_repositories` 记录每个仓库的 `repository_id`、`role`（`shell` 或组件角色）、`mount_path`、可选 `source_subdir`、`resolved_commit`，运行时挂载为只读组合工作区：
  - 主 `shell` 仓库 `mount_path` 为 `""`（仓库根即工作区根，如鸿蒙 monorepo 的 `XesOrder/...`、`XesBusiness/XesLogin/...`，Android 壳的 `app/src/...`）；
  - iOS 组件按 Pod 名挂载在 `components/<Pod名>/...`（整仓复制）；
  - Android 组件按模块逐个挂载在 `components/<模块>/`（`mount_path`）并带 `source_subdir: <模块>`，物化时只把该仓对应 commit 快照的 `<source_subdir>` 子目录复制到 `components/<模块>/<模块>/...`——mono-repo（如 `XesApp_Business_Modules`、`cloudlearning`）中不同模块钉不同 commit 时不会把其它模块的错误版本副本整仓混进来，同 commit 的多个模块仍共享底层按 commit 缓存的仓库快照不重复下载；声明子目录在快照内缺失时记入 `missing_subdirs` 并写入 `source_limitations`（绝不静默退化为整仓复制），剥掉 `mount_path` 后即为仓内真实相对路径（`observations` 证据归属精确到该模块的 commit）。H5 重组（`rematerializeWorkspaceWithH5`）同样透传各 App 条目的 `source_subdir`，挂 H5 后不会退化整仓。安卓接口精确注入跳过按**模块级 `exactSubdirs`** 判定（不再按仓跳过误伤同仓未注入的例外模块）；非接口例外模块（`active_exceptions: [ahome, subjectivequestion, classlearn]`）的版本依次查 `gradle.properties` 钉版本与 `distVersions`（支持 `dist_name_aliases` 坐标别名如 `ahome → home`、`subjectivequestion → subjective`，以及 `*_VERSION` 属性键）后反查 per-module tag 锁定 commit；
  - 组合快照构建有严格安全约束：拒绝越界 `mount_path`、文件冲突和指向外部的符号链接（仓内相对符号链接复制实体保留），对应测试见 `multi-repository-snapshot` 相关用例。
- **绑定不是取证**：绑定成功只让工具可读源码；结论仍须实际调用 `read_project_file`（或经 `ontology_read` 内部读页）或 `search_project_text` 获得观测。只读搜索命中只能说明命中过，不能替代读页证据。

## 3. `target` 槽位规则（极易踩坑）

- **非合并快照 / 多端对照槽位**：`prepare_source` 可用 `platform` 绑定对照端快照；源码工具（`read_project_file`/`search_project_text`/`list_project_files`）省略 `target` 默认读主绑定端（`incident`），传 `target=<平台名>` 读对应平台/对照槽。
- **模块 Ontology 合并工作区（`scopeKind === 'module'` 且 Ontology 生效）**：三端文件都在同一个主工作区里，`SourceRouteCapability.wrapTool` 会**自动剥离模型传给源码工具的 `target`** 统一走 `incident` 主槽，并在系统指南中明确告诉模型“不要传 target、不要重复调用 `prepare_source` 绑其他端”。物理端归属改由文件扩展名推断写入 `observation_context.file_platform`（修正合并快照里 `.kt` 被默认路由标成 harmony 的问题）。

## 4. 证据身份（`source_context`）与只读边界

- 源码观测在 `ObservationRegistry` 中记为 `kind: source`、`source: mcp:read_project_file`，`source_context` 携带 `{ repository_id, resolved_commit, path }`，`observation_context` 携带 `delivered_end_line`（实际交付到的行号，跨段续读或超长行截断时与 `end_line` 区分）与可选 `file_platform`。
- **同一快照才可比**：跨版本/跨 commit 的源码不能直接混作同一现场证据；证据范围校验（`isRelevantObservation`）会核对仓库/commit/路径身份与当前会话范围。
- **部分交付规则**：工具返回被 `max_chars` 截断时附 `next_line` 游标；续读必须向前且不越过原请求范围，响应与请求路径/行号不符会被整批拒绝登记（见 `source-read.ts` 与 `observations.ts`）。`ontology_read` 内部严格按此契约推进。
- **只读保证**：源码工具只读，不支持写文件；模型与运行时均不执行 git checkout/shell 修改工作区。
