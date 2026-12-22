import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
FIELDS = [
    "server_consult_required", "server_consult_called", "server_consult_recovered",
    "server_consult_fallbacks", "server_claim_downgraded", "server_claim_without_remote_evidence",
]


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def test_wait180_batch_complete_and_frozen():
    summary = load(BASE / "real-observation-summary.json")
    index = load(BASE / "raw/index.json")
    raw_files = [p for p in sorted((BASE / "raw").glob("*.json")) if p.name != "index.json"]
    assert len(raw_files) == 6
    assert summary["total"] == 6
    assert summary["completed_runs"] == 6
    assert summary["scope_mismatches"] == []
    assert summary["a2a_mismatches"] == []
    assert index["frozen_sources_verified_before"] is True
    assert index["frozen_sources_verified_after"] is True
    assert index["a2a_wait_seconds"] == 180
    assert index["compass_configured"] is True
    assert len(index["runs"]) == 6


def test_wait180_metrics_and_quality_are_consistent():
    summary = load(BASE / "real-observation-summary.json")
    review = load(BASE / "quality-review.json")
    totals = summary["totals"]
    assert totals["completed_external_evidence"] == 4
    assert totals["wait_timeout"] == 2
    assert totals["connection_failed"] == 0
    assert totals["fallback_runs"] == 0
    assert totals["question_clipped_over_1000"] == 0
    assert totals["task_id_visible_runs"] == 4
    assert totals["terminal_state_visible_runs"] == 4
    assert totals["gap_runs"] == 2
    assert totals["gap_explanation_accurate"] == 2
    assert totals["gap_explanation_accuracy"] == 1
    assert totals["citation_in_final_answer_runs"] == 2
    assert totals["completed_evidence_runs_not_cited"] == ["server-param#r1", "server-param#r2"]
    assert totals["final_answer_quality"] == {"correct": 5, "degraded": 1}
    assert len(review["rows"]) == 6
    assert {(r["task_id"], r["repeat"]) for r in review["rows"]} == {
        (r["task_id"], r["repeat"]) for r in summary["rows"]
    }
    index = load(BASE / "raw/index.json")
    by_key = {(r["task_id"], r["repeat"]): r for r in index["runs"]}
    for row in summary["rows"]:
        key = (row["task_id"], row["repeat"])
        raw = load(BASE / "raw" / f"{row['task_id']}__r{row['repeat']}.json")
        usage = raw["tool_usage"]
        for field in FIELDS:
            assert field in usage, f"{key}:{field}"
            assert int(usage[field]) == int(row[field]), (key, field)
            assert int(by_key[key][field]) == int(row[field]), (key, field)
    for field in FIELDS:
        assert summary["totals"][field] == sum(int(r[field]) for r in summary["rows"]), field
