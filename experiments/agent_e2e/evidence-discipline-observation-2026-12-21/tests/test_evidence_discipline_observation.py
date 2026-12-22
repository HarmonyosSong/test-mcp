import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]


def test_baseline_replays_existing_60_and_synthetic_positive_negative_cases():
    data = json.loads((BASE / "baseline-results.json").read_text(encoding="utf-8"))
    replay = data["expanded_60"]
    assert replay["total"] == 60
    assert replay["expected_rejections"] == [
        "control/swift-setmode-callers/r6",
        "control/swift-setmode-callers/r8",
        "hint/java-localcache-write/r3",
        "hint/java-localcache-write/r10",
    ]
    assert replay["actual_rejections"] == replay["expected_rejections"]
    assert replay["accepted"] == 56
    assert replay["matched_expectation"] is True
    synthetic = data["synthetic"]
    assert synthetic["total"] == 13
    assert synthetic["positive"] == 6
    assert synthetic["negative"] == 6
    assert synthetic["known_limitation"] == 1
    assert synthetic["matched_expectation"] is True
    ids = {row["id"] for row in synthetic["rows"]}
    assert "positive-valid-read-citation" in ids
    assert "negative-missing-read-citation" in ids
    assert "negative-search-only-citation" in ids
    assert "negative-unrelated-read-page" in ids
    assert "known-limitation-lexical-business-question" in ids


def test_observation_batch_has_12_completed_runs_and_zero_new_rule_triggers():
    summary = json.loads((BASE / "observation-summary.json").read_text(encoding="utf-8"))
    assert summary["total"] == 12
    all_runs = summary["summary"]["all"]
    assert all_runs["runs"] == all_runs["completed"] == 12
    assert all_runs["triggered_runs"] == 0
    assert all_runs["trigger_count"] == 0
    assert all_runs["retry_count"] == 0
    assert all_runs["fallback_count"] == 0
    assert summary["summary"]["source"]["runs"] == 9
    assert summary["summary"]["ordinary"]["runs"] == 2
    assert summary["summary"]["lexical_edge"]["runs"] == 1
    assert summary["misuse_watch"] == {
        "ordinary_triggered_runs": 0,
        "ordinary_fallback_runs": 0,
        "lexical_edge_triggered_runs": 0,
        "lexical_edge_fallback_runs": 0,
    }
    comparison = summary["historical_comparison"]
    assert comparison["source_batch_billing_ratio_vs_historical"] <= 1.05
    assert comparison["source_batch_elapsed_ratio_vs_historical"] <= 1.05


def test_observation_quality_review_covers_all_runs():
    review = json.loads((BASE / "quality-review.json").read_text(encoding="utf-8"))
    assert len(review["rows"]) == 12
    assert len({(r["task_id"], r["repeat"]) for r in review["rows"]}) == 12
    source = [r for r in review["rows"] if r["task_id"] in {
        "arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers"
    }]
    assert len(source) == 9
    assert all(r["evidence_all_cited_and_read"] is True for r in source)
    assert sum(1 for r in source if r["quality"] == "correct") == 8
    assert sum(1 for r in source if r["quality"] == "minor_wording_issue") == 1
