import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]


def load(path):
    return json.loads(path.read_text(encoding="utf-8"))


def test_wait600_complete_and_frozen():
    summary = load(BASE / "real-observation-summary.json")
    index = load(BASE / "raw/index.json")
    assert summary["total"] == 2
    assert summary["completed_runs"] == 2
    assert summary["scope_mismatches"] == []
    assert summary["a2a_mismatches"] == []
    assert index["a2a_wait_seconds"] == 600
    assert index["frozen_sources_verified_before"] is True
    assert index["frozen_sources_verified_after"] is True
    assert index["compass_configured"] is True
    assert len(index["runs"]) == 2


def test_wait600_metrics_and_citation_metrics_are_separate():
    summary = load(BASE / "real-observation-summary.json")
    review = load(BASE / "quality-review.json")
    totals = summary["totals"]
    assert totals["completed_external_evidence"] == 2
    assert totals["wait_timeout"] == 0
    assert totals["connection_failed"] == 0
    assert totals["fallback_runs"] == 0
    assert totals["task_id_visible_runs"] == 2
    assert totals["terminal_state_visible_runs"] == 2
    assert totals["intermediate_status_update_visible_runs"] == 0
    assert totals["citation_in_final_answer_runs"] == 2
    assert totals["completed_evidence_citation_rate"] == 1
    assert totals["completed_evidence_runs_not_cited"] == []
    assert totals["question_clipped_over_1000"] == 1
    assert totals["question_truncated_in_brief"] == 1
    assert totals["final_answer_quality"] == {"correct": 2}
    assert len(review["rows"]) == 2
    assert all(row["quality"] == "correct" for row in review["rows"])
    assert all(row["cited_external_evidence"] is True for row in review["rows"])
    assert any("server_consult_recovered" in caveat for caveat in summary["metric_caveats"])
    for row in summary["rows"]:
        raw = load(BASE / "raw" / f"{row['task_id']}__r{row['repeat']}.json")
        usage = raw["tool_usage"]
        for field in ("server_consult_required", "server_consult_called", "server_consult_recovered",
                      "server_consult_fallbacks", "server_claim_downgraded", "server_claim_without_remote_evidence"):
            assert field in usage
            assert int(usage[field]) == int(row[field])
