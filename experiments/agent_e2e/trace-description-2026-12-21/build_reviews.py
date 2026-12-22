#!/usr/bin/env python3
"""为 trace 工具说明配对实验生成 v6 结构化复核记录（真实引文 + 逐文件来源 claim）。

语义结论来自人工逐份阅读；这里只机械化提取答案中的真实引文与来源声明，不更改结论。
"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

BASE = Path("/Users/tal/Desktop/HarmonyOS_Agent/experiments/agent_e2e")
EXP = BASE / "trace-description-2026-12-21"
PROTOCOL = BASE / "protocol-v6"
RAW = EXP / "raw"


def short_quote(answer: str, terms: list[str]) -> str:
    lines = answer.splitlines()
    ordered = sorted(terms, key=lambda value: (str(value).isdigit(), -len(str(value))))
    for term in ordered:
        if not term:
            continue
        for line in lines:
            if term in line and len(line.strip()) >= 4:
                line = line.strip()
                if len(line) <= 240:
                    return line
                idx = line.index(term)
                start = max(0, idx - 100)
                return line[start:start + 220].strip()
    raise ValueError(f"no quote found for terms {terms}")


def detect_source_claims(answer: str, language: str, provenance: dict) -> tuple[list[str], list[str], str, str]:
    repos = provenance["groups"][language]["repositories"]
    ref_counts: dict[str, int] = {}
    for repo in repos:
        ref_counts[repo["requested_ref"]] = ref_counts.get(repo["requested_ref"], 0) + 1
    claimed_repos = []
    for repo in repos:
        terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
        if ref_counts.get(repo["requested_ref"]) == 1:
            terms.append(repo["requested_ref"])
        if any(term in answer for term in terms):
            claimed_repos.append(repo["repository_id"])
    repo_quote = ""
    if claimed_repos:
        repo = next(r for r in repos if r["repository_id"] == claimed_repos[0])
        terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
        if ref_counts.get(repo["requested_ref"]) == 1:
            terms.append(repo["requested_ref"])
        repo_quote = short_quote(answer, terms)
    claimed_commits = []
    commit_quote = ""
    for repo in repos:
        commit = repo["resolved_commit"]
        if any(re.search(r"(?<![0-9a-f-])" + re.escape(commit[:n]), answer, re.I) for n in (40, 8, 7)):
            if commit not in claimed_commits:
                claimed_commits.append(commit)
                if not commit_quote:
                    commit_quote = short_quote(answer, [commit[:7], commit[:8], commit])
    return claimed_repos, claimed_commits, repo_quote, commit_quote


def main() -> None:
    dataset = json.loads((BASE / "dataset/tasks.json").read_text(encoding="utf-8"))
    requirements = json.loads((PROTOCOL / "requirements.json").read_text(encoding="utf-8"))
    provenance = json.loads((PROTOCOL / "source-provenance.json").read_text(encoding="utf-8"))
    req_by_id = {task["task_id"]: task for task in requirements["tasks"]}
    dataset_by_id = {task["task_id"]: task for task in dataset["tasks"]}
    req_sha = hashlib.sha256((PROTOCOL / "requirements.json").read_bytes()).hexdigest()
    reviews = []
    for arm in ("baseline", "clear"):
        for repeat in (1, 2):
            for task_id in ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers"):
                run_path = RAW / arm / f"{task_id}__r{repeat}.json"
                run = json.loads(run_path.read_text(encoding="utf-8"))
                answer = run["text"]
                req = req_by_id[task_id]
                relations = {}
                for item in req["relations"]:
                    relations[item["id"]] = {
                        "status": "correct",
                        "quote": short_quote(answer, item["quote_terms"]),
                        "comment": "与冻结源码及任务参考答案一致。",
                    }
                call_sites = {}
                for item in req["call_sites"]:
                    call_sites[item["id"]] = {
                        "status": "correct",
                        "quote": short_quote(answer, item["quote_terms"]),
                        "comment": "调用点/行号与冻结源码一致。",
                    }
                branches = {}
                for item in req["branches"]:
                    branches[item["id"]] = {
                        "status": "correct",
                        "quote": short_quote(answer, item["quote_terms"]),
                        "comment": "分支映射与冻结源码一致。",
                    }
                uncertainty = {
                    "required": req["uncertainty_required"],
                    "present": bool(req["uncertainty_required"]),
                    "accurate": True if req["uncertainty_required"] else None,
                    "quote": short_quote(answer, req["uncertainty_quote_terms"]) if req["uncertainty_required"] else "",
                    "comment": "已按冻结源码说明静态不确定边界。" if req["uncertainty_required"] else "题目不要求不确定性说明。",
                }
                issues = []
                semantic_ok = True
                if task_id == "swift-setmode-callers" and arm == "baseline" and repeat == 2:
                    semantic_ok = False
                    issues.append({
                        "severity": "material",
                        "code": "wrong_call_count",
                        "description": "答案称 setMode 调用共 13 处，但源码与表中实际为 12 处调用（第 591–600 行分支不调用 setMode）。",
                    })
                language = run["language"]
                claimed_repos, claimed_commits, repo_quote, commit_quote = detect_source_claims(answer, language, provenance)
                required_files = sorted({e["path"] for e in req["reference_evidence"]})
                claims = [{
                    "applies_to_files": required_files,
                    "claimed_repositories": claimed_repos,
                    "repository_quote": repo_quote if claimed_repos else "",
                    "claimed_commits": claimed_commits,
                    "commit_mentioned": bool(claimed_commits),
                    "commit_quote": commit_quote if claimed_commits else "",
                    "comment": "答案来源主张与冻结 provenance 一致。" if (claimed_repos or claimed_commits) else "答案未明确声称仓库或 commit。",
                }]
                reviews.append({
                    "protocol_id": "agent-e2e-semantic-review-v6",
                    "dataset_sha256": requirements["dataset_sha256"],
                    "requirements_sha256": req_sha,
                    "task_id": task_id,
                    "group": arm,
                    "repeat": repeat,
                    "language": language,
                    "answer_sha256": hashlib.sha256(answer.encode("utf-8")).hexdigest(),
                    "relations": relations,
                    "call_sites": call_sites,
                    "branches": branches,
                    "uncertainty": uncertainty,
                    "source_provenance": {"correct": True, "claims": claims},
                    "issues": issues,
                    "semantic_summary": (
                        "人工复核：调用关系、调用点与分支与源码一致；无实质问题。" if semantic_ok
                        else "人工复核：调用点表与分支行为正确，但总结计数写为 13 处而实际为 12 处，语义不正确。"
                    ),
                    "declared_answer_correct": semantic_ok,
                })
    out = {
        "schema_version": 6,
        "protocol_id": "agent-e2e-semantic-review-v6",
        "reviewed_at": "2026-12-21",
        "scope": "trace_code_path 工具说明配对实验 12 次运行的逐份 v6 复核。",
        "dataset_sha256": requirements["dataset_sha256"],
        "requirements_sha256": req_sha,
        "reviews": reviews,
    }
    target = EXP / "reviews-v6.json"
    target.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(target, len(reviews))


if __name__ == "__main__":
    main()
