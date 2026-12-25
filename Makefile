.PHONY: setup check-node dev-api dev-server dev-web dev-mcp dev-log-mcp stop-log-mcp bootstrap-sources code-index-build registry-backfill bootstrap test test-runtime test-mcp knowledge-validate lint build build-runtime build-web start live-eval knowledge-querylog knowledge-cases

setup: check-node
	uv sync --project mcp_server --index-url https://pypi.org/simple
	uv sync --project log-mcp --index-url https://pypi.org/simple
	npm --prefix web install
	npm --prefix runtime ci

# 首次部署/本地运行：把 sources.json 全部版本窗的壳+组件快照物化到运行时缓存
# （默认 .data/workspaces），诊断时直接命中。幂等，可随时重跑。
# 默认超时 180s 已覆盖聚合仓（cloudlearning 实测 ~87s）；更慢网络可 HARMONY_AGENT_GITLAB_TIMEOUT_MS=300000 make bootstrap-sources
bootstrap-sources: check-node
	npx tsx code-index/warm-runtime-cache.ts

# 版本登记表回填：按 sources.json 窗口版本查 GitLab 发布 tag，
# 把缺失的（平台/产品线/形态/版本）补写进 version-registry/。先跑 --dry-run 看计划。
registry-backfill: check-node
	npx tsx code-index/backfill-registry.ts

# 代码索引导航：先按 sources.json 物化索引专用快照（.data/code-index/workspaces），
# 再扫描生成 index.jsonl + coverage.json。运行时 search_code_index 读这份产物。
code-index-build: check-node
	npx tsx code-index/prepare-sources.ts
	python3 code-index/generate.py

# 首次部署一键初始化：运行时快照预热 → 代码索引生成 → 知识库校验。
# 幂等，版本登记表/sources.json 更新后整条重跑即可。
# 同上，超时默认 180s，更慢网络可 HARMONY_AGENT_GITLAB_TIMEOUT_MS=300000
bootstrap: bootstrap-sources code-index-build knowledge-validate
	@echo "bootstrap: 源码快照、代码索引、知识库校验全部就绪"


check-node:
	@node -e "const [major, minor] = process.versions.node.split('.').map(Number); if (major < 22 || (major === 22 && minor < 13)) { console.error('Node.js >=22.13.0 is required'); process.exit(1); }"

# 后台起 log-mcp（:8766）；本地默认走 test 网关；连 prod 必须显式传参：make dev-log-mcp LOG_MCP_ENV=prod
# ?= 保留外部环境变量与命令行显式 LOG_MCP_ENV（如部署环境 LOG_MCP_ENV=prod make start），仅在完全未设置时默认 test
LOG_MCP_ENV ?= test
dev-log-mcp:
	@if [ ! -d log-mcp ]; then echo "make: skip log-mcp (directory missing)"; exit 0; fi
	@set -a; [ -f .env ] && . ./.env; set +a; \
		host="$${LOG_MCP_HOST:-127.0.0.1}"; port="$${LOG_MCP_PORT:-8766}"; \
		env="$(LOG_MCP_ENV)"; \
		if [ "$$env" != "prod" ] && [ "$$env" != "test" ]; then echo "make: LOG_MCP_ENV 只支持 test/prod（收到 $$env）" >&2; exit 1; fi; \
		echo "make: log-mcp 关键配置:"; \
		if [ "$$env" = "prod" ]; then echo "  LOG_MCP_ENV=prod  (已显式命令行指定，连接生产日志网关！)"; else echo "  LOG_MCP_ENV=test  (默认安全环境，连接测试日志网关)"; fi; \
		echo "  LOG_MCP_HOST=$$host"; \
		echo "  LOG_MCP_PORT=$$port"; \
		echo "  LOG_MCP_URL=$${LOG_MCP_URL:-http://$$host:$$port/mcp}"; \
		echo "  LOG_MCP_AUTH_DISABLED=$${LOG_MCP_AUTH_DISABLED:-false}"; \
		if [ -n "$$LOG_MCP_BEARER_TOKEN" ]; then bt='<set>'; else bt='<empty>'; fi; \
		if [ -n "$$LOG_MCP_PROD_APPSECRET" ]; then ps='<set>'; else ps='<empty>'; fi; \
		echo "  LOG_MCP_BEARER_TOKEN=$$bt"; \
		echo "  LOG_MCP_PROD_APPID=$${LOG_MCP_PROD_APPID:-<empty>}"; \
		echo "  LOG_MCP_PROD_APPSECRET=$$ps"; \
		echo "  LOG_MCP_CLOUDLOG_ACCOUNT=$${LOG_MCP_CLOUDLOG_ACCOUNT:-<empty>}"; \
		echo "  LOG_MCP_CLOUDLOG_COLLECTION=$${LOG_MCP_CLOUDLOG_COLLECTION:-<empty>}"
	@cd log-mcp && uv sync --quiet \
		&& LOG_MCP_ENV="$(LOG_MCP_ENV)" uv run start --background \
		|| echo "make: WARN log-mcp 启动失败，Agent 仍继续（可稍后 make dev-log-mcp）" >&2


stop-log-mcp:
	@cd log-mcp && uv run stop 2>/dev/null || true

# 本地开发：先起独立 log-mcp，再前台跑 Agent；Ctrl+C 时停掉 log-mcp
dev-api: check-node
	@$(MAKE) dev-log-mcp
	@trap '$(MAKE) stop-log-mcp' EXIT INT TERM; npm --prefix runtime run dev

dev-server: dev-api

dev-web:
	npm --prefix web run dev

dev-mcp:
	uv run --project mcp_server harmony-repository-mcp

knowledge-validate:
	uv run --project mcp_server harmony-knowledge-validate

test: test-runtime test-mcp knowledge-validate

test-runtime: check-node
	npm --prefix runtime test

test-mcp:
	uv run --project mcp_server pytest -q mcp_server/tests

lint:
	$(MAKE) check-node
	npm --prefix runtime run typecheck
	npm --prefix web run build
	uv run --project mcp_server ruff check --ignore I001 mcp_server
	uv run --project mcp_server ruff format --check --exclude 'mcp_server/src/harmony_knowledge_mcp/retrieval_rules.py' mcp_server

build: build-runtime build-web

build-runtime: check-node
	npm --prefix runtime run build

build-web:
	npm --prefix web run build

# 本地生产模式：同样附带后台 log-mcp（与容器入口行为对齐）
start: build-runtime build-web check-node
	@$(MAKE) dev-log-mcp
	@trap '$(MAKE) stop-log-mcp' EXIT INT TERM; \
		HARMONY_MASTRA_SERVE_WEB=true npm --prefix runtime start

# Live evaluation fails when the model is absent; it never silently skips.
live-eval: check-node
	npm --prefix runtime run live-eval -- --live runtime/src/evaluation/datasets/live_chat.jsonl --output .data/evals/latest.json

knowledge-querylog:
	uv run --project mcp_server harmony-knowledge-querylog

knowledge-cases:
	npm --prefix runtime run cases -- list

# 独立评测系统：gold 问题集 ×每题 10 遍×成功率/幻觉率（eval/README.md 见运行手册）
agent-eval:
	npm --prefix eval run eval
