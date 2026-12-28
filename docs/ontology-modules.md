# Ontology × AST 取证与模块维护指南

## 1. 设计分工

Ontology 与 AST 各司其职，避免两种极端（纯人工维护大段 summary 会过期、纯盲猜行号窗口会漏段/截断）：

- **Ontology 选模块与页面**：`route-tables/current.yaml` 的 `modules[]` 提供模块 `id`、`name`、`aliases`、`business`（业务与边界说明）、各端 `components`、`pages`（`name`/`component`/`source`/`route`/`role`/`summary`）与 `known_gaps`。
- **AST 开方法菜单与校验跳转**：Python 仓库 MCP 的 `get_symbol_menu` 对页面文件做单文件 Tree-sitter 解析，返回每个方法的精确 1-based 行区间（`start_line`/`end_line`/`lines`）与源码内 URL 字面量（`route_urls`），不返回源码正文。
  - `get_symbol_menu` 内部直接按后缀选择解析器并遍历方法 AST 节点，**不会因为局部宏/预处理器导致的 `has_error` 丢弃整棵语法树，也不受图导航 128KB 上限限制**（单文件菜单上限 900KB）。因此 iOS `.m` 文件即使含大量 `#import`/宏标记也能拿到完整方法区间与 URL 字面量。
  - AST 提取的 URL 字面量与 curated `pages[].route` 经归一化配对，自动产出已验证的页面流转边 `pageLinks`（`from_page → to_page`、具体 URL 与行号），不需要人工在 `summary` 里维护跳转关系。
- **按方法名/页面名开整段源码**：`ontology_read` 内部调用真实 `read_project_file`，每段读页获得独立的 `ev_id`（或短句柄 `E#`，终稿前自动还原），天然满足读页覆盖校验。

## 2. 模型可见工具

> 2026-12-28 更新：Ontology 已升级为**无条件唯一源码取证主干**。只要会话挂载源码工具，**模块和非模块都挂载 `ontology_map` 与 `ontology_read`**；非模块白名单路由（`allowed_files` 搜索收窄、结果后过滤、越界打标、后台依赖预读）、旧图导航三件套/`search_code_index`（模型面）、5 个流程编排型 Skill、`sourceScopeRouting: false` 非 Ontology 对照臂与 `SearchCandidatesCapability`/源码导航规划均已物理删除。下文涉及 `expansion_off` / `sourceScopeRouting=false` 的表格为删除前的历史实验记录。

### `ontology_map`

- 不传参数（模块命中时）：返回紧凑模块地图（各端 curated 页面、角色、锚点、核心方法区间摘要与 `pageLinks` 跳转边），体积小（几 KB 内）防外置。
- 传 `platform`：只看某一端（`harmony`/`android`/`ios`）。
- **传 `query`（非模块首选）**：按页面名/类名/文件名关键词在**全量快照文件索引**上匹配候选文件并批量返回真实 AST `symbols`（`name`/`kind`/`start_line`/`end_line`）与 `route_urls`；同时把模块地图里同关键词命中的 curated 页排在前面。`query` 匹配文件路径而非方法名全文，按方法名找调用点请用 `search_project_text` 兜底。
- **传 `paths`（已知文件路径列表，最多 30）**：按工作区相对路径（自动尝试精确/后缀/文件名解析）直接返回这些文件的 AST 方法菜单。
- 传 `page`（字符串或 1–4 个模块页面名）：返回指定模块地图页面的完整 AST 符号列表。

### `ontology_read`

三种入参模式（模块与非模块通用）：

1. **`pages: ["页面A", "页面B"]`（整页核心方法快路径）**：每批最多 8 个页面名；模块内命中 curated 页时按 AST 方法区间与 `summary` 点名方法自动打包（跨端精确同名页全部读取并以 `页面名（平台）` 标注）；未命中模块地图的页面名会按全量文件索引做文件名 stem 解析成真实文件再取 AST 菜单读取。
   - 片段读取严格按 `read_project_file` 返回的 `next_line` 推进（`next_line` 为 `null` 即到末尾，不越过 `total_lines` 重读）；读不到时在结果里给出真实失败原因（文件不存在/行号越界/工具关闭等），不再静默吞掉。
2. **`items` 精细模式（推荐按方法点菜）**：传 `relative_path`（或 `page`，非模块页面名也支持文件名解析）+ `symbols: ["方法名"]` 按 AST 行区间取完整方法，或直接传 `start_line`/`end_line` 取指定窗口；找不到符号名时返回 `available_symbols` 供照抄重试。每条 `items[]` 同时返回 `ev_id` 与 `handle`（`E#` 句柄）。
3. **窗口回退**：无 AST 菜单时以 `anchorLine`（或 1）附近窗口兜底，并在结果里说明依据。

返回结果中的 `E#` 句柄由 `deps.expandHandles` 在终稿前统一展开成真实 `ev-ID`；模型把句柄或真实 `ev-ID` 写进 `diagnosis-meta` 的顶层 `evidence_ids` **或** `claims[].evidence_ids` 均可（校验器对两者等价计入）。

## 3. 模块路由匹配规则（`matchSourceRouteModule`）

- 参与匹配的别名：模块 `name`、顶层 `aliases` 以及各 `platforms.<plat>.aliases`（如有），长度小于 2 的别名忽略。
- **ASCII 别名前缀词边界**：纯 `[A-Za-z0-9_]` 组成的别名要求匹配位置前面不是字母/数字/下划线（`(?<![A-Za-z0-9_])` 不区分大小写），避免 `ChangeCourse` 误命中 `ExchangeCourse`、`order` 误命中 `border`、`mine` 误命中 `determine`；中文/混合别名仍用子串匹配。
- 打分方式：对每个模块找“在本轮问题中出现的**最长命中 alias 长度**”作为该模块得分；不同模块最高分若**完全相同**则判 `module_ambiguous`，不预载单一模块地图（仍可用通用 `ontology_map(query/paths)` 取证）；不同分则取最高分模块。
- `scopeKind === 'module'` 后，模块路由 `allowedFiles` 仅作遥测记录（组件在全量索引中的真实文件），**不再注入 `search_project_text` 的 `allowed_files`**（顺带避免全量下模块文件数超过 Python `allowed_files ≤ 1024` 上限导致搜索报错）。curated 页面 `relativePath` 用**全量快照文件索引**经 `matchWorkspacePath` 后缀解析，100% 指向磁盘真实文件。

别名设计纪律：

- 写产品同学的真实口语（如“收银台”“支付失败”“磨耳朵”“小思”），同时放英文类名/组件标识便于代码问题命中。
- **避免与相邻模块共享同长度高频词**：例如 `收银台`、`支付流程`、`支付方式` 归 `payment`；`订单`、`订单详情`、`退费` 归 `order`；`小思` 归 `xiaosi-ai`（`AI 搜索`/`AI 拍搜`刻意不进 `xiaosi-ai`）。拿不准时在 `module-ontology-expansion.test.ts` 路由矩阵里加测试跑真实 `buildSourceScopeRoute`。
- 不要把单独“课程”“页面”“接口”等过泛词放进 `aliases`。

## 4. 当前模块覆盖（22 个）

| 模块 id | 中文名 | 每端 curated 页数（h/a/i） |
| --- | --- | --- |
| `appraise` | 评价 | 2 / 4 / 3 |
| `audio` | 音频 | 5 / 1 / 4 |
| `contract` | 合同 | 3 / 4 / 2 |
| `course-adjust` | 调课 | 9 / 10 / 8 |
| `cross-report` | 跨报 | 8 / 7 / 5 |
| `error-book` | 错题本 | 2 / 3 / 1 |
| `h5` | H5 | 3 / 4 / 2 |
| `home` | 首页 | 4 / 7 / 2 |
| `homework-task` | 作业任务 | 3 / 4 / 5 |
| `login` | 登录 | 3 / 7 / 2 |
| `message` | 站内消息 | 2 / 2 / 2 |
| `mine` | 个人中心 | 8 / 8 / 6 |
| `order` | 订单 | 12 / 12 / 12 |
| `payment` | 支付 | 6 / 7 / 4 |
| `replay` | 回放 | 1 / 1 / 1 |
| `scan` | 扫一扫 | 1 / 3 / 0 |
| `schedule` | 课表 | 4 / 4 / 2 |
| `search` | 课程搜索 | 4 / 4 / 2 |
| `service-center` | 服务中心 | 3 / 4 / 3 |
| `study-data` | 学习资料 | 5 / 4 / 1 |
| `transfer-class` | 转班 | 10 / 10 / 7 |
| `xiaosi-ai` | 小思AI | 1 / 3 / 0 |

其中 `message`、`scan`、`search`、`study-data`、`service-center` 为第三批新增模块（与既有 17 模块已收录页面零重叠；别名避开裸「搜索」防与 `小思` 等同长词打平判 `module_ambiguous`，并用「课程搜索/关键词搜索/普通搜索」等更具体别名承接）。第三批同时向 `current.yaml` 组件库存补入 5 个经本地源码核实行号与路由的 iOS 页（`XesAppSessionListVC`、`XesAppServiceCenterVC`/`HomeVC`/`MapVC`、`XesAppSearchRecallResultVC`）。`scan` 的 iOS 精选页为 0 是刻意设计：iOS 扫一扫为 `XesAppTools` 内 `XesAppQRCodeScanView`/`XesAppQRCodeScanManager` 自定义相机视图而非独立路由 VC，按 `components` 范围 + `summary`/`known_gaps` 点名类名检索。

`route-tables/current.yaml` 同时保留 107 组件/Pod 与页面库存（`components`/`apps`），模块文件在 `route-tables/modules/<id>.yaml`，合并规则见下一节。组件/页面库存的版本来源（107 各端 tag 与 commit）写在 `current.yaml` 的 `sources` 字段中；`route-tables/107.yaml` 为未合并模块 Ontology 的基表副本。

## 5. 如何新增或修改模块

1. **只编辑 `route-tables/modules/<id>.yaml`**（不要手改 `current.yaml` 里的 `modules` 段，会被下次合并覆盖）。格式与示例见 [`route-tables/modules/README.md`](../route-tables/modules/README.md)。
2. **优先复用库存页面的 `source` 和 `route`**：`current.yaml` 的 `components[].pages[]` 已记录 107 官方扫描出的路径和路由，`page.name` 与 `page.component` 必须在库存中匹配（合并校验要求 `unresolved_pages=0`）。
3. **无 URL route 的原生 push / Tab 根 / DialogFragment 页面**：`route` 写 `""` 并在 `known_gaps` 说明真实打开方式；若不在 107 宏扫描库存里，需先用真实源码核实文件路径与类定义/方法行号，再把该页补入 `current.yaml` 对应 `components[].pages`（带 `route_source: direct_push_verified` / `tab_root_verified` / `source_dialog_verified` 标记）。
4. **每端精选核心页**：每端一般 2～10 页（`formatOntologyGuide` 已是几行静态指引、不再内嵌全页方法表，全量方法菜单由 `ontology_map()` 工具按需返回；控制页数主要是为了让 `ontology_map` 默认菜单短小好读）；非页面 Manager/ViewModel 不塞进 `pages`（通过 `components` 纳入模块范围）。但**有独立用户界面、仅因无 URL route 而未收录的核心页**（直接 push/Intent 打开的 VC/Activity）应尽量核实真实路径行号后补入库存并放进 `pages`（`route: ''`），让它们进 AST 方法菜单与可读页面集合，而不是只写在散文备注里。
   - **`known_gaps` 写作与返回契约**：只写简短、排障真正有用且**不与 `summary` 重复**的文字边界提示（如死路由常量勿用、入口依赖线上菜单配置、参数走 `ObjectWrap`/字典而非 URL query、某端 HD 变体未实现）；**不写**版本核对流水账（`source_ref`/`tag` 对齐记录）、不写「ViewModel/Adapter/View 未入页面表」这类本来就该如此的废话、不写带 `...` 省略号或 `:行号` 后缀的残路径冒充文件路径。运行时 `buildOntologyModuleContext` 对各端 `known_gaps` **按平台轮转取样**（上限 12 条，杜绝 `harmony+android` 占满配额把 `ios` 整端清零）；`ontology_map` 工具契约明确告知模型 `known_gaps` 仅为文字备注、禁止把其中字符串直接当 `relative_path` 传给 `ontology_read`，未收录类先用 `ontology_map` `query` 查真实路径。前端 `ToolResultView` 将其默认折叠在卡片底部「模块边界备注」中，不再以黄色告警横幅置顶。
5. **执行合并与校验**（仓库根目录）：

   ```bash
   python3 scripts/merge_module_ontology.py --strict          # 合并并严格校验
   python3 scripts/merge_module_ontology.py --check --strict   # 只读检查是否已同步（CI 用）
   ```

6. **跑测试**：`npm --prefix runtime test`（其中 `module-ontology-route.test.ts` 与 `module-ontology-expansion.test.ts` 覆盖默认路由矩阵与页面可解析性）。新增模块建议在 `module-ontology-expansion.test.ts` 补充 canonical prompt → `moduleId` 断言与边界反例。

## 6. 第一批扩充验证记录（新增 7 个模块，2026-12-28）

- **AST 修复实测**：抽取 75 个三端 curated 页面文件跑新 `get_symbol_menu`，修复前 18 个 `outline_degraded`（iOS `.m` 整批 0 方法），修复后 **0 降级、75/75 全部有非空方法区间与 URL 字面量**。`ontology_read` 支持跨端同名精确页全读并标注平台。
- **离线路由与路径验证**：在 15,196 个真实 107 源码文件搭成的合并工作区上，18/18 路由 prompt 命中预期模块，`AI 搜索`/`AI 拍搜` 不串入 `xiaosi-ai`；按生产 `route.allowedFiles` 解析，当时首批 11 个模块 curated 页面 `missingFiles=0`。合并脚本 `--check --strict` 幂等通过；TS 1173/1173、Python 857/857 全绿。
- **新模块真实模型 A/B（6 个新模块题 × 每题 2 次，每臂 n=12，真实 Python repo MCP + 只读合并工作区，不打线上日志/协查）**：
  - `expansion_on`（默认 `sourceScopeRouting`）：事实关键词组覆盖 **46/48 (95.8%)**、4 组全中 **10/12**，12/12 全部 `completed` 且 `verdict=info_lookup`（无降级）、模块路由命中 12/12、`ontology_map`/`ontology_read` 使用 12/12、`precheck=0`、契约零泄漏；单轮累计输入 token 均值 712,128、平均 31.7 步 / 66.9s。
  - `expansion_off`（`sourceScopeRouting: false`）：事实关键词组覆盖 **39/48 (81.2%)**、4 组全中 **7/12**，1 次降级 `verdict=null`；单轮累计输入 token 均值 863,328、平均 43.7 步 / 76.9s。
  - 样本量为每臂 n=12 的小样本实现梳理对比（非线上故障统计）；未满分项为 `login` 与 `xiaosi-ai` 第 1 次重复各漏 1 组深层方法名/桥接字符串（第 2 次均满分）。原始产物归档于本地实验目录 `experiments/agent_e2e/skeleton-phase2-ontology-2026-12-25/ontology-expansion/`（该实验目录不在 git 跟踪内，包含 `REPORT-MODULE-EXPANSION-2026-12-28.md` 与 `scores-module-expansion.json`）。

## 7. 第二批扩充验证记录（新增 6 个模块：错题本/作业任务/合同/个人中心/评价/回放，2026-12-28）

- **模块与库存**：新增 `error-book`、`homework-task`、`contract`、`mine`、`appraise`、`replay` 6 个 YAML，`order` 移出 `电子合同` 别名给 `contract`；补入经本地源码核实的 `CloudLearning_TaskCenter` iOS 组件（3 个任务中心页）与 4 个无 route 的原生 push/Tab 页（`route` 留空、`known_gaps` 说明真实打开方式）。合并后 **17 个模块**，`unresolved_components=0`、`unresolved_pages=0`，`--check --strict` 幂等通过。
- **AST 与摘要核验**：61 个新 curated 页面抽取真实源码跑 `get_symbol_menu`，**0 降级、61/61 有非空方法区间**；摘要反引号标识符全部经源码/AST 预校验通过。
- **离线路由与路径**：在 16,137 个真实源码文件的合并工作区上，批 2 的 12/12 路由 prompt 与 7/7 边界 prompt 全对；全部 17 个模块按生产 `route.allowedFiles` 解析 `missingFiles=0`。TS `tsc` 0 错、1173/1173 全绿，Python `make test-mcp` 857/857 全绿。
- **批 2 真实模型 A/B（每模块 1 题 × 2 次，每臂 n=12，真实 Python repo MCP + 只读合并工作区，不含线上日志/协查）**：

| 指标 | expansion_on（默认 Ontology） | expansion_off（sourceScopeRouting=false） |
| --- | --- | --- |
| 事实关键词组覆盖（每题 4 组，共 48 组） | **48/48 (100.0%)** | 42/48 (87.5%) |
| 4 组全中运行数 | **12/12 (100%)** | 7/12 (58.3%) |
| `completed` / `verdict` 非空 / `claims` 非空 | 12/12 / 12/12 / 12/12 | 12/12 / 12/12 / 12/12 |
| `verdict == info_lookup` | 12/12 | 11/12 |
| 模块路由命中 / 使用 `ontology_*` | 12/12 / 12/12 | 0 / 0（按臂关闭） |
| `precheck=0` / `diagnosis-meta` 零泄漏 | 12/12 / 12/12 | 12/12 / 12/12 |
| 单轮累计输入 token 均值（低 54.7%） | **303,347** | 669,966 |
| 平均工具步数 / 平均耗时 | **19.6 步 / 46.3s** | 33.0 步 / 60.9s |

  - “4 组全中”12/12 对 7/12 的单侧 Fisher 精确检验 p ≈ 0.0186。注意样本量小（每臂 n=12）且同题两次重复非完全独立样本，且题目都是实现逻辑梳理类（非线上日志故障定位）；结论限于此范围。原始数据与完整报告归档在本地实验目录 `experiments/agent_e2e/skeleton-phase2-ontology-2026-12-25/batch2/`（不在 git 跟踪内，含 `REPORT-BATCH2-MODULES-2026-12-28.md` 与 `scores-batch2.json`）。

## 8. Ontology 唯一源码主干改造与实测记录（2026-12-28）

### 根因发现：同一个 500 截断同时弄坏模块 Ontology 与非模块白名单

- 旧 `ensureDecision()` 调 `list_project_files({ pattern: "**/*", limit: 500 })`，而 Python `list_project_files` 先按 `root.glob` 文件系统遍历序凑满 500 个再排序：合并工作区前 500 里 `XesMine`/`XesCourseCenter` 只有 8 个根目录配置文件（`.gitignore`、`build-profile.json5` 等），业务源码基本不在内。
- 实测 17 模块 246 个 curated 页：按当时生产 `dec.allowedFiles` 做 `matchWorkspacePath` 仅 **84/246（34.1%）** 能解析出真实存在的文件（`home` 4/13、`login` 3/12、`mine` 8/22、`xiaosi-ai` 1/4）；用全量文件列表则 **246/246（100%）** 可解析。
- 当天上午 24 次真实模块模型运行 trace 验证后果：`ontology_map` 返回页中 66/89（74.2%）`relative_path` 不存在且 `outline_degraded=true`；`dec.allowedFiles` 触发搜索 `allowed_files` 收窄后，78 次被收窄搜索有 **54 次（69.2%）返回 0 命中**（如 `payment` 白名单只剩 8 个文件、6 次宽搜全 0 命中）。且若只放开 500 上限不修模块搜索收窄，全量模块 `allowedFiles` 为 1,443～10,113 个，**17/17 全超 Python `allowed_files ≤ 1024` 硬上限**会让搜索全部报错。

### 非模块白名单 A/B 实验（16 题分层 × 2 次 × 2 臂 = 64 次真实模型运行，均不进 Ontology 模块、0 `ontology_*` 调用）

按生产 `SourceRouteCapability` 真实预检把题分成三层（`moduleId` 全为 `null`）：
- P 组（6 题，`applied=true, scopeKind='page'` 页面白名单真生效且目标/证据文件全在白名单内）；
- C 组（5 题，`applied=true, scopeKind='component'`，但截断导致组件白名单全是 `.gitignore`/XML/README 配置，**业务源码文件 0 个、目标文件不在白名单**）；
- N 组（5 题，`applied=false` 路由未收窄）。

结果（A = 非模块白名单开 `sourceScopeRouting=true`，B = 关 `false`，两臂均关图导航与 `code_index` 目录）：

| 分层 | 模型读到源码里的事实覆盖 A / B | 最终答案关键词覆盖 A / B | 平均输入 token A / B | 平均工具步数 A / B |
| --- | --- | --- | --- | --- |
| 总体（32 run/臂） | 93.8% / **100.0%** | 93.0% / **95.3%** | 324,274 / **293,290** | 19.0 / **17.4** |
| P 页面白名单 | **100.0% / 100.0%**（持平） | 100.0% / 95.8% | 284,931 / 254,066 | 15.5 / 16.5 |
| C 失真组件白名单 | **80.0% / 100.0%**（A 臂被挡源码） | 77.5% / **90.0%** | 238,714 / **178,033**（A 多烧 34%） | 16.8 / **12.2** |
| N 未收窄 | 100.0% / 100.0% | 100.0% / 100.0% | 457,047 / 455,617 | 25.5 / 23.7 |

结论：**非模块白名单整体砍掉**。P 组 B 臂读源码覆盖也已 100%，A 臂只有轻微措辞差异且更贵；C 组 A 臂直接阻止模型读到真实源码并多烧 34% token；N 组纯多余开销。非模块定位改由 `ontology_map(query)` 给 AST 方法菜单承接，不做任何搜索掐断。原始数据在本地实验目录 `experiments/agent_e2e/skeleton-phase2-ontology-2026-12-25/nonmodule-ab/`（不在 git 跟踪内）。

### 同步落地的其他结构性修复

- 上下文/终稿：终稿校验移除多端绑定完整性/逐端引用配额、`asksActualServerOutcome` 正则、旧图/候选未回读与读页 25% 比例规则，并把 `claims[].evidence_ids` 与顶层 `evidence_ids` 等价计入；重答改用 `buildRetryHistory` 按 `toolCallId` 配对保留当轮全部闭合的真实 tool-call 与 tool 源码结果消息（抗 `user` 角色注入提醒截断与配对校验误回退），不再丢源码只给 ev-ID 目录。
- 流程 Skill 与平行提示源解耦：源码主干下不开放 5 个流程编排型 Skill（只保留日志/取人/Token/协查工具手册型 Skill），`InvestigationPlanCapability` 与 `SearchCandidatesCapability` 不再往模型上下文注入动态提示或候选；`formatOntologyGuide` 静态瘦身且不再每步注入“尚未读页面清单”催读，`InvestigationPlanCapability` 的 `investigationHint` 在主干下同步关闭。
- 防打转兜底：文本搜索 `max_search_files` 默认 5,000 → 50,000（全仓文本一次扫完，消除 `**/*` 前 5,000 窗口假 0 命中；历史 5,000 窗口回放脚本显式固定 `5_000`）；`search_project_text` 工具契约明确“纯字面量、不加引号、完整扫描（`scanned_files > 0`）且 0 命中才记为完整空结果、1～2 次换词后写快照缺口收尾”，`file_glob` 尾部 `/**` 自动归一为 `/**/*`，`scanned_files=0` 时提示 glob 未匹配文件而非断言不存在；懒代理支持可选参数 `null` 并下发前剥掉 `null`；`ontology_map`/`ontology_read` 与 `RoundGuard` 共享 `isClosed` 软关闭状态，工具全关后模型看到一致的 `soft_closed` 信号立即收尾。

### 改造后全量测试与真实模型抽样验证

- 测试：TS `tsc --noEmit` 0 错误、`npm --prefix runtime test` **1149/1149 全绿**（新增 `ontology-backbone.test.ts` 端到端单测覆盖全量路径解析、非模块 `query`/`symbols`、零 `allowed_files` 注入、重答保留源码、同步软关闭等；删除已退役白名单/启发式校验死测试）；Python `mcp_server` **858/858 全绿**。
- 真实模型抽样（生产默认参数、16,137 文件合并工作区、真实 Python repo MCP，不打线上日志/协查）：
  - 模块：`cross-report` 20/20 页 AST 符号齐全（0 降级、0 错路径）、5 工具步 / 6 次模型请求 / 12.1 万输入 token / 0 打回；`login` 12/12 页 AST 符号齐全（0 降级、0 错路径），多次抽样稳定 `info_lookup` 完成、0 打回（如 33.8s / 13 步 / 32.6 万 token / 14 claims，对照改造前 `login` 82～162 万 token、20～38 次请求）。
  - 非模块：`MessagePage` 3～4 工具步、15～17s、约 2.9 万输入 token 完成（纯 `ontology_map`+`ontology_read`），7/7 符号读取成功；`ScanCodePage` 7 步约 25s 完成（菜单未覆盖的 API 定义用 `search_project_text` 定位文件后 `ontology_map(paths)` 拉菜单），10/10 符号读取成功；跨仓事件总线题 `BlackListUserActivity` 从 258s / 208 万 token / 3 次打回 `verdict=null` 降到 124s / 75 万 token / 0 打回 `info_lookup` 正常完成并带真实证据 claims。
  - 边界说明：上述为小样本抽样而非大样本线上统计；跨仓事件总线/字符串回调的间接订阅方不在当前快照内时，模型仍需数次文本搜索确认缺口。
