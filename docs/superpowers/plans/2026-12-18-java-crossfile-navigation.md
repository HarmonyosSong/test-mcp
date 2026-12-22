# Java 跨文件调用导航实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 为 Java 内置索引建立保守跨文件双向两跳导航，并用固定版本真实源码完成同预算配对验证。

**Architecture:** `java_index.py` 以词法声明索引调度候选、共享解析缓存按需建立 AST 项目边；`builtin_index.py` 统一转换跨文件 Symbol 并复用现有图遍历。独立 Java runner 在冻结副本上运行文本和索引两路检索并保存回读证据。

**Tech Stack:** Python、tree-sitter-java、pytest、现有 MCP CodeIndexBackend、JSON/SHA-256 评测记录。

**Spec:** `docs/superpowers/specs/2026-12-18-java-crossfile-navigation-design.md`

## Global Constraints

- 新行为先写失败测试并观察预期 RED，再实现；不提交 Git commit。
- 双向和两跳只用同一份 Java 边；虚方法候选不得计入确定命中。
- 复用 `snapshot_parser` 缓存和预算，失败或耗尽不得当作无竞争。
- 真实源码只能声明固定版本回归集，文本/索引同范围、问题和预算，所有候选必须回读。
- 不修改 Kotlin r2 冻结 JSON、说明、sidecar、问题投影或旧 raw/scores。

## Review Focus

- 未知继承字段遮蔽显式类型 receiver：测试必须断言双向均无边。
- 未解析重复类型与预算耗尽：测试必须断言无边且 `scan.limited`，而非仅断言空结果。
- static import 与继承/重载优先级：分别测试唯一命中和歧义拒绝。
- 第二跳新增 caller/callee 文件：两个方向都断言 hop=1/2 的路径与调用行。
- 真实样本曾参与开发且可能没有完整两跳：报告不得把回归集写成 holdout 或编造两跳命中。

### Task 1: 项目级 Java 解析与后端闭环

**Files:**
- Modify: `mcp_server/src/harmony_repo_mcp/java_index.py`
- Modify: `mcp_server/src/harmony_repo_mcp/builtin_index.py`
- Test: `mcp_server/tests/test_java_backend.py`

**Interfaces:**
- Produces: `java_project_calls(contents, parse, project, target, direction, depth)`，返回 `(caller_dict, callee_dict, call_line, details)`；适配层提供全部定义节点以转换 `Symbol`。

- [ ] 写同 package、显式 import、static import 和明确 receiver 的后端双向失败测试，运行并确认当前无边。
- [ ] 写 depth=2、遮蔽、可见性、重载/arity/varargs、继承和解析失败/预算失败测试，确认失败原因对应缺失能力。
- [ ] 在 `java_index.py` 实现词法候选索引、按需项目 AST 解析、统一可见性/遮蔽/目标分类规则。
- [ ] 在 `builtin_index.py` 接入跨文件 Symbol 映射和 Java scope 文案，保持原 `java_calls` 同文件 API。
- [ ] 运行 `uv run --project mcp_server pytest -q mcp_server/tests/test_java_backend.py mcp_server/tests/test_native_index_review.py`，确认全绿。

### Task 2: 固定版本真实 Java 回归集与配对运行器

**Files:**
- Create: `experiments/code_index/java-regression-2026-12-18/manifest.json`
- Create: `experiments/code_index/java-regression-2026-12-18/sources/...`
- Create: `experiments/code_index/java-regression-2026-12-18/questions.json`
- Create: `experiments/code_index/java_r2_eval_lib.py`
- Create: `experiments/code_index/run_java_r2_eval.py`
- Create: `experiments/code_index/score_java_r2_eval.py`
- Test: `experiments/code_index/tests/test_java_r2_eval.py`

**Interfaces:**
- Consumes: Task 1 的真实 `CodeIndexBackend` 导航和 `scan.limited`。
- Produces: 固定 commit、逐文件哈希/使用历史、同预算 raw-text/raw-builtin、回读回执及分类评分。

- [ ] 先写 manifest 完整性、同预算、候选回读和确定/候选/未解析分账的失败测试并运行。
- [ ] 实现独立 Java 评测库和评分，不修改 Kotlin r2 文件。
- [ ] 冻结筛选后的真实源码，记录完整 commit、逐文件 SHA-256、历史使用；运行前后复核源文件和副本哈希。
- [ ] 在相同临时范围运行文本与内置索引，保存问题、run-config、原始响应、readback 和 scores。

### Task 3: 全量验证与交付报告

**Files:**
- Modify: `experiments/code_index/MULTILANGUAGE-INDEX-AUDIT-2026-12-18.md`
- Create: `experiments/code_index/JAVA-CROSSFILE-EVAL-2026-12-18.md`

**Interfaces:**
- Consumes: Task 1/2 的测试输出、原始配对结果和哈希记录。

- [ ] 运行完整 MCP 与 `experiments/code_index/tests` 回归、Ruff、`git diff --check`，记录真实结果。
- [ ] 复算 Kotlin 冻结标注 SHA-256 和 26 文件聚合指纹，确认不变。
- [ ] 报告确定目标、虚方法候选、未解析、回读覆盖、工具调用/页数/token/耗时和真实两跳情况。
- [ ] 做一次独立代码审查，修复重要问题并重新验证；最终一次性交回用户审核，不提交代码。
