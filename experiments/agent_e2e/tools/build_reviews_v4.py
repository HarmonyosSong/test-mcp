#!/usr/bin/env python3
"""把 v3 复核转换为 v4：为每条来源 claim 显式声明 applies_to_files，保留真实引文与结论。"""
from __future__ import annotations

import hashlib
import json
from pathlib import Path

BASE = Path("/Users/tal/Desktop/HarmonyOS_Agent/experiments/agent_e2e")


def main() -> None:
    requirements = json.loads((BASE / "protocol-v4/requirements.json").read_text(encoding="utf-8"))
    req_sha = hashlib.sha256((BASE / "protocol-v4/requirements.json").read_bytes()).hexdigest()
    req_by_id = {task["task_id"]: task for task in requirements["tasks"]}
    for source_name, output_name in [
        ("reviews-old-answers-v3-2026-12-18.json", "reviews-old-answers-v4-2026-12-18.json"),
        ("reviews-rerun-v2-v3-2026-12-18.json", "reviews-rerun-v2-v4-2026-12-18.json"),
    ]:
        source = json.loads((BASE / "protocol-v3" / source_name).read_text(encoding="utf-8"))
        reviews = []
        for old in source["reviews"]:
            task = req_by_id[old["task_id"]]
            required_files = sorted({e["path"] for e in task["reference_evidence"]})
            grouped: dict[tuple, dict] = {}
            for claim in old["source_provenance"]["claims"]:
                key = (
                    tuple(claim["claimed_repositories"]),
                    claim["repository_quote"],
                    tuple(claim["claimed_commits"]),
                    claim["commit_mentioned"],
                    claim["commit_quote"],
                    claim["comment"],
                )
                if key not in grouped:
                    grouped[key] = {
                        "applies_to_files": [],
                        "claimed_repositories": claim["claimed_repositories"],
                        "repository_quote": claim["repository_quote"],
                        "claimed_commits": claim["claimed_commits"],
                        "commit_mentioned": claim["commit_mentioned"],
                        "commit_quote": claim["commit_quote"],
                        "comment": claim["comment"],
                    }
                grouped[key]["applies_to_files"].append(claim["file"])
            claims = []
            covered = set()
            for item in grouped.values():
                item["applies_to_files"] = sorted(set(item["applies_to_files"]))
                covered.update(item["applies_to_files"])
                claims.append(item)
            if covered != set(required_files):
                raise ValueError(f"claim coverage changed for {old['group']}/{old['task_id']}")
            reviews.append({
                "protocol_id": "agent-e2e-semantic-review-v4",
                "dataset_sha256": requirements["dataset_sha256"],
                "requirements_sha256": req_sha,
                "task_id": old["task_id"],
                "group": old["group"],
                "language": old["language"],
                "answer_sha256": old["answer_sha256"],
                "relations": old["relations"],
                "call_sites": old["call_sites"],
                "branches": old["branches"],
                "uncertainty": old["uncertainty"],
                "source_provenance": {
                    "correct": old["source_provenance"]["correct"],
                    "claims": claims,
                },
                "issues": old["issues"],
                "semantic_summary": old["semantic_summary"],
                "declared_answer_correct": old["declared_answer_correct"],
            })
        out = {
            "schema_version": 4,
            "protocol_id": "agent-e2e-semantic-review-v4",
            "reviewed_at": "2026-12-18",
            "scope": "v4 审计完整性修订：显式 applies_to_files + 答案主张完整性校验；保留 v3 语义结论与失败。",
            "dataset_sha256": requirements["dataset_sha256"],
            "requirements_sha256": req_sha,
            "reviews": reviews,
        }
        target = BASE / "protocol-v4" / output_name
        target.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(target, len(reviews))


if __name__ == "__main__":
    main()
