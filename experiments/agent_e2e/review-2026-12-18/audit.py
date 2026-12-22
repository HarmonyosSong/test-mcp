#!/usr/bin/env python3
"""Read existing delivery and write independent evidence in this directory only."""
from __future__ import annotations

import copy
import hashlib
import importlib.util
import json
import subprocess
import sys
from pathlib import Path

sys.dont_write_bytecode = True
HERE = Path(__file__).resolve().parent
BASE = HERE.parent
ROOT = BASE.parent.parent


def digest(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read_json(path: Path):
    return json.loads(path.read_text())


def protected_files():
    return {
        str(p.relative_to(ROOT)): digest(p)
        for p in sorted(BASE.rglob("*"))
        if p.is_file() and HERE not in p.parents and "__pycache__" not in p.parts
    }


def main():
    before = protected_files()
    spec = importlib.util.spec_from_file_location("delivery_scorer", BASE / "score_agent_e2e.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    dataset_path = BASE / "dataset/tasks.json"
    data, dataset_sha = module.load_dataset(dataset_path)
    tasks = {t["task_id"]: t for t in data["tasks"]}
    sources = []
    manifests = {}
    for language, group in data["groups"].items():
        manifest = json.dumps(group["files"], ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        manifests[language] = hashlib.sha256(manifest.encode()).hexdigest() == group["source_manifest_sha256"]
        repositories = [group["repository"], *group.get("extra_repositories", [])]
        for item in group["files"]:
            path = BASE / "dataset" / group["source_root"] / item["path"]
            matches = []
            for repo in repositories:
                cache = Path(repo.get("workspace_path", str(ROOT / ".data/workspaces" / repo["repository_id"] / repo["resolved_commit"]))) / item["path"]
                if cache.is_file() and digest(cache) == item["sha256"]:
                    matches.append({"repository_id": repo["repository_id"], "resolved_commit": repo["resolved_commit"], "cache_path": str(cache)})
            sources.append({
                "language": language, "path": item["path"], "sha256": digest(path),
                "hash_matches": digest(path) == item["sha256"],
                "line_count_matches": len(path.read_text(errors="replace").splitlines()) == item["line_count"],
                "matching_local_provenance": matches,
            })

    raw_root = BASE / "raw/2026-12-18"
    recomputed = module.score_dirs(raw_root / "text", raw_root / "index", dataset_path)
    saved = read_json(BASE / "scores-2026-12-18.json")
    score_matches = {key: recomputed[key] == saved[key] for key in ("dataset_sha256", "rows", "summary", "paired")}
    truncation = {}
    provenance = []
    runs = {}
    for arm in ("text", "index"):
        steps = []
        for task_id in tasks:
            run = read_json(raw_root / arm / f"{task_id}.json")
            runs[arm, task_id] = run
            for step in run["steps"]:
                summary = step.get("result_summary", "")
                if len(summary) == 500 and summary.endswith("…"):
                    try:
                        json.loads(summary)
                        invalid = False
                    except json.JSONDecodeError:
                        invalid = True
                    steps.append({"task_id": task_id, "call_id": step["id"], "tool": step["tool"], "invalid_json": invalid})
        truncation[arm] = {"tool_calls": sum(len(runs[arm, t]["steps"]) for t in tasks), "truncated_responses": len(steps), "details": steps}
        run = runs[arm, "objcxx-crash-paths"]
        for entry in run["evidence_state"]["entries"]:
            if entry["source"] == "mcp:read_project_file" and entry.get("location", "").endswith(".mm:1"):
                provenance.append({"arm": arm, "entry": entry, "commit_sentences": [s for s in run["text"].splitlines() if "commit" in s]})

    original = runs["text", "arkts-portrait-chain"]
    keyword_run = copy.deepcopy(original)
    keyword_run["text"] = "判定：信息查询\nDIRECTION_VERTICAL DIRECTION_HORIZONTAL direction DeviceUtil.getDirection getConfigurationSync resourceManager\n这些名称只是关键词，无法确认任何调用链。"
    keyword_score = module.score_run(keyword_run, tasks["arkts-portrait-chain"], dataset_sha, "text", data)
    config_run = copy.deepcopy(original)
    config_run["model"]["model_name"] = "different-model"
    config_run["config"]["budget_seconds"] = 900
    config_run["config"]["code_navigation_enabled"] = True
    config_score = module.score_run(config_run, tasks["arkts-portrait-chain"], dataset_sha, "text", data)
    wrong_source = copy.deepcopy(original)
    for entry in wrong_source["evidence_state"]["entries"]:
        if "source_context" in entry:
            entry["source_context"]["repository_id"] = "wrong-repository"
            entry["source_context"]["resolved_commit"] = "0" * 40
    wrong_source_score = module.score_run(wrong_source, tasks["arkts-portrait-chain"], dataset_sha, "text", data)
    swift = runs["index", "swift-setmode-callers"]
    after = protected_files()
    assert before == after, "Protected delivery changed during read-only audit"
    result = {
        "scope": "Independent review without model calls or product edits",
        "head": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
        "dataset_sha256": dataset_sha,
        "sources": sources,
        "manifest_matches": manifests,
        "saved_score_recomputation_matches": score_matches,
        "summary": recomputed["summary"],
        "truncation": truncation,
        "objcxx_recorded_provenance": provenance,
        "counterexamples": {
            "keyword_non_answer": {"text": keyword_run["text"], "answer_correct": keyword_score["answer_correct"], "edges_all_hit": keyword_score["edges_all_hit"]},
            "incompatible_config_accepted": {"model": config_run["model"], "config": config_run["config"], "completed": config_score["completed"]},
            "wrong_repository_commit_evidence_accepted": {"evidence_all_cited_and_read": wrong_source_score["evidence_all_cited_and_read"]},
        },
        "manual_review_entries": read_json(BASE / "manual-review-2026-12-18.json")["reviews"],
        "swift_uncertainty_sentences": [s for s in swift["text"].splitlines() if "实际执行的就是" in s or "@objc" in s],
        "protected_delivery_unchanged": before == after,
        "review_time_file_hashes": before,
        "hash_binding_limit": "Review-time hashes do not establish the implementation used at original run time.",
    }
    (HERE / "audit-results.json").write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n")
    print(json.dumps({
        "sources": len(sources), "all_source_hashes_match": all(s["hash_matches"] for s in sources),
        "all_sources_match_local_cache": all(s["matching_local_provenance"] for s in sources),
        "score_matches": score_matches,
        "truncated": {arm: row["truncated_responses"] for arm, row in truncation.items()},
        "counterexamples": result["counterexamples"], "protected_files": len(before),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
