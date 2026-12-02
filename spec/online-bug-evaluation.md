# 线上问题评测数据模块设计

> 状态：已定稿待实现（Spec v1）  
> 日期：2026-12-02  
> 目标：宙斯线上反馈列表 → 人工挑选入库 → 评测集展示；支持多轮评测记录落库  
> 范围：Web「评测」页、源数据/评测数据双 Tab、LibSQL 源表与评测记录表、Zeus 列表代理  
> 本期不做：评测执行链路（不接入、不改现有 DiagnosisAgent / live-eval）；知音楼推送与文档  
> 相关：现有 CLI/`make live-eval` 见 [`docs/triage-feedback-and-evaluation.md`](../docs/triage-feedback-and-evaluation.md)（本模块不替代、本期不改动）

对齐现状：Runtime = Hono + LibSQL（[`runtime/src/product/store.ts`](../runtime/src/product/store.ts)、[`runtime/src/migration/legacy.ts`](../runtime/src/migration/legacy.ts)）；Web = React + 侧边导航（[`web/src/components/Sidebar.tsx`](../web/src/components/Sidebar.tsx)，参考 [`web/src/usage/`](../web/src/usage/)）。

## 1. 目标

- 从宙斯列表接口按时间范围拉取线上问题，在工作台「评测」页浏览
- 人工决定是否纳入评测集；仅「入库」才写入本地库
- 再次拉取时回显已入库状态；评测 Tab 展示已入库集
- 同一 `bug_id` **支持多轮评测**，每轮结果写入评测记录表（本期只建表与查询展示结构；真正跑测链路后续另文）

## 2. 非目标

- 本期接入或修改现有评测/诊断链路（`DiagnosisAgent`、`make live-eval`、案例归档等一律不动）
- 宙斯 HTML 详情页 Cookie 爬取作数据源（列表接口足够；详情用浏览器跳转宙斯页）
- 未入库远程数据的全量落库
- 知音楼推送、知音楼文档记录
- 多产品切换（云学习 `51` 等）；**产品固定 129**

## 3. 外部数据源（已核实）

来源页：[Auge 线上反馈](https://apidoc.speiyou.cn/augeweb/sky/onlineBug)。

| 项 | 约定 |
| --- | --- |
| 接口 | `GET https://flow.speiyou.cn/cloudstream/thirdApi/getZeusOnlineBugThird` |
| 参数 | `productId`、`startDate`、`endDate` |
| 产品 | **固定 `productId=129`（学而思 APP）**；配置写死/默认，前端不提供产品切换 |
| 鉴权头 | `authorization`、`mode`（如 `testMode`），仅服务端配置 |
| 列表详情字段 | 列表行已含 `steps` / `reason` / `solutionDesc` 等，行内展开用这些字段 |
| 宙斯详情页 | 点击 BugId 跳转（见 §4），拼接规则见下 |

列表字段（原料）：`id`、`title`、`status`、`moduleName`、`assignedUser`、`resolution`、`reason`、`solutionDesc`、`steps`、`type`、`feedbackCount`、`openedDate`（ms）等。

宙斯问题详情 URL 拼接规则：

```text
https://pmp.speiyou.cn/index.php?m=feedback&f=view&feedbackID={bugId}
```

示例：`feedbackID=65610` → `https://pmp.speiyou.cn/index.php?m=feedback&f=view&feedbackID=65610`

## 4. 交互

- 入口：左侧 menu「评测」
- 双 Tab：**源数据** | **评测数据**
- **源数据**：日历筛选 → 只展示远程列表，默认不落库；按 `bugId` 合并本地已入库回显；可在行内展开列表字段详情（不跳本站二级页）
- **点击 BugId**：新开（或跳转）宙斯详情页，URL 按 §3 规则拼接，例如  
  `https://pmp.speiyou.cn/index.php?m=feedback&f=view&feedbackID=65610`
- 源表操作互斥：未入库仅 **入库**；已入库仅 **删除**
- 已入库：源 Tab 显示状态，且出现在评测 Tab
- **评测数据**：已入库列表；展示最近评测状态摘要；可查看该 bug 的 **多轮评测记录**
- 「评测」按钮与跑测链路：**后续另梳理**；本期 UI 可预留入口，但 **不调用、不改** 现有诊断能力

## 5. 数据流

```mermaid
flowchart TD
  uiSource[源数据Tab日历筛选]
  uiSource --> apiPull["GET /api/eval/source"]
  apiPull --> zeus["Zeus列表 productId=129"]
  apiPull --> dbRead[读 eval_source_bugs]
  zeus --> merge[按bugId合并imported]
  dbRead --> merge
  merge --> uiList[展示远程列表加入库状态]
  uiList --> bugLink["点击BugId跳转宙斯详情页"]
  uiList --> apiImport["POST .../import"]
  uiList --> apiDelete["DELETE .../:bugId"]
  apiImport --> dbWrite[INSERT源表快照]
  apiDelete --> dbDel[DELETE源表及关联评测记录]
  uiEval[评测数据Tab]
  uiEval --> apiCases["GET /api/eval/cases"]
  apiCases --> dbRead
  uiEval --> apiRuns["GET .../runs 多轮记录"]
  apiRuns --> dbRuns[读 eval_run_records]
```

要点：

1. 远程列表是瞬时视图；本地只存「已入库」集合。
2. 入库 = 将该条 Zeus 列表字段快照写入 `eval_source_bugs`。
3. 删除源表行时 **级联删除** 该 `bug_id` 下全部 `eval_run_records`。
4. 每次评测（未来）新增一条 `eval_run_records`，不覆盖历史。
5. 本期不跑 Agent；记录表先建好供后续写入与本期只读展示（无记录则空列表）。

## 6. 数据库

### 6.1 存放与建表时机

- 与产品数据同一 LibSQL（`HARMONY_AGENT_DATA_ROOT` 下既有库）
- 启动时 `CREATE TABLE IF NOT EXISTS`（仿 `ensureProductSchema`，新增 `ensureEvalSchema`）
- `runtime_schema` 登记：`name='eval-data', version=1`

### 6.2 表：`eval_source_bugs`（已入库源快照）

仅「入库」写入；「删除」删行。评测字段 **不** 堆在本表（改由评测记录表承载多轮结果）。

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `bug_id` | TEXT PK | Zeus `id`，字符串存 |
| `product_id` | INTEGER NOT NULL | 固定 129 |
| `title` | TEXT NOT NULL | |
| `status` | TEXT | 激活/解决/关闭… |
| `module_name` | TEXT | |
| `assigned_user` | TEXT | |
| `resolution` | TEXT | |
| `reason` | TEXT | 问题原因（答案原料） |
| `solution_desc` | TEXT | 解决方案描述 |
| `steps` | TEXT | 问题描述 HTML |
| `bug_type` | TEXT | 接口 `type` |
| `feedback_count` | INTEGER | |
| `opened_at` | TEXT | ISO8601（由 `openedDate` ms 转换） |
| `source_payload` | TEXT NOT NULL | 入库时整行 JSON 快照 |
| `imported_at` | TEXT NOT NULL | ISO8601 |
| `imported_by` | TEXT | 工号/会话身份，可空 |
| `updated_at` | TEXT NOT NULL | |

可选摘要列（便于评测 Tab 列表少一次聚合；实现时二选一即可）：

- 不冗余：列表用 `LEFT JOIN` / 子查询取该 bug 最新一条 run
- 或冗余：`latest_run_id` / `latest_eval_status` 在写入 run 时回写（本期若不做跑测，可暂不冗余）

索引：`idx_eval_source_imported_at` ON `(imported_at DESC)`

### 6.3 表：`eval_run_records`（多轮评测记录）

同一 `bug_id` 可有多行；每轮一次完整状态机结果。

| 列 | 类型 | 说明 |
| --- | --- | --- |
| `id` | TEXT PK | 本地生成（如 UUID） |
| `bug_id` | TEXT NOT NULL | FK → `eval_source_bugs.bug_id` |
| `run_no` | INTEGER NOT NULL | 该 bug 下从 1 递增的轮次号 |
| `eval_status` | TEXT NOT NULL | `pending` \| `running` \| `completed` \| `failed` |
| `eval_result` | TEXT | `found` \| `not_found` \| `wrong`；未完成 NULL |
| `eval_score` | REAL | 0–100；未完成 NULL |
| `eval_summary` | TEXT | 本轮结论摘要 |
| `eval_error` | TEXT | 失败原因 |
| `started_at` | TEXT | |
| `finished_at` | TEXT | |
| `created_at` | TEXT NOT NULL | |
| `created_by` | TEXT | 触发人，可空 |
| `updated_at` | TEXT NOT NULL | |

约束与索引：

- `UNIQUE (bug_id, run_no)`
- `idx_eval_run_bug_created` ON `(bug_id, created_at DESC)`
- 删除源 bug 时删除其全部 runs（应用层事务或 `ON DELETE CASCADE`；LibSQL/SQLite 需建 FK 时声明）

### 6.4 建表 SQL

```sql
CREATE TABLE IF NOT EXISTS eval_source_bugs (
  bug_id TEXT PRIMARY KEY,
  product_id INTEGER NOT NULL,
  title TEXT NOT NULL,
  status TEXT,
  module_name TEXT,
  assigned_user TEXT,
  resolution TEXT,
  reason TEXT,
  solution_desc TEXT,
  steps TEXT,
  bug_type TEXT,
  feedback_count INTEGER,
  opened_at TEXT,
  source_payload TEXT NOT NULL,
  imported_at TEXT NOT NULL,
  imported_by TEXT,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_eval_source_imported_at
  ON eval_source_bugs(imported_at DESC);

CREATE TABLE IF NOT EXISTS eval_run_records (
  id TEXT PRIMARY KEY,
  bug_id TEXT NOT NULL,
  run_no INTEGER NOT NULL,
  eval_status TEXT NOT NULL,
  eval_result TEXT,
  eval_score REAL,
  eval_summary TEXT,
  eval_error TEXT,
  started_at TEXT,
  finished_at TEXT,
  created_at TEXT NOT NULL,
  created_by TEXT,
  updated_at TEXT NOT NULL,
  UNIQUE (bug_id, run_no),
  FOREIGN KEY (bug_id) REFERENCES eval_source_bugs(bug_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_eval_run_bug_created
  ON eval_run_records(bug_id, created_at DESC);
```

### 6.5 写入规则

| 操作 | 规则 |
| --- | --- |
| 入库 | `INSERT` into `eval_source_bugs`；`product_id` 写 129；已存在 → 409「已入库」 |
| 删除 | 删除 `eval_source_bugs` 行，并删除该 `bug_id` 全部 `eval_run_records`；不存在 → 404 |
| 新增评测轮次 | （后续链路）`INSERT` 新 run：`run_no = max(run_no)+1`，初始 `running` 或 `pending` |
| 轮次完成 | 更新该 run 行：`completed` + result/score/summary/finished_at；**不覆盖**其它轮次 |
| 轮次失败 | 该 run：`failed` + `eval_error` |

## 7. 环境配置

写入 `.env.example` 与 [`runtime/src/config.ts`](../runtime/src/config.ts)：

```dotenv
# 宙斯线上问题列表（评测源数据）；产品固定学而思 APP
HARMONY_AGENT_ZEUS_ONLINE_BUG_BASE_URL=https://flow.speiyou.cn/cloudstream/thirdApi/getZeusOnlineBugThird
HARMONY_AGENT_ZEUS_ONLINE_BUG_AUTH=
HARMONY_AGENT_ZEUS_ONLINE_BUG_MODE=testMode
HARMONY_AGENT_ZEUS_ONLINE_BUG_PRODUCT_ID=129
HARMONY_AGENT_ZEUS_ONLINE_BUG_TIMEOUT_MS=15000
```

- `PRODUCT_ID` **固定 129**，服务端拉列表始终带此值；不开放前端改产品
- `AUTH` → 请求头 `authorization`（不下发前端）
- `MODE` → 请求头 `mode`
- 缺 `AUTH`：拉源接口返回明确 503/配置错误，避免静默空列表

## 8. API（SSO 前缀下，如 `/xesapp-agent/api/eval/...`）

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| GET | `/api/eval/source?startDate&endDate` | 代理 Zeus（固定 productId=129）+ 合并 `imported` |
| POST | `/api/eval/source/:bugId/import` | body 带当前行快照入库 |
| DELETE | `/api/eval/source/:bugId` | 删除已入库及关联评测记录 |
| GET | `/api/eval/cases` | 评测 Tab 列表（可带最新 run 摘要） |
| GET | `/api/eval/cases/:bugId` | 单条源快照 |
| GET | `/api/eval/cases/:bugId/runs` | 该 bug 多轮评测记录（按时间/run_no 倒序） |

本期 **不提供** `POST .../run` 的真实执行（或仅返回 501/占位说明）；跑测链路后续 Spec 再定。

### 8.1 `GET /source` 项示意

```json
{
  "bug_id": "65610",
  "imported": true,
  "title": "...",
  "status": "激活",
  "module_name": "首页模块",
  "opened_at": "2026-11-29T13:59:21.000Z",
  "steps": "<p>...",
  "reason": null,
  "solution_desc": null,
  "zeus_detail_url": "https://pmp.speiyou.cn/index.php?m=feedback&f=view&feedbackID=65610"
}
```

未入库：`imported=false`。`zeus_detail_url` 可由前端按规则拼接，服务端返回亦可。

### 8.2 入库

前端 POST 当前列表行；服务端校验 path `:bugId` 与 body `id` 一致，并强制 `product_id=129`。

## 9. 前端结构

- [`Sidebar.tsx`](../web/src/components/Sidebar.tsx)：`SidebarNav` 增加 `'eval'`
- 新模块 `web/src/evaluation/`（对齐 `usage/`：`route.ts`、`api.ts`、页面）
- 路由：`/xesapp-agent/evaluation`
- 源数据 Tab：日期范围、查询、表格、行内展开、入库/删除互斥；**BugId 列为链接**，指向宙斯详情页（`target=_blank` 推荐）
- 评测数据 Tab：已入库表；可展开/抽屉查看 **评测记录列表**（多轮）；评测按钮本期禁用或标注「后续接入」

## 10. 评测执行（明确延期）

- 多轮记录的 **表结构与查询 API** 本期落地
- **评测链路**（喂 Agent、比对 reason/solution_desc、自动打标）后续单独梳理
- 本期 **不接入、不修改** 现有诊断与 `live-eval` 功能
- 结果枚举预留：`found` / `not_found` / `wrong`；`eval_score` 预留 0–100

## 11. 实现顺序（本期）

1. `ensureEvalSchema`（两表）+ 环境配置（产品固定 129）
2. Zeus 代理 + import/delete + source/cases/runs 查询
3. Web 双 Tab：回显、互斥入库/删除、BugId 跳转宙斯、评测记录只读展示
4. （后续另开）评测执行链路 + 写 `eval_run_records`

## 12. 附录：宙斯 HTML 服务端爬取（不做）

带门户 Cookie 可抓 HTML 详情；无 Cookie 跳 SSO。与列表 `authorization` 非同一鉴权。本期详情交互仅为 **浏览器跳转宙斯页**，不做服务端爬取。
