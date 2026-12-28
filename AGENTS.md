# Project Instructions

## Build & Test

- Runtime TypeScript tests and typecheck: `npm --prefix runtime test` and `npm --prefix runtime run typecheck`.
- Python MCP tests: `make test-mcp`（或 `uv run --no-sync --project mcp_server pytest -q mcp_server/tests`；不要裸跑不带 `--no-sync` 的 `uv run`，避免 uv 同步卸载可选的 `tree-sitter-arkts` 语法包）。
- Case archive CLI: `npm --prefix runtime run cases -- --help` (`list` / `quality` / `capture` / `review` / `link`).

## Diagnosis Architecture

- Diagnosis rounds run on the modular Mastra skeleton under `runtime/src/diagnosis/turn/`; keep `agent.ts` free of hidden precheck orchestration.
- The legacy Markdown knowledge base (`knowledge/`) and its MCP (`harmony_knowledge_mcp`) have been removed. Do not reintroduce knowledge retrieval tools into `createRoundCapabilitySession`.
- Case archiving (`caseArchiveDir`, default `<dataRoot>/knowledge-cases`) and the per-case `knowledge_entry` statistics tag are retained; `cases link` writes only that field.
