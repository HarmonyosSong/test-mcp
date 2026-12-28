# Project Instructions

## Agent 开发规范入口（必读）

开发或修改本 Agent（运行时代码、Capability、MCP/工具、Skill、Prompt、Ontology 路由表、终稿校验、评测脚本）前，先读根目录 [`AGENT_DEV_GUIDE.md`](AGENT_DEV_GUIDE.md)。核心红线速记：

- `agent.ts` 只做装配与流转发，不加预查/`evidenceNote` 暗桩；Capability 不改写用户消息历史，不恢复流程编排 Skill 或搜索白名单过滤。
- 工具可见性、Prompt 引导、工具报错自救提示三者一致；Prompt/Skill 中提及工具或 Skill 一律用 `availableTools`/`availableSkillNames` 条件保护。
- 不放宽快照只读与符号链接安全边界；`ontology_read` 外层不再包独占 `guard.wrap`；`uv run` 一律带 `--no-sync`。
- 新增/修改工具按 `AGENT_DEV_GUIDE.md` 第 4.3 节核对 7 个接线点；协查/服务端主张用布尔契约字段与机器记录交叉核验，禁止写中文措辞正则。
- 提交前跑通与变更匹配的测试与 typecheck，同步更新 `docs/` 与 `.env.example`，不提交 `.env`/`.mcp.json` 或实验临时产物。

## Build & Test

- Runtime TypeScript tests and typecheck: `npm --prefix runtime test` and `npm --prefix runtime run typecheck`.
- Python MCP tests: `make test-mcp`（或 `uv run --no-sync --project mcp_server pytest -q mcp_server/tests`；不要裸跑不带 `--no-sync` 的 `uv run`，避免 uv 同步卸载可选的 `tree-sitter-arkts` 语法包）。
- Case archive CLI: `npm --prefix runtime run cases -- --help` (`list` / `quality` / `capture` / `review` / `link`).

## Diagnosis Architecture

- Diagnosis rounds run on the modular Mastra skeleton under `runtime/src/diagnosis/turn/`; keep `agent.ts` free of hidden precheck orchestration.
- The legacy Markdown knowledge base (`knowledge/`) and its MCP (`harmony_knowledge_mcp`) have been removed. Do not reintroduce knowledge retrieval tools into `createRoundCapabilitySession`.
- Case archiving (`caseArchiveDir`, default `<dataRoot>/knowledge-cases`) and the per-case `knowledge_entry` statistics tag are retained; `cases link` writes only that field.
