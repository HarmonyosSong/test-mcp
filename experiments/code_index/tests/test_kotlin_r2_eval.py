import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1]))
import kotlin_r2_eval_lib as lib

LABELS = Path(__file__).parents[1] / "kotlin-sample-labels-2026-12-17-r2.json"


@pytest.mark.parametrize("script", ["run_kotlin_r2_eval.py", "score_kotlin_r2_eval.py"])
def test_isolated_cli_entry_points_load_local_modules(script, tmp_path):
    result = subprocess.run(
        [sys.executable, "-I", str(LABELS.parent / script), "--help"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )

    assert result.returncode == 0, result.stderr
    assert "--help" in result.stdout


def test_approved_questions_contain_no_answers():
    metadata, questions = lib.load_approved_questions(LABELS)

    assert metadata["labels_sha256"] == hashlib.sha256(LABELS.read_bytes()).hexdigest()
    assert metadata["source_commit"] == "f604488268683e40fbed8d25c697969d6f8af3a2"
    assert len(metadata["source_files"]) == 15
    assert len(questions) == 6
    assert questions[0] == {
        "target_id": "kotlin-utils-001",
        "name": "clipboardCopyText",
        "path": "common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils/ClipboardUtil.kt",
        "declaration_line": 8,
    }
    assert all(
        set(question) == {"target_id", "name", "path", "declaration_line"}
        for question in questions
    )
    assert "direct_calls" not in json.dumps(questions)


def test_question_loader_rejects_unapproved_labels(tmp_path):
    changed = tmp_path / "labels.json"
    changed.write_text("{}", encoding="utf-8")

    with pytest.raises(lib.ScoreError, match="approved labels SHA-256"):
        lib.load_approved_questions(changed)


def test_extracts_calls_only_from_function_body():
    source = """package demo

object Demo {
    fun target(
        value: String
    ): String {
        // ignored()
        val text = \"alsoIgnored()\"
        if (value.isNotEmpty()) {
            helper()
        }
        helper()
        return buildString {
            append(value)
        }
    }
}
"""

    calls = lib.extract_call_occurrences(source, 4)

    assert [(call["callee_name"], call["line"]) for call in calls] == [
        ("isNotEmpty", 9),
        ("helper", 10),
        ("helper", 12),
        ("buildString", 13),
        ("append", 14),
    ]


def test_call_extractor_ignores_nested_comments_and_triple_strings():
    source = """object Demo {
    fun target() {
        /* outer { nestedCall() /* inner() */ } */
        val text = \"\"\"tripleCall() { }\"\"\"
        outerCall { nested ->
            nested.map { value -> value.toString() }
        }
    }
}
"""

    calls = lib.extract_call_occurrences(source, 2)

    assert [(call["callee_name"], call["line"]) for call in calls] == [
        ("outerCall", 5),
        ("map", 6),
        ("toString", 6),
    ]


def test_budget_defaults_match_paired_protocol():
    budget = lib.EvalBudget()

    assert budget.max_tool_calls == 16
    assert budget.max_read_pages == 12
    assert budget.max_tokens == 30000
    assert budget.max_seconds == 60


def test_fixed_token_counter_uses_o200k_base():
    counter = lib.TokenCounter()

    assert counter.encoding_name == "o200k_base"
    assert counter.count("Kotlin r2") == 4


def test_text_declaration_filter_requires_real_exact_name_declaration():
    matches = [
        {"path": "SymbolUtils.kt", "line": 23, "excerpt": "fun priceLabel(): String {"},
        {"path": "SymbolUtils.kt", "line": 42, "excerpt": "fun priceLable("},
        {"path": "SymbolUtils.kt", "line": 52, "excerpt": "stringStr = startString + priceLabel() + string"},
        {"path": "SymbolUtils.kt", "line": 99, "excerpt": "// fun priceLabel()"},
        {"path": "TalUriParamsUtil.kt", "line": 118, "excerpt": "private fun TruncateUrlPage(strURL: String): String? {"},
    ]

    assert lib.declaration_candidates_from_text(matches, "priceLabel") == [
        {"path": "SymbolUtils.kt", "line": 23, "name": "priceLabel", "source": "text_declaration"}
    ]
    assert lib.declaration_candidates_from_text(matches, "TruncateUrlPage") == [
        {"path": "TalUriParamsUtil.kt", "line": 118, "name": "TruncateUrlPage", "source": "text_declaration"}
    ]


def test_ast_symbol_and_trace_rows_normalize_source_locations():
    symbol_response = {
        "navigation": {
            "cols": ["name", "label", "lines", "qn", "file"],
            "rows": [["priceLable", "fun", "42-49", "demo.SymbolUtils.priceLable", "SymbolUtils.kt"]],
        }
    }
    assert lib.declaration_candidates_from_symbols(symbol_response) == [
        {
            "path": "SymbolUtils.kt",
            "line": 42,
            "name": "priceLable",
            "qn": "demo.SymbolUtils.priceLable",
            "source": "builtin_symbol",
        }
    ]

    trace_response = {
        "navigation": {
            "callees": [
                {
                    "path": "SymbolUtils.kt",
                    "qualified_name": "demo.SymbolUtils.priceLabel",
                    "name": "priceLabel",
                    "start_line": 23,
                    "end_line": 29,
                    "call_line": 52,
                    "hop": 1,
                    "caller_path": "SymbolUtils.kt",
                    "callee": "demo.SymbolUtils.priceLabel",
                }
            ],
            "callee_page": {"scan_incomplete": False},
        }
    }
    question = {"path": "SymbolUtils.kt", "declaration_line": 42}
    assert lib.call_candidates_from_trace(trace_response, question) == [
        {
            "call_site": {"path": "SymbolUtils.kt", "line": 52},
            "callee_name": "priceLabel",
            "declaration_candidates": [
                {
                    "path": "SymbolUtils.kt",
                    "line": 23,
                    "name": "priceLabel",
                    "qn": "demo.SymbolUtils.priceLabel",
                    "source": "builtin_trace",
                }
            ],
            "resolution": "candidate",
            "scan_incomplete": False,
            "source": "builtin_trace",
        }
    ]


@pytest.mark.asyncio
async def test_tool_ledger_preserves_failures_and_read_page_costs():
    from harmony_repo_mcp.schemas import FileContent

    ledger = lib.ToolLedger("text", "case-1", lib.EvalBudget(), lib.TokenCounter())

    async def failing_call():
        raise RuntimeError("boom")

    assert await ledger.call("search_project_text", {"query": "x"}, failing_call) is None
    page = FileContent(
        path="A.kt",
        start_line=1,
        end_line=2,
        requested_end_line=2,
        total_lines=2,
        content="1: a\n2: b",
        truncated=False,
        has_more_in_file=False,
    )

    async def read_call():
        return page

    assert await ledger.call("read_project_file", {"relative_path": "A.kt", "start_line": 1, "end_line": 2}, read_call, read=True) == page
    costs = ledger.cost()
    assert costs["tool_call_count"] == 2
    assert costs["retrieval_call_count"] == 1
    assert costs["read_call_count"] == 1
    assert costs["read_pages"] == 1
    assert costs["total_tokens"] == costs["request_tokens"] + costs["response_tokens"]
    assert costs["response_tokens"] > 0
    assert ledger.failures == [
        {"tool": "search_project_text", "type": "RuntimeError", "message": "boom"}
    ]
    assert ledger.read_receipts[0]["delivered"] is True


@pytest.mark.asyncio
async def test_tool_ledger_stops_at_shared_call_budget():
    ledger = lib.ToolLedger(
        "text", "case-budget", lib.EvalBudget(max_tool_calls=1), lib.TokenCounter()
    )

    async def successful_call():
        return {"rows": []}

    assert await ledger.call("search_project_text", {}, successful_call) == {"rows": []}
    assert await ledger.call("search_project_text", {}, successful_call) is None
    assert ledger.cost()["tool_call_count"] == 1
    assert ledger.stop_reason == "tool_call_budget_exhausted"
    assert ledger.failures[-1]["type"] == "budget_exhausted"


def test_materialize_scope_copies_only_manifest_files(tmp_path):
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    source_root = tmp_path / "source"
    source_file = source_root / "src" / "Demo.kt"
    source_file.parent.mkdir(parents=True)
    source_file.write_text("object Demo\n", encoding="utf-8")
    metadata = {
        "workspace_path": str(source_root),
        "source_files": [
            {"path": "src/Demo.kt", "sha256": hashlib.sha256(source_file.read_bytes()).hexdigest()}
        ],
    }

    with runner.temporary_scope(metadata) as scope_root:
        assert (scope_root / "src" / "Demo.kt").read_text(encoding="utf-8") == "object Demo\n"
        assert not (scope_root / "other.kt").exists()


@pytest.mark.asyncio
async def test_text_strategy_finds_project_call_without_gold(tmp_path):
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    from harmony_repo_mcp.inspector import ProjectInspector

    source = """package demo

object Callee {
    fun helper() {}
}
object Target {
    fun run() {
        Callee.helper()
    }
}
"""
    (tmp_path / "Demo.kt").write_text(source, encoding="utf-8")
    question = {"target_id": "demo", "name": "run", "path": "Demo.kt", "declaration_line": 7}

    result = await runner.run_text_target(
        question, ProjectInspector(tmp_path), lib.EvalBudget(), lib.TokenCounter()
    )

    assert result["declaration_candidates"][0]["line"] == 7
    positive = next(call for call in result["call_candidates"] if call["callee_name"] == "helper")
    assert positive["call_site"] == {"path": "Demo.kt", "line": 8}
    assert positive["declaration_candidates"][0]["line"] == 4
    assert result["cost"]["tool_call_count"] > 0
    assert result["cost"]["read_pages"] > 0


@pytest.mark.asyncio
async def test_builtin_strategy_finds_project_call_without_gold(tmp_path, monkeypatch):
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    from harmony_repo_mcp.code_index import CodeIndexBackend
    from harmony_repo_mcp.inspector import ProjectInspector

    source = """package demo

object Callee {
    fun helper() {}
}
object Target {
    fun run() {
        Callee.helper()
    }
}
"""
    (tmp_path / "Demo.kt").write_text(source, encoding="utf-8")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_COMMAND", "")
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    question = {"target_id": "demo", "name": "run", "path": "Demo.kt", "declaration_line": 7}
    try:
        result = await runner.run_builtin_target(
            question, backend, lib.EvalBudget(), lib.TokenCounter()
        )
    finally:
        await backend.aclose()

    assert result["declaration_candidates"][0]["line"] == 7
    positive = next(call for call in result["call_candidates"] if call["callee_name"] == "helper")
    assert positive["call_site"] == {"path": "Demo.kt", "line": 8}
    assert positive["declaration_candidates"][0]["line"] == 4
    assert result["cost"]["tool_call_count"] > 0
    assert result["cost"]["read_pages"] > 0


@pytest.mark.asyncio
async def test_text_strategy_reads_uncovered_callee_declaration_after_success(tmp_path):
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    from harmony_repo_mcp.inspector import ProjectInspector

    source = """package demo

object Callee {
    fun helper() {}
}
object Target {
    fun run() {
        Callee.helper()
    }
}
"""
    (tmp_path / "Demo.kt").write_text(source, encoding="utf-8")
    question = {"target_id": "demo", "name": "run", "path": "Demo.kt", "declaration_line": 7}

    result = await runner.run_text_target(
        question, ProjectInspector(tmp_path), lib.EvalBudget(), lib.TokenCounter()
    )

    assert result["stop_reason"] == "completed"
    assert result["failures"] == []
    assert result["cost"]["read_pages"] == 2
    assert all(receipt["delivered"] for receipt in result["read_receipts"])
    assert any(
        receipt["path"] == "Demo.kt"
        and receipt["start_line"] <= 4 <= receipt["end_line"]
        for receipt in result["read_receipts"]
    )


@pytest.mark.asyncio
async def test_read_page_budget_stops_supplementary_readback_safely(tmp_path):
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    from harmony_repo_mcp.inspector import ProjectInspector

    source = """package demo

object Callee {
    fun helper() {}
}
object Target {
    fun run() {
        Callee.helper()
    }
}
"""
    (tmp_path / "Demo.kt").write_text(source, encoding="utf-8")
    question = {"target_id": "demo", "name": "run", "path": "Demo.kt", "declaration_line": 7}

    result = await runner.run_text_target(
        question,
        ProjectInspector(tmp_path),
        lib.EvalBudget(max_read_pages=1),
        lib.TokenCounter(),
    )

    assert result["stop_reason"] == "read_page_budget_exhausted"
    assert result["cost"]["read_pages"] == 1
    # 唯一读取页成功，但第 4 行候选声明未覆盖；页成功率不等于候选覆盖率。
    assert all(receipt["delivered"] for receipt in result["read_receipts"])
    assert not any(
        receipt["path"] == "Demo.kt"
        and receipt["start_line"] <= 4 <= receipt["end_line"]
        for receipt in result["read_receipts"]
    )
    assert result["failures"][-1]["type"] == "budget_exhausted"


@pytest.mark.asyncio
async def test_candidate_readback_tool_failure_preserves_failure_status(tmp_path, monkeypatch):
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    from harmony_repo_mcp.inspector import ProjectInspector

    source = """package demo

object Callee {
    fun helper() {}
}
object Target {
    fun run() {
        Callee.helper()
    }
}
"""
    (tmp_path / "Demo.kt").write_text(source, encoding="utf-8")
    inspector = ProjectInspector(tmp_path)
    real_read = inspector.read_project_file

    def fail_candidate_read(*args, **kwargs):
        if kwargs["start_line"] <= 4 <= kwargs["end_line"]:
            raise RuntimeError("candidate read failed")
        return real_read(*args, **kwargs)

    monkeypatch.setattr(inspector, "read_project_file", fail_candidate_read)
    question = {"target_id": "demo", "name": "run", "path": "Demo.kt", "declaration_line": 7}

    result = await runner.run_text_target(
        question, inspector, lib.EvalBudget(), lib.TokenCounter()
    )

    assert result["stop_reason"] == "completed_with_failures"
    assert result["failures"] == [
        {
            "tool": "read_project_file",
            "type": "RuntimeError",
            "message": "candidate read failed",
        }
    ]


def _stub_paired_targets(monkeypatch, runner):
    async def fake_target(question, _tool, _budget, _counter):
        return {
            "target_id": question["target_id"],
            "question": question,
            "declaration_candidates": [],
            "call_candidates": [],
            "unresolved_candidates": [],
            "tool_calls": [],
            "read_receipts": [],
            "failures": [],
            "stop_reason": "completed",
            "cost": {"tool_call_count": 0, "read_pages": 0},
        }

    monkeypatch.setattr(runner, "run_text_target", fake_target)
    monkeypatch.setattr(runner, "run_builtin_target", fake_target)
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_COMMAND", "")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_TIMEOUT_SECONDS", "60")


@pytest.mark.asyncio
async def test_run_marks_success_only_after_scope_exit_validation(tmp_path, monkeypatch):
    import contextlib
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    _stub_paired_targets(monkeypatch, runner)
    scope_root = tmp_path / "scope"
    scope_root.mkdir()
    events = []

    @contextlib.contextmanager
    def successful_scope(_metadata):
        yield scope_root
        events.append("scope-validated")

    monkeypatch.setattr(runner, "temporary_scope", successful_scope)
    real_write = runner._atomic_write_json

    def recording_write(path, value):
        if value.get("complete") and path.name in {
            "raw-text.json",
            "raw-builtin.json",
            "run-config.json",
        }:
            events.append(path.name)
        real_write(path, value)

    monkeypatch.setattr(runner, "_atomic_write_json", recording_write)
    output_dir = tmp_path / "run"

    await runner._run(LABELS, output_dir)

    assert events[0] == "scope-validated"
    assert len(events) == 4
    assert set(events[1:]) == {"raw-text.json", "raw-builtin.json", "run-config.json"}
    for name in ("raw-text.json", "raw-builtin.json", "run-config.json"):
        document = json.loads((output_dir / name).read_text(encoding="utf-8"))
        assert document["complete"] is True
        assert document["source_unchanged"] is True


@pytest.mark.asyncio
async def test_scope_exit_failure_keeps_partial_records_unsuccessful(tmp_path, monkeypatch):
    import contextlib
    import importlib

    runner = importlib.import_module("run_kotlin_r2_eval")
    _stub_paired_targets(monkeypatch, runner)
    scope_root = tmp_path / "scope"
    scope_root.mkdir()

    @contextlib.contextmanager
    def failing_scope(_metadata):
        yield scope_root
        raise RuntimeError("source hash changed during exit validation")

    monkeypatch.setattr(runner, "temporary_scope", failing_scope)
    output_dir = tmp_path / "run"

    with pytest.raises(RuntimeError, match="exit validation"):
        await runner._run(LABELS, output_dir)

    config = json.loads((output_dir / "run-config.json").read_text(encoding="utf-8"))
    assert config["complete"] is False
    assert config.get("source_unchanged") is not True
    assert "finished_at" not in config
    for name in ("raw-text.json", "raw-builtin.json"):
        raw = json.loads((output_dir / name).read_text(encoding="utf-8"))
        assert raw["complete"] is False
        assert raw.get("source_unchanged") is not True
        assert len(raw["targets"]) == 6
        assert all(target["question"] and target["execution_order"] for target in raw["targets"])


def _perfect_raw(method, include_external=True):
    import copy

    labels = json.loads(LABELS.read_text(encoding="utf-8"))
    _, questions = lib.load_approved_questions(LABELS)
    raw = {
        "schema_version": 1,
        "method": method,
        "complete": True,
        "source_unchanged": True,
        "labels_sha256": lib.APPROVED_LABELS_SHA256,
        "questions_sha256": hashlib.sha256(lib.canonical_json(questions).encode("utf-8")).hexdigest(),
        "targets": [],
    }
    for target in labels["targets"]:
        declaration = target["declaration"]
        declarations = [
            {
                "path": declaration["path"],
                "line": declaration["line"],
                "name": declaration["name"],
                "source": method,
            }
        ]
        for similar in target.get("similar_name_interference", {}).get("items", []):
            declarations.append(
                {"path": similar["path"], "line": similar["line"], "name": similar["name"], "source": method}
            )
        calls = []
        receipts = [
            {
                "path": declaration["path"],
                "start_line": declaration["line"],
                "end_line": declaration.get("end_line", declaration["line"]),
                "truncated": False,
                "delivered": True,
                "content_sha256": "0" * 64,
            }
        ]
        for gold_call in target["direct_calls"]:
            if not include_external and gold_call["target_declaration"] is None:
                continue
            callee_declaration = gold_call["target_declaration"]
            declaration_candidates = []
            if callee_declaration is not None:
                declaration_candidates = [
                    {
                        "path": callee_declaration["path"],
                        "line": callee_declaration["line"],
                        "name": callee_declaration["name"],
                        "qn": callee_declaration["qualified_name"],
                        "source": method,
                    }
                ]
                receipts.append(
                    {
                        "path": callee_declaration["path"],
                        "start_line": callee_declaration["line"],
                        "end_line": callee_declaration["line"],
                        "truncated": False,
                        "delivered": True,
                        "content_sha256": "1" * 64,
                    }
                )
            calls.append(
                {
                    "candidate_id": f"{method}-{gold_call['call_id']}",
                    "call_site": {"path": declaration["path"], "line": gold_call["line"]},
                    "callee_name": gold_call["callee_name"],
                    "declaration_candidates": declaration_candidates,
                    "resolution": "candidate" if declaration_candidates else "unresolved",
                    "source": method,
                }
            )
        raw["targets"].append(
            {
                "target_id": target["target_id"],
                "question": next(q for q in questions if q["target_id"] == target["target_id"]),
                "declaration_candidates": declarations,
                "call_candidates": calls,
                "unresolved_candidates": [c["candidate_id"] for c in calls if not c["declaration_candidates"]],
                "tool_calls": [],
                "read_receipts": receipts,
                "failures": [],
                "stop_reason": "completed",
                "cost": {
                    "tool_call_count": 1,
                    "retrieval_call_count": 0,
                    "read_call_count": 1,
                    "read_pages": len(receipts),
                    "request_tokens": 2,
                    "response_tokens": 3,
                    "total_tokens": 5,
                    "call_elapsed_ms": 4,
                    "target_elapsed_ms": 4,
                },
            }
        )
    return copy.deepcopy(raw)


def _questions_document():
    _, questions = lib.load_approved_questions(LABELS)
    return {
        "labels_sha256": lib.APPROVED_LABELS_SHA256,
        "questions_sha256": hashlib.sha256(lib.canonical_json(questions).encode("utf-8")).hexdigest(),
        "questions": questions,
    }


def _score_synthetic(text, builtin):
    import importlib

    scorer = importlib.import_module("score_kotlin_r2_eval")
    labels = json.loads(LABELS.read_text(encoding="utf-8"))
    return scorer.score_records(labels, _questions_document(), {"text": text, "builtin": builtin})


def test_scorer_recovers_four_positive_edges_and_keeps_external_separate():
    scores = _score_synthetic(_perfect_raw("text"), _perfect_raw("builtin"))

    for method in ("text", "builtin"):
        assert scores["methods"][method]["project_source_calls"] == {
            "denominator": 4,
            "hits": 4,
            "misses": 0,
            "recall": 1.0,
            "per_call": {
                "kotlin-utils-004-call-001": "hit",
                "kotlin-utils-005-call-001": "hit",
                "kotlin-utils-005-call-002": "hit",
                "kotlin-utils-006-call-002": "hit",
            },
        }
        assert scores["methods"][method]["external_boundary"]["total"] == 21
        assert scores["methods"][method]["external_boundary"]["unresolved_candidate"] == 21
        assert scores["methods"][method]["external_boundary"]["false_positive_count"] == 0
        assert scores["methods"][method]["declaration"]["hits"] == 6
        assert scores["methods"][method]["cost"]["total_tokens"] == 30
    assert "precision" not in json.dumps(scores).lower()


def test_scorer_requires_both_call_line_and_expected_declaration():
    wrong_line = _perfect_raw("text")
    wrong_declaration = _perfect_raw("builtin")
    text_call = wrong_line["targets"][4]["call_candidates"][1]
    assert text_call["call_site"]["line"] == 54
    text_call["call_site"]["line"] = 53
    builtin_call = wrong_declaration["targets"][4]["call_candidates"][1]
    builtin_call["declaration_candidates"][0]["line"] = 24

    scores = _score_synthetic(wrong_line, wrong_declaration)

    for method in ("text", "builtin"):
        metrics = scores["methods"][method]["project_source_calls"]
        assert metrics["denominator"] == 4
        assert metrics["hits"] == 3
        assert metrics["misses"] == 1
        assert metrics["recall"] == 0.75
        assert metrics["per_call"]["kotlin-utils-005-call-002"] != "hit"


def test_scorer_external_absence_is_not_false_positive():
    scores = _score_synthetic(
        _perfect_raw("text", include_external=False),
        _perfect_raw("builtin", include_external=False),
    )

    for method in ("text", "builtin"):
        external = scores["methods"][method]["external_boundary"]
        assert external["total"] == 21
        assert external["not_returned"] == 21
        assert external["false_positive_count"] == 0
        assert scores["methods"][method]["project_source_calls"]["recall"] == 1.0


def test_scorer_rejects_incomplete_or_mismatched_raw_records():
    incomplete = _perfect_raw("text")
    incomplete["complete"] = False
    with pytest.raises(lib.ScoreError, match="complete"):
        _score_synthetic(incomplete, _perfect_raw("builtin"))

    mismatched = _perfect_raw("builtin")
    mismatched["questions_sha256"] = "0" * 64
    with pytest.raises(lib.ScoreError, match="questions_sha256"):
        _score_synthetic(_perfect_raw("text"), mismatched)


def test_scorer_reports_readback_success_without_changing_recall():
    text = _perfect_raw("text")
    text["targets"][0]["read_receipts"][0]["delivered"] = False
    scores = _score_synthetic(text, _perfect_raw("builtin"))

    assert scores["methods"]["text"]["readback"]["success_rate"] < 1.0
    assert scores["methods"]["text"]["project_source_calls"]["recall"] == 1.0


def test_scorer_distinguishes_page_delivery_from_candidate_location_coverage():
    text = _perfect_raw("text")
    record = text["targets"][3]
    declaration = record["question"]
    record["read_receipts"] = [
        {
            "path": declaration["path"],
            "start_line": declaration["declaration_line"],
            "end_line": declaration["declaration_line"],
            "truncated": False,
            "delivered": True,
            "content_sha256": "0" * 64,
        }
    ]

    scores = _score_synthetic(text, _perfect_raw("builtin"))
    readback = scores["methods"]["text"]["targets"]["kotlin-utils-004"]["readback"]

    assert readback["success_rate"] == 1.0
    assert readback["required_locations"] == 3
    assert readback["covered_locations"] == 1
    assert readback["coverage_rate"] == 1 / 3
    assert readback["uncovered_locations"] == [
        {"target_id": "kotlin-utils-004", "path": declaration["path"], "line": 92},
        {
            "target_id": "kotlin-utils-004",
            "path": "common_ktx/src/main/java/com/tal/xes/app/common/ktx/utils/LocationManagerUtil.kt",
            "line": 97,
        },
    ]

    import importlib

    report = importlib.import_module("score_kotlin_r2_eval").render_report(scores)
    assert "候选位置覆盖" in report
    assert "1/3 (33.33%)" in report
