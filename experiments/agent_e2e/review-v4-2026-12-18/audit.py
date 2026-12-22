#!/usr/bin/env python3
"""Read-only audit of v4 rejection for unrecognized source claims."""
from __future__ import annotations

import hashlib
import importlib.util
import json
import sys
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
BASE = ROOT / "experiments/agent_e2e"
V2 = BASE / "protocol-v2"
V3 = BASE / "protocol-v3"
V4 = BASE / "protocol-v4"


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
    v4 = load_module("score_agent_e2e_v4_audit", BASE / "score_agent_e2e_v4.py")
    v2 = load_module("score_agent_e2e_v2_audit", BASE / "score_agent_e2e_v2.py")
    result = v4.score_runs_v4(
        BASE / "raw/2026-12-18-rerun-v2/text",
        BASE / "raw/2026-12-18-rerun-v2/index",
        V4 / "reviews-rerun-v2-v4-2026-12-18.json",
        BASE / "dataset/tasks.json",
        V4,
        BASE / "run_agent_e2e_v2.ts",
        BASE / "score_agent_e2e_v2.py",
        V2,
    )
    saved = read_json(BASE / "scores-v4-2026-12-18.json")
    score_matches = all(result[key] == saved[key] for key in ("summary", "paired", "rows"))

    reviews = read_json(V4 / "reviews-rerun-v2-v4-2026-12-18.json")
    review = next(r for r in reviews["reviews"] if r["group"] == "text" and r["task_id"] == "kotlin-photo-filechain")
    run = read_json(BASE / "raw/2026-12-18-rerun-v2/text/kotlin-photo-filechain.json")
    # Model a truthful answer that adds a hallucinated source and commit. Bind the
    # review to this changed answer while leaving its source claims incomplete.
    run["text"] += "\n错误引用的仓库 registry-unknown，commit 0000000000000000000000000000000000000000。"
    review["answer_sha256"] = hashlib.sha256(run["text"].encode("utf-8")).hexdigest()
    _, dataset_sha, protocol, provenance = v4.load_protocol_v4(BASE / "dataset/tasks.json", V4)
    req = next(t for t in protocol["tasks"] if t["task_id"] == review["task_id"])
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(V4 / "requirements.json"),
    }
    mutation_accepted = False
    detected = None
    error = None
    try:
        validated = v4.validate_review_v4(review, run, req, protocol_view, provenance)
        mutation_accepted = validated["reviewed_source_provenance_correct"] is True
        detected = validated["source_claim_completeness"]
    except Exception as exc:
        error = f"{type(exc).__name__}: {exc}"

    protected = read_json(BASE / "review-2026-12-18/audit-results.json")["review_time_file_hashes"]
    changed_protected = [
        rel for rel, expected in protected.items()
        if not (ROOT / rel).is_file() or sha256(ROOT / rel) != expected
    ]
    v3_audit = read_json(BASE / "review-v3-2026-12-18/audit-results.json")
    v3_paths = {
        "requirements": V3 / "requirements.json",
        "new_reviews": V3 / "reviews-rerun-v2-v3-2026-12-18.json",
        "old_reviews": V3 / "reviews-old-answers-v3-2026-12-18.json",
        "saved_score": BASE / "scores-v3-2026-12-18.json",
    }
    v3_keys = {
        "requirements": "v3_requirements",
        "new_reviews": "new_v3_reviews",
        "old_reviews": "old_v3_reviews",
        "saved_score": "saved_v3_score",
    }
    v3_unchanged = {name: sha256(path) == v3_audit["hashes"][v3_keys[name]] for name, path in v3_paths.items()}

    output = {
        "scope": "read-only independent audit of Agent E2E scoring v4",
        "head": "9253bc351935f7e582d09ecc2002763818d88381",
        "saved_score_recomputation_matches": score_matches,
        "summary": {
            group: {
                "semantic_answer_correct": result["summary"][group]["semantic_answer_correct"],
                "source_provenance_correct": result["summary"][group]["source_provenance_correct"],
                "evidence_all_cited_and_read": result["summary"][group]["required_evidence_all_cited_and_read"],
            }
            for group in ("text", "index")
        },
        "unknown_source_mutation": {
            "task_id": "kotlin-photo-filechain",
            "added_answer_claims": {
                "repository_id": "registry-unknown",
                "commit": "0" * 40,
            },
            "review_claims_updated": False,
            "validator_accepted_as_correct": mutation_accepted,
            "detected_mentions": detected,
            "error": error,
        },
        "previously_protected_files_changed": len(changed_protected),
        "changed_protected_files": changed_protected,
        "v3_delivery_unchanged": v3_unchanged,
        "hashes": {
            "v4_requirements": sha256(V4 / "requirements.json"),
            "new_v4_reviews": sha256(V4 / "reviews-rerun-v2-v4-2026-12-18.json"),
            "old_v4_reviews": sha256(V4 / "reviews-old-answers-v4-2026-12-18.json"),
            "saved_v4_score": sha256(BASE / "scores-v4-2026-12-18.json"),
        },
    }
    target = HERE / "audit-results.json"
    target.write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(output, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
