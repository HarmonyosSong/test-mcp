import hashlib
import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]


def test_offline_matrix_classifies_all_24_cases_and_detects_missing_consult():
    data = json.loads((BASE / "offline-results.json").read_text(encoding="utf-8"))
    matrix_sha = hashlib.sha256((BASE / "ROUTING-MATRIX.json").read_bytes()).hexdigest()
    assert data["matrix_sha256"] == matrix_sha
    matrix = data["matrix"]
    assert matrix["total"] == 24
    assert matrix["scope_needs_a2a_matched"] == 24
    assert matrix["mismatches"] == []
    assert matrix["a2a_required_cases"] == 10
    assert matrix["missing_consult_detected"] == 10
    assert matrix["non_a2a_cases"] == 14
    assert matrix["non_a2a_passed_without_consult"] == 14
    assert matrix["unnecessary_consult_required"] == 0
    assert len(data["rows"]) == 24
    assert all(row["boundary_result"] in {"blocked", "accepted"} for row in data["rows"])


def test_offline_replay_preserves_existing_60_answer_baseline():
    data = json.loads((BASE / "offline-results.json").read_text(encoding="utf-8"))
    replay = data["existing_60_replay"]
    expected = [
        "control/swift-setmode-callers/r6",
        "control/swift-setmode-callers/r8",
        "hint/java-localcache-write/r3",
        "hint/java-localcache-write/r10",
    ]
    assert replay["total"] == 60
    assert replay["expected_rejections"] == expected
    assert replay["actual_rejections"] == expected
    assert replay["accepted"] == 56
    assert replay["matched_expectation"] is True
