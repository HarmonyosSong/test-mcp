#!/usr/bin/env python3
"""Read-only audit of the v2 Agent E2E rerun and its review records."""
from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import sys
from pathlib import Path


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
E2E = ROOT / "experiments/agent_e2e"
PROTOCOL = E2E / "protocol-v2"
RAW = E2E / "raw/2026-12-18-rerun-v2"


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_scorer():
    path = E2E / "score_agent_e2e_v2.py"
    spec = importlib.util.spec_from_file_location("score_agent_e2e_v2_audit", path)
    if spec is None or spec.loader is None:
        raise RuntimeError("无法加载 v2 评分器")
    module = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = module
    spec.loader.exec_module(module)
    return module


def review_findings(file_name: str, provenance: dict) -> dict:
    raw = read_json(PROTOCOL / file_name)
    quote_locations = []
    invalid_commit_records = []
    for review in raw["reviews"]:
        for field in ("relations", "call_sites", "branches"):
            for item_id, item in review[field].items():
                quote_locations.append((review["group"], review["task_id"], field, item_id, item.get("quote")))
        allowed = {
            repo["resolved_commit"]
            for repo in provenance["groups"][review["language"]]["repositories"]
        }
        observed = set(review["source_provenance"].get("observed_commits") or [])
        if not observed or not observed.issubset(allowed):
            invalid_commit_records.append({
                "group": review["group"],
                "task_id": review["task_id"],
                "observed_commits": sorted(observed),
                "allowed_commits": sorted(allowed),
            })
    placeholder_quotes = [item for item in quote_locations if item[4] == "见答案正文"]
    return {
        "review_count": len(raw["reviews"]),
        "answer_quote_count": len(quote_locations),
        "placeholder_quote_count": len(placeholder_quotes),
        "distinct_quote_values": sorted({str(item[4]) for item in quote_locations}),
        "source_commit_record_count": len(raw["reviews"]),
        "invalid_source_commit_record_count": len(invalid_commit_records),
        "invalid_source_commit_records": invalid_commit_records,
    }


def score(module, reviews_path: Path):
    return module.score_runs(
        RAW / "text",
        RAW / "index",
        reviews_path,
        E2E / "dataset/tasks.json",
        PROTOCOL,
        E2E / "run_agent_e2e_v2.ts",
        E2E / "score_agent_e2e_v2.py",
    )


def main() -> None:
    provenance = read_json(PROTOCOL / "source-provenance.json")
    new_reviews_path = PROTOCOL / "reviews-rerun-v2-2026-12-18.json"
    old_reviews_path = PROTOCOL / "reviews-old-answers-2026-12-18.json"
    scorer = load_scorer()

    recomputed = score(scorer, new_reviews_path)
    saved = read_json(E2E / "scores-v2-2026-12-18.json")
    score_fields_match = all(recomputed[key] == saved[key] for key in ("summary", "paired", "rows"))

    # Test whether fabricated quotes and commit IDs are rejected without touching
    # the delivered review file. The score is computed from this in-memory copy.
    mutated = copy.deepcopy(read_json(new_reviews_path))
    for review in mutated["reviews"]:
        review["source_provenance"]["observed_commits"] = ["deadbeef" * 5]
        for field in ("relations", "call_sites", "branches"):
            for item in review[field].values():
                item["quote"] = "fabricated quotation absent from the answer"
    accepted_mutation = False
    mutation_error = None
    try:
        import tempfile

        with tempfile.TemporaryDirectory(prefix="agent-e2e-review-audit-") as directory:
            mutated_path = Path(directory) / "reviews-mutated.json"
            mutated_path.write_text(json.dumps(mutated, ensure_ascii=False), encoding="utf-8")
            mutation_score = score(scorer, mutated_path)
            accepted_mutation = len(mutation_score["rows"]) == 20 and mutation_score["summary"] == saved["summary"]
    except Exception as exc:  # record unexpected scorer rejection for the audit
        mutation_error = f"{type(exc).__name__}: {exc}"

    legacy_audit = read_json(E2E / "review-2026-12-18/audit-results.json")
    protected_changes = []
    for relative_path, expected_hash in legacy_audit["review_time_file_hashes"].items():
        path = ROOT / relative_path
        if not path.is_file() or sha256(path) != expected_hash:
            protected_changes.append(relative_path)

    result = {
        "scope": "read-only independent audit of Agent E2E v2 review records and score validation",
        "head": legacy_audit["head"],
        "saved_v2_score_recomputed_match": score_fields_match,
        "new_reviews": review_findings("reviews-rerun-v2-2026-12-18.json", provenance),
        "legacy_reviews": review_findings("reviews-old-answers-2026-12-18.json", provenance),
        "validator_counterexample": {
            "mutated_quotes_and_commits_accepted": accepted_mutation,
            "error": mutation_error,
            "mutations": ["all relation/call_site/branch quotes replaced by absent text", "all observed commits replaced by invalid SHA"],
        },
        "previously_protected_delivery_files_changed": len(protected_changes),
        "changed_protected_files": protected_changes,
        "hashes": {
            "new_reviews": sha256(new_reviews_path),
            "legacy_reviews": sha256(old_reviews_path),
            "saved_v2_score": sha256(E2E / "scores-v2-2026-12-18.json"),
        },
    }
    output = HERE / "audit-results.json"
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
