import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
METRIC_FIELDS = [
    "server_consult_required",
    "server_consult_called",
    "server_consult_recovered",
    "server_consult_fallbacks",
    "server_claim_downgraded",
    "server_claim_without_remote_evidence",
]


def load_json(path):
    return json.loads(path.read_text(encoding="utf-8"))


def run_key(item):
    return (item["task_id"], item["repeat"])


def test_summary_and_raw_batch_are_complete():
    spec = load_json(BASE / "experiment.json")
    summary = load_json(BASE / "real-observation-summary.json")
    raw_files = [p for p in sorted((BASE / "raw").glob("*.json")) if p.name != "index.json"]
    assert len(spec["planned_runs"]) == 9
    assert summary["total"] == 9
    assert summary["completed"] == 9
    assert summary["scope_mismatches"] == []
    assert summary["a2a_mismatches"] == []
    assert len(raw_files) == 9
    assert set(summary["by_category"]) == {"client_source", "mixed", "server_contract"}
    assert all(category["runs"] == 3 for category in summary["by_category"].values())
    assert all(category["completed"] == 3 for category in summary["by_category"].values())


def test_observation_fields_complete_and_consistent_across_products():
    base = BASE
    raw_files = [p for p in sorted((base / "raw").glob("*.json")) if p.name != "index.json"]
    index = load_json(base / "raw/index.json")
    assert len(index["runs"]) == 9
    assert index["frozen_sources_verified_before"] is True
    assert index["frozen_sources_verified_after"] is True
    by_raw_key = {run_key(run): run for run in index["runs"]}

    summary = load_json(base / "real-observation-summary.json")
    summary_by_key = {(row["task_id"], row["repeat"]): row for row in summary["rows"]}
    assert len(summary_by_key) == 9

    log_rows = {}
    for line in (base / "run.log").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line.startswith("{") or '"event":"run_done"' not in line:
            continue
        row = json.loads(line)
        log_rows[(row["task_id"], row["repeat"])] = row
    assert len(log_rows) == 9

    totals = {field: 0 for field in METRIC_FIELDS}
    for path in raw_files:
        run = load_json(path)
        key = run_key(run)
        usage = run["tool_usage"]
        for field in METRIC_FIELDS:
            # 本批次原始 tool_usage 必须直接含全部指标字段，不再做旧批次归一。
            assert field in usage, f"原始 tool_usage 缺字段 {key}:{field}"
            assert field in by_raw_key[key], f"raw/index.json 缺字段 {key}:{field}"
            assert field in log_rows[key], f"run.log 缺字段 {key}:{field}"
            assert field in summary_by_key[key], f"summary 缺字段 {key}:{field}"
            assert int(by_raw_key[key][field]) == int(usage[field]), (key, field)
            assert int(log_rows[key][field]) == int(usage[field]), (key, field)
            assert int(summary_by_key[key][field]) == int(usage[field]), (key, field)
            totals[field] += int(usage[field])
    for field in METRIC_FIELDS:
        assert summary["totals"][field] == totals[field], (field, summary["totals"][field], totals[field])
    for category, block in summary["by_category"].items():
        rows = [row for row in summary["rows"] if row["category"] == category]
        for field in METRIC_FIELDS:
            assert block[field] == sum(int(row[field]) for row in rows), (category, field)


def test_no_unrelated_compass_calls_for_client_only_tasks():
    summary = load_json(BASE / "real-observation-summary.json")
    assert summary["totals"]["non_a2a_cases_called"] == []
    assert summary["totals"]["non_a2a_cases_claim_blocked"] == []
    client = summary["by_category"]["client_source"]
    assert client["server_consult_required"] == 0
    assert client["server_consult_called"] == 0
    assert client["server_claim_without_remote_evidence"] == 0
    for row in summary["rows"]:
        if row["category"] == "client_source":
            assert row["actual_scope"] == "client_source"
            assert row["a2a_matched"] is True
            assert row["terminal"] == "completed"


def test_quality_review_covers_all_runs_and_metrics_are_clean():
    summary = load_json(BASE / "real-observation-summary.json")
    review = load_json(BASE / "quality-review.json")
    assert len(review["rows"]) == 9
    assert all(row["quality"] == "correct" for row in review["rows"])
    assert {(row["task_id"], row["repeat"]) for row in review["rows"]} == {
        (row["task_id"], row["repeat"]) for row in summary["rows"]
    }
    totals = summary["totals"]
    assert totals["server_consult_required"] == 6
    assert totals["server_consult_called"] == 6
    assert totals["server_consult_fallbacks"] == 0
    assert totals["server_claim_without_remote_evidence"] == 0
    assert totals["fallback_runs"] == 0
