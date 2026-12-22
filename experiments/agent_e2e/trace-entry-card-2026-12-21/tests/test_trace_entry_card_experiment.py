import copy
import datetime as dt
import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
RAW = BASE / "raw"
TASKS = ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers")
ARMS = ("control", "hint")
REPEATS = (1, 2, 3, 4)


def load_module(filename: str, name: str):
    path = BASE / filename
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def load_runs():
    return {
        (arm, task, repeat): json.loads((RAW / arm / f"{task}__r{repeat}.json").read_text(encoding="utf-8"))
        for arm in ARMS for task in TASKS for repeat in REPEATS
    }


def test_experiment_has_24_complete_pairs_with_only_entry_card_difference():
    spec = json.loads((BASE / "experiment.json").read_text(encoding="utf-8"))
    card = spec["arms"]["hint"]["entry_card"]
    card_sha = hashlib.sha256(card.encode("utf-8")).hexdigest()
    assert spec["experiment_id"] == "trace-entry-card-2026-12-21"
    assert spec["arms"]["control"]["entry_card"] is None
    assert card_sha == spec["arms"]["hint"]["entry_card_sha256"]
    assert "trace_code_path" in card and "可选" in card
    assert spec["run_order"] == [
        {"repeat": 1, "order": ["control", "hint"]},
        {"repeat": 2, "order": ["hint", "control"]},
        {"repeat": 3, "order": ["control", "hint"]},
        {"repeat": 4, "order": ["hint", "control"]},
    ]
    runs = load_runs()
    assert len(runs) == 24
    index = json.loads((RAW / "index.json").read_text(encoding="utf-8"))
    assert index["experiment_id"] == spec["experiment_id"]
    assert len(index["runs"]) == 24
    assert index["frozen_sources_verified_before"] is True
    assert index["frozen_sources_verified_after"] is True
    assert index["verified_source_files_before"] == index["verified_source_files_after"] == 35
    assert {(r["arm"], r["task_id"], r["repeat"]) for r in index["runs"]} == set(runs)
    baseline_tools = None
    baseline_fp = None
    baseline_model = None
    for key, run in runs.items():
        arm, task_id, repeat = key
        assert run["experiment_id"] == spec["experiment_id"]
        assert run["arm"] == run["group"] == arm
        assert run["task_id"] == task_id and run["repeat"] == repeat
        assert run["terminal"] == "completed" and run["budget_exceeded"] is False
        assert run["frozen_sources_verified_before"] is True
        assert run["frozen_sources_verified_after"] is True
        assert run["model"]["model_name"] == "deepseek-v4.1-flash"
        assert run["config"]["budget_seconds"] == 180
        assert run["config"]["max_remote_calls"] == 0
        assert run["config"]["code_index_mode"] == "builtin"
        assert run["config"]["code_navigation_enabled"] is True
        assert run["config"]["code_catalog_enabled"] is False
        original = run["original_prompt"]
        if arm == "control":
            assert run["entry_card"] is None and run["prompt"] == original
            assert run["tool_description"]["entry_card_sha256"] is None
        else:
            assert run["entry_card"] == card
            assert run["prompt"] == card + "\n\n" + original
            assert run["tool_description"]["entry_card_sha256"] == card_sha
        assert run["tool_description"]["trace_description_sha256"] == "91a6175a0f257d8f89487b3f25526becd25048f79e52c82e84a4b4d4243e37b1"
        if baseline_tools is None:
            baseline_tools = run["tool_description"]["repository_tool_sha256"]
            baseline_fp = run["fingerprints"]
            baseline_model = run["model"]
        assert run["tool_description"]["repository_tool_sha256"] == baseline_tools
        assert run["fingerprints"] == baseline_fp
        assert run["model"] == baseline_model
    for task_id in TASKS:
        for repeat in REPEATS:
            c = runs[("control", task_id, repeat)]
            h = runs[("hint", task_id, repeat)]
            for field in ("original_prompt", "language", "dimension", "config", "model", "fingerprints", "source_bindings"):
                assert c[field] == h[field]
            assert c["tool_description"]["trace_code_path"] == h["tool_description"]["trace_code_path"]
            assert c["tool_description"]["repository_tool_sha256"] == h["tool_description"]["repository_tool_sha256"]
    # 平衡运行顺序：按每个 repeat 六次运行的实际开始时间核对先后臂序
    for entry in spec["run_order"]:
        repeat = entry["repeat"]
        records = []
        for arm in ARMS:
            for task_id in TASKS:
                run = runs[(arm, task_id, repeat)]
                records.append((dt.datetime.fromisoformat(run["started_at"].replace("Z", "+00:00")), arm))
        records.sort()
        observed = []
        for _, arm in records:
            if not observed or observed[-1] != arm:
                observed.append(arm)
        assert observed == entry["order"], (repeat, observed, entry["order"])


def test_scores_record_entry_card_trace_use_and_manual_failures():
    scores = json.loads((BASE / "scores-v6.json").read_text(encoding="utf-8"))
    assert scores["arm_checks"]["checked_runs"] == 24
    assert scores["arm_checks"]["only_prompt_entry_card_differs"] is True
    summary = scores["summary"]
    assert summary["control"]["trace_code_path_runs_using"] == 0
    assert summary["control"]["trace_code_path_calls"] == 0
    assert summary["hint"]["trace_code_path_runs_using"] == 1
    assert summary["hint"]["trace_code_path_calls"] == 1
    assert summary["control"]["runs"] == summary["hint"]["runs"] == 12
    assert summary["control"]["completed"] == summary["hint"]["completed"] == 12
    assert summary["control"]["semantic_answer_correct"] == 11
    assert summary["hint"]["semantic_answer_correct"] == 12
    assert summary["control"]["relations_all_correct"] == 12
    assert summary["hint"]["relations_all_correct"] == 12
    assert summary["control"]["call_sites_all_correct"] == 12
    assert summary["hint"]["call_sites_all_correct"] == 12
    assert summary["control"]["branches_all_correct"] == 12
    assert summary["hint"]["branches_all_correct"] == 12
    assert summary["control"]["uncertainty_ok"] == 11
    assert summary["hint"]["uncertainty_ok"] == 12
    assert summary["control"]["source_provenance_correct"] == 12
    assert summary["hint"]["source_provenance_correct"] == 12
    assert summary["control"]["evidence_all_cited_and_read"] == 11
    assert summary["hint"]["evidence_all_cited_and_read"] == 11
    assert summary["control"]["total_tool_calls"] == 94
    assert summary["hint"]["total_tool_calls"] == 93
    assert summary["control"]["total_read_pages"] == 31
    assert summary["hint"]["total_read_pages"] == 30
    assert summary["control"]["total_billing_tokens"] == 860961
    assert summary["hint"]["total_billing_tokens"] == 775573
    assert summary["control"]["total_elapsed_ms"] == 206099
    assert summary["hint"]["total_elapsed_ms"] == 207376
    assert summary["control"]["full_tool_trace_valid"] == 12
    assert summary["hint"]["full_tool_trace_valid"] == 12
    rows = {(r["arm"], r["task_id"], r["repeat"]): r for r in scores["rows"]}
    trace_row = rows[("hint", "arkts-portrait-chain", 2)]
    assert trace_row["trace_code_path_calls"] == 1
    assert trace_row["semantic_answer_correct"] is True
    assert trace_row["evidence_all_cited_and_read"] is True
    assert trace_row["read_pages"] == 2
    failed_swift = rows[("control", "swift-setmode-callers", 2)]
    assert failed_swift["semantic_answer_correct"] is False
    assert any(i["severity"] == "material" and i["code"] == "wrong_objc_attribute" for i in failed_swift["issues"])
    assert rows[("control", "arkts-portrait-chain", 2)]["evidence_all_cited_and_read"] is False
    assert rows[("hint", "java-localcache-write", 4)]["evidence_all_cited_and_read"] is False
    assert rows[("hint", "java-localcache-write", 4)]["semantic_answer_correct"] is True
    assert rows[("hint", "swift-setmode-callers", 2)]["semantic_answer_correct"] is True
    assert any(i["severity"] == "minor" for i in rows[("hint", "swift-setmode-callers", 2)]["issues"])
    assert any(i["severity"] == "minor" for i in rows[("hint", "arkts-portrait-chain", 4)]["issues"])


def test_builder_reads_manual_decisions_and_fails_when_missing_or_hash_mismatch(tmp_path):
    module = load_module("build_reviews.py", "entry_build_reviews")
    manual = json.loads((BASE / "manual-judgments.json").read_text(encoding="utf-8"))
    assert len(manual["runs"]) == 24
    assert len({(r["arm"], r["task_id"], r["repeat"]) for r in manual["runs"]}) == 24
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
    for field in ("relations", "call_sites", "branches"):
        broken = copy.deepcopy(manual)
        target = next(r for r in broken["runs"] if r["arm"] == "hint" and r["task_id"] == "swift-setmode-callers" and r["repeat"] == 1)
        target[field].pop(next(iter(target[field])))
        path2 = tmp_path / f"missing-{field}.json"
        path2.write_text(json.dumps(broken, ensure_ascii=False), encoding="utf-8")
        with pytest.raises(ValueError, match="覆盖不完整"):
            module.build_reviews(path2)
    for field in ("uncertainty", "source_correct", "declared_answer_correct", "issues"):
        broken = copy.deepcopy(manual)
        broken["runs"][0].pop(field)
        path3 = tmp_path / f"missing-{field.replace('_', '-')}.json"
        path3.write_text(json.dumps(broken, ensure_ascii=False), encoding="utf-8")
        with pytest.raises(ValueError):
            module.build_reviews(path3)
    bad_hash = copy.deepcopy(manual)
    bad_hash["runs"][0]["answer_sha256"] = "0" * 64
    path4 = tmp_path / "manual-bad-hash.json"
    path4.write_text(json.dumps(bad_hash, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match="答案哈希"):
        module.build_reviews(path4)
    reviews_out = json.loads((BASE / "reviews-v6.json").read_text(encoding="utf-8"))
    assert len(reviews_out["reviews"]) == 24
    for review in reviews_out["reviews"]:
        assert len(review["answer_sha256"]) == 64
        assert all(entry.get("quote") for field in ("relations", "call_sites", "branches")
                   for entry in review[field].values())


def test_scores_are_recomputable_and_config_mutation_is_rejected(tmp_path):
    output = tmp_path / "scores-recomputed.json"
    proc = subprocess.run(
        [sys.executable, str(BASE / "score_trace_experiment.py"), "--output", str(output)],
        capture_output=True, text=True, check=True,
    )
    assert proc.returncode == 0
    recomputed = json.loads(output.read_text(encoding="utf-8"))
    recorded = json.loads((BASE / "scores-v6.json").read_text(encoding="utf-8"))
    assert recomputed == recorded

    scorer = load_module("score_trace_experiment.py", "entry_scorer")
    spec = json.loads((BASE / "experiment.json").read_text(encoding="utf-8"))
    runs = load_runs()
    scorer.validate_arm_configuration(RAW, spec, runs)
    bad = copy.deepcopy(runs)
    bad[("control", "arkts-portrait-chain", 1)]["prompt"] = spec["arms"]["hint"]["entry_card"] + "\n\n" + bad[("control", "arkts-portrait-chain", 1)]["original_prompt"]
    with pytest.raises(ValueError, match="control 题面"):
        scorer.validate_arm_configuration(RAW, spec, bad)
    bad2 = copy.deepcopy(runs)
    bad2[("hint", "java-localcache-write", 1)]["tool_description"]["trace_description_sha256"] = "0" * 64
    with pytest.raises(ValueError, match="tool|工具说明|哈希"):
        scorer.validate_arm_configuration(RAW, spec, bad2)
    bad3 = copy.deepcopy(runs)
    bad3[("hint", "swift-setmode-callers", 1)]["frozen_sources_verified_after"] = False
    with pytest.raises(ValueError, match="冻结源码"):
        scorer.validate_arm_configuration(RAW, spec, bad3)
