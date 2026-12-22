import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]


def test_real_observation_summary_matches_scope_and_consult_metrics():
    summary = json.loads((BASE / "real-observation-summary.json").read_text(encoding="utf-8"))
    assert summary["total"] == 8
    assert summary["completed"] == 8
    assert summary["scope_mismatches"] == []
    assert summary["a2a_mismatches"] == []
    totals = summary["totals"]
    assert totals["server_consult_required"] == 3
    assert totals["server_consult_called"] == 1
    assert totals["server_consult_recovered"] == 1
    assert totals["server_consult_fallbacks"] == 0
    assert totals["server_claim_downgraded"] == 0
    assert totals["server_claim_without_remote_evidence"] == 1
    assert totals["fallback_runs"] == 0
    assert totals["non_a2a_cases_called"] == []
    assert totals["non_a2a_cases_claim_blocked"] == []
    assert len(summary["rows"]) == 8
    assert summary["by_category"]["client_source"]["runs"] == 2
    assert summary["by_category"]["ordinary"]["runs"] == 2
    assert summary["by_category"]["server_contract"]["runs"] == 2
    assert summary["by_category"]["mixed"]["runs"] == 1
    assert summary["by_category"]["incident"]["runs"] == 1


def test_quality_review_and_raw_runs_are_complete():
    review = json.loads((BASE / "quality-review.json").read_text(encoding="utf-8"))
    assert len(review["rows"]) == 8
    assert all(row["quality"] == "correct" for row in review["rows"])
    run_files = sorted((BASE / "raw").glob("*.json"))
    assert len(run_files) == 9  # 8 runs + index.json
    index = json.loads((BASE / "raw/index.json").read_text(encoding="utf-8"))
    assert len(index["runs"]) == 8
    assert index["frozen_sources_verified_before"] is True
    assert index["frozen_sources_verified_after"] is True


def test_observation_metric_fields_consistent_across_tool_usage_summary_index_and_log():
    import re
    base = BASE
    raw_files = [p for p in sorted((base / "raw").glob("*.json")) if p.name != "index.json"]
    assert len(raw_files) == 8
    index = json.loads((base / "raw/index.json").read_text(encoding="utf-8"))
    by_task = {run["task_id"]: run for run in index["runs"]}
    summary = json.loads((base / "real-observation-summary.json").read_text(encoding="utf-8"))
    log_rows = {}
    for line in (base / "run.log").read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line.startswith("{") or '"event":"run_done"' not in line:
            continue
        row = json.loads(line)
        log_rows[row["task_id"]] = row
    fields = [
        "server_consult_required", "server_consult_called", "server_consult_recovered",
        "server_consult_fallbacks", "server_claim_downgraded", "server_claim_without_remote_evidence",
    ]
    totals = {field: 0 for field in fields}
    for path in raw_files:
        run = json.loads(path.read_text(encoding="utf-8"))
        task = run["task_id"]
        usage = run["tool_usage"]
        effective = {}
        for field in fields:
            # 旧批次采集时尚未加入 server_claim_downgraded；仅在原始行缺该字段时按 0 归一，
            # 新批次（concrete-2026-12-22）要求原始 tool_usage 直接包含完整字段。
            if field not in usage and field != "server_claim_downgraded":
                raise AssertionError(f"原始 tool_usage 缺字段 {task}:{field}")
            effective[field] = int(usage.get(field, 0))
            totals[field] += effective[field]
            assert by_task[task][field] == effective[field], (task, field, by_task[task][field], effective[field])
            assert log_rows[task][field] == effective[field], (task, field, log_rows[task][field], effective[field])
    for field in fields:
        assert summary["totals"][field] == totals[field], (field, summary["totals"][field], totals[field])
