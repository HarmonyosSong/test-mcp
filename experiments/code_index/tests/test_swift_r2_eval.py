import hashlib
import importlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).parents[1]))
import swift_r2_eval_lib as lib


@pytest.mark.parametrize("script", ["run_swift_r2_eval.py", "score_swift_r2_eval.py"])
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


def test_swift_budget_and_tokenizer_are_fixed():
    budget = lib.EvalBudget()
    assert (budget.max_tool_calls, budget.max_read_pages) == (32, 20)
    assert (budget.max_tokens, budget.max_seconds) == (60_000, 90)
    assert lib.TokenCounter().encoding_name == "o200k_base"


def test_frozen_swift_regression_questions_hide_answers_and_bind_hashes():
    labels_path = (
        Path(__file__).parents[1]
        / "swift-regression-2026-12-18/swift-regression-labels.json"
    )
    metadata, questions = lib.load_regression_labels(labels_path)
    assert metadata["labels_sha256"] == hashlib.sha256(labels_path.read_bytes()).hexdigest()
    assert metadata["labels_sha256"] == lib.EXPECTED_LABELS_SHA256
    assert metadata["source_commit"] == lib.EXPECTED_SOURCE_COMMIT
    assert len(metadata["source_files"]) == 11
    assert len(questions) == 6
    assert all(
        set(question)
        == {"target_id", "name", "path", "declaration_line", "direction", "depth"}
        for question in questions
    )
    assert "expected_calls" not in json.dumps(questions)
    frozen_questions = json.loads((labels_path.parent / "questions.json").read_text())
    assert frozen_questions["labels_sha256"] == metadata["labels_sha256"]
    assert frozen_questions["questions"] == questions
    source_manifest = labels_path.parent / "manifest.json"
    assert (
        hashlib.sha256(source_manifest.read_bytes()).hexdigest()
        == metadata["source_manifest_sha256"]
    )


def test_swift_declaration_and_body_lexical_projection():
    matches = [
        {"path": "A.swift", "line": 3, "excerpt": "public func write() {"},
        {"path": "B.swift", "line": 8, "excerpt": "// func write() {}"},
        {"path": "C.swift", "line": 9, "excerpt": "cell.write()"},
    ]
    assert lib.declaration_candidates_from_text(matches, "write") == [
        {"path": "A.swift", "line": 3, "name": "write", "source": "text_declaration"}
    ]
    source = """struct Demo {
  func run() {
    // ignored()
    let text = "alsoIgnored()"
    cell.write()
  }
}
"""
    assert lib.extract_call_occurrences(source, 2) == [
        {
            "callee_name": "write",
            "line": 5,
            "column": 10,
            "expression": "cell.write()",
        }
    ]


def test_trace_projection_separates_deterministic_virtual_and_inbound():
    question = {
        "target_id": "case",
        "name": "write",
        "path": "Sink.swift",
        "declaration_line": 3,
        "direction": "inbound",
        "depth": 1,
    }
    response = {
        "navigation": {
            "locations": [
                {
                    "path": "Page.swift",
                    "name": "submit",
                    "qualified_name": "demo.Page.submit",
                    "start_line": 8,
                    "call_line": 9,
                    "resolution": "lexical_candidate",
                    "dispatch": "virtual_candidate",
                }
            ],
            "scan": {"limited": False, "parse_errors": 0},
        }
    }
    projected = lib.call_candidates_from_trace(response, question, "qn")
    assert projected[0]["resolution"] == "virtual_candidate"
    assert projected[0]["dispatch"] == "virtual_candidate"
    assert projected[0]["caller_declaration"]["line"] == 8
    response["navigation"]["locations"][0].pop("dispatch")
    projected[0] = lib.call_candidates_from_trace(response, question, "qn")[0]
    assert projected[0]["resolution"] == "lexical_candidate"
    response["navigation"]["locations"][0].pop("resolution")
    projected[0] = lib.call_candidates_from_trace(response, question, "qn")[0]
    assert projected[0]["resolution"] == "deterministic"
    response["navigation"]["unresolved"] = [
        {
            "caller_path": "Page.swift",
            "call_line": 10,
            "callee_name": "write",
            "reason": "unknown_receiver",
            "binding": "swift_instance_receiver",
            "receiver": "cell",
            "receiver_type": None,
            "module_scope": "same_source_set_assumption",
        }
    ]
    diagnostics, limited = lib.unresolved_diagnostics_from_trace(response, question)
    assert limited is False
    assert diagnostics == [
        {
            "caller_path": "Page.swift",
            "call_line": 10,
            "callee_name": "write",
            "reason": "unknown_receiver",
            "binding": "swift_instance_receiver",
            "receiver": "cell",
            "receiver_type": None,
            "module_scope": "same_source_set_assumption",
            "direction": "inbound",
            "scan_incomplete": False,
        }
    ]


def _record(question, calls, covered=True, diagnostics=None):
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
        if call.get("caller_declaration"):
            declaration = call["caller_declaration"]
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
        "unresolved_diagnostics": diagnostics or [],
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


def _question_and_labels():
    question = {
        "target_id": "case",
        "name": "write",
        "path": "Sink.swift",
        "declaration_line": 3,
        "direction": "inbound",
        "depth": 1,
    }
    declaration = {"path": "Sink.swift", "line": 3, "name": "write"}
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
                        "call_site": {"path": "A.swift", "line": 10},
                        "callee_name": "write",
                        "target_declaration": declaration,
                        "classification": "deterministic",
                        "hop": 1,
                    },
                    {
                        "call_id": "virtual",
                        "direction": "inbound",
                        "call_site": {"path": "B.swift", "line": 20},
                        "callee_name": "write",
                        "target_declaration": declaration,
                        "classification": "virtual_candidate",
                        "hop": 1,
                    },
                ],
                "unresolved_calls": [
                    {
                        "call_id": "blocked",
                        "direction": "inbound",
                        "call_site": {"path": "C.swift", "line": 30},
                        "callee_name": "write",
                        "expected_reason": "unknown_receiver",
                    }
                ],
            }
        ],
    }
    questions_doc = {"questions": [question]}
    questions_doc["questions_sha256"] = hashlib.sha256(
        lib.canonical_json(questions_doc["questions"]).encode()
    ).hexdigest()
    questions_doc["labels_sha256"] = "labels"
    return question, labels, questions_doc


def _calls(resolutions):
    declaration = {"path": "Sink.swift", "line": 3, "name": "write"}
    calls = []
    for index, (path, resolution) in enumerate(
        zip(("A.swift", "B.swift"), resolutions), 1
    ):
        calls.append(
            {
                "call_site": {"path": path, "line": index * 10},
                "callee_name": "write",
                "direction": "inbound",
                "hop": 1,
                "declaration_candidates": [declaration],
                "resolution": resolution,
                "dispatch": "virtual_candidate"
                if resolution == "virtual_candidate"
                else None,
                "source": "builtin_trace" if resolution != "lexical_candidate" else "text_lexical_call",
            }
        )
    return calls


def _raw(question, questions_doc, method, calls, diagnostics=None, covered=True):
    return {
        "method": method,
        "complete": True,
        "source_unchanged": True,
        "labels_sha256": "labels",
        "questions_sha256": questions_doc["questions_sha256"],
        "targets": [
            _record(
                question,
                calls,
                covered=covered,
                diagnostics=diagnostics,
            )
        ],
    }


def test_score_separates_categories_and_classification_errors():
    question, labels, questions_doc = _question_and_labels()
    diagnostics = [
        {
            "caller_path": "C.swift",
            "call_line": 30,
            "callee_name": "write",
            "reason": "unknown_receiver",
            "direction": "inbound",
        }
    ]
    text_raw = _raw(
        question, questions_doc, "text", _calls(("lexical_candidate", "lexical_candidate")),
        covered=False,
    )
    builtin_raw = _raw(
        question, questions_doc, "builtin", _calls(("deterministic", "virtual_candidate")),
        diagnostics=diagnostics,
    )
    scores = lib.score_records(
        labels, questions_doc, {"text": text_raw, "builtin": builtin_raw}
    )
    assert scores["methods"]["builtin"]["deterministic"]["hits"] == 1
    assert scores["methods"]["builtin"]["virtual_candidates"]["hits"] == 1
    assert scores["methods"]["builtin"]["unresolved"]["per_call"]["blocked"] == "reason_hit"
    assert scores["methods"]["builtin"]["readback"]["coverage_rate"] == 1
    assert scores["methods"]["text"]["deterministic"]["hits"] == 1
    assert scores["methods"]["text"]["virtual_candidates"]["hits"] == 1
    assert scores["methods"]["text"]["readback"]["coverage_rate"] < 1
    builtin_wrong = _raw(
        question, questions_doc, "builtin",
        _calls(("virtual_candidate", "deterministic")),
        diagnostics=diagnostics,
    )
    bad = lib.score_records(
        labels, questions_doc, {"text": text_raw, "builtin": builtin_wrong}
    )
    assert bad["methods"]["builtin"]["deterministic"]["hits"] == 0
    assert bad["methods"]["builtin"]["virtual_candidates"]["hits"] == 0
    assert bad["methods"]["builtin"]["classification_errors"] == {
        "classification_mismatch": 1,
        "false_deterministic": 1,
    }
    assert bad["methods"]["builtin"]["deterministic"]["per_call"]["direct"] == "classification_mismatch"
    assert bad["methods"]["builtin"]["virtual_candidates"]["per_call"]["virtual"] == "false_deterministic"


def test_score_barrier_mismatch_and_reason_hit():
    question, labels, questions_doc = _question_and_labels()
    calls = _calls(("deterministic", "virtual_candidate"))
    blocked_call = calls[0] | {
        "call_site": {"path": "C.swift", "line": 30},
        "callee_name": "write",
    }
    wrong_diag = [
        {
            "caller_path": "C.swift",
            "call_line": 30,
            "callee_name": "write",
            "reason": "module_conflict",
            "direction": "inbound",
        }
    ]
    raw = _raw(question, questions_doc, "builtin", calls + [blocked_call], diagnostics=wrong_diag)
    scores = lib.score_records(
        labels, questions_doc,
        {"text": _raw(question, questions_doc, "text", calls), "builtin": raw},
    )
    assert scores["methods"]["builtin"]["unresolved"]["per_call"]["blocked"] == "resolved_despite_barrier"
    raw = _raw(question, questions_doc, "builtin", calls, diagnostics=wrong_diag)
    scores = lib.score_records(
        labels, questions_doc,
        {"text": _raw(question, questions_doc, "text", calls), "builtin": raw},
    )
    assert scores["methods"]["builtin"]["unresolved"]["per_call"]["blocked"] == "reason_mismatch"
    raw = _raw(question, questions_doc, "builtin", calls)
    scores = lib.score_records(
        labels, questions_doc,
        {"text": _raw(question, questions_doc, "text", calls), "builtin": raw},
    )
    assert scores["methods"]["builtin"]["unresolved"]["per_call"]["blocked"] == "not_returned"


def test_temporary_scope_copies_only_frozen_files(tmp_path):
    runner = importlib.import_module("run_swift_r2_eval")
    original = tmp_path / "original"
    frozen = tmp_path / "frozen"
    source = original / "src/A.swift"
    source.parent.mkdir(parents=True)
    source.write_text("struct A {}\n")
    copied = frozen / "src/A.swift"
    copied.parent.mkdir(parents=True)
    copied.write_bytes(source.read_bytes())
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    manifest = frozen.parent / "manifest.json"
    manifest.write_text("{}")
    metadata = {
        "workspace_path": str(original),
        "scope_directory": str(frozen),
        "source_manifest_sha256": hashlib.sha256(manifest.read_bytes()).hexdigest(),
        "source_files": [{"path": "src/A.swift", "sha256": digest}],
    }
    with runner.temporary_scope(metadata) as scope:
        assert (scope / "src/A.swift").read_bytes() == source.read_bytes()
        assert not (scope / "other.swift").exists()


def test_score_validates_run_config_hashes_and_target_completion():
    question, labels, questions_doc = _question_and_labels()
    labels["scope"]["source_manifest_sha256"] = "manifest"
    calls = _calls(("deterministic", "virtual_candidate"))
    diagnostics = [
        {
            "caller_path": "C.swift",
            "call_line": 30,
            "callee_name": "write",
            "reason": "unknown_receiver",
            "direction": "inbound",
        }
    ]
    raw = {
        "text": _raw(question, questions_doc, "text", _calls(("lexical_candidate", "lexical_candidate"))),
        "builtin": _raw(question, questions_doc, "builtin", calls, diagnostics=diagnostics),
    }
    lib_dir = Path(__file__).parents[1]
    repo_root = lib_dir.parents[1]
    config = {
        "complete": True,
        "source_unchanged": True,
        "labels_sha256": "labels",
        "questions_sha256": questions_doc["questions_sha256"],
        "source_commit": "abc",
        "source_manifest_sha256": "manifest",
        "runner_sha256": hashlib.sha256((lib_dir / "run_swift_r2_eval.py").read_bytes()).hexdigest(),
        "library_sha256": hashlib.sha256((lib_dir / "swift_r2_eval_lib.py").read_bytes()).hexdigest(),
        "implementation_sha256": {
            "swift_index.py": hashlib.sha256(
                (repo_root / "mcp_server/src/harmony_repo_mcp/swift_index.py").read_bytes()
            ).hexdigest(),
            "builtin_index.py": hashlib.sha256(
                (repo_root / "mcp_server/src/harmony_repo_mcp/builtin_index.py").read_bytes()
            ).hexdigest(),
        },
    }
    assert lib.score_records(labels, questions_doc, raw, config)["methods"]["builtin"]["virtual_candidates"]["hits"] == 1
    for key, bad in (
        ("runner_sha256", "0" * 64),
        ("library_sha256", "0" * 64),
        ("source_manifest_sha256", "bad"),
        ("labels_sha256", "bad"),
        ("source_commit", "bad"),
        ("questions_sha256", "bad"),
    ):
        bad_config = dict(config)
        bad_config[key] = bad
        with pytest.raises(lib.ScoreError):
            lib.score_records(labels, questions_doc, raw, bad_config)
    bad_impl = dict(config)
    bad_impl["implementation_sha256"] = {"swift_index.py": "0" * 64, "builtin_index.py": "0" * 64}
    with pytest.raises(lib.ScoreError):
        lib.score_records(labels, questions_doc, raw, bad_impl)
    for method in ("text", "builtin"):
        for mutation in (
            lambda record: record.update(stop_reason="budget_exhausted"),
            lambda record: record.update(failures=[{"tool": "x", "type": "failure", "message": "x"}]),
        ):
            bad_raw = json.loads(json.dumps(raw))
            mutation(bad_raw[method]["targets"][0])
            with pytest.raises(lib.ScoreError):
                lib.score_records(labels, questions_doc, bad_raw)


def test_runner_completeness_requires_all_targets_completed():
    runner = importlib.import_module("run_swift_r2_eval")
    assert runner._targets_complete([{"stop_reason": "completed", "failures": []}]) is True
    assert runner._targets_complete([{"stop_reason": "budget_exhausted", "failures": []}]) is False
    assert runner._targets_complete([{"stop_reason": "completed", "failures": [{"type": "x"}]}]) is False
