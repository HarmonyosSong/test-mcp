import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
RAW = BASE / "raw"


def test_experiment_only_changes_trace_description_and_collects_paired_runs():
    spec = json.loads((BASE / "experiment.json").read_text(encoding="utf-8"))
    assert spec["repeats"] == 2
    assert len(spec["tasks"]) == 3
    assert spec["arms"]["baseline"]["trace_description_override"] is None
    clear_override = spec["arms"]["clear"]["trace_description_override"]
    assert "search_code_symbols returns callable definitions only" in clear_override
    baseline_tools = None
    seen = set()
    for arm in ("baseline", "clear"):
        for repeat in (1, 2):
            for task in spec["tasks"]:
                path = RAW / arm / f"{task['task_id']}__r{repeat}.json"
                run = json.loads(path.read_text(encoding="utf-8"))
                assert run["arm"] == arm and run["repeat"] == repeat
                assert run["task_id"] == task["task_id"]
                assert run["terminal"] == "completed"
                assert run["config"]["budget_seconds"] == spec["budget_seconds"]
                assert run["model"]["model_name"] == "deepseek-v4.1-flash"
                seen.add((arm, task["task_id"], repeat))
                tool_hashes = run["tool_description"]["repository_tool_sha256"]
                other = {k: v for k, v in tool_hashes.items() if k != "trace_code_path"}
                if baseline_tools is None:
                    baseline_tools = other
                else:
                    assert other == baseline_tools
                if arm == "clear":
                    assert run["tool_description"]["trace_code_path"] == clear_override
                else:
                    assert run["tool_description"]["trace_code_path"] != clear_override
    assert len(seen) == 12


def test_experiment_v6_score_keeps_no_natural_trace_usage_and_records_cost():
    scores = json.loads((BASE / "scores-v6.json").read_text(encoding="utf-8"))
    summary = scores["summary"]
    assert summary["baseline"]["trace_code_path_runs_using"] == 0
    assert summary["clear"]["trace_code_path_runs_using"] == 0
    assert summary["baseline"]["trace_code_path_calls"] == 0
    assert summary["clear"]["trace_code_path_calls"] == 0
    assert summary["baseline"]["semantic_answer_correct"] == 5
    assert summary["clear"]["semantic_answer_correct"] == 6
    assert summary["baseline"]["evidence_all_cited_and_read"] == 4
    assert summary["clear"]["evidence_all_cited_and_read"] == 6
    assert summary["baseline"]["source_provenance_correct"] == 6
    assert summary["clear"]["source_provenance_correct"] == 6
    assert summary["baseline"]["total_billing_tokens"] == 482248
    assert summary["clear"]["total_billing_tokens"] == 600483
