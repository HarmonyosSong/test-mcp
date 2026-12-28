# 运行与数据运维速查

## 1. 统一数据根 `dataRoot`

`config.ts` 将 `dataRoot` 归一为绝对路径（未设置 `HARMONY_AGENT_DATA_ROOT` 时默认 `<projectRoot>/.data`），并强制要求代码/测试/归档目录全部从 `dataRoot` 派生，不再回退 cwd 相对 `.data`。主要派生项（均已由 `data-root-config.test.ts` 断言）：

| 配置项 | 默认位置 | 说明 |
| --- | --- | --- |
| `dataDir` | `<dataRoot>/mastra` | LibSQL 数据目录（`databaseUrl` 默认 `file:<dataDir>/runtime.db`） |
| `snapshotDir` / `legacySnapshotDir` | `<dataRoot>/workspaces` | 固定版本快照物化目录 |
| `modelConfigFile` | `<dataRoot>/model-config.json` | 模型配置（owner-only `0600`，不进 git） |
| `caseArchiveDir` | `<dataRoot>/knowledge-cases` | 诊断案例归档目录（沿用历史目录名；env `HARMONY_AGENT_KNOWLEDGE_CASES_DIR`） |
| `mastraObservabilityDir` | `<dataDir>/observability` | 会话级落盘 AI trace（`conversations/<日期>_<时分秒>_<会话ID>/`） |
| `codeIndexCacheDir` | `<dataRoot>/codebase-memory` | 默认代码图缓存（配置为其他显式路径时按项目根解析） |

容器部署请设置 `HARMONY_AGENT_DATA_ROOT=/data/troubleshoot-odyssey` 并挂持久卷，**不要再单独设置指向相对 `.data/...` 的单项路径 env**（单项显式 env 优先级高于 `dataRoot` 派生，会把数据写到容器层导致重建丢失）。跨模块持久化契约另见 [`spec/data-root-persistence.md`](../spec/data-root-persistence.md)。

## 2. 旧 JSON → LibSQL 迁移与回滚

迁移 CLI：`npm --prefix runtime run migrate`（源码 `runtime/src/migration/cli.ts`，`--mode` 支持 `dry-run`（默认）、`apply`、`rollback`；也支持位置参数）。旧 `.data/conversations.json`、`.data/repositories.json` 与快照元数据不会被自动删除或覆盖。

```bash
# 1. dry-run：只读取源数据输出 JSON 报告
npm --prefix runtime run migrate -- --mode dry-run

# 2. apply：先创建带时间戳备份再写入目标 LibSQL；重复 apply 命中 source hash 返回 no_op
npm --prefix runtime run migrate -- --mode apply

# 3. rollback：按 migration-id 回滚
npm --prefix runtime run migrate -- --mode rollback --migration-id <migration-id>
```

注意：

- `report.rejected` 非空时进程退出码为 `2`（格式不合法的旧记录被拒绝，不会覆盖目标已有记录）；正常完成退出码为 `0`。
- 回滚只删除仍与迁移导入 hash 相同的目标行，并恢复迁移前存在且未被修改的行；已变更的行会保留并在 `rollback_conflicts` 报告冲突，先人工核对冲突再决定是否恢复备份。
- 迁移演练建议用 `/tmp` 中的数据副本与临时 LibSQL（`HARMONY_AGENT_DATA_ROOT` 指到临时目录），不要直接拿生产数据根试跑。`.data/model-config.json` 由 runtime 继续从原配置路径读取并保持 `0600`，不要把它的内容复制进报告或提交。

## 3. log-mcp 环境安全开关（防误连生产日志网关）

- `Makefile` 的 `dev-log-mcp` 使用 `LOG_MCP_ENV ?= test`：**未设置时默认 `test`**，不会从 `.env` 偷带 `prod`；同时尊重外部环境变量和命令行显式传参（`?=` 不会压掉部署环境导出的 `LOG_MCP_ENV`）。
- `make dev-api`（`dev-server`）和 `make start` 内部都会调用 `$(MAKE) dev-log-mcp`：
  - 本地连生产测试/调试必须显式传参：`make dev-log-mcp LOG_MCP_ENV=prod` 或 `LOG_MCP_ENV=prod make start`；
  - `LOG_MCP_ENV` 只接受 `test` / `prod`，其他值直接报错退出；
  - **部署注意**：仓库内 `make start` 走 `?=`，部署环境导出的 `LOG_MCP_ENV=prod` 会生效；但外部容器入口若在部署仓库里绕过 Makefile 直接 `uv run start`，生产环境必须在外部部署配置里显式设置 `LOG_MCP_ENV=prod`。
- 调用日志按轮次写入 `.data/log-mcp/logs/log-mcp-round-YYYY-MM-DD_HH-MM-SS.log`（一轮问答一个文件，文件名即轮次开始时刻）；进程启停等无轮次日志写 `log-mcp-*.log`。

## 4. `mcp_server` 虚拟环境与 ArkTS 语法保护

- `.ets` 的精确 AST 解析依赖可选语法包 `tree-sitter-arkts`（来自固定 commit 的 GitHub tarball，配置在 `mcp_server/requirements-arkts.txt`；未安装时退回 TypeScript 子集语法）。普通的 `uv sync` 会按 lock 文件把它从 `.venv` 中清掉。
- 为防止每次拉起 MCP 或跑测试时环境被悄悄改动：
  - `make setup` 在 `uv sync --project mcp_server` 之后**自动执行** `requirements-arkts.txt` 的安装；
  - 运行时 `createRepositorySession` / `createCodeIndexSession`（`runtime/src/capabilities/mcp.ts`）以及 `Makefile` 的 `dev-mcp`/`test-mcp`/`lint` 全部带 `uv run --no-sync`，只使用现有 `.venv`、不做同步卸载，启动也更快。
- 如果你手动执行了不带 `--no-sync` 的 `uv sync --project mcp_server`，补跑一次即可恢复 ArkTS 语法（在仓库根目录执行）：

  ```bash
  uv pip install --python mcp_server/.venv/bin/python --no-deps --require-hashes -r mcp_server/requirements-arkts.txt
  ```

## 5. 常用运维/检查命令

```bash
npm --prefix runtime run cases -- list|quality ...   # 案例列表与复核质量（见 docs/evaluation.md）
make stop-log-mcp                                    # 停止后台 log-mcp
npm --prefix runtime run typecheck                   # TS 类型检查
python3 scripts/merge_module_ontology.py --check --strict  # 模块路由表合并状态检查
```

完整环境变量表与启动方式见根 [`README.md`](../README.md)；eval-lab 线上部署见 [`eval-online-deployment.md`](eval-online-deployment.md)。
