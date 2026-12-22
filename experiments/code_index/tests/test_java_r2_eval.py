import hashlib
import importlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1]))
import java_r2_eval_lib as lib


@pytest.mark.parametrize("script", ["run_java_r2_eval.py", "score_java_r2_eval.py"])
def test_isolated_cli_entry_points_load_local_modules(script, tmp_path):
    result = subprocess.run(
        [sys.executable, "-I", str(Path(__file__).parents[1] / script), "--help"],
        cwd=tmp_path,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, result.stderr
    assert "--help" in result.stdout


def test_java_budget_and_tokenizer_are_fixed():
    budget = lib.EvalBudget()
    assert (budget.max_tool_calls, budget.max_read_pages) == (32, 20)
    assert (budget.max_tokens, budget.max_seconds) == (60_000, 90)
    assert lib.TokenCounter().encoding_name == "o200k_base"


def test_frozen_regression_questions_hide_answers_and_bind_hashes():
    labels_path = Path(__file__).parents[1] / "java-regression-2026-12-18/java-regression-labels.json"
    metadata, questions = lib.load_regression_labels(labels_path)
    assert metadata["labels_sha256"] == hashlib.sha256(labels_path.read_bytes()).hexdigest()
    assert metadata["source_commit"] == lib.EXPECTED_SOURCE_COMMIT
    assert len(metadata["source_files"]) == len(questions) + 2 == 9
    assert len(questions) == 7
    assert all(set(question) == {
        "target_id", "name", "path", "declaration_line", "direction", "depth"
    } for question in questions)
    assert "expected_calls" not in json.dumps(questions)


def test_java_declaration_and_body_lexical_projection():
    matches = [
        {"path": "A.java", "line": 3, "excerpt": "public static void write() {"},
        {"path": "B.java", "line": 8, "excerpt": "// void write() {}"},
        {"path": "C.java", "line": 9, "excerpt": "Sink.write();"},
    ]
    assert lib.declaration_candidates_from_text(matches, "write") == [
        {"path": "A.java", "line": 3, "name": "write", "source": "text_declaration"}
    ]
    source = """class Demo {
  void run() {
    // ignored()
    String text = \"alsoIgnored()\";
    Sink.write();
  }
}
"""
    assert lib.extract_call_occurrences(source, 2) == [
        {
            "callee_name": "write",
            "line": 5,
            "column": 10,
            "expression": "Sink.write();",
        }
    ]


def test_trace_projection_separates_deterministic_virtual_and_inbound():
    question = {
        "target_id": "case",
        "name": "write",
        "path": "Sink.java",
        "declaration_line": 3,
        "direction": "inbound",
        "depth": 1,
    }
    response = {
        "navigation": {
            "locations": [
                {
                    "path": "Page.java",
                    "name": "submit",
                    "qualified_name": "demo.Page.submit",
                    "start_line": 8,
                    "call_line": 9,
                }
            ],
            "scan": {"limited": False, "parse_errors": 0},
        }
    }
    assert lib.call_candidates_from_trace(response, question, "qn") == [
        {
            "call_site": {"path": "Page.java", "line": 9},
            "callee_name": "write",
            "direction": "inbound",
            "hop": 1,
            "declaration_candidates": [
                {
                    "path": "Sink.java",
                    "line": 3,
                    "name": "write",
                    "qn": "qn",
                    "source": "builtin_trace",
                }
            ],
            "caller_declaration": {
                "path": "Page.java",
                "line": 8,
                "name": "submit",
                "qn": "demo.Page.submit",
            },
            "resolution": "deterministic",
            "dispatch": None,
            "scan_incomplete": False,
            "source": "builtin_trace",
        }
    ]
    response["navigation"]["locations"][0].update(
        resolution="lexical_candidate", dispatch="virtual_candidate"
    )
    assert lib.call_candidates_from_trace(response, question, "qn")[0]["resolution"] == (
        "virtual_candidate"
    )
    response["navigation"]["locations"][0].pop("dispatch")
    assert lib.call_candidates_from_trace(response, question, "qn")[0]["resolution"] == (
        "lexical_candidate"
    )


def _record(question, calls, covered=True):
    receipts = []
    for call in calls:
        site = call["call_site"]
        receipts.append(
            {
                "path": site["path"],
                "start_line": site["line"],
                "end_line": site["line"],
                "delivered": covered,
                "truncated": False,
                "content_sha256": "x",
                "tool_call_index": 0,
            }
        )
        for declaration in call["declaration_candidates"]:
            receipts.append(
                {
                    "path": declaration["path"],
                    "start_line": declaration["line"],
                    "end_line": declaration["line"],
                    "delivered": covered,
                    "truncated": False,
                    "content_sha256": "x",
                    "tool_call_index": 0,
                }
            )
    receipts.append(
        {
            "path": question["path"],
            "start_line": question["declaration_line"],
            "end_line": question["declaration_line"],
            "delivered": covered,
            "truncated": False,
            "content_sha256": "x",
            "tool_call_index": 0,
        }
    )
    return {
        "target_id": question["target_id"],
        "question": question,
        "declaration_candidates": [
            {
                "path": question["path"],
                "line": question["declaration_line"],
                "name": question["name"],
            }
        ],
        "call_candidates": calls,
        "unresolved_candidates": [],
        "read_receipts": receipts,
        "failures": [],
        "stop_reason": "completed",
        "cost": {
            "tool_call_count": 1,
            "retrieval_call_count": 0,
            "read_call_count": 1,
            "read_pages": len(receipts),
            "request_tokens": 1,
            "response_tokens": 2,
            "total_tokens": 3,
            "call_elapsed_ms": 1,
            "target_elapsed_ms": 2,
        },
    }


def test_score_separates_categories_and_requires_readback_coverage():
    question = {
        "target_id": "case",
        "name": "write",
        "path": "Sink.java",
        "declaration_line": 3,
        "direction": "inbound",
        "depth": 1,
    }
    declaration = {"path": "Sink.java", "line": 3, "name": "write"}
    labels = {
        "snapshot": {"resolved_commit": "abc"},
        "scope": {"directory": "frozen", "files": 1},
        "targets": [
            {
                "target_id": "case",
                "declaration": declaration,
                "expected_calls": [
                    {
                        "call_id": "direct",
                        "direction": "inbound",
                        "call_site": {"path": "A.java", "line": 10},
                        "callee_name": "write",
                        "target_declaration": declaration,
                        "classification": "deterministic",
                    },
                    {
                        "call_id": "virtual",
                        "direction": "inbound",
                        "call_site": {"path": "B.java", "line": 20},
                        "callee_name": "write",
                        "target_declaration": declaration,
                        "classification": "virtual_candidate",
                    },
                ],
                "unresolved_calls": [
                    {
                        "call_id": "blocked",
                        "direction": "inbound",
                        "call_site": {"path": "C.java", "line": 30},
                        "callee_name": "write",
                        "reason": "shadow",
                    }
                ],
            }
        ],
    }
    calls = []
    for index, classification in enumerate(("deterministic", "virtual_candidate"), 1):
        calls.append(
            {
                "call_site": {"path": f"{chr(64 + index)}.java", "line": index * 10},
                "callee_name": "write",
                "direction": "inbound",
                "hop": 1,
                "declaration_candidates": [declaration],
                "resolution": classification,
                "source": "builtin_trace",
            }
        )
    questions_doc = {"questions": [question]}
    questions_doc["questions_sha256"] = hashlib.sha256(
        lib.canonical_json(questions_doc["questions"]).encode()
    ).hexdigest()
    questions_doc["labels_sha256"] = "labels"
    raw = {
        method: {
            "method": method,
            "complete": True,
            "source_unchanged": True,
            "labels_sha256": "labels",
            "questions_sha256": questions_doc["questions_sha256"],
            "targets": [_record(question, calls, covered=method == "builtin")],
        }
        for method in ("text", "builtin")
    }
    scores = lib.score_records(labels, questions_doc, raw)
    assert scores["methods"]["builtin"]["deterministic"]["hits"] == 1
    assert scores["methods"]["builtin"]["virtual_candidates"]["hits"] == 1
    assert scores["methods"]["builtin"]["unresolved"]["per_call"]["blocked"] == "not_returned"
    assert scores["methods"]["builtin"]["readback"]["coverage_rate"] == 1
    assert scores["methods"]["text"]["readback"]["coverage_rate"] < 1


def test_temporary_scope_copies_only_frozen_files(tmp_path):
    runner = importlib.import_module("run_java_r2_eval")
    original = tmp_path / "original"
    frozen = tmp_path / "frozen"
    source = original / "src/A.java"
    source.parent.mkdir(parents=True)
    source.write_text("class A {}\n")
    copied = frozen / "src/A.java"
    copied.parent.mkdir(parents=True)
    copied.write_bytes(source.read_bytes())
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    manifest = frozen.parent / "manifest.json"
    manifest.write_text("{}")
    metadata = {
        "workspace_path": str(original),
        "scope_directory": str(frozen),
        "source_manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
        "source_files": [{"path": "src/A.java", "sha256": digest}],
    }
    with runner.temporary_scope(metadata) as scope:
        assert (scope / "src/A.java").read_bytes() == source.read_bytes()
        assert not (scope / "other.java").exists()
