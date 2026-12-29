# Troubleshoot Odyssey

面向 HarmonyOS、iOS 和 Android 客户端问题的证据驱动诊断工作台。用户只需描述问题、版本和端信息；Runtime 会按提示词与已确认的日志事实动态绑定对应版本的只读源码快照，并生成可复核的诊断报告。

```text
React/Vite 网页 -> Mastra + Hono runtime -> 只读 MCP 能力 -> 模型供应商
                                      |
                                      +-> LibSQL 产品数据与证据状态
```

诊断能力只读，不修改业务仓库，也不执行任意 Shell 命令、构建、设备操作或 DevEco CLI。源码来自版本登记表对应的 GitLab archive，Runtime 校验登记的 commit 后在自己的数据目录物化快照，不要求用户登记仓库、选择分支或提供本地工作区。

## 使用调查工作台

描述现象后，可以补充时间、端和版本。每轮回答保留当时的调查范围。正文里的短编号会展开本轮对应的日志、源码位置或协查记录。点「复制交接摘要」可带走提问、结论、关键引用和下一步。历史会话仍可阅读。

如需纠正已绑定的版本，可单独发一条「实际版本是 9.4.6」。同端明确改版时会重新取证。比较不同版本或平台时请直接说明对比目标。已定位和可能定位必须有可用的工具观测，校验失败时会提示继续核实。证据引用的有效性和因果判断的正确性仍需分别复核。

[当前架构](docs/ARCHITECTURE.md) · [Ontology 模块](docs/ontology-modules.md) · [源码快照](docs/source-snapshots.md) · [评测与案例](docs/evaluation.md) · [Agent 开发规范](AGENT_DEV_GUIDE.md)

## 功能

- 多轮对话和 SSE 流式回复；单进程 runtime 的中断状态修复与重启续聊已通过自动化和生产冒烟验证，多进程并发准入尚不支持。
- 证据账本：正向根因只能引用本轮或历史工具实际观测到的源码/日志证据；绑定固定快照时，源码证据还携带 `repository_id + resolved_commit + path`，避免跨版本混用。
- Ontology × AST 模块取证主干：内置 **22 个业务模块 Ontology**（`route-tables/modules/*.yaml` 合并入 `route-tables/current.yaml`，模块清单见 [`docs/ontology-modules.md`](docs/ontology-modules.md)），模块与非模块统一走 `ontology_map`（AST 方法菜单/页面流转图）与 `ontology_read`（按方法名取完整方法体与 `ev-ID`）。
- 识图/识视频与认页面：输入框支持选图/粘贴/拖拽上传静态图片（PNG/JPEG/WebP，禁动图）或录屏（MP4/MOV/WebM；浏览器本地抽 ≤12 个带时间戳关键帧，首尾与画面突变帧优先，不上传原视频），帧/图片字节存 COS、本地只存小元数据，模型直接看图作答，并可用 `match_page_candidates` 按界面文字线索匹配三端候选页面、`read_uploaded_image` 重看单帧/图片；持久化历史只存图片文本标记，预签名 URL 仅在单次出站模型请求前临时替换（详见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) 5.1 节）。
- 声明式 `skills/*/SKILL.md` 仅保留 4 个外部工具手册型 Skill（`query-platform-logs`、`lookup-learner-profile`、`get-simulation-login-token`、`escalate-compass`）；流程编排型 5 个 Skill、非 Ontology 对照臂开关（`sourceScopeRouting` 等）、旧候选附加与源码导航规划均已物理删除，非源码排查轮保留轻量 `InvestigationHintCapability` 提示。
- 本地 Markdown 知识库与 Knowledge MCP 已移除；服务端或跨域知识问题通过 Compass A2A 对端 Agent 协查。案例归档（`knowledge-cases/`）与案例上的 `knowledge_entry` 统计标签保留。
- 动态源码绑定：显式完整版本按 `packageGitInfo` 打包接口精确 commit 优先、`version-registry/` 与发布 tag 回退；未提供版本时默认绑该产品线当前最新 Release 包（接口实时最新优先，接口不可用时取登记表最新已登记版本），两段版本 `7.106` 取 `7.106.*` 最新小版本，未指明端形态默认手机 `phone`（不再因手机/平板并存报形态歧义），所有默认版本假设都会写入 `source_limitations` 标注非现场精确确认。
- 正式支持 DeepSeek `deepseek-flash`；同时保留 OpenAI、通义千问、Moonshot/Kimi、智谱 GLM、火山方舟/豆包及 OpenAI-compatible 配置入口作为实验/未验收选项。可配置不等于正式支持；评估入口和口径见 [`docs/evaluation.md`](docs/evaluation.md)。
- 会话、动态快照和证据状态保存在 runtime 的 LibSQL；旧仓库登记表仅供一次性迁移读取，不参与当前源码选择。模型配置仍保存在 owner-only 的 `.data/model-config.json`，旧 `.data` JSON 可通过迁移命令导入。
- 知音楼网页 SSO：未登录不可用业务 API；应用挂在 `/xesapp-agent` 前缀下。设计见 [`spec/sso-login-design.md`](spec/sso-login-design.md)。
- 统一外部全栈 Agent（覆盖本项目前端、H5 和服务端）通过 Compass A2A Agent Slot 接入；诊断链路为单 loop：模型自主决定排查路径，`consult_compass` 是模型可见工具（预算 4 次/轮），完成态协查结论登记为 `kind=external` 正式观测，与本地观测同级引用。接入契约见 [`spec/compass-a2a-integration.md`](spec/compass-a2a-integration.md)，当前架构决策见 [`docs/decisions/0001-current-decisions.md`](docs/decisions/0001-current-decisions.md)。
- 客户端只有一个统一的 `DiagnosisAgent`，源码取证统一走 **Ontology × AST 主干**（`ontology_map` 查方法菜单、`ontology_read` 按符号读源码，模块与非模块同一主路径）；HarmonyOS、iOS 和 Android 通过版本快照与物理端文件识别适配差异，Skill 仅用于日志/取人等外部工具操作手册；服务端或专项 Agent 通过 A2A Agent Slot 接入，Compass 是首个具体实例。
- 当前架构图（Mermaid）见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。
- 使用统计（独立模块）：页面 `/xesapp-agent/usage`，API `/xesapp-agent/api/usage/stats`。配置 `HARMONY_AGENT_USAGE_DIGEST_GROUP_ID` 后，每天 9:40（可改）向指定群推送昨日 markdown 日报：标题「问题排查助手每日使用统计(YYYY-MM-DD)」，正文为姓名 / 工号 / 使用次数表格（按次数降序；无姓名则姓名列用工号）。

## 技术栈

| 层 | 技术 |
| --- | --- |
| Agent 与策略 | Mastra 1.81、TypeScript、Zod |
| HTTP 与流式协议 | Hono、AG-UI 兼容 SSE |
| 数据 | LibSQL、`@mastra/libsql` |
| 能力协议 | MCP、`@mastra/mcp`、Python FastMCP 服务 |
| 网页 | React 19、TypeScript、Vite |

产品 Agent 与 HTTP runtime 由 `runtime/` 承载（单 loop 去编排化架构）；旧 Python Agent/FastAPI 参考栈已于 2026-11-17 删除。当前架构见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)，全部有效文档的入口见 [`docs/README.md`](docs/README.md)。

## 环境要求

- Node.js `>=22.13.0`
- npm
- Python `>=3.11` 和 uv：Mastra runtime 通过它启动 `mcp_server/` MCP 能力；仅运行网页/API 不需要 MCP，但仓库代码检查依赖 Python/uv

## 启动网页（开发模式）

在项目根目录执行：

```bash
make setup
cp .env.example .env
```

`make setup` 会一次安装 MCP、网页和 Mastra runtime 的依赖；如果只需要先打开网页/API，可分别执行 `npm --prefix web install` 和 `npm --prefix runtime ci`，不启动 MCP 时不要求 Python/uv。

编辑 `.env`。本地开发建议 `HARMONY_AGENT_RUN_MODE=local`（免 SSO）；线上 `.env-prd` 使用 `server` 走知音楼 SSO。例如：

```dotenv
HARMONY_AGENT_MODE=model
HARMONY_AGENT_MODEL=deepseek:deepseek-flash
DEEPSEEK_API_KEY=your-api-key

# 本地免登；线上改为 server
HARMONY_AGENT_RUN_MODE=local
# 知音楼 SSO（PUBLIC_BASE_URL 只写 origin，不含 /xesapp-agent；server 模式必填）
HARMONY_AGENT_PUBLIC_BASE_URL=https://127.0.0.1:5174
HARMONY_AGENT_APP_PREFIX=/xesapp-agent
HARMONY_AGENT_SSO_BASE_URL=https://sso.zhiyinlou.com
HARMONY_AGENT_SSO_APP_ID=your-app-id
HARMONY_AGENT_SSO_APP_KEY=your-app-key
```

本地 SSO 回调需要 HTTPS。用 mkcert 生成证书后，在 `web/.env.local`（不入库）配置：

```dotenv
VITE_DEV_HTTPS_CERT=../.certs/local.pem
VITE_DEV_HTTPS_KEY=../.certs/local-key.pem
VITE_API_PROXY_TARGET=http://127.0.0.1:8000
```

```bash
mkcert -install
mkdir -p .certs
mkcert -cert-file .certs/local.pem -key-file .certs/local-key.pem 127.0.0.1 localhost
```

平台登记回调：`{PUBLIC_BASE_URL}/xesapp-agent/auth/sso/callback`；退出回跳建议白名单：`{PUBLIC_BASE_URL}/xesapp-agent/?auth=logged-out`。

然后打开两个终端：

```bash
# 终端一：Mastra runtime（:8000）+ 独立 log-mcp（:8766，后台）
make dev-api

# 终端二：Vite 网页，默认 https://127.0.0.1:5174（配置了证书时）
make dev-web
```

`make dev-api` 会先后台启动 `log-mcp`（默认走 `LOG_MCP_ENV=test` 测试网关），再前台跑 Agent；两者互不影响。单独启停 log-mcp：`make dev-log-mcp` / `make stop-log-mcp`。本地 `make dev-log-mcp` / `make start` 默认 `LOG_MCP_ENV=test`（不会被 `.env` 里的 prod 偷改），连生产日志网关须显式传参（`make dev-log-mcp LOG_MCP_ENV=prod` 或部署环境导出 `LOG_MCP_ENV=prod` 环境变量）；注意外部容器入口若在部署仓库直接调 `uv run start`，生产部署须显式设置 `LOG_MCP_ENV=prod`。调用日志按轮次写入 `.data/log-mcp/logs/log-mcp-round-YYYY-MM-DD_HH-MM-SS.log`（一轮问答一个文件，文件名即该轮开始时刻，按名字排序就是轮次先后；进程启停等无轮次日志写 `log-mcp-YYYY-MM-DD_HH-MM-SS.log`）。

浏览器访问 `https://127.0.0.1:5174/xesapp-agent/`。Vite 会把 `/xesapp-agent/api` 与 `/xesapp-agent/auth` 代理到 `127.0.0.1:8000`。`RUN_MODE=local` 时无需企业登录即可进入工作台；`server` 且未配置 SSO 时页面会提示登录配置未完成。没有模型配置时进入工作台后发送诊断消息会返回配置提示。未安装 Python/uv 时，Mastra API 仍可启动；仓库代码检查不可用；log-mcp 启动失败只告警，不阻塞 Agent。

停止服务时，在对应终端按 `Ctrl+C`（会顺带 `stop` log-mcp）。

## 启动项目（生产模式）

构建网页和 runtime，并由一个 Mastra 进程同时提供网页与 API：

```bash
make start
```

访问 `http://127.0.0.1:8000/xesapp-agent/`（生产环境请把 `HARMONY_AGENT_PUBLIC_BASE_URL` 配成实际 HTTPS origin）。也可以分步执行：

```bash
make build
HARMONY_MASTRA_SERVE_WEB=true npm --prefix runtime start
```

## 第一次使用

1. 本地开发设 `HARMONY_AGENT_RUN_MODE=local` 时免登录直接进入工作台；`server` 模式用企业账号完成知音楼 SSO 登录。
2. 在模型设置中配置供应商、模型和 API Key，或在 `.env` 中配置环境变量。
3. 新建会话后直接输入问题和已知 hilog/代码片段，无需预选平台、产品线、仓库或版本；Runtime 会结合提示词和已关联的日志观测确定源码范围（缺版本默认当前最新包，未指明端形态默认手机）。
4. 需要检查代码时，Runtime 优先按 `packageGitInfo` 打包接口精确 commit（回退 `version-registry/` 与发布 tag）绑定固定 commit 快照；已缓存的精确本地快照可直接复用，首次下载/物化远端快照需要有效的 `HARMONY_AGENT_GITLAB_TOKEN`（或本地已配置 git mirror）。
   - 可选预热：`make bootstrap-sources` 把 `code-index/sources.json` 全部版本窗的壳与组件快照一次性物化到运行时缓存（默认 `<data-root>/workspaces`），避免每个版本的首次诊断现等 GitLab 下载；幂等，版本登记更新后可重跑。不预热也能正常用。
5. 等待工具步骤完成。报告会显示结论、证据原文、来源位置、已排除项和缺少的信息。

## 配置

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `HARMONY_AGENT_MAX_CONCURRENT_RUNS` | 4 | 单实例前台诊断上限 |
| `HARMONY_AGENT_MAX_CONCURRENT_FOLLOWUPS` | 4 | 同一实例的后台协查上限，设为 0 可关闭后台协查 |
| `HARMONY_AGENT_INVESTIGATION_MAX_REMOTE_CALLS` | 4 | 每轮同步与后台协查共用的次数上限 |
| `HARMONY_MASTRA_HOST` | `127.0.0.1` | 监听地址 |
| `HARMONY_MASTRA_PORT` | `8000` | API/网页端口 |
| `HARMONY_MASTRA_SERVE_WEB` | `false` | 是否托管 `web/dist` |
| `HARMONY_AGENT_CORS_ORIGINS` | 本地 Vite 的 5173/5174 地址 | 允许跨源访问的来源，逗号分隔 |
| `VITE_API_PROXY_TARGET` | `http://127.0.0.1:8000` | Vite 开发服务器转发 `/api` 的 runtime 地址 |
| `HARMONY_AGENT_DATA_ROOT` | `<项目根>/.data` | 统一数据根；派生 LibSQL、snapshot、模型配置与知识归档。容器设为 `/data/troubleshoot-odyssey` 并挂持久卷（见 [`spec/data-root-persistence.md`](spec/data-root-persistence.md)） |
| `HARMONY_MASTRA_DATA_DIR` | `<data-root>/mastra` | LibSQL 数据目录；设置后优先于数据根 |
| `HARMONY_MASTRA_DATABASE_URL` | `file:<data-dir>/runtime.db` | 自定义 LibSQL URL |
| `HARMONY_MASTRA_WEB_DIST` | `web/dist` | 生产静态网页目录 |
| `HARMONY_MASTRA_PROJECT_ROOT` | 仓库根目录 | MCP 项目根目录 |
| `HARMONY_MASTRA_MCP_COMMAND` | `uv` | 启动 Python MCP 的命令 |
| `HARMONY_AGENT_CODE_INDEX_COMMAND` | 空 | 可选 codebase-memory-mcp 可执行文件路径；只由 Repository MCP 内部调用，不直接暴露给模型 |
| `HARMONY_AGENT_CODE_INDEX_CACHE` | `.data/codebase-memory` | 代码索引缓存目录，按快照复用的派生产物 |
| `HARMONY_AGENT_CODE_INDEX_TRANSPORT` | `stdio` | 配置索引命令后，按快照复用私有引擎进程。仅支持单次命令的包装脚本可选择 `cli` |
| `HARMONY_AGENT_CODE_INDEX_MODE` | `fast` | `fast` 需配置外部命令，留空时关闭。选 `builtin` 使用内置 Tree-sitter 索引，忽略外部命令 |
| `HARMONY_AGENT_CODE_INDEX_TIMEOUT_SECONDS` | `90` | 单次索引或查询的超时，范围 5–600 秒。CBM 首次调用包含两个操作 |
| `HARMONY_MASTRA_SKILLS_DIR` | `skills` | Skill Markdown 目录 |
| `HARMONY_MASTRA_SNAPSHOT_DIR` | `<data-root>/workspaces` | 版本登记表选中的 GitLab archive 快照目录 |
| `HARMONY_AGENT_VERSION_REGISTRY_ROOT` | `version-registry` | 多端版本登记表根目录；只加载 `verified: true` 的精确 commit 映射 |
| `HARMONY_AGENT_DIST_INDEX_FILE` | `dist-index/release-index.json.gz` | 分发平台 Release 包索引（仓库内置 gzip 产物，随镜像分发）；未登记版本的旁证来源，文件缺失时降级为无索引 |
| `HARMONY_AGENT_GITLAB_BASE_URL` | `https://git.100tal.com` | 版本快照 GitLab API 地址 |
| `HARMONY_AGENT_GITLAB_TOKEN` | 空（回退读 `ANALYSIS_GIT_TOKEN`） | GitLab API 只读 token；为空时只复用已有精确快照或本地 mirror，禁止提交到仓库 |
| `HARMONY_AGENT_PACKAGE_GIT_SECRET` | 空 | 打包记录接口 `packageGitInfo` 签名密钥；非空才启用组件精确 commit 优先链与“未给版本查接口实时最新包”（基地址 `HARMONY_AGENT_PACKAGE_GIT_BASE_URL` 默认 `https://store.speiyou.com`） |
| `HARMONY_AGENT_MIRROR_DIR` | 空 | 本地 git mirror 目录；配置后优先从 mirror 物化 worktree 快照，失败再回退 GitLab archive |
| `HARMONY_AGENT_SNAPSHOT_GC_ENABLED` 等 | `true` | 快照缓存清理（`HARMONY_AGENT_SNAPSHOT_GC_INTERVAL_HOURS` 默认 `6`、`PROTECT_HOURS` 默认 `72`，多仓/单仓/派生配额默认 4096/6144/2048 MB） |
| `LOG_MCP_CLIENT_TIMEOUT_MS` | `60000` | Runtime 调用 log-mcp 的客户端超时（区别于 log-mcp 服务端 `LOG_MCP_TIMEOUT_MS` 默认 `30000`） |
| `HARMONY_AGENT_GITLAB_TIMEOUT_MS` | `180000` | GitLab commit/archive 请求超时（聚合组件仓快照实测 ~87s，默认 3 分钟留余量） |
| `HARMONY_AGENT_KNOWLEDGE_CASES_DIR` | `<data-root>/knowledge-cases` | 终态诊断案例归档目录（沿用历史目录名）；设置后优先于数据根 |
| `HARMONY_AGENT_MODEL` | `deepseek:deepseek-flash` | 环境模式使用的正式支持模型；其他 provider/model 仍可配置但处于实验或未验收状态 |
| `HARMONY_AGENT_MODEL_CONFIG_FILE` | `<data-root>/model-config.json` | 本地模型配置文件；设置后优先于数据根 |
| `HARMONY_AGENT_RUN_MODE` | `server` | `local` 本机免登；`server` 走知音楼 SSO（生产必须） |
| `HARMONY_AGENT_PUBLIC_BASE_URL` | 空 | 浏览器 origin（不含 `/xesapp-agent`）；SSO 与 CSRF Origin 校验依赖它 |
| `HARMONY_AGENT_APP_PREFIX` | `/xesapp-agent` | 应用 path 前缀 |
| `HARMONY_AGENT_SSO_BASE_URL` | 空 | 知音楼 SSO 网关，如 `https://sso.zhiyinlou.com` |
| `HARMONY_AGENT_SSO_APP_ID` | 空 | 平台下发的应用 ID |
| `HARMONY_AGENT_SSO_APP_KEY` | 空 | 平台下发的应用密钥（禁止提交仓库） |
| `HARMONY_AGENT_MASTRA_OBSERVABILITY_CONSOLE` | `true` | Mastra 观测开关；默认按会话写入精简 JSON（见下），终端不刷 span。设 `false` 关闭 |
| `HARMONY_AGENT_MASTRA_OBSERVABILITY_DIR` | `<data-dir>/observability` | 观测文件根目录；按 `conversations/<年月日>_<时分秒>_<会话ID>/` 存放 |
| `HARMONY_AGENT_MASTRA_OBSERVABILITY_PREVIEW_CHARS` | `0` | 观测正文最大字符数；`0` 表示尽量全文（硬顶约 2MB/字段）；需要截断时再设正整数 |
| `HARMONY_AGENT_UCENTER_BASE_URL` | `https://ucenter-one-inner.speiyou.cn` | 学员档案查询（lookup_learner）内网服务 |
| `HARMONY_AGENT_UCENTER_TIMEOUT_MS` | `10000` | 学员档案查询超时 |
| `HARMONY_AGENT_USAGE_DIGEST_GROUP_ID` | 空 | 使用统计日报目标群；**空则不推送**。页面 `/xesapp-agent/usage`，API `/xesapp-agent/api/usage/stats` |
| `HARMONY_AGENT_USAGE_DIGEST_CRON` | `40 9 * * *` | 日报定时（仅支持 `分 时 * * *`） |
| `HARMONY_AGENT_USAGE_DIGEST_TZ` | `Asia/Shanghai` | 日报时区（推昨日） |
| `HARMONY_AGENT_USAGE_DIGEST_LINK_PIC` | 空 | 知音楼 link 封面图；空则用内置占位图 |
| `LOG_MCP_*` | 见 `.env.example` | 独立日志查询 MCP（`log-mcp/`，默认 `:8766`）；与 Agent Node 互不影响。配置只认根目录 `.env`，调用日志按轮次写入 `<data>/log-mcp/logs/log-mcp-round-YYYY-MM-DD_HH-MM-SS.log`（一轮问答一个文件，秒级粒度）。说明见 [`log-mcp/README.md`](log-mcp/README.md) |
| `EVAL_SERVICE_TOKEN` | 空 | eval-lab API 服务令牌（`Authorization: Bearer`，恒时比较，仅 `/api/eval-lab/*` 生效）；**空 = 通道关闭**，与 SSO 会话任一通过即放行。生产 `.env-prd` 配置，本地 eval-mcp 用同值；部署与使用见 [`docs/eval-online-deployment.md`](docs/eval-online-deployment.md) |
| `EVAL_PRODUCTION_PREFLIGHT` | 空 | 设 `1` 时评测 preflight 追加生产能力检查（镜像目录非空、jadx 在位），缺项显式报「生产能力缺项」；线上容器评测必设 |

网页设置写入 `<data-root>/model-config.json`（默认 `.data/model-config.json`），文件权限为 `0600`。容器部署见 [`spec/data-root-persistence.md`](spec/data-root-persistence.md)：只设 `HARMONY_AGENT_DATA_ROOT=/data/troubleshoot-odyssey`，由平台挂卷，勿再写相对 `.data/...` 单项。runtime 会在应用管理的会话、报告、工具摘要、SSE 和评测产物边界脱敏已配置的 API Key。默认开启官方 Mastra Observability（`Observability` + `SensitiveDataFilter`），并由按会话落盘的 exporter 写入可读 JSON：`.data/mastra/observability/conversations/<年月日>_<时分秒>_<会话ID>/traces/*.json`（另有 `manifest.jsonl` 索引；目录名里的时刻是**会话创建时刻**，同一会话多轮 trace 落同一目录，字典序即会话先后顺序；启动时会把历史的 `<日期>_<会话ID>` 旧目录自动升级成新命名）。文件按「用户输入 → steps[]（每轮模型话术 + 工具入出参）→ 最终回答」组织；`processor_run` / `mapping` / `model_chunk` 视为噪音丢弃。终端默认安静（`logger: false`）。不改 knowledge JSONL/cases。需要关闭时设 `HARMONY_AGENT_MASTRA_OBSERVABILITY_CONSOLE=false`。应用异常和 CLI 错误会经过脱敏。第三方 provider 库及部署采集日志仍需在目标环境验证。环境变量配置优先于本地文件配置。模型设置中禁用模型后，聊天恢复为未配置状态。

诊断轮不挂载知识 MCP（Knowledge MCP 已删除），聊天取证依赖源码（含 Ontology×AST）、日志与 Compass 协查。源码 MCP 只按当前会话动态解析出的固定 archive 快照启动；源码检查需要 Python/uv 已安装，并已通过 `make setup` 安装 `mcp_server/` 依赖。

Repository MCP 底层仍可按需保留图索引后端（供内部 AST 菜单与独立 MCP 使用；旧非 Ontology 对照臂已物理删除），但 **DiagnosisAgent 模型可见工具面统一收敛到 Ontology × AST 主干**：`ontology_map` 返回 AST 方法区间与 URL 字面量菜单、`ontology_read` 按 `symbols`/`pages`/行区间读取完整源码并返回真实读页 `ev-ID`；`search_project_text` 与 `read_project_file` 仅作纯定位/直读兜底，不做 `allowed_files` 白名单收窄或结果过滤。模型面不再暴露 `search_code_symbols`/`get_code_outline`/`trace_code_path`、`search_code_index` 目录与内部 `get_symbol_menu`/`snapshot_file_index`。

以下表是底层索引/图引擎配置（供 `get_symbol_menu` 等内部能力或独立 MCP 使用，**Ontology 主干下模型不直接调用这些图工具或 `search_code_index`**）：

| 使用方式 | Runtime 配置 | 范围与存储 |
| --- | --- | --- |
| 默认文本检索 | `fast` 且命令为空 | 不启动图索引 |
| 内置 Tree-sitter | `HARMONY_AGENT_CODE_INDEX_MODE=builtin` | 在 Repository MCP 进程内按需解析 `.ts` 和 `.ets`，无需 CBM。ArkUI 组件需要[可选 ArkTS 扩展](mcp_server/README.md#optional-arkts-navigation)。其他文件继续用文本检索 |
| 外部 CBM 0.12.1 | `fast` 且设置 `HARMONY_AGENT_CODE_INDEX_COMMAND=/absolute/path/to/codebase-memory-mcp` | 以允许的源码副本建图。`.data/codebase-memory` 下的 `source-views/` 和 `engine/` 可清理重建，容器可挂载持久卷 |

修改配置后重启 Runtime。两种后端均在绑定快照内工作，排除已知依赖目录、符号链接和超大文件。检测到内容指纹变化时拒绝复用旧图。当前架构与护栏边界见[当前架构](docs/ARCHITECTURE.md)。

学员档案：配置 `HARMONY_AGENT_UCENTER_BASE_URL` 后挂载 `lookup_learner`（按学员编号查 uid/姓名/年级等）。仅确认学员信息时走 Skill `lookup-learner-profile`：有编号先查档案再查近 3 天登录线索，仅 uid 则直接查 log-mcp，输出 `判定：信息查询` 模板，不走故障排查。远程日志由独立 `log-mcp` 提供，Runtime 每轮经 HTTP 挂入工具会话（连不上则本轮降级）。

## 动态源码快照

源码流程是：

```text
用户提示词 -> 解析端/形态/版本 -> packageGitInfo 接口精确 commit 优先（version-registry / 发布 tag 回退） -> 固定快照与组件子目录物化 -> Ontology × AST 只读检查
```

版本登记表使用 `version-registry/<platform>/<product-line>.yaml`，Runtime 启动时加载并只接受 `verified: true` 的 commit。Web 新建会话不要求预选端、仓库或版本：Runtime 先读取用户提示词中的显式平台、产品线、形态、版本和构建；产品线未写出时默认学而思（用户说明学家云时按学家云）。未提供版本时默认绑该产品线当前最新 Release 包（优先 `packageGitInfo` 打包接口实时返回的最新包并取其精确 commit，接口不可用时取登记表最新已登记版本；未指明端形态默认手机 `phone` 7.x 线，明确平板/HD 走 `pad` 5.x 线，并在 `source_limitations` 注明默认版本非现场精确确认）；只给 `7.106` 两段版本时自动取该系列最新已登记小版本（不再补零成 `7.106.0`）；上下文不足或真冲突时不静默猜测，不在用户发送消息时直接返回版本错误。物化时鸿蒙 monorepo 直接用壳快照（壳根即源码根），iOS 组件整仓挂到 `components/<Pod名>/`（以壳内 `Podfile.lock`/`Podfile` 解析为准），安卓组件按模块逐个挂载到 `components/<模块>/`（`source_subdir` 只复制该模块子目录到 `components/<模块>/<模块>/...`，mono-repo 不同模块不同 commit 不串版本；同 commit 共享底层快照缓存；挂 H5 重组同样保留子目录规则），壳 `app/` 目录保持在组合工作区根 `app/` 下。鸿蒙精确版本未登记时会查询同仓精确版本 tag（如 `7.105.0`），按返回的固定 commit 下载快照；查询或下载失败时保留实际错误，不改绑其它版本。安卓未登记版本按 `V版本-构建号-类型` 查询发布 tag；没有构建号时选同版本最新构建并注明现场构建尚未确认，手机/平板按实际命中消歧。旧会话中版本不匹配的鸿蒙或安卓对照快照会在下一轮重试精确绑定。iOS 精确版本未登记时也会查询同仓发布 tag；主工程下载后自动解析 Podfile.lock / Podfile，并按组件自身的 tag/commit 挂载 components/<组件名>，不要求包名或完整构建号。没有锁文件的声明版本仅供源码对照，缺失组件逐项记录，已成功的源码继续可用；规则详见 [`version-registry/README.md`](version-registry/README.md)。Web 在源码准备前建立流式连接并持续发送心跳。会话一旦绑定固定 commit，后续不会被远端分支变化影响。版本解析细则见 [`version-registry/README.md`](version-registry/README.md) 与 [`docs/source-snapshots.md`](docs/source-snapshots.md)。

## 数据迁移

```bash
npm --prefix runtime run migrate -- --mode dry-run
npm --prefix runtime run migrate -- --mode apply
npm --prefix runtime run migrate -- --mode rollback --migration-id <id>
```

迁移会创建备份、保留旧 JSON、不覆盖已发生变化的目标记录，并支持重复执行返回 `no_op`。完整步骤见 [`docs/operations.md`](docs/operations.md)。

## 验证

```bash
make test-runtime
make test-mcp
make lint
make build
```

默认离线测试不会访问模型供应商。`make live-eval` 使用 Mastra runtime 与当前配置的真实模型运行固定诊断数据集，结果逐轮写入 `.data/evals/latest.json`；需要有效模型凭据，调用可能产生费用。provider 明确报告额度耗尽时，评测会停止后续请求，并在产物中记录 `complete: false` 和停止原因。评测指标口径见 [`docs/evaluation.md`](docs/evaluation.md)。

人工复核诊断案例可运行 `npm --prefix runtime run cases -- --help` 查看命令；案例默认保存在 `<data-root>/knowledge-cases/`。确认根因必须关联报告里实际观察到的源码或日志证据；`cases link CASE --name ID` 可在已确认案例上写入 `knowledge_entry` 标签供统计（不校验本地知识库文件）。流程说明见 [`docs/evaluation.md`](docs/evaluation.md)。

## 常见启动问题

- `uv: command not found`：安装 Python 3.11+ 与 uv，再从仓库根目录运行 `make setup`。网页和 API 可单独运行，但仓库检查需要 MCP 依赖。
- 页面能打开但 API 请求失败：开发模式需同时运行 `make dev-api` 和 `make dev-web`；确认 API 监听 `8000`、Vite 监听 `5174`，并访问带前缀的地址 `/xesapp-agent/`。API 端口冲突时，在 `.env` 同时设置 `HARMONY_MASTRA_PORT` 和 `VITE_API_PROXY_TARGET`，例如 `8001` 与 `http://127.0.0.1:8001`。
- 提示登录配置未完成 / SSO 回调失败：检查 `HARMONY_AGENT_PUBLIC_BASE_URL`、`SSO_*` 是否配齐，本地是否启用 Vite HTTPS，以及平台回调是否登记为 `{PUBLIC_BASE_URL}/xesapp-agent/auth/sso/callback`。
- 聊天提示模型未配置：在网页模型设置中保存可用配置，或在 `.env` 中启用 `HARMONY_AGENT_MODE=model` 并配置相应 provider key。

## 目录

```text
runtime/            Mastra Agent、Hono API、LibSQL、模型配置和迁移
web/                React/Vite 工作台
mcp_server/         Python FastMCP 仓库与代码索引服务
skills/             4 个外部工具手册型 Skill（日志/取人/模拟登录/协查升级）
route-tables/       路由表与 modules/*.yaml 模块 Ontology（合并入 current.yaml）
version-registry/   已核验版本登记表（回退与精确 tag 锚点）
docs/               当前架构、Ontology 模块、源码快照、评测与运维文档
```

设计细节与已知能力边界见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)（含“能力状态与已知边界”节）。完整文档入口见 [`docs/README.md`](docs/README.md)。
