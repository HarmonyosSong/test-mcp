import copy
import importlib.util
import json
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
RAW = BASE / "raw"


def load_builder():
    path = BASE / "build_reviews.py"
    spec = importlib.util.spec_from_file_location("trace_hint_build_reviews", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_only_hint_result_changes_and_hint_was_actually_delivered():
    spec = json.loads((BASE / "experiment.json").read_text(encoding="utf-8"))
    assert spec["arms"]["control"]["discovery_hint"] is None
    hint_text = spec["arms"]["hint"]["discovery_hint"]
    assert "trace_code_path" in hint_text
    baseline_repo_hashes = None
    seen = set()
    for arm in ("control", "hint"):
        for repeat in (1, 2):
            for task in spec["tasks"]:
                path = RAW / arm / f"{task['task_id']}__r{repeat}.json"
                run = json.loads(path.read_text(encoding="utf-8"))
                assert run["arm"] == arm and run["repeat"] == repeat
                assert run["task_id"] == task["task_id"]
                assert run["terminal"] == "completed"
                assert run["model"]["model_name"] == "deepseek-v4.1-flash"
                assert run["config"]["budget_seconds"] == spec["budget_seconds"]
                assert run["tool_description"]["trace_description_sha256"] == "91a6175a0f257d8f89487b3f25526becd25048f79e52c82e84a4b4d4243e37b1"
                repo_hashes = run["tool_description"]["repository_tool_sha256"]
                if baseline_repo_hashes is None:
                    baseline_repo_hashes = repo_hashes
                else:
                    assert repo_hashes == baseline_repo_hashes
                if arm == "hint":
                    assert run["tool_description"]["discovery_hint"] == hint_text
                else:
                    assert run["tool_description"]["discovery_hint"] is None
                hint_delivered = 0
                for trace in run["tool_traces"]:
                    if trace.get("phase") == "response" and isinstance(trace.get("result"), dict):
                        nested = trace["result"].get("result")
                        if isinstance(nested, dict) and "discovery_hint" in nested:
                            hint_delivered += 1
                            assert nested["discovery_hint"] == hint_text
                        elif "discovery_hint" in trace["result"]:
                            hint_delivered += 1
                            assert trace["result"]["discovery_hint"] == hint_text
                if arm == "hint":
                    assert hint_delivered > 0
                else:
                    assert hint_delivered == 0
                seen.add((arm, task["task_id"], repeat))
    assert len(seen) == 12


def test_scores_record_no_natural_trace_usage_and_manual_failures():
    scores = json.loads((BASE / "scores-v6.json").read_text(encoding="utf-8"))
    summary = scores["summary"]
    assert summary["control"]["trace_code_path_calls"] == 0
    assert summary["hint"]["trace_code_path_calls"] == 0
    assert summary["control"]["trace_code_path_runs_using"] == 0
    assert summary["hint"]["trace_code_path_runs_using"] == 0
    assert summary["control"]["runs_with_hint_delivered"] == 0
    assert summary["hint"]["runs_with_hint_delivered"] == 6
    assert summary["hint"]["hint_delivered_responses"] > 0
    assert summary["control"]["semantic_answer_correct"] == 5
    assert summary["hint"]["semantic_answer_correct"] == 5
    assert summary["control"]["relations_all_correct"] == 6
    assert summary["hint"]["relations_all_correct"] == 6
    assert summary["control"]["call_sites_all_correct"] == 6
    assert summary["hint"]["call_sites_all_correct"] == 6
    assert summary["control"]["source_provenance_correct"] == 6
    assert summary["hint"]["source_provenance_correct"] == 6
    assert summary["control"]["evidence_all_cited_and_read"] == 5
    assert summary["hint"]["evidence_all_cited_and_read"] == 4
    assert summary["control"]["total_billing_tokens"] == 425496
    assert summary["hint"]["total_billing_tokens"] == 426648
    control_swift_r2 = next(
        r for r in scores["rows"] if r["arm"] == "control" and r["task_id"] == "swift-setmode-callers" and r["repeat"] == 2
    )
    hint_swift_r2 = next(
        r for r in scores["rows"] if r["arm"] == "hint" and r["task_id"] == "swift-setmode-callers" and r["repeat"] == 2
    )
    assert control_swift_r2["semantic_answer_correct"] is False
    assert any(i["code"] == "wrong_call_count" for i in control_swift_r2["issues"])
    assert hint_swift_r2["semantic_answer_correct"] is False
    assert any(i["code"] == "overclaims_runtime_dispatch_certainty" for i in hint_swift_r2["issues"])


def test_builder_reads_manual_decisions_and_fails_when_missing(tmp_path):
    module = load_builder()
    manual = json.loads((BASE / "manual-judgments.json").read_text(encoding="utf-8"))
    first = manual["runs"][0]
    first["relations"][next(iter(first["relations"]))]["status"] = "wrong"
    first["declared_answer_correct"] = False
    path = tmp_path / "manual-mutated.json"
    path.write_text(json.dumps(manual, ensure_ascii=False), encoding="utf-8")
    reviews = module.build_reviews(path)["reviews"]
    changed = next(r for r in reviews if r["group"] == first["arm"]
                   and r["task_id"] == first["task_id"] and r.get("repeat") == first["repeat"])
    changed_id = next(iter(first["relations"]))
    assert changed["relations"][changed_id]["status"] == "wrong"
    assert changed["declared_answer_correct"] is False

    broken = copy.deepcopy(manual)
    target = broken["runs"][0]
    target["relations"].pop(next(iter(target["relations"])))
    path2 = tmp_path / "manual-missing.json"
    path2.write_text(json.dumps(broken, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match="覆盖不完整"):
        module.build_reviews(path2)

    bad_hash = copy.deepcopy(manual)
    bad_hash["runs"][0]["answer_sha256"] = "0" * 64
    path3 = tmp_path / "manual-bad-hash.json"
    path3.write_text(json.dumps(bad_hash, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match="答案哈希"):
        module.build_reviews(path3)
