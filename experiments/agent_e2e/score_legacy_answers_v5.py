#!/usr/bin/env python3
"""用 v5 复核协议重评旧基线答案（不修改旧产物，不重跑模型）。"""
from __future__ import annotations

import json
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))

import score_agent_e2e_v5 as v5  # noqa: E402
import score_agent_e2e_v2 as v2  # noqa: E402


def main() -> None:
    dataset, dataset_sha, protocol, provenance = v5.load_protocol_v5(BASE / "dataset/tasks.json", BASE / "protocol-v5")
    req_by_id = {t["task_id"]: t for t in protocol["tasks"]}
    reviews_raw = json.loads((BASE / "protocol-v5/reviews-old-answers-v5-2026-12-18.json").read_text(encoding="utf-8"))
    reviews = {(r["group"], r["task_id"]): r for r in reviews_raw["reviews"]}
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(BASE / "protocol-v5/requirements.json"),
    }
    rows = []
    for task in dataset["tasks"]:
        req = req_by_id[task["task_id"]]
        for group in ("text", "index"):
            run = json.loads((BASE / f"raw/2026-12-18/{group}/{task['task_id']}.json").read_text(encoding="utf-8"))
            review = reviews[(group, task["task_id"])]
            semantic = v5.validate_review_v5(review, run, req, protocol_view, provenance)
            sources = v2.evaluate_sources(run, req, provenance, task["language"])
            rows.append({
                "task_id": task["task_id"],
                "group": group,
                "language": task["language"],
                "semantic_answer_correct": semantic["semantic_answer_correct"],
                "relations": semantic["relations"],
                "missing_edges": semantic["missing_edges"],
                "wrong_edges": semantic["wrong_edges"],
                "missing_call_sites": semantic["missing_call_sites"],
                "wrong_call_sites": semantic["wrong_call_sites"],
                "wrong_branches": semantic["wrong_branches"],
                "uncertainty": semantic["uncertainty"],
                "reviewed_source_provenance_correct": semantic["reviewed_source_provenance_correct"],
                "source_provenance_correct": semantic["reviewed_source_provenance_correct"] and sources["cited_source_provenance_ok"],
                "source_claims": semantic["source_claims"],
                "source_claim_completeness": semantic["source_claim_completeness"],
                "quote_validation": semantic["quote_validation"],
                "evidence_all_cited_and_read": sources["evidence_all_cited_and_read"],
                "evidence_missing": sources["evidence_missing"],
                "cited_source_provenance_errors": sources["cited_source_provenance_errors"],
                "issues": semantic["issues"],
            })
    summary = {}
    for group in ("text", "index"):
        rows_g = [r for r in rows if r["group"] == group]
        summary[group] = {
            "tasks": len(rows_g),
            "semantic_answer_correct": sum(r["semantic_answer_correct"] for r in rows_g),
            "relations_all_correct": sum(not r["missing_edges"] and not r["wrong_edges"] for r in rows_g),
            "source_provenance_correct": sum(r["source_provenance_correct"] for r in rows_g),
            "evidence_all_cited_and_read": sum(r["evidence_all_cited_and_read"] for r in rows_g),
        }
    out = {
        "schema_version": 5,
        "protocol_id": "agent-e2e-legacy-semantic-review-v5",
        "note": "只重评旧基线答案的语义与来源/引用；旧运行时指纹和完整轨迹缺失问题仍保留在旧基线与审核报告中。",
        "dataset_sha256": dataset_sha,
        "summary": summary,
        "rows": rows,
    }
    target = BASE / "scores-v5-legacy-review-2026-12-18.json"
    target.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"summary": summary, "output": str(target)}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
