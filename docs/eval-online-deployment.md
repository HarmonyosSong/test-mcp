# 评测线上线下一体化：部署清单与使用文档

> 日期：2026-12-09；设计依据：[`evaluation.md`](evaluation.md)（v2 单副本方案）。
> 适用：生产容器部署（Dockerfile 用户侧维护）+ 本地 eval-mcp 接入 + 分期验收。

## 1. 架构总览（单副本）

题库与评测数据**只存一份**：生产容器持久卷上的 `eval/datasets/*.yaml`。eval-lab HTTP API 是唯一访问边界；没有双向同步、没有 pending 队列、没有冲突合并。git 降级为**本地审计导出**，不再是事实源。

```
生产容器（唯一副本）：持久卷 eval/datasets/*.yaml
    eval-lab API：GET/POST/PUT/DELETE cases、runs、badcases
    线上网页 ──SSO──▶ API          线上评测 ──直接读卷──▶ promptfoo 子进程
         ▲
         │ HTTPS + EVAL_SERVICE_TOKEN（Bearer）
本地 eval-mcp（stdio MCP，薄包 API）
    本地 agent：sync_pull 拉语义镜像 → 本地 YAML → CLI 评测 / git 审计 commit
                cases_upsert（PUT）改题 → 线上唯一副本即时生效
                badcase_fetch → 本地导入建题（草稿护栏 / gold 人工确认）
```

关键约定：

- **乐观锁**：GET 题目列表响应带 `ETag`（文件内容哈希）；PUT/DELETE 可带 `If-Match`，不匹配返回 409「题目已被他人修改，请重取再改」。这是单副本 last-write-wins 的唯一护栏，网页与 MCP 都走此约定。
- **服务令牌**：`Authorization: Bearer <EVAL_SERVICE_TOKEN>`，仅对 `/api/eval-lab/*` 生效；`EVAL_SERVICE_TOKEN` 未配置 = 通道关闭（现状不变）；与 SSO 会话任一通过即放行。
- **本地镜像是语义副本**：`sync_pull` 用 yaml 包重序列化（服务端无原始字节端点），格式与线上原始 YAML 可能有差异；只含参评题（草稿/过期题不写盘）。CLI 评测与 git 审计按语义消费。
- **审计归本地**：git commit 由本地 agent 用本地权限做，MCP 不碰 git，容器不放 git 写凭证。

## 2. 生产部署清单

### 2.1 Dockerfile 追加项（用户侧维护）

| 项 | 说明 |
| --- | --- |
| `eval/` 源码 | 评测管线（`src/generate-tests.ts`、`promptfoo-provider.mjs/.ts`、`promptfooconfig.yaml`、断言 js）随镜像 |
| `eval/node_modules` | 含 devDependencies 全量安装（promptfoo/tsx 在 devDependencies，勿用 `--omit=dev`）；线上 run 由 runtime spawn 子进程跑同一 CLI 管线 |
| 卷化软链 | 镜像内 `eval/datasets` 与 `eval/reports` 软链到数据根卷（如 `/data/troubleshoot-odyssey/eval/datasets`、`/data/troubleshoot-odyssey/eval/reports`，实际路径以平台挂卷为准）。评测管线路径锚定代码位置，**不要用配置覆盖 evalDir/datasetsDir**（会分裂单副本）。题库、`reports/runs.json`、`reports/<runId>.json` 全部落卷，容器重建不丢 |
| 题库播种层目录 | 镜像内置一份题库 YAML 播种层（如 `eval/datasets-seed/`），供持久卷为空时恢复。**配置 `HARMONY_AGENT_EVAL_SEED_DIR` 指向镜像播种层**（生产入口 app.ts 已接线，经 `createEvalLabModule` 的 `seedDir` 选项生效）：空卷首启自动播种，**仅空目录（含不存在）触发**，非空一律不动；只拷顶层 `.yaml/.yml`（`fixtures/` 不在播种范围，见 §5.6）。见 §2.3 确认项 |
| mcp_server 运行环境 | 确认镜像含 uv/Python（仓库源码检查 MCP 依赖；默认 preflight 不再检查知识库或知识 MCP） |

### 2.2 生产 `.env-prd` 追加项

```bash
# eval-lab 服务令牌（Bearer，仅 /api/eval-lab/*；随机长字符串，不进 git）
# 轮换 = 改 env 重启；泄露时立即轮换。令牌只发 eval-mcp 使用方
EVAL_SERVICE_TOKEN=<随机长令牌>

# 评测 preflight 生产口径：追加「镜像内容非空、jadx 在位」检查，缺项显式报「生产能力缺项」
EVAL_PRODUCTION_PREFLIGHT=1

# 题库播种层：指向镜像内置播种目录（如 /app/eval/datasets-seed，实际路径以镜像布局为准）
# 空卷首启自动恢复题库，非空一律不动；空 = 不播种
HARMONY_AGENT_EVAL_SEED_DIR=<镜像播种层绝对路径>
```

无需配置的项：

- **评测子进程 `HARMONY_AGENT_RUN_MODE=local` 由代码自动强制**（`createEvalLabModule` 注入 spawnEnv，调用方传值也会被覆盖）：harness 以 loopback 免登驱动进程内 HTTP，不对外监听；生产主进程仍 `server` 走 SSO，不受影响。
- **jadx 反编译**沿用既有 `HARMONY_AGENT_JADX_PATH`（缺省 `jadx` 按 PATH 查找；带路径分隔符按仓库根解析）。

### 2.3 部署确认项（P2 验收前逐项确认）

1. **数据根卷容量**：题库 + 报告 + 快照/镜像同卷，确认容量与告警。
2. **生产实际域名/证书**：本地 eval-mcp 的 `EVAL_REMOTE_BASE_URL` 用 origin + appPrefix（如 `https://<生产域名>/xesapp-agent`），HTTPS 证书有效。
3. **mcp_server 运行环境**：镜像内 uv/Python 可用（仓库源码检查依赖）。
4. **播种接线**：配置 `HARMONY_AGENT_EVAL_SEED_DIR` 指向镜像播种层（§2.1/§2.2，入口已接线）；否则卷重建后题库为空、评测无题可跑。
5. **首部署观察一次孤儿对账日志**（T6 遗留观察项）：Linux `/proc` starttime 读取未在 darwin 端到端验证。容器首次部署后重启一次服务，确认 `runs.json` 中 running 记录被记 `interrupted`（error=「服务重启对账：run 被中断」），且**没有误杀**生产进程组（PID 身份守卫：记录与当前 starttime 都可得且一致才补杀；不一致说明 PID 已复用，绝不杀）。
6. **诊断能力在位**：mirror 目录非空、jadx 可用（`EVAL_PRODUCTION_PREFLIGHT=1` 会在每次 run 的 provider 首遍 preflight 显式验证，缺项报错不静默）。

## 3. API 与鉴权用法

挂载点：`/api/eval-lab`（生产完整路径含 appPrefix，如 `https://<生产域名>/xesapp-agent/api/eval-lab`）。

| 方法与路径 | 用途 |
| --- | --- |
| `GET /datasets` | 数据集文件清单（case_count/skipped_count） |
| `GET /datasets/<file>/cases` | 参评题和跳过清单，附文件版本 `ETag` |
| `GET /datasets/<file>/cases/<id>` | 单题全文和状态 `draft`、`expired` 或 `active`，附同一份文件快照的 `ETag` |
| `POST /datasets/<file>/cases` | 新建题目（不带锁仅新建，id 已存在返回 409，不做 upsert）；更新须带 `If-Match` 走 PUT |
| `PUT /datasets/<file>/cases/<id>` | 更新单题；可带 `If-Match: <ETag>` 乐观锁 |
| `DELETE /datasets/<file>/cases/<id>` | 删除单题；可带 `If-Match` |
| `POST /runs` / `GET /runs` / `GET /runs/<id>` / `POST /runs/<id>/cancel` | 触发 / 列表 / 详情（含报告）/ 取消 |
| `GET /badcases` | 默认每会话只返回最近一次失败或模糊反馈。传 `?scope=turn` 按回答列出，问题最多展示 500 字符 |
| `GET /badcases/<conversationId>` | 用 `?message_id=<回答ID>` 取本轮完整题干、原步骤和可选人工根因。找不到指定回答时返回 404 |
| `POST /datasets/<file>/cases/<id>/capture-log-fixtures` | 请求体 `{conversation_id, message_id}` 指定本轮。省略回答 ID 时兼容整会话捕获。草稿和过期题均可捕获 |
| `GET /datasets/<file>/cases/<id>/log-fixtures` | fixture 摘要（full/truncated/dropped 计数 + captured_at）；无 fixture 文件 → `fixtures: null` |

鉴权行为（`runtime/src/auth/middleware.ts` requireIdentity）：

- 带 `Authorization: Bearer <令牌>` 且恒时比较通过 → 以服务端身份放行（仅 eval-lab 前缀）。
- 令牌不匹配/缺失 → **回落原 SSO/local 流程**（网页会话不受影响）；生产 server 模式下无会话即 401。
- `EVAL_SERVICE_TOKEN` 未配置 → 服务令牌通道整体关闭，行为与现状一致。

示例（curl）：

```bash
BASE=https://<生产域名>/xesapp-agent/api/eval-lab
TOKEN=<EVAL_SERVICE_TOKEN>

# 拉题目列表并记录 ETag
curl -si -H "Authorization: Bearer $TOKEN" "$BASE/datasets/seed.yaml/cases"

# 带锁更新（ETag 含引号，原样回传）
curl -X PUT -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -H 'If-Match: "<上一步返回的 ETag>"' \
  -d '{"id":"...","question":"...","gold":{...}}' \
  "$BASE/datasets/seed.yaml/cases/<id>"
# ETag 过期 → 409 {"error":"题目已被他人修改，请重取再改"}
```

## 4. 生产保护机制

- **run 期间推迟快照 GC**：评测会话在独立 scratch 库，GC 的会话使用索引看不到；主进程定时 GC 前查 runManager，有 running run 即整体推迟本轮（日志：`[snapshot-gc] 评测 run 在途，推迟本轮快照 GC`），防止长 run 在用快照被误清。代价：长 run 期间快照配额压力，已拍板接受。
- **孤儿对账 PID 身份守卫**：spawn 时记录子进程 `/proc/<pid>/stat` starttime（第 22 字段，jiffies）写入 `runs.json`；服务重启对账时探活且双方 starttime 一致才 `kill(-pid)`，不一致记 `interrupted` 不杀——容器重启后 PID namespace 重编号/复用天然免疫。开发机（无 /proc）退回现行为。
- **单 run 互斥 / 取消杀进程组**：沿用现有 run 机制；模型网关配额与生产流量共用（已拍板）。

## 5. 本地 eval-mcp 配置与使用

### 5.1 环境变量（本地）

| 变量 | 说明 |
| --- | --- |
| `EVAL_REMOTE_BASE_URL` | 线上 eval-lab 的 origin + appPrefix，如 `https://<生产域名>/xesapp-agent`（client 自动追加 `/api/eval-lab`） |
| `EVAL_SERVICE_TOKEN` | 与生产 `.env-prd` 同值的服务令牌 |

两项缺任一启动即报错。**server 不自动加载 `.env`**：环境变量须经 shell 或 mcp.json 的 `env` 块注入。

### 5.2 Claude Code mcp.json 接法（stdio）

源码直跑（仓库根有 tsx 依赖时）：

> 注：`node --import tsx` 从进程 cwd 解析 tsx——Claude Code 启动 cwd 须为仓库根，否则改用绝对路径 tsx 或下方 build 方式。

```json
{
  "mcpServers": {
    "eval-lab": {
      "command": "node",
      "args": ["--import", "tsx", "/abs/path/HarmonyOS_Agent/eval-mcp/src/server.ts"],
      "env": {
        "EVAL_REMOTE_BASE_URL": "https://<生产域名>/xesapp-agent",
        "EVAL_SERVICE_TOKEN": "<令牌>"
      }
    }
  }
}
```

或先构建再跑（`npm --prefix eval-mcp install && npm --prefix eval-mcp run build`）：

```json
{
  "mcpServers": {
    "eval-lab": {
      "command": "node",
      "args": ["/abs/path/HarmonyOS_Agent/eval-mcp/dist/src/server.js"],
      "env": {
        "EVAL_REMOTE_BASE_URL": "https://<生产域名>/xesapp-agent",
        "EVAL_SERVICE_TOKEN": "<令牌>"
      }
    }
  }
}
```

### 5.3 工具清单（13 个）

| 工具 | 用途 |
| --- | --- |
| `cases_list` | 不带 file 列数据集清单；带 file 列题目（cases/skipped）+ ETag |
| `cases_get` | 按题号读取单题和当前文件的 ETag，包括草稿和过期题 |
| `cases_upsert` | 新建/更新：不带 if_match 仅新建（POST，id 已存在 409，不做 upsert）；更新须带 if_match（ETag）走 PUT 乐观锁，冲突 409 原消息透传 |
| `cases_delete` | 删除题目；可选 if_match 乐观锁 |
| `run_start` | 触发评测（dataset 缺省全目录；case_id 限定单题；repeat 服务端默认 10） |
| `run_status` | 查 run 状态（run/aggregate/attempts） |
| `run_cancel` | 取消运行中的 run |
| `report_get` | 取 run 报告（aggregate 聚合 + attempts 逐遍明细） |
| `badcases_list` | 用 `scope="turn"` 按回答列出失败或模糊反馈，默认按会话列出 |
| `badcase_fetch` | 传清单中的 `conversation_id` 和 `message_id` 取得完整题干和原步骤 |
| `sync_pull` | 全量拉线上题库写本地 YAML 镜像（targetDir 必填，如 `eval/datasets`）；**不含 fixtures**，见 §5.6 |
| `badcase_auto_draft` | 自动草稿：水位对比 → 新 badcase 建占位草稿题（watermarkFile 必填；file 缺省 `badcases.yaml`） |
| `capture_log_fixtures` | 传 `file`、`case_id`、`conversation_id` 和可选的 `message_id` 补捕日志。按轮建题时请带上回答 ID |

### 5.4 sync_pull 与本地 CLI 评测 / git 审计

```
sync_pull(targetDir=eval/datasets)
  → GET 全部数据集 → yaml 重序列化 → 原子写（tmp+rename）本地镜像
  → 只含参评题：草稿/过期题在 skipped 里只有 {id, reason}，不写盘（计数随清单返回）
  → 本地 make agent-eval（全量每题 10 遍）或单题 CLI（见 eval/README.md）
  → 本地 agent git add eval/datasets && git commit（审计留痕，MCP 不碰 git）
```

注意：镜像是语义副本，审计 diff 可能含 yaml 重序列化的格式噪声（非内容变更）。

注意：`sync_pull` **不清理远端已删文件**——只覆盖本次清单里的文件，镜像目录中残留的陈旧 YAML 会被本地全量评测照跑。`targetDir` 宜用专用镜像目录并定期清空（或拉取前清空），勿与其他来源的题库文件混放。

### 5.5 从失败反馈到回归题

1. 人工导入可在网页「导入 badcase」选择回答，或用 `badcases_list(scope="turn")` 和 `badcase_fetch` 读取完整题干。协查反馈归到原回答，同一回答只保留最新的失败或模糊反馈。没有回答标识的旧数据只能取会话最近一条可复现的反馈。
2. 定时任务调用 `badcase_auto_draft`。新题用会话和回答 ID 生成稳定题号，跨日补充根因不会另建一题。自动任务只新建草稿，原排查步骤保存在 `draft_source.trace`。根因占位以「（待人工补」开头，草稿不参评。
3. 网页在未参评清单中点击「打开复核」，核对问题、反馈根因和排查步骤。采用根因和采用正确链路是独立操作。MCP 用 `cases_get` 取回草稿，核对后用原 ETag 作为 `if_match` 更新。若返回 409，请重新打开题目核对差异。
4. 转正时清除草稿来源。网页在没有已有 fixture 时按回答 ID 捕获日志，缺少回答 ID 时跳过。MCP 可用 `capture_log_fixtures` 手动捕获。

保留 `watermarkFile` 及其相邻的 `<watermarkFile>.turns.json`。前者记录最大反馈时间，仍用于无逐轮题号的旧记录。后者仅记录逐轮题号与反馈时间，允许补录旧时间水位之前遗漏的回答和时间相同的回答。首次升级会检查已有题号与旧草稿来源。题目校验失败（HTTP 400）会记录到 `skipped_permanent` 并继续，反馈更新后可重试。网络错误、409、5xx 或详情与清单不一致时停止，不推进导入记录。重试按已有题号去重。

### 5.6 日志 fixture 随题库走（2026-12-10）

日志 fixture 精确回放（用法与 miss 语义见 [`eval/README.md`](../eval/README.md)「日志 fixture 精确回放」节）的存储与同步口径：

- **线上捕获落卷**：fixture 写 `eval/datasets/fixtures/<case-id>.json`。生产 `eval/datasets` 整体软链到持久卷（§2.1），fixtures 子目录随之落卷——线上「badcase 导入 / 存为评测题」自动捕获与 MCP `capture_log_fixtures` 手动补捕都写卷，容器重建不丢；线上 run 直接读卷回放，无需额外配置。
- **播种不含 fixtures**：空卷播种只拷播种层顶层 `.yaml/.yml`（§2.1），`fixtures/` 不在播种范围。卷重建后题库可自动恢复，但 fixture 题会退回「无 fixture」行为（照旧打真 log-mcp，日志已过期的题将查空）——需从 git 审计导出恢复 `eval/datasets/fixtures/`。
- **sync_pull 不含 fixtures**：语义镜像只重序列化题库 YAML，**不拉 fixture 文件**。本地 CLI 评测要回放 fixture 题，须另行同步 `eval/datasets/fixtures/` 目录（git 审计导出或手动拷贝）；缺文件时该题按无 fixture 跑，不报错。此为当前已知边界（§7），如需随 sync_pull 自动拉取可后续加 fixtures 同步端点。
- **git 审计包含 fixtures**：本地 agent 对镜像目录做审计 commit 时，`eval/datasets/fixtures/*.json` 一并纳入（`git add eval/datasets` 天然覆盖）；fixture 文件含源会话日志原文，体积可观（单题可达数百 KB），属预期。
- **捕获依赖线上观测**：捕获端点读生产会话的 trace/offload 数据（数据根卷），并要求生产 log-mcp 在线抓 inputSchema 快照；观测目录不存在报 404、schema 抓取失败报 500（不静默降级）。捕获本身只读本地 trace 文件，**不会重新查询已过保留期的线上日志**——只要源会话 trace 还在本地/卷上，就能把当时查到的真实日志抢救成 fixture。
- **把本地多留存的 fixture 合入生产持久卷**：git 里的 `eval/datasets/fixtures/*.json` 不会随 `sync_pull` 或空卷播种自动进生产卷。合入时用**不覆盖**方式增量拷入持久卷（`cp -n` 或 `rsync --ignore-existing`），避免覆盖生产上新抓的 fixture；拷完可用 `npm --prefix eval run audit-log-fixtures` 在对应环境校验回放。
- **生产侧补抓本机无 trace 的题**：单题补抓走正式端点 `POST /api/eval-lab/datasets/seed.yaml/cases/<caseId>/capture-log-fixtures`，请求体 `{"conversation_id": "<源会话conv-id>", "message_id": "<可选，限定某一轮助手消息>"}`（挂载前缀按部署 `appPrefix` + `/api/eval-lab`，带鉴权 token/SSO 会话）。批量从生产 DB + trace 目录并集留存可执行 `npm --prefix eval run retain-log-fixtures -- --db <dataRoot>/mastra/runtime.db --datasets <datasetsDir>`（默认只写还没有 fixture 的题，内存回放自检失败不落盘）。当前 `seed.yaml` 待生产补抓的 3 个题号：`case-20261209-1d7220e7f7`、`case-20261209-955e7b996a`、`case-20261209-2956fcb6fe`（若已在线上补抓，运行 `retain-log-fixtures` 会自动跳过已有文件）。

## 6. 验收清单（照设计 §7 分期展开）

### P1 单副本通道（卷化 + 服务令牌 + 乐观锁）

1. 生产 `.env-prd` 配 `EVAL_SERVICE_TOKEN` 并重启；确认 `eval/datasets`、`eval/reports` 软链指向持久卷。
2. 本地带令牌 `GET /datasets` → 200 返回文件清单。
3. 无令牌、无 SSO 会话请求同一端点 → 401。
4. `GET /datasets/<file>/cases` 记录 ETag → 带 `If-Match` PUT 改题 → 200；再 GET（或刷新线上网页）确认**即时生效**（单副本）。
5. 用第 4 步的旧 ETag 再 PUT → 409「题目已被他人修改，请重取再改」。
6. 错误令牌 → 回落 SSO 失败 401（网页带会话仍正常）。

### P2 线上评测（镜像清单 + RUN_MODE/GC/preflight）

1. 逐项核对 §2.1 Dockerfile 清单与 §2.3 确认项（含播种接线、mcp_server 环境）。
2. `EVAL_PRODUCTION_PREFLIGHT=1`；线上网页或 `POST /runs`（`case_id` 限定单题、`repeat=10`）触发单题 ×10。
3. preflight 通过（默认检查 `仓库镜像目录`、`log-mcp`、`judge 端点（qwen4-max）`；`EVAL_PRODUCTION_PREFLIGHT=1` 时另含 `生产能力：镜像内容`、`生产能力：jadx 反编译`；不再检查知识库/知识 MCP）。缺项时 run 显式报错（生产缺口项报「生产能力缺项」），不静默硬跑。
4. `GET /runs/<id>` 至 completed；报告落卷：持久卷上 `eval/reports/runs.json` 与 `eval/reports/<runId>.json` 存在；**重启容器后报告仍可查**。
5. 与本地同题分数可比：本地 `make agent-eval`（或单题 CLI）跑同一题，对比成功率/幻觉率/判定分布口径一致（能力在位是前提）。
6. run 期间观察主进程日志出现 `[snapshot-gc] 评测 run 在途，推迟本轮快照 GC`（若恰逢 GC 定时触发）。
7. 首部署重启一次服务，观察孤儿对账：running 记录记 interrupted、无误杀（§2.3 第 5 项）。

### P3 eval-mcp + 闭环

1. 本地配 §5.1 两变量 + mcp.json；Claude Code 中可见 13 个工具。
2. 一条链路跑通：`badcases_list` 列线上 badcase → `badcase_fetch` 取详情 → 导入建题（`cases_upsert`，gold 人工确认）→ `run_start` 评测 → `report_get` 查报告。
3. `sync_pull(targetDir=eval/datasets)` → 本地 `make agent-eval` 跑通（镜像只含参评题）。
4. 审计留痕：本地 agent 对镜像目录 git commit，历史可追溯。
5. 自动草稿：`badcase_auto_draft` 首跑建占位草稿（「（待人工补」不参评）→ 人工补 gold → 自动恢复参评；再跑水位不重复建题。
6. 毒丸隔离：构造一条校验类 400 badcase（如空题干），确认记入 `skipped_permanent`、水位越过、后续 badcase 照常建草稿。

## 7. 已知边界与遗留项

- **播种接线（已完成）**：生产入口 app.ts 已接线，经 `HARMONY_AGENT_EVAL_SEED_DIR` 传 `seedDir`（见 §2.1/§2.2），部署时配置该变量指向镜像播种层即可。
- **镜像格式噪声**：sync_pull 为 yaml 重序列化语义副本，审计 diff 含格式差异；如需逐字节审计可后续加原始字节端点。
- **清单截断口径**：`badcases_list`/网页清单的 question 是 500 字符展示值；导入建题必须走 `badcase_fetch` 详情（全文不截断）。
- **改题 id 不支持**：带 if_match 的 `cases_upsert` 用 `case.id` 拼 PUT 路径 `/cases/<id>`——body 里换新 id 会请求到不存在的新 id（404），并不会重命名原题；改 id 需删旧建新（`cases_delete` + 无锁 POST）。
- 旧日期题号优先按草稿来源匹配。如果缺失来源，只能匹配同会话中唯一且未截断的相同题干。歧义、长题或题干已改写时可能生成待人工核对的重复草稿，原题保持不变。
- **配额共用**：评测与生产流量共用模型网关配额；单 run 互斥沿用，长 run 期间 GC 推迟带来快照配额压力（已拍板接受）。
- **fixture 不随 sync_pull/播种走**（2026-12-10）：`sync_pull` 只镜像题库 YAML，播种层只拷顶层 yaml——`eval/datasets/fixtures/` 须靠 git 审计导出或手动拷贝同步（§5.6）；缺 fixture 文件的题按无 fixture 行为跑（打真 log-mcp），不报错。
- **令牌管理**：不进 git；轮换 = 改生产 env 重启 + 同步更新本地 eval-mcp 配置。
