#!/usr/bin/env python3
"""Read-only audit of v5 unknown repository-name matching."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
BASE = ROOT / "experiments/agent_e2e"


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def load_module(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    if spec is None or spec.loader is None:
        raise RuntimeError(f"无法加载模块 {path}")
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


def main() -> None:
    v5 = load_module("score_agent_e2e_v5_audit", BASE / "score_agent_e2e_v5.py")
    v2 = load_module("score_agent_e2e_v2_audit", BASE / "score_agent_e2e_v2.py")
    reviews_path = BASE / "protocol-v5/reviews-rerun-v2-v5-2026-12-18.json"
    result = v5.score_runs_v5(
        BASE / "raw/2026-12-18-rerun-v2/text",
        BASE / "raw/2026-12-18-rerun-v2/index",
        reviews_path,
        BASE / "dataset/tasks.json",
        BASE / "protocol-v5",
        BASE / "run_agent_e2e_v2.ts",
        BASE / "score_agent_e2e_v2.py",
        BASE / "protocol-v2",
    )
    saved = read_json(BASE / "scores-v5-2026-12-18.json")
    score_match = all(result[key] == saved[key] for key in ("summary", "paired", "rows"))

    reviews = read_json(reviews_path)
    review = next(r for r in reviews["reviews"] if r["group"] == "text" and r["task_id"] == "swift-setmode-callers")
    run = read_json(BASE / "raw/2026-12-18-rerun-v2/text/swift-setmode-callers.json")
    run["text"] += "\n本题错误来源仓库 XesAppMainCodeFake。"
    review["answer_sha256"] = hashlib.sha256(run["text"].encode("utf-8")).hexdigest()
    _, dataset_sha, protocol, provenance = v5.load_protocol_v5(BASE / "dataset/tasks.json", BASE / "protocol-v5")
    req = next(t for t in protocol["tasks"] if t["task_id"] == review["task_id"])
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(BASE / "protocol-v5/requirements.json"),
    }
    detected = v5._detect_unknown_source_mentions(run["text"], "swift", provenance)
    accepted = False
    error = None
    try:
        validated = v5.validate_review_v5(review, run, req, protocol_view, provenance)
        accepted = validated["reviewed_source_provenance_correct"] is True
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"

    old_hashes = read_json(BASE / "review-2026-12-18/audit-results.json")["review_time_file_hashes"]
    changed_protected = [
        rel for rel, expected in old_hashes.items()
        if not (ROOT / rel).is_file() or sha256(ROOT / rel) != expected
    ]
    v4_audit = read_json(BASE / "review-v4-2026-12-18/audit-results.json")
    v4_paths = {
        "requirements": BASE / "protocol-v4/requirements.json",
        "new_reviews": BASE / "protocol-v4/reviews-rerun-v2-v4-2026-12-18.json",
        "old_reviews": BASE / "protocol-v4/reviews-old-answers-v4-2026-12-18.json",
        "saved_score": BASE / "scores-v4-2026-12-18.json",
    }
    v4_keys = {"requirements": "v4_requirements", "new_reviews": "new_v4_reviews", "old_reviews": "old_v4_reviews", "saved_score": "saved_v4_score"}
    v4_unchanged = {name: sha256(path) == v4_audit["hashes"][v4_keys[name]] for name, path in v4_paths.items()}

    output = {
        "scope": "read-only independent audit of Agent E2E scoring v5",
        "head": "9253bc351935f7e582d09ecc2002763818d88381",
        "saved_score_recomputation_matches": score_match,
        "summary": {
            group: {
                "semantic_answer_correct": result["summary"][group]["semantic_answer_correct"],
                "source_provenance_correct": result["summary"][group]["source_provenance_correct"],
                "evidence_all_cited_and_read": result["summary"][group]["required_evidence_all_cited_and_read"],
            }
            for group in ("text", "index")
        },
        "repository_lookalike_mutation": {
            "task_id": "swift-setmode-callers",
            "appended_answer_claim": "仓库 XesAppMainCodeFake",
            "detected_as_unknown": detected,
            "validator_accepted_as_correct": accepted,
            "error": error,
        },
        "previously_protected_files_changed": len(changed_protected),
        "changed_protected_files": changed_protected,
        "v4_delivery_unchanged": v4_unchanged,
        "hashes": {
            "v5_requirements": sha256(BASE / "protocol-v5/requirements.json"),
            "new_v5_reviews": sha256(reviews_path),
            "old_v5_reviews": sha256(BASE / "protocol-v5/reviews-old-answers-v5-2026-12-18.json"),
            "saved_v5_score": sha256(BASE / "scores-v5-2026-12-18.json"),
        },
    }
    target = HERE / "audit-results.json"
    target.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
