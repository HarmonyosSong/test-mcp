"""Read-only acceptance checks for Swift regex repair and conservative raw fallback."""

import hashlib
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
BASE = ROOT / "experiments/code_index"
sys.path.insert(0, str(BASE))
from swift_r2_eval_lib import (
    TokenCounter,
    canonical_json,
    load_regression_labels,
    score_records,
)


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def document(path):
    return json.loads(path.read_text())


def normalize(value, key=None):
    if isinstance(value, dict):
        return {k: normalize(v, k) for k, v in value.items()}
    if isinstance(value, list):
        return [normalize(item) for item in value]
    if isinstance(value, str):
        if key in {"next_cursor", "caller_cursor"}:
            return "<cursor>"
        return re.sub(r"harmony-[a-f0-9]{32}", "harmony-<snapshot>", value)
    return value


def main():
    run = BASE / "swift-paired-2026-12-18-review-r4-fixed"
    old_run = BASE / "swift-paired-2026-12-18-review-r3-fixed"
    frozen = BASE / "swift-regression-2026-12-18"
    labels_path = frozen / "swift-regression-labels.json"
    metadata, expected_questions = load_regression_labels(labels_path)
    labels = document(labels_path)
    manifest = document(frozen / "manifest.json")
    questions = document(run / "questions.json")
    config = document(run / "run-config.json")
    raws = {
        method: document(run / f"raw-{method}.json") for method in ("text", "builtin")
    }
    scores = score_records(labels, questions, raws, config)
    assert scores == document(run / "scores.json")
    assert questions == document(frozen / "questions.json")
    assert questions["questions"] == expected_questions
    assert labels["source_files"] == config["source_files"] == manifest["files"]
    assert digest(frozen / "manifest.json") == config["source_manifest_sha256"]
    for row in manifest["files"]:
        for root in (
            frozen / "sources",
            Path(manifest["repository"]["workspace_path"]),
        ):
            path = root / row["path"]
            assert digest(path) == row["sha256"], str(path)
            assert len(path.read_text().splitlines()) == row["line_count"], str(path)

    counter = TokenCounter()
    normalized_equal = {}
    receipt_counts = {}
    for method, raw in raws.items():
        assert raw["complete"] and raw["source_unchanged"]
        assert raw["budget"] == config["budget"]
        assert raw["labels_sha256"] == metadata["labels_sha256"]
        assert raw["questions_sha256"] == config["questions_sha256"]
        assert len(raw["targets"]) == 6
        old = document(old_run / f"raw-{method}.json")
        assert [r["target_id"] for r in old["targets"]] == [
            r["target_id"] for r in raw["targets"]
        ]
        receipt_counts[method] = 0
        for target, previous in zip(raw["targets"], old["targets"]):
            assert target["stop_reason"] == "completed" and not target["failures"]
            calls = target["tool_calls"]
            cost = target["cost"]
            request_sum = response_sum = 0
            for call in calls:
                assert "error" not in call
                request_tokens = counter.count(canonical_json(call["request"]))
                response_tokens = counter.count(canonical_json(call["response"]))
                assert request_tokens == call["request_tokens"]
                assert response_tokens == call["response_tokens"]
                request_sum += request_tokens
                response_sum += response_tokens
            reads = sum(c["request"]["tool"] == "read_project_file" for c in calls)
            assert cost["tool_call_count"] == len(calls)
            assert cost["read_call_count"] == reads
            assert cost["retrieval_call_count"] == len(calls) - reads
            assert cost["read_pages"] == len(target["read_receipts"])
            assert cost["request_tokens"] == request_sum
            assert cost["response_tokens"] == response_sum
            assert cost["total_tokens"] == request_sum + response_sum
            assert cost["call_elapsed_ms"] == round(
                sum(c["elapsed_ms"] for c in calls), 3
            )
            budget = config["budget"]
            assert len(calls) <= budget["max_tool_calls"]
            assert cost["read_pages"] <= budget["max_read_pages"]
            assert cost["total_tokens"] <= budget["max_tokens"]
            assert cost["target_elapsed_ms"] <= budget["max_seconds"] * 1000
            for receipt in target["read_receipts"]:
                response = calls[receipt["tool_call_index"]]["response"]
                pages = [response, *response.get("additional_pages", [])]
                matches = [
                    p
                    for p in pages
                    if all(
                        p.get(k) == receipt[k]
                        for k in ("path", "start_line", "end_line", "truncated")
                    )
                ]
                assert len(matches) == 1
                page = matches[0]
                assert (
                    hashlib.sha256(page["content"].encode()).hexdigest()
                    == receipt["content_sha256"]
                )
                assert not receipt["delivered"] or not page["truncated"]
                receipt_counts[method] += 1
            assert len(calls) == len(previous["tool_calls"])
            for call, prev in zip(calls, previous["tool_calls"]):
                for field in ("request", "response"):
                    assert normalize(call[field]) == normalize(prev[field]), (
                        method,
                        target["target_id"],
                        field,
                    )
            excluded = {"tool_calls", "cost", "read_receipts"}
            assert normalize(
                {k: v for k, v in target.items() if k not in excluded}
            ) == normalize({k: v for k, v in previous.items() if k not in excluded})
            assert target["read_receipts"] == previous["read_receipts"]
        normalized_equal[method] = True

    protection = document(BASE / "swift-node-protection-2026-12-18.json")
    assert (
        digest(BASE / "kotlin-sample-labels-2026-12-17-r2.json")
        == protection["kotlin_frozen_labels_sha256"]
    )
    files = sorted(
        path
        for path in BASE.glob("kotlin-r2-paired-2026-12-17*/**/*")
        if path.is_file()
    )
    assert len(files) == 26
    records = "".join(
        f"{path.relative_to(BASE).as_posix()}\0{digest(path)}\n" for path in files
    )
    assert (
        hashlib.sha256(records.encode()).hexdigest()
        == protection["kotlin_26_files_aggregate_sha256"]
    )
    for name, expected in protection["swift_historical_files"].items():
        assert digest(ROOT / name) == expected, name
    for filename, key in (
        ("manifest.json", "swift_regression_manifest_sha256"),
        ("swift-regression-labels.json", "swift_regression_labels_sha256"),
        ("questions.json", "swift_regression_questions_file_sha256"),
    ):
        assert digest(frozen / filename) == protection[key]
    assert (
        questions["questions_sha256"]
        == protection["swift_regression_questions_canonical_sha256"]
    )

    reproductions = document(BASE / "swift-review-2026-12-18/results-r5.json")
    assert len(reproductions) == 28
    for result in reproductions:
        assert result["swiftc_exit_code"] == 0
        name = result["case"]
        budget_case = name == "raw_candidate_fallback_obeys_parse_budget"
        count = int(
            name
            in {
                "concrete_receiver",
                "overridable_class_method",
                "static_method_control",
                "raw_comment_and_string_candidates_require_ast",
            }
        )
        assert len(result["outbound"]["callees"]) == count, name
        assert len(result["inbound"]["locations"]) == count, name
        if name in {"generic_method", "generic_owner"}:
            reason = "unsupported_type_syntax"
        elif name == "extended_regex_two_hashes":
            reason = "unknown_receiver_type"
        elif count == 0 and not budget_case:
            reason = "ambiguous_member"
        else:
            reason = None
        for direction in ("outbound", "inbound"):
            nav = result[direction]
            assert nav["scan"]["limited"] == budget_case
            if budget_case:
                assert nav["scan"]["parsed_files"] == 2
            if name == "extended_regex_two_hashes":
                assert nav["scan"]["parse_errors"] == 1
            else:
                assert nav["scan"]["parse_errors"] == 0
            if reason:
                assert reason in [item["reason"] for item in nav["unresolved"]], (
                    name,
                    direction,
                )
        if count:
            expected = (
                "virtual_candidate"
                if name == "overridable_class_method"
                else "deterministic"
            )
            assert result["eval_projection"][0]["resolution"] == expected
        if name == "raw_candidate_fallback_with_extension_masked":
            assert result["fault_injection"]
        if name == "extended_regex_block_marker":
            assert not result["extension_file_ast_has_error"]
            assert "extension Cell" in result["candidate_text"]
    print(
        json.dumps(
            {
                "score_recalculation_matches": True,
                "frozen_and_cached_sources_verified": len(manifest["files"]),
                "tool_tokens_costs_budgets_and_receipts_verified": True,
                "receipt_counts": receipt_counts,
                "normalized_previous_current_requests_responses_and_records_equal": normalized_equal,
                "kotlin_historical_files_verified": len(files),
                "swift_historical_files_verified": len(
                    protection["swift_historical_files"]
                ),
                "compiler_checked_reproductions": len(reproductions),
                "remaining_blocking_findings": [],
                "raw_fallback_ast_confirmation_and_budget_verified": True,
                "methods": {
                    method: {
                        key: result[key]
                        for key in (
                            "declaration",
                            "deterministic",
                            "virtual_candidates",
                            "unresolved",
                            "readback",
                            "cost",
                        )
                    }
                    for method, result in scores["methods"].items()
                },
            },
            ensure_ascii=False,
            indent=2,
        )
    )


if __name__ == "__main__":
    main()
