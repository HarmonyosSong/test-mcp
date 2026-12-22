#!/usr/bin/env python3
"""从 v2 人工语义结论与真实运行答案生成 v3 复核记录（真实引文 + 逐文件来源 claim）。"""
from __future__ import annotations

import hashlib
import json
import re
from pathlib import Path

ROOT = Path("/Users/tal/Desktop/HarmonyOS_Agent")
BASE = ROOT / "experiments/agent_e2e"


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


def quote_line_for_any(answer: str, terms: list[str]) -> str:
    return short_quote(answer, terms) if terms else ""


def detect_claims(answer: str, language: str, provenance: dict) -> tuple[list[str], list[str], str, str]:
    group = provenance["groups"][language]
    repos = group["repositories"]
    ref_counts: dict[str, int] = {}
    for repo in repos:
        ref_counts[repo["requested_ref"]] = ref_counts.get(repo["requested_ref"], 0) + 1
    claimed_repos = []
    for repo in repos:
        support_terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
        if ref_counts.get(repo["requested_ref"]) == 1:
            support_terms.append(repo["requested_ref"])
        if any(term in answer for term in support_terms):
            claimed_repos.append(repo["repository_id"])
    if len(claimed_repos) > 1:
        # 找到一行同时支持所有声称仓库；找不到时再保留为多条（校验器会要求引文支持）
        support = [[repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1], repo["requested_ref"]]
                   for repo in repos if repo["repository_id"] in claimed_repos]
        repo_quote = ""
        for line in answer.splitlines():
            if all(any(term in line for term in terms) for terms in support) and len(line.strip()) >= 4:
                repo_quote = line.strip()[:240]
                break
        if not repo_quote:
            repo_quote = quote_line_for_any(answer, support[0])
    elif claimed_repos:
        repo = next(r for r in repos if r["repository_id"] == claimed_repos[0])
        terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
        if ref_counts.get(repo["requested_ref"]) == 1:
            terms.append(repo["requested_ref"])
        repo_quote = quote_line_for_any(answer, terms)
    else:
        repo_quote = ""

    claimed_commits = []
    commit_quote = ""
    for repo in repos:
        commit = repo["resolved_commit"]
        if commit in claimed_commits:
            continue
        if any(re.search(r"(?<![0-9a-f-])" + re.escape(commit[:n]), answer, re.I) for n in (40, 8, 7)):
            claimed_commits.append(commit)
            if not commit_quote:
                commit_quote = quote_line_for_any(answer, [commit[:7], commit[:8], commit])
    if claimed_commits and not commit_quote:
        # 使用同时包含所有 commit 的行或第一行支持
        for line in answer.splitlines():
            if all(any(re.search(r"(?<![0-9a-f-])" + re.escape(c[:n]), line, re.I) for n in (40, 8, 7)) for c in claimed_commits):
                commit_quote = line.strip()[:240]
                break
    return claimed_repos, claimed_commits, repo_quote, commit_quote


def main() -> None:
    requirements = json.loads((BASE / "protocol-v3/requirements.json").read_text(encoding="utf-8"))
    provenance = json.loads((BASE / "protocol-v3/source-provenance.json").read_text(encoding="utf-8"))
    req_sha = hashlib.sha256((BASE / "protocol-v3/requirements.json").read_bytes()).hexdigest()
    req_by_id = {task["task_id"]: task for task in requirements["tasks"]}

    for source_name, output_name, raw_root in [
        ("reviews-old-answers-2026-12-18.json", "reviews-old-answers-v3-2026-12-18.json", "raw/2026-12-18"),
        ("reviews-rerun-v2-2026-12-18.json", "reviews-rerun-v2-v3-2026-12-18.json", "raw/2026-12-18-rerun-v2"),
    ]:
        source = json.loads((BASE / "protocol-v2" / source_name).read_text(encoding="utf-8"))
        source_by_key = {(r["group"], r["task_id"]): r for r in source["reviews"]}
        reviews = []
        for task in requirements["tasks"]:
            task_id = task["task_id"]
            for group in ("text", "index"):
                old = source_by_key[(group, task_id)]
                run = json.loads((BASE / raw_root / group / f"{task_id}.json").read_text(encoding="utf-8"))
                answer = run["text"]
                answer_sha = hashlib.sha256(answer.encode("utf-8")).hexdigest()
                if answer_sha != old["answer_sha256"]:
                    raise ValueError(f"answer hash mismatch {group}/{task_id}")
                relations = {}
                for item in task["relations"]:
                    relations[item["id"]] = {
                        **old["relations"][item["id"]],
                        "quote": short_quote(answer, item["quote_terms"]),
                    }
                call_sites = {}
                for item in task["call_sites"]:
                    call_sites[item["id"]] = {
                        **old["call_sites"][item["id"]],
                        "quote": short_quote(answer, item["quote_terms"]),
                    }
                branches = {}
                for item in task["branches"]:
                    branches[item["id"]] = {
                        **old["branches"][item["id"]],
                        "quote": short_quote(answer, item["quote_terms"]),
                    }
                uncertainty = dict(old["uncertainty"])
                if task["uncertainty_required"]:
                    uncertainty["quote"] = short_quote(answer, task["uncertainty_quote_terms"])
                else:
                    uncertainty["quote"] = ""
                language = task["language"]
                expected_by_file, _ = {}, {}
                # 逐文件构建 claim；来源判断沿用 v2 人工结论的 correct，但必须与基于答案的 claim 一致。
                req_index = {}
                for repo in provenance["groups"][language]["repositories"]:
                    for path in repo["files"]:
                        req_index[path] = (repo["repository_id"], repo["resolved_commit"])
                claimed_repos, claimed_commits, repo_quote, commit_quote = detect_claims(answer, language, provenance)
                required_files = sorted({e["path"] for e in task["reference_evidence"]})
                claims = []
                all_consistent = True
                for path in required_files:
                    expected_repo, expected_commit = req_index[path]
                    consistent = (
                        all(repo == expected_repo for repo in claimed_repos)
                        and all(commit == expected_commit for commit in claimed_commits)
                    )
                    all_consistent = all_consistent and consistent
                    if claimed_repos or claimed_commits:
                        if consistent:
                            comment = "答案声称的仓库/commit 与冻结 provenance 一致。"
                        else:
                            comment = "答案声称的仓库/commit 与冻结 provenance 不一致，保留为来源错误。"
                    else:
                        comment = "答案未明确声称该文件的仓库或 commit，记录为未提及。"
                    claims.append({
                        "file": path,
                        "claimed_repositories": claimed_repos,
                        "repository_quote": repo_quote if claimed_repos else "",
                        "claimed_commits": claimed_commits,
                        "commit_mentioned": bool(claimed_commits),
                        "commit_quote": commit_quote if claimed_commits else "",
                        "comment": comment,
                    })
                old_source = old["source_provenance"]
                if bool(old_source["correct"]) != all_consistent:
                    raise ValueError(
                        f"source conclusion conflict {group}/{task_id}: old={old_source['correct']} computed={all_consistent} "
                        f"repos={claimed_repos} commits={claimed_commits} files={required_files}"
                    )
                review = {
                    "protocol_id": "agent-e2e-semantic-review-v3",
                    "dataset_sha256": requirements["dataset_sha256"],
                    "requirements_sha256": req_sha,
                    "task_id": task_id,
                    "group": group,
                    "language": language,
                    "answer_sha256": answer_sha,
                    "relations": relations,
                    "call_sites": call_sites,
                    "branches": branches,
                    "uncertainty": uncertainty,
                    "source_provenance": {
                        "correct": all_consistent,
                        "claims": claims,
                    },
                    "issues": old["issues"],
                    "semantic_summary": old["semantic_summary"],
                    "declared_answer_correct": old["declared_answer_correct"],
                }
                reviews.append(review)
        out = {
            "schema_version": 3,
            "protocol_id": "agent-e2e-semantic-review-v3",
            "reviewed_at": "2026-12-18",
            "scope": "v3 审计修订：真实答案引文 + 逐文件来源 claim；语义结论沿用 v2 人工复核并保留失败。",
            "dataset_sha256": requirements["dataset_sha256"],
            "requirements_sha256": req_sha,
            "reviews": reviews,
        }
        target = BASE / "protocol-v3" / output_name
        target.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(target, len(reviews))


if __name__ == "__main__":
    main()
