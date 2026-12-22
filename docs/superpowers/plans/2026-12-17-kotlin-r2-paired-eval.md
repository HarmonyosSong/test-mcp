# Kotlin r2 Paired Evaluation Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run a reproducible text-versus-builtin navigation evaluation over the approved six-target Kotlin r2 draft without changing labels or index implementation.

**Architecture:** A runner verifies the approved label hash and 15 source hashes, copies only those files into a temporary scope, and writes answer-free questions plus raw text and builtin records. A separate scorer reads the frozen raw records and labels, matches only call line plus callee declaration, and emits machine metrics and a short report.

**Tech Stack:** Python 3.11+, existing `ProjectInspector` and `CodeIndexBackend`, pytest, `tiktoken==0.12.0` with `o200k_base`.

**Spec:** `experiments/code_index/NEXT-KOTLIN-SAMPLE-2026-12-17.md`, approved `experiments/code_index/kotlin-sample-labels-2026-12-17-r2.json`, and the current paired-evaluation request.

## Global Constraints

- Approved labels SHA-256 is `d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7`; never edit the r2 labels, report, or sidecar.
- Source commit is `f604488268683e40fbed8d25c697969d6f8af3a2`; scope is exactly the 15 manifest files.
- Retrieval receives only target ID, declared name, path, and declaration line; expected calls and external labels are unavailable until scoring.
- Per target and method: at most 16 tool calls, 12 read pages, 30,000 request+response tokens, and 60 seconds. Budget exhaustion and all errors remain in raw results.
- Token counts are deterministic tool-payload tokens, not model billing tokens; preserve request and response counts separately.
- Raw text and builtin files must be complete before scoring. Do not compute overall precision or count external undetermined items as false positives.
- Do not modify `mcp_server/`, runtime configuration, index implementation, source cache, or approved samples.

## Review Focus

- Answer leakage: retrieval must not receive `direct_calls`, `undetermined_call_targets`, or metric denominators; test the projected question keys.
- Lexical body boundaries: declarations, comments, strings, nested braces, and multiple calls on one line must not create or hide selected call candidates; test with synthetic Kotlin.
- External boundary accounting: absent or unresolved external calls stay separate from false positives; test all 21 gold external items remain outside the recall denominator.
- Positive matching: repeated `priceLabel()` calls count separately and require both the call site and expected declaration; test line-only and declaration-only mismatches do not count as hits.
- Incomplete runs: scorer refuses missing, incomplete, mismatched-label, or mismatched-question raw records; test failure paths.

---

### Task 1: Answer-free questions, Kotlin lexical extraction, and budget primitives

**Files:**
- Create: `experiments/code_index/kotlin_r2_eval_lib.py`
- Create: `experiments/code_index/tests/test_kotlin_r2_eval.py`

**Interfaces:**
- Produces: `APPROVED_LABELS_SHA256`, `EvalBudget`, `load_approved_questions(labels_path) -> tuple[dict, list[dict]]`, `extract_call_occurrences(source, declaration_line) -> list[dict]`, `TokenCounter`, `ScoreError`.
- Question keys are exactly `target_id`, `name`, `path`, `declaration_line`.

- [ ] Write failing tests for approved-hash validation, exact question keys, body extraction across multiline declarations, comments/strings/nested braces, repeated calls, and fixed token counts.
- [ ] Run `uv run --with tiktoken==0.12.0 --project mcp_server pytest -q experiments/code_index/tests/test_kotlin_r2_eval.py` and confirm the new tests fail before implementation.
- [ ] Implement the minimal library functions and `EvalBudget(max_tool_calls=16, max_read_pages=12, max_tokens=30000, max_seconds=60)`.
- [ ] Re-run the focused pytest command and confirm all tests pass.

### Task 2: Raw paired retrieval runner

**Files:**
- Create: `experiments/code_index/run_kotlin_r2_eval.py`
- Modify: `experiments/code_index/kotlin_r2_eval_lib.py`
- Test: `experiments/code_index/tests/test_kotlin_r2_eval.py`

**Interfaces:**
- Consumes: Task 1 question projection and lexical extraction.
- Produces: CLI `run --labels PATH --output-dir PATH`; raw target records contain `declaration_candidates`, `call_candidates`, `tool_calls`, `read_receipts`, `failures`, `cost`, and `stop_reason`.

- [ ] Add failing tests for text declaration filtering, AST row/edge normalization, read-page accounting, and preservation of call failures.
- [ ] Run focused pytest and confirm the new tests fail.
- [ ] Implement a temporary 15-file scope, atomic `run-config.json`, `questions.json`, `raw-text.json`, and `raw-builtin.json` writes, alternating method order by target, fixed `o200k_base` request/response accounting, and builtin cleanup.
- [ ] Text strategy: literal target search, bounded body read, lexical call-name extraction, one literal declaration search per unique callee, and bounded candidate readback.
- [ ] Builtin strategy: symbol search, exact file outline for the question declaration, outbound depth-1 trace with cursor continuation, and bounded candidate readback.
- [ ] Re-run focused pytest and confirm all tests pass.

### Task 3: Independent scorer and report generator

**Files:**
- Create: `experiments/code_index/score_kotlin_r2_eval.py`
- Test: `experiments/code_index/tests/test_kotlin_r2_eval.py`

**Interfaces:**
- Produces: CLI `score --labels PATH --run-dir PATH`; writes `scores.json` and `REPORT.md` only when both raw files are complete and identify the same approved labels and questions.
- Metrics: per-target declaration hit, four-positive recall, external status counts, unresolved candidates, readback success, tool calls, read pages, request/response/total tokens, and elapsed milliseconds.

- [ ] Add failing tests proving all four positive edges can be recovered, repeated calls have separate denominators, wrong declaration or line is a miss, external absence is not a false positive, no overall precision is emitted, and incomplete raw input is rejected.
- [ ] Run focused pytest and confirm the new tests fail.
- [ ] Implement scoring and concise Chinese Markdown output with per-target differences, failures, costs, explicit denominators, and no repository-wide or overall-precision claim.
- [ ] Re-run focused pytest and confirm all tests pass.

### Task 4: Execute, preserve failures, and verify delivery

**Files:**
- Create: `experiments/code_index/kotlin-r2-paired-2026-12-17/run-config.json`
- Create: `experiments/code_index/kotlin-r2-paired-2026-12-17/questions.json`
- Create: `experiments/code_index/kotlin-r2-paired-2026-12-17/raw-text.json`
- Create: `experiments/code_index/kotlin-r2-paired-2026-12-17/raw-builtin.json`
- Create: `experiments/code_index/kotlin-r2-paired-2026-12-17/scores.json`
- Create: `experiments/code_index/kotlin-r2-paired-2026-12-17/REPORT.md`

- [ ] Run the raw retrieval command with `python -I`; do not run scoring in the same process.
- [ ] Verify raw files are complete, label and question hashes match, all six targets and all tool failures are present, and source hashes are unchanged.
- [ ] Run the independent scorer with `python -I`.
- [ ] Recompute the four-edge recall and 21 external-item counts from raw records with an independent check; confirm no overall-precision field exists.
- [ ] Run the focused pytest suite and inspect `git diff --stat` to confirm no index implementation or approved sample file changed.
- [ ] Deliver the run directory and report path for user review; do not fix observed index defects.
