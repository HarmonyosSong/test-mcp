#!/usr/bin/env python3
"""Read-only audit of v3 source-claim completeness and score reproducibility."""
from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import sys
import tempfile
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
BASE = ROOT / "experiments/agent_e2e"
PROTOCOL_V3 = BASE / "protocol-v3"
PROTOCOL_V2 = BASE / "protocol-v2"
TEXT = BASE / "raw/2026-12-18-rerun-v2/text"
INDEX = BASE / "raw/2026-12-18-rerun-v2/index"
NEW_REVIEWS = PROTOCOL_V3 / "reviews-rerun-v2-v3-2026-12-18.json"
OLD_REVIEWS = PROTOCOL_V3 / "reviews-old-answers-v3-2026-12-18.json"


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载模块 {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def review_lookup(document: dict, group: str, task_id: str) -> dict:
    return next(r for r in document["reviews"] if r["group"] == group and r["task_id"] == task_id)


def validate_review(v3, v2, document: dict, group: str, task_id: str, run_path: Path):
    review = review_lookup(document, group, task_id)
    run = read_json(run_path)
    _, dataset_sha, protocol, provenance = v3.load_protocol_v3(BASE / "dataset/tasks.json", PROTOCOL_V3)
    requirements_task = next(t for t in protocol["tasks"] if t["task_id"] == task_id)
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL_V3 / "requirements.json"),
    }
    result = v3.validate_review_v3(review, run, requirements_task, protocol_view, provenance)
    return review, result


def main() -> None:
    v3 = load_module("score_agent_e2e_v3_audit", BASE / "score_agent_e2e_v3.py")
    v2 = load_module("score_agent_e2e_v2_audit", BASE / "score_agent_e2e_v2.py")

    recomputed = v3.score_runs_v3(
        TEXT, INDEX, NEW_REVIEWS, BASE / "dataset/tasks.json", PROTOCOL_V3,
        BASE / "run_agent_e2e_v2.ts", BASE / "score_agent_e2e_v2.py", PROTOCOL_V2,
    )
    saved = read_json(BASE / "scores-v3-2026-12-18.json")
    recomputation_matches = all(recomputed[key] == saved[key] for key in ("summary", "paired", "rows"))

    new_doc = read_json(NEW_REVIEWS)
    new_mutation = copy.deepcopy(new_doc)
    review = review_lookup(new_mutation, "text", "kotlin-photo-filechain")
    claim = next(c for c in review["source_provenance"]["claims"] if c["claimed_commits"])
    new_target = {"task_id": review["task_id"], "file": claim["file"], "removed_commit": claim["claimed_commits"]}
    claim["claimed_commits"] = []
    claim["commit_mentioned"] = False
    claim["commit_quote"] = ""
    claim["comment"] = "答案未提及 commit"
    accepted_new_omission = False
    new_error = None
    try:
        with tempfile.TemporaryDirectory(prefix="agent-e2e-v3-source-omission-") as tmp:
            mutated_path = Path(tmp) / "new-reviews.json"
            mutated_path.write_text(json.dumps(new_mutation, ensure_ascii=False), encoding="utf-8")
            rescored = v3.score_runs_v3(
                TEXT, INDEX, mutated_path, BASE / "dataset/tasks.json", PROTOCOL_V3,
                BASE / "run_agent_e2e_v2.ts", BASE / "score_agent_e2e_v2.py", PROTOCOL_V2,
            )
            accepted_new_omission = len(rescored["rows"]) == 20
    except Exception as exc:
        new_error = f"{type(exc).__name__}: {exc}"

    old_doc = read_json(OLD_REVIEWS)
    old_review = review_lookup(old_doc, "text", "objcxx-crash-paths")
    old_run_path = BASE / "raw/2026-12-18/text/objcxx-crash-paths.json"
    _, old_before = validate_review(v3, v2, old_doc, "text", "objcxx-crash-paths", old_run_path)
    old_mutation = copy.deepcopy(old_doc)
    old_target_review = review_lookup(old_mutation, "text", "objcxx-crash-paths")
    old_claim = old_target_review["source_provenance"]["claims"][0]
    old_target = {"task_id": old_target_review["task_id"], "file": old_claim["file"], "wrong_commit_before": old_claim["claimed_commits"]}
    old_claim["claimed_commits"] = []
    old_claim["commit_mentioned"] = False
    old_claim["commit_quote"] = ""
    old_claim["comment"] = "答案未提及 commit"
    old_target_review["source_provenance"]["correct"] = True
    _, old_after = validate_review(v3, v2, old_mutation, "text", "objcxx-crash-paths", old_run_path)

    protected = read_json(BASE / "review-2026-12-18/audit-results.json")["review_time_file_hashes"]
    protected_changed = [
        rel for rel, expected in protected.items()
        if not (ROOT / rel).is_file() or sha256(ROOT / rel) != expected
    ]
    v2_audit = read_json(BASE / "review-rerun-v2-2026-12-18/audit-results.json")
    v2_hashes_unchanged = {}
    for key, path in (
        ("new_reviews", PROTOCOL_V2 / "reviews-rerun-v2-2026-12-18.json"),
        ("legacy_reviews", PROTOCOL_V2 / "reviews-old-answers-2026-12-18.json"),
        ("saved_v2_score", BASE / "scores-v2-2026-12-18.json"),
    ):
        v2_hashes_unchanged[key] = sha256(path) == v2_audit["hashes"][key]

    result = {
        "scope": "read-only independent audit of Agent E2E scoring v3",
        "head": "9253bc351935f7e582d09ecc2002763818d88381",
        "saved_score_recomputation_matches": recomputation_matches,
        "semantic_summary": {
            "text": recomputed["summary"]["text"]["semantic_answer_correct"],
            "index": recomputed["summary"]["index"]["semantic_answer_correct"],
        },
        "new_commit_omission_mutation": {
            "target": new_target,
            "accepted": accepted_new_omission,
            "error": new_error,
        },
        "legacy_wrong_commit_omission_mutation": {
            "target": old_target,
            "before_reviewed_source_correct": old_before["reviewed_source_provenance_correct"],
            "after_reviewed_source_correct": old_after["reviewed_source_provenance_correct"],
            "accepted_as_correct_after_omission": old_after["reviewed_source_provenance_correct"] is True,
        },
        "previously_protected_files_changed": len(protected_changed),
        "changed_protected_files": protected_changed,
        "v2_hashes_unchanged": v2_hashes_unchanged,
        "hashes": {
            "v3_requirements": sha256(PROTOCOL_V3 / "requirements.json"),
            "new_v3_reviews": sha256(NEW_REVIEWS),
            "old_v3_reviews": sha256(OLD_REVIEWS),
            "saved_v3_score": sha256(BASE / "scores-v3-2026-12-18.json"),
        },
    }
    output = HERE / "audit-results.json"
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
