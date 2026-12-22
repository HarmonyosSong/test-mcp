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
E2E = BASE.parent
RAW = BASE / "raw"
TASKS = ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers")
ARMS = ("control", "hint")
REPEATS = tuple(range(1, 11))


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


def sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_freeze_manifest_and_60_complete_pairs_only_differ_by_entry_card():
    spec = json.loads((BASE / "experiment.json").read_text(encoding="utf-8"))
    freeze = json.loads((BASE / "FREEZE.json").read_text(encoding="utf-8"))
    card = spec["arms"]["hint"]["entry_card"]
    card_sha = hashlib.sha256(card.encode("utf-8")).hexdigest()
    assert spec["experiment_id"] == "trace-entry-card-expanded-2026-12-21"
    assert spec["repeats"] == 10 and spec["total_runs"] == 60
    assert spec["arms"]["control"]["entry_card"] is None
    assert card_sha == spec["arms"]["hint"]["entry_card_sha256"]
    assert "trace_code_path" in card and "可选" in card
    assert freeze["experiment_id"] == spec["experiment_id"]
    assert freeze["frozen_before_runs"] is True
    assert freeze["files"] == {
        "experiment.json": sha(BASE / "experiment.json"),
        "SCORING-PROTOCOL.md": sha(BASE / "SCORING-PROTOCOL.md"),
        "run_trace_entry_card_experiment.ts": sha(BASE / "run_trace_entry_card_experiment.ts"),
        "dataset/tasks.json": sha(E2E / "dataset/tasks.json"),
        "protocol-v6/source-provenance.json": sha(E2E / "protocol-v6/source-provenance.json"),
        "protocol-v6/requirements.json": sha(E2E / "protocol-v6/requirements.json"),
    }
    assert freeze["runtime_files"] == {rel: sha(E2E.parent.parent / "runtime" / rel) for rel in freeze["runtime_files"]}
    assert spec["run_order"] == [
        {"repeat": r, "order": ["control", "hint"] if r % 2 == 1 else ["hint", "control"]}
        for r in range(1, 11)
    ]
    runs = load_runs()
    assert len(runs) == 60
    index = json.loads((RAW / "index.json").read_text(encoding="utf-8"))
    assert index["experiment_id"] == spec["experiment_id"]
    assert len(index["runs"]) == 60
    assert index["frozen_sources_verified_before"] is True
    assert index["frozen_sources_verified_after"] is True
    assert index["verified_source_files_before"] == index["verified_source_files_after"] == 35
    assert index["scoring_protocol"] == "agent-e2e-scoring-v6"
    assert index["scoring_protocol_sha256"] == spec["scoring_protocol_sha256"]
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
        assert run["fingerprints"]["scoring_protocol"] == spec["scoring_protocol_sha256"]
        assert run["fingerprints"]["experiment"] == sha(BASE / "experiment.json")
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


def test_previous_audited_experiment_files_untouched():
    old = E2E / "trace-entry-card-2026-12-21"
    assert sha(old / "experiment.json") == "9bffbf92226af16ae9157f51f195b7defaaa2d117e2dc136b4cda11c3c3e3a95"
    assert sha(old / "scores-v6.json") == "99d13b7c123fa84f20bc88b29a6f1a3ea1e85c3b9cbdd5543a18ad7cef67ccd7"
    assert sha(E2E / "protocol-v6/requirements.json") == "896e3f24ff2e7e21fd40d5dbb5b56a4104c214e36768166a0b21c9cb4b536e9a"


def test_scores_record_call_rate_manual_failures_and_evidence_gaps():
    scores = json.loads((BASE / "scores-v6.json").read_text(encoding="utf-8"))
    assert scores["arm_checks"]["checked_runs"] == 60
    assert scores["arm_checks"]["only_prompt_entry_card_differs"] is True
    assert scores["scoring_exemptions"] == [{
        "language": "swift",
        "phrase": "全仓库 swift",
        "reason": "语言名 swift 紧邻“仓库”被 v6 未知仓库正则误判；原句为“全仓库 swift 文件里”，不构成来源主张",
    }]
    s = scores["summary"]
    assert s["control"]["runs"] == s["hint"]["runs"] == 30
    assert s["control"]["completed"] == s["hint"]["completed"] == 30
    assert s["control"]["trace_code_path_runs_using"] == 0
    assert s["control"]["trace_code_path_calls"] == 0
    assert s["hint"]["trace_code_path_runs_using"] == 1
    assert s["hint"]["trace_code_path_calls"] == 2
    assert s["control"]["trace_code_path_call_rate"] == 0.0
    assert abs(s["hint"]["trace_code_path_call_rate"] - 1 / 30) < 1e-12
    assert abs(s["hint"]["trace_code_path_calls_per_run"] - 2 / 30) < 1e-12
    assert s["control"]["semantic_answer_correct"] == 29
    assert s["hint"]["semantic_answer_correct"] == 26
    assert s["control"]["relations_all_correct"] == s["hint"]["relations_all_correct"] == 30
    assert s["control"]["call_sites_all_correct"] == s["hint"]["call_sites_all_correct"] == 30
    assert s["control"]["branches_all_correct"] == s["hint"]["branches_all_correct"] == 30
    assert s["control"]["uncertainty_ok"] == 30
    assert s["hint"]["uncertainty_ok"] == 28
    assert s["control"]["source_provenance_correct"] == s["hint"]["source_provenance_correct"] == 30
    assert s["control"]["evidence_all_cited_and_read"] == 28
    assert s["hint"]["evidence_all_cited_and_read"] == 28
    assert s["control"]["total_tool_calls"] == 249
    assert s["hint"]["total_tool_calls"] == 250
    assert s["control"]["total_read_pages"] == 85
    assert s["hint"]["total_read_pages"] == 89
    assert s["control"]["total_billing_tokens"] == 2195403
    assert s["hint"]["total_billing_tokens"] == 2157438
    assert s["control"]["total_elapsed_ms"] == 559615
    assert s["hint"]["total_elapsed_ms"] == 558734
    assert s["control"]["full_tool_trace_valid"] == s["hint"]["full_tool_trace_valid"] == 30
    rows = {(r["arm"], r["task_id"], r["repeat"]): r for r in scores["rows"]}
    trace_row = rows[("hint", "java-localcache-write", 2)]
    assert trace_row["trace_code_path_calls"] == 2
    assert trace_row["semantic_answer_correct"] is True
    assert trace_row["evidence_all_cited_and_read"] is True
    assert rows[("control", "swift-setmode-callers", 5)]["semantic_answer_correct"] is False
    assert any(i["code"] == "wrong_call_count" and i["severity"] == "material" for i in rows[("control", "swift-setmode-callers", 5)]["issues"])
    for arm, rep, code in (
        ("control", 2, "contradictory_call_count_wording"),
        ("control", 4, "contradictory_call_count_wording"),
    ):
        row = rows[(arm, "swift-setmode-callers", rep)]
        assert row["semantic_answer_correct"] is True
        assert any(i["code"] == code and i["severity"] == "minor" for i in row["issues"])
    for rep in (2, 4, 5, 7):
        row = rows[("hint", "swift-setmode-callers", rep)]
        assert row["semantic_answer_correct"] is False
        assert any(i["severity"] == "material" for i in row["issues"])
    assert any(i["code"] == "wrong_objc_attribute" for i in rows[("hint", "swift-setmode-callers", 2)]["issues"])
    assert any(i["code"] == "wrong_call_count" for i in rows[("hint", "swift-setmode-callers", 4)]["issues"])
    assert any(i["code"] == "wrong_call_count" for i in rows[("hint", "swift-setmode-callers", 5)]["issues"])
    assert {i["code"] for i in rows[("hint", "swift-setmode-callers", 7)]["issues"]} >= {"wrong_call_count", "wrong_dispatch_class_attribution"}
    for arm, task, rep in (
        ("control", "swift-setmode-callers", 6),
        ("control", "swift-setmode-callers", 8),
        ("hint", "java-localcache-write", 3),
        ("hint", "java-localcache-write", 10),
    ):
        assert rows[(arm, task, rep)]["evidence_all_cited_and_read"] is False
        assert rows[(arm, task, rep)]["evidence_missing"]
    assert rows[("hint", "swift-setmode-callers", 3)]["semantic_answer_correct"] is True
    assert any(i["code"] == "imprecise_static_dispatch_wording" and i["severity"] == "minor" for i in rows[("hint", "swift-setmode-callers", 3)]["issues"])
    assert any(i["code"] == "wrong_putall_direction" for i in rows[("hint", "java-localcache-write", 6)]["issues"])
    assert any(i["code"] == "unsupported_index_limitation_claim" for i in rows[("hint", "java-localcache-write", 1)]["issues"])


def test_builder_reads_manual_decisions_and_fails_when_missing_or_hash_mismatch(tmp_path):
    module = load_module("build_reviews.py", "expanded_build_reviews")
    manual = json.loads((BASE / "manual-judgments.json").read_text(encoding="utf-8"))
    assert len(manual["runs"]) == 60
    assert len({(r["arm"], r["task_id"], r["repeat"]) for r in manual["runs"]}) == 60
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
    assert len(reviews_out["reviews"]) == 60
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

    scorer = load_module("score_trace_experiment.py", "expanded_scorer")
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
    bad4 = copy.deepcopy(runs)
    for run in bad4.values():
        run["fingerprints"]["scoring_protocol"] = "0" * 64
    with pytest.raises(ValueError, match="评分口径"):
        scorer.validate_arm_configuration(RAW, spec, bad4)
