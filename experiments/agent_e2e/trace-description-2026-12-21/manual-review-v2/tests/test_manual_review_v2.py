import copy
import hashlib
import importlib.util
import json
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
EXP = BASE.parent


def load_builder():
    path = BASE / "build_reviews.py"
    spec = importlib.util.spec_from_file_location("trace_manual_build_reviews", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def manual_document():
    return json.loads((BASE / "manual-judgments.json").read_text(encoding="utf-8"))


def write_manual(path: Path, document: dict) -> None:
    path.write_text(json.dumps(document, ensure_ascii=False), encoding="utf-8")


def test_manual_decisions_are_consumed_and_cannot_default():
    module = load_builder()
    manual = manual_document()
    first = manual["runs"][0]
    first["relations"][next(iter(first["relations"]))]["status"] = "wrong"
    first["declared_answer_correct"] = False
    # 临时替换 builder 使用的 MANUAL；验证状态来自人工文件而不是默认值。
    old_manual = module.MANUAL
    try:
        import tempfile
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "manual.json"
            write_manual(path, manual)
            module.MANUAL = path
            reviews = module.build_reviews(path)["reviews"]
            changed = next(r for r in reviews if r["group"] == first["arm"]
                           and r["task_id"] == first["task_id"] and r.get("repeat") == first["repeat"])
            changed_id = next(iter(first["relations"]))
            assert changed["relations"][changed_id]["status"] == "wrong"
            assert changed["declared_answer_correct"] is False

            for field in ("relations", "call_sites", "branches"):
                broken = copy.deepcopy(manual)
                target = next(r for r in broken["runs"]
                              if r["arm"] == "baseline" and r["task_id"] == "swift-setmode-callers" and r["repeat"] == 1)
                target[field].pop(next(iter(target[field])))
                path2 = Path(tmp) / f"missing-{field}.json"
                write_manual(path2, broken)
                with pytest.raises(ValueError, match="覆盖不完整"):
                    module.build_reviews(path2)

            for field in ("uncertainty", "source_correct", "declared_answer_correct", "issues"):
                broken = copy.deepcopy(manual)
                broken["runs"][0].pop(field)
                path3 = Path(tmp) / f"missing-{field.replace('_', '-')}.json"
                write_manual(path3, broken)
                with pytest.raises(ValueError):
                    module.build_reviews(path3)

            bad_hash = copy.deepcopy(manual)
            bad_hash["runs"][0]["answer_sha256"] = "0" * 64
            path4 = Path(tmp) / "bad-hash.json"
            write_manual(path4, bad_hash)
            with pytest.raises(ValueError, match="答案哈希"):
                module.build_reviews(path4)
    finally:
        module.MANUAL = old_manual


def test_manual_review_reproduces_experiment_scores_and_preserves_failures():
    original = json.loads((EXP / "scores-v6.json").read_text(encoding="utf-8"))
    revised = json.loads((BASE / "scores-v6.json").read_text(encoding="utf-8"))
    assert revised["summary"] == original["summary"]
    assert revised["pairs"] == original["pairs"]
    assert revised["rows"] == original["rows"]
    baseline = revised["summary"]["baseline"]
    clear = revised["summary"]["clear"]
    assert baseline["trace_code_path_calls"] == 0
    assert clear["trace_code_path_calls"] == 0
    assert baseline["semantic_answer_correct"] == 5
    assert clear["semantic_answer_correct"] == 6
    assert revised["rows"][0]["source_provenance_correct"] is True
    swift_baseline_r2 = next(
        row for row in revised["rows"]
        if row["arm"] == "baseline" and row["task_id"] == "swift-setmode-callers" and row["repeat"] == 2
    )
    assert swift_baseline_r2["semantic_answer_correct"] is False
    assert any(issue["code"] == "wrong_call_count" for issue in swift_baseline_r2["issues"])
    # 复核记录必须带答案哈希，且引文来自答案原文（由生成脚本保证后再写盘）。
    reviews = json.loads((BASE / "reviews-v6.json").read_text(encoding="utf-8"))
    assert len(reviews["reviews"]) == 12
    for review in reviews["reviews"]:
        assert len(review["answer_sha256"]) == 64
        assert all(entry.get("quote") for field in ("relations", "call_sites", "branches")
                   for entry in review[field].values())
    assert hashlib.sha256((BASE / "manual-judgments.json").read_bytes()).hexdigest()
