# 线上问题评测数据模块设计

> 状态：入库/双 Tab 已实现；评测对接约定已定稿；**§11.3 已落地（run/SSE/灰按钮/角标/规则打分）**  


> 日期：2026-12-02  
> 目标：宙斯列表 → 人工入库 → 评测集；多轮记录；异步规则打分对接现有 Agent（不改 Agent 流程）  
> 范围：评测页、Zeus 代理、`eval_*` 表、评测会话角标、`POST .../run` + SSE、规则打分  
> 硬约束：不改 DiagnosisAgent；无 `reason` 点击评测弹提示且服务端 422；知音楼推送/文档不做  

> 相关：[`docs/triage-feedback-and-evaluation.md`](../docs/triage-feedback-and-evaluation.md)  
> 代码入口：`runtime/src/bug-evaluation/`、`web/src/evaluation/`；页面 `/xesapp-agent/evaluation`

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
- 双 Tab：**评测数据**（默认首位）| **源数据**
- **源数据**：日历筛选 → 只展示远程列表，默认不落库；按 `bugId` 合并本地已入库回显；可在行内展开列表字段详情（不跳本站二级页）
- **点击 BugId**：新开（或跳转）宙斯详情页，URL 按 §3 规则拼接，例如  
  `https://pmp.speiyou.cn/index.php?m=feedback&f=view&feedbackID=65610`
- 源表操作互斥：未入库仅 **入库**；已入库仅 **删除**
- 已入库：源 Tab 显示状态，且出现在评测 Tab
- **评测数据**：已入库列表；展示最近评测状态摘要；可查看该 bug 的 **多轮评测记录**
- 评测数据行操作顺序：**问题详情 → 评测 → 评测记录 → 删除**
  - **问题详情**：打开宙斯详情页（`feedbackID={bugId}`）
  - **评测**：有非空 `reason` 时可点并异步发起评测；**无 `reason` 时点击弹出提示「无标准答案（reason），不能评测」**（不旁注常驻文案）
  - **评测记录**：展开该 bug 的 `eval_run_records` 表格（不展示宙斯详情）；终态由 SSE 推送后刷新该行；支持单条删除
  - **删除**：删除入库记录及关联评测记录

### 4.1 有效评测样本口径（已确认）

入库后一条有效样本至少包含：

| 角色 | 字段 | 用途 |
| --- | --- | --- |
| Agent 输入 | `title` + `steps`（问题描述，HTML 洗成纯文本再喂模型） | 只描述现象与上下文，**禁止**把 `reason` / `solution_desc` 给模型 |
| 标准答案 | `reason`（主）；`solution_desc` 仅可选辅助，试运行可不参与打分 | 评测结束后与 Agent 结论比对、打分 |

- **前置不可评（数据集侧，不改 Agent）**：`reason` 去空白后为空 → 点击「评测」弹出提示，服务端 `POST .../run` 亦返回 422。不可评**不是** Agent 自判。
- 通过前置后：排查过程与线上一致（同一 DiagnosisAgent / 工具 / 收束），**禁止为了评测改 Agent 提示词或流程**；只改评测数据集、编排、打分与展示。

### 4.2 评测会话展示（已确认）

- 评测会创建真实 `conversation`，**出现在左侧聊天会话列表**。
- 强标记：列表角标文案「评测」（可与标题前缀 `[评测]#bugId` 并用）。
- 实现落在会话元数据/列表 UI（产品数据层），不改 Agent 内部逻辑。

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
  uiEval --> apiRun["POST .../run 前置校验reason"]
  apiRun --> gate{reason非空?}
  gate -->|否| reject[422或点击弹提示]
  gate -->|是| insertRun[INSERT run=running]
  insertRun --> conv[创建评测会话角标评测]
  conv --> agent[现有DiagnosisAgent流程不改]
  agent --> score[规则比对reason打分]
  score --> sse[SSE推送completed/failed]
  sse --> dbRuns
```

要点：

1. 远程列表是瞬时视图；本地只存「已入库」集合。
2. 入库 = 将该条 Zeus 列表字段快照写入 `eval_source_bugs`（含 `steps` + `reason`）。
3. 删除源表行时 **级联删除** 该 `bug_id` 下全部 `eval_run_records`。
4. 每次评测新增一条 `eval_run_records`，不覆盖历史；可关联 `conversation_id`。
5. 异步跑测：禁止前端死轮询；用 **SSE** 推送该 run 终态（与现有聊天流式同族方案）。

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
| `conversation_id` | TEXT | 本轮评测对应会话；列表角标「评测」靠会话标记关联 |
| `agent_input` | TEXT | 本轮喂给 Agent 的用户问题（title + steps 纯文本） |
| `eval_status` | TEXT NOT NULL | `pending` \| `running` \| `completed` \| `failed` |
| `eval_result` | TEXT | `found` \| `not_found` \| `wrong`；未完成 NULL |
| `eval_score` | REAL | 0–100；未完成 NULL |
| `eval_summary` | TEXT | 本轮结论摘要（可含 Agent「判定：」摘录） |
| `eval_error` | TEXT | 失败原因 |
| `started_at` | TEXT | |
| `finished_at` | TEXT | |
| `created_at` | TEXT NOT NULL | |
| `created_by` | TEXT | 触发人，可空 |
| `updated_at` | TEXT NOT NULL | |

> 若库已建缺列：迁移时 `ALTER TABLE ... ADD COLUMN conversation_id TEXT` / `agent_input TEXT`。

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
  conversation_id TEXT,
  agent_input TEXT,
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
| 删除源 | 删除 `eval_source_bugs` 行，并删除该 `bug_id` 全部 `eval_run_records`；不存在 → 404 |
| 删除评测记录 | 删除单条 `eval_run_records`；不删源 bug / 会话；不存在 → 404 |
| 开始评测 | 前置 `reason` 非空否则 422；`INSERT` 新 run（`running`）+ 创建评测会话并写 `conversation_id` |
| 轮次完成 | 更新该 run：`completed` + result/score/summary/finished_at；**不覆盖**其它轮次；SSE 通知 |
| 轮次失败 | 该 run：`failed` + `eval_error`；SSE 通知 |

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
| POST | `/api/eval/cases/:bugId/run` | 前置校验后异步开跑；立刻返回 `{ run_id, conversation_id, eval_status: "running" }` |
| DELETE | `/api/eval/runs/:runId` | 删除单轮评测记录（不删源 bug / 会话） |
| GET | `/api/eval/runs/:runId/events` | **SSE**：推送该 run 状态直至 `completed`/`failed` 后结束 |

`POST .../run`：`reason` 为空 → **422**（与前端灰按钮一致）。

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

- [`Sidebar.tsx`](../web/src/components/Sidebar.tsx)：`SidebarNav` 含 `'eval'`
- 模块 `web/src/evaluation/`；路由 `/xesapp-agent/evaluation`
- 源数据 Tab：日历、入库/删除互斥、详情（宙斯外链/iframe）
- 评测数据 Tab：操作 **问题详情 / 评测 / 评测记录 / 删除**
  - 无 `reason`：点「评测」→ 弹出提示「无标准答案（reason），不能评测」
  - 有 `reason`：点「评测」→ `POST .../run` → 订阅 `GET .../runs/:runId/events`（SSE）→ 更新最近状态/记录表
- 聊天列表：评测会话显示角标「评测」（见 §4.2）

## 10. 评测执行（已确认；施工依据）

### 10.1 硬约束

- **不修改** DiagnosisAgent 提示词、工具装配、收束与线上排查流程。
- 只改：评测数据集、`eval_*` 表、评测 API/SSE、会话列表标记、打分模块。

### 10.2 流程

```text
点「评测」（仅 reason 非空）
  → POST /api/eval/cases/:bugId/run
  → 服务端前置：reason 空则 422
  → INSERT eval_run_records(run_no+1, running, started_at)
  → createConversation：标题如「[评测]#65618 标题…」，会话带评测标记（供角标）
  → 用户消息 = title + steps 洗纯文本（不含 reason/solution_desc）
  → 复用现有发消息/跑 round（与线上一致）
  → 主轮终态后：若有服务端协查（compass followup），**继续保持 running**，等协查 settle（或超时）
  → 取终态正文：优先会话最新助手消息（含协查回执）中的「判定：」/结论
  → 规则打分 vs reason → found|not_found|wrong + score
  → UPDATE run = completed|failed；SSE 推终态并结束流
```

> 注意：不可在主轮 `runDiagnosisRound` 刚返回时就标 completed——后台协查此时往往仍在进行；对齐网页 SSE 的 `FOLLOWUP_PENDING` 等待策略。


### 10.3 试运行打分标准（规则版；先跑再改）

不另开「裁判大模型」做第一版。步骤：

1. 从 Agent 终态取出比正文：优先含「判定：」的段落，否则取最后一条助手消息纯文本。
2. 将结论与 `reason` 规范化（小写、去空白、去常见标点）。
3. 粗分：
   - 结论过短 / 明显仅在要版本、要日志、无根因表述 → `not_found`，分数偏低（如 0–40）
   - 与 `reason` 关键词/子串重合度高或同向 → `found`，分数偏高（如 70–100）
   - 有明确根因表述但与 `reason` 明显冲突 → `wrong`，分数中低（如 20–50）
4. `eval_summary` 保存：判定摘录 + 简短比对说明。

后续若规则不准，再加可选「轻量裁判模型」：只吃（reason, agent结论）输出标签与分，仍不改排查 Agent。

### 10.4 异步与 SSE

- `POST .../run` 立即返回，不阻塞到 Agent 结束。
- 前端用 **SSE** 订阅该 `run_id`，禁止对状态接口死轮询。
- 用户也可在会话列表打开该评测会话，查看与线上一致的流式过程（现有聊天 SSE）。

### 10.5 结果枚举

- `found`：排查对（与 reason 同向）
- `not_found`：未给出有效根因/未排查出
- `wrong`：给了根因但与 reason 不符
- `eval_score`：0–100

## 11. 实现顺序

1. ~~库表 + Zeus 代理 + 入库/删除 + 双 Tab UI~~（已完成）
2. Spec 本轮对接约定（本文 §4 / §10）— **已定稿**
3. ~~施工：`conversation_id` 列、评测标记会话、前置 reason、`POST .../run`、规则打分、SSE、前端灰按钮 + 订阅~~（已完成）
4. 试运行后按样本改进打分规则（必要时再加裁判模型）

## 12. 附录：宙斯 HTML 服务端爬取（不做）

带门户 Cookie 可抓 HTML 详情；无 Cookie 跳 SSO。与列表 `authorization` 非同一鉴权。本期详情交互仅为 **浏览器跳转宙斯页**，不做服务端爬取。
