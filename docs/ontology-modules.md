# Ontology × AST 取证与模块维护指南

## 1. 设计分工

Ontology 与 AST 各司其职，避免两种极端（纯人工维护大段 summary 会过期、纯盲猜行号窗口会漏段/截断）：

- **Ontology 选模块与页面**：`route-tables/current.yaml` 的 `modules[]` 提供模块 `id`、`name`、`aliases`、`business`（业务与边界说明）、各端 `components`、`pages`（`name`/`component`/`source`/`route`/`role`/`summary`）与 `known_gaps`。
- **AST 开方法菜单与校验跳转**：Python 仓库 MCP 的 `get_symbol_menu` 对页面文件做单文件 Tree-sitter 解析，返回每个方法的精确 1-based 行区间（`start_line`/`end_line`/`lines`）与源码内 URL 字面量（`route_urls`），不返回源码正文。
  - `get_symbol_menu` 内部直接按后缀选择解析器并遍历方法 AST 节点，**不会因为局部宏/预处理器导致的 `has_error` 丢弃整棵语法树，也不受图导航 128KB 上限限制**（单文件菜单上限 900KB）。因此 iOS `.m` 文件即使含大量 `#import`/宏标记也能拿到完整方法区间与 URL 字面量。
  - AST 提取的 URL 字面量与 curated `pages[].route` 经归一化配对，自动产出已验证的页面流转边 `pageLinks`（`from_page → to_page`、具体 URL 与行号），不需要人工在 `summary` 里维护跳转关系。
- **按方法名/页面名开整段源码**：`ontology_read` 内部调用真实 `read_project_file`，每段读页获得独立的 `ev_id`（或短句柄 `E#`，终稿前自动还原），天然满足读页覆盖校验。

## 2. 模型可见工具

### `ontology_map`

- 不传参数：返回紧凑模块地图（各端 curated 页面、角色、锚点、核心方法区间摘要与 `pageLinks` 跳转边），体积小（几 KB 内）防外置。
- 传 `platform`：只看某一端（`harmony`/`android`/`ios`）。
- 传 `page`（字符串或 1–4 个页面名）：返回指定页面的完整 AST 符号列表。

### `ontology_read`

三种入参模式（同一轮可混用的以 schema 为准）：

1. **`pages: ["页面A", "页面B"]`（推荐快路径）**：每批最多 8 个页面名；后端结合 AST 方法区间与 `summary` 点名方法自动打包核心方法整段（每页最多约 12 段并合并相邻片段），逐段走 `read_project_file` 返回真实源码与读页证据句柄。
   - **跨端同名页**：若不同平台有同名 `page.name`（如磨耳朵 ObjC 风格同名类），精确同名命中的多页会**全部读取**，段标题写成 `页面名（harmony）`/`页面名（ios）` 区分，不会只读第一页。
   - 片段读取严格按 `read_project_file` 返回的 `next_line` 推进（`next_line` 为 `null` 即到末尾，不越过 `total_lines` 重读）；单段失败不影响同页其他段。
2. **`items` 精细模式**：传 `relative_path`（或 `page`）+ `symbols: ["方法名"]` 按 AST 行区间取完整方法，或直接传 `start_line`/`end_line` 取指定窗口；找不到符号名时返回 `available_symbols` 供照抄重试。
3. **窗口回退**：无 AST 菜单时以 `anchorLine` 附近窗口兜底，并在结果里说明依据。

返回结果中的 `[E#]` 句柄由 `deps.expandHandles` 在终稿前统一展开成真实 `ev-ID`，模型可直接把 `E#` 写进 `diagnosis-meta` 的 `evidence_ids` / `claims[].evidence_ids`。

## 3. 模块路由匹配规则（`matchSourceRouteModule`）

- 参与匹配的别名：模块 `name`、顶层 `aliases` 以及各 `platforms.<plat>.aliases`（如有），长度小于 2 的别名忽略。
- 打分方式：对每个模块找“在本轮问题（不区分英文大小写）中出现的**最长 alias 长度**”作为该模块得分；不同模块最高分若**完全相同**则判 `module_ambiguous`，不进入模块 Ontology（回退通用源码路径）；不同分则取最高分模块。
- `scopeKind === 'module'` 后，模块工作文件范围 `allowedFiles` 来自该模块在各端列出的组件 + 页面所属组件在快照中实际存在的组件目录文件集合。

别名设计纪律：

- 写产品同学的真实口语（如“收银台”“支付失败”“磨耳朵”“小思”），同时放英文类名/组件标识便于代码问题命中。
- **避免与相邻模块共享同长度高频词**：例如 `收银台`、`支付流程`、`支付方式` 归 `payment`；`订单`、`订单详情`、`退费` 归 `order`；`小思` 归 `xiaosi-ai`（`AI 搜索`/`AI 拍搜`刻意不进 `xiaosi-ai`）。拿不准时在 `module-ontology-expansion.test.ts` 路由矩阵里加测试跑真实 `buildSourceScopeRoute`。
- 不要把单独“课程”“页面”“接口”等过泛词放进 `aliases`。

## 4. 当前模块覆盖（11 个）

| 模块 id | 中文名 | 每端 curated 页数（h/a/i） | 核心范围与边界 |
| --- | --- | --- | --- |
| `course-adjust` | 调课 | 9 / 10 / 8 | 同报名下调讲次流程；与转班严格区分 |
| `cross-report` | 跨报 | 8 / 7 / 5 | 跨报/联报订单与结算 |
| `order` | 订单 | 12 / 12 / 12 | 订单确认/列表/详情、退费退款、电子合同、优惠券；收银台与支付通道归 `payment` |
| `transfer-class` | 转班 | 10 / 10 / 7 | 更换班级/调班（可能产生转班差价订单） |
| `login` | 登录 | 3 / 7 / 2 | 密码/验证码/快捷登录、学生免密开关、找回/改密码、换绑与认证 |
| `payment` | 支付 | 6 / 7 / 4 | 收银台（`XesAppCashierDesk*`/`CheckstandActivity`）、支付通道拉起、分笔付、支付成功与记录 |
| `schedule` | 课表 | 4 / 4 / 2 | 班课课表/日历/未来课表/已结课（1v1 排课仅作对照列出） |
| `home` | 首页 | 4 / 7 / 2 | 首页主 Tab/主框架、运营弹窗、选课楼层/学科频道、动态 H5 Tab |
| `h5` | H5 | 3 / 4 / 2 | 通用 WebView、语音 Web 容器、JSBridge、Scheme/ARouter 分发；不含 H5 前端仓代码 |
| `audio` | 音频 | 5 / 1 / 4 | 通用音频播放器、播放列表、英语磨耳朵三页流（安卓磨耳朵列表缺口见 `known_gaps`） |
| `xiaosi-ai` | 小思AI | 1 / 3 / 0 | 小思 H5 保活容器（`MainAIPage`）、安卓 WS 弹窗（`AiFullScreenDialog`）与悬浮球桥接；iOS 本地 Pod 未见原生页故留空并写 `known_gaps` |

`route-tables/current.yaml` 同时保留 107 组件/Pod 与页面库存（`components`/`apps`），模块文件在 `route-tables/modules/<id>.yaml`，合并规则见下一节。组件/页面库存的版本来源（107 各端 tag 与 commit）写在 `current.yaml` 的 `sources` 字段中；`route-tables/107.yaml` 为未合并模块 Ontology 的基表副本。

## 5. 如何新增或修改模块

1. **只编辑 `route-tables/modules/<id>.yaml`**（不要手改 `current.yaml` 里的 `modules` 段，会被下次合并覆盖）。格式与示例见 [`route-tables/modules/README.md`](../route-tables/modules/README.md)。
2. **优先复用库存页面的 `source` 和 `route`**：`current.yaml` 的 `components[].pages[]` 已记录 107 官方扫描出的路径和路由，`page.name` 与 `page.component` 必须在库存中匹配（合并校验要求 `unresolved_pages=0`）。
3. **无 URL route 的原生 push / Tab 根 / DialogFragment 页面**：`route` 写 `""` 并在 `known_gaps` 说明真实打开方式；若不在 107 宏扫描库存里，需先用真实源码核实文件路径与类定义/方法行号，再把该页补入 `current.yaml` 对应 `components[].pages`（带 `route_source: direct_push_verified` / `tab_root_verified` / `source_dialog_verified` 标记）。
4. **每端精选核心页**：每端一般 2～10 页，控制 `formatOntologyGuide` 体积在几 KB 内；非页面 Manager/ViewModel 不塞进 `pages`（通过 `components` 纳入工作区并在 `summary`/`known_gaps` 点名）。
5. **执行合并与校验**（仓库根目录）：

   ```bash
   python3 scripts/merge_module_ontology.py --strict          # 合并并严格校验
   python3 scripts/merge_module_ontology.py --check --strict   # 只读检查是否已同步（CI 用）
   ```

6. **跑测试**：`npm --prefix runtime test`（其中 `module-ontology-route.test.ts` 与 `module-ontology-expansion.test.ts` 覆盖默认路由矩阵与页面可解析性）。新增模块建议在 `module-ontology-expansion.test.ts` 补充 canonical prompt → `moduleId` 断言与边界反例。

## 6. 本批扩充验证记录（2026-12-28）

- **AST 修复实测**：抽取 75 个三端 curated 页面文件跑新 `get_symbol_menu`，修复前 18 个 `outline_degraded`（iOS `.m` 整批 0 方法），修复后 **0 降级、75/75 全部有非空方法区间与 URL 字面量**。`ontology_read` 支持跨端同名精确页全读并标注平台。
- **离线路由与路径验证**：在 15,196 个真实 107 源码文件搭成的合并工作区上，18/18 路由 prompt 命中预期模块，`AI 搜索`/`AI 拍搜` 不串入 `xiaosi-ai`；按生产 `route.allowedFiles` 解析，11 个模块 curated 页面 `missingFiles=0`。合并脚本 `--check --strict` 幂等通过；TS 1173/1173、Python 857/857 全绿。
- **新模块真实模型 A/B（6 个新模块题 × 每题 2 次，每臂 n=12，真实 Python repo MCP + 只读合并工作区，不打线上日志/协查）**：
  - `expansion_on`（默认 `sourceScopeRouting`）：事实关键词组覆盖 **46/48 (95.8%)**、4 组全中 **10/12**，12/12 全部 `completed` 且 `verdict=info_lookup`（无降级）、模块路由命中 12/12、`ontology_map`/`ontology_read` 使用 12/12、`precheck=0`、契约零泄漏；单轮累计输入 token 均值 712,128、平均 31.7 步 / 66.9s。
  - `expansion_off`（`sourceScopeRouting: false`）：事实关键词组覆盖 **39/48 (81.2%)**、4 组全中 **7/12**，1 次降级 `verdict=null`；单轮累计输入 token 均值 863,328、平均 43.7 步 / 76.9s。
  - 样本量为每臂 n=12 的小样本实现梳理对比（非线上故障统计）；未满分项为 `login` 与 `xiaosi-ai` 第 1 次重复各漏 1 组深层方法名/桥接字符串（第 2 次均满分）。原始产物归档于本地实验目录 `experiments/agent_e2e/skeleton-phase2-ontology-2026-12-25/ontology-expansion/`（该实验目录不在 git 跟踪内，包含 `REPORT-MODULE-EXPANSION-2026-12-28.md` 与 `scores-module-expansion.json`）。
