#!/usr/bin/env python3
"""把独立人工判定 manual-judgments.json 格式化为 v6 复核记录。

本脚本不生成、不推断、不默认任何语义状态：
- relation / call_site / branch / uncertainty / source / issue / declared_answer_correct
  全部必须来自人工判定文件；
- 脚本只负责校验人工判定覆盖完整、绑定答案哈希、从答案中提取真实引文和来源 claim。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path

BASE = Path("/Users/tal/Desktop/HarmonyOS_Agent/experiments/agent_e2e")
EXP = BASE / "trace-entry-card-expanded-2026-12-21"
MANUAL = EXP / "manual-judgments.json"
PROTOCOL = BASE / "protocol-v6"
RAW = EXP / "raw"

RELATION_STATUSES = {"correct", "missing", "not_mentioned", "wrong", "wrong_direction", "unsupported"}
BRANCH_STATUSES = {"correct", "missing", "not_mentioned", "wrong", "wrong_branch", "unsupported"}
ISSUE_SEVERITIES = {"none", "minor", "material"}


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
    raise ValueError(f"答案中找不到命中 quote_terms 的引文: {terms}")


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


def require_decision_map(manual: dict, field: str, items: list[dict], allowed: set[str], label: str) -> None:
    decisions = manual.get(field)
    if not isinstance(decisions, dict):
        raise ValueError(f"{label} 缺少人工判定字段 {field}")
    required = {item["id"] for item in items}
    if set(decisions) != required:
        raise ValueError(f"{label} 的 {field} 人工判定覆盖不完整: missing={sorted(required - set(decisions))} extra={sorted(set(decisions) - required)}")
    for item in items:
        decision = decisions[item["id"]]
        if not isinstance(decision, dict):
            raise ValueError(f"{label} {field}.{item['id']} 判定必须是对象")
        if decision.get("status") not in allowed:
            raise ValueError(f"{label} {field}.{item['id']} 人工判定状态缺失或非法")
        if not isinstance(decision.get("comment"), str) or not decision["comment"].strip():
            raise ValueError(f"{label} {field}.{item['id']} 缺少人工判定说明")


def build_reviews(manual_path: Path = MANUAL) -> dict:
    requirements = json.loads((PROTOCOL / "requirements.json").read_text(encoding="utf-8"))
    provenance = json.loads((PROTOCOL / "source-provenance.json").read_text(encoding="utf-8"))
    req_by_id = {task["task_id"]: task for task in requirements["tasks"]}
    req_sha = hashlib.sha256((PROTOCOL / "requirements.json").read_bytes()).hexdigest()
    manual_raw = json.loads(manual_path.read_text(encoding="utf-8"))
    if manual_raw.get("schema_version") != 1 or manual_raw.get("experiment_id") != "trace-entry-card-expanded-2026-12-21":
        raise ValueError("人工判定文件身份不符")
    manual_by_key = {(r["arm"], r["task_id"], r["repeat"]): r for r in manual_raw.get("runs", [])}
    expected_keys = {(arm, task, repeat) for arm in ("control", "hint") for repeat in range(1, 11)
                     for task in ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers")}
    if set(manual_by_key) != expected_keys:
        raise ValueError("人工判定文件未精确覆盖 60 份运行")
    reviews = []
    for arm, task_id, repeat in sorted(expected_keys):
        run_path = RAW / arm / f"{task_id}__r{repeat}.json"
        run = json.loads(run_path.read_text(encoding="utf-8"))
        answer = str(run.get("text") or "")
        answer_sha = hashlib.sha256(answer.encode("utf-8")).hexdigest()
        manual = manual_by_key[(arm, task_id, repeat)]
        label = f"{arm}/{task_id}/r{repeat}"
        if manual.get("answer_sha256") != answer_sha:
            raise ValueError(f"{label} 人工判定绑定的答案哈希不匹配")
        req = req_by_id[task_id]
        require_decision_map(manual, "relations", req["relations"], RELATION_STATUSES, label)
        require_decision_map(manual, "call_sites", req["call_sites"], RELATION_STATUSES, label)
        require_decision_map(manual, "branches", req["branches"], BRANCH_STATUSES, label)
        uncertainty = manual.get("uncertainty")
        if not isinstance(uncertainty, dict) or uncertainty.get("required") is not req["uncertainty_required"]:
            raise ValueError(f"{label} uncertainty 人工判定缺失或 required 不一致")
        if not isinstance(uncertainty.get("present"), bool) or not isinstance(uncertainty.get("comment"), str) or not uncertainty["comment"].strip():
            raise ValueError(f"{label} uncertainty 人工判定不完整")
        if req["uncertainty_required"] and not isinstance(uncertainty.get("accurate"), bool):
            raise ValueError(f"{label} 人工判定缺少 accurate")
        if not isinstance(manual.get("source_correct"), bool) or not isinstance(manual.get("source_comment"), str) or not manual["source_comment"].strip():
            raise ValueError(f"{label} 人工来源判定缺失")
        issues = manual.get("issues")
        if not isinstance(issues, list):
            raise ValueError(f"{label} 人工判定缺少 issues")
        for issue in issues:
            if not isinstance(issue, dict) or issue.get("severity") not in ISSUE_SEVERITIES or not str(issue.get("description", "")).strip():
                raise ValueError(f"{label} 人工判定 issues 字段非法")
        if not isinstance(manual.get("declared_answer_correct"), bool) or not str(manual.get("semantic_summary", "")).strip():
            raise ValueError(f"{label} 人工判定缺少 declared_answer_correct 或 summary")
        relations = {
            item["id"]: {
                "status": manual["relations"][item["id"]]["status"],
                "quote": short_quote(answer, item["quote_terms"]),
                "comment": manual["relations"][item["id"]]["comment"],
            }
            for item in req["relations"]
        }
        call_sites = {
            item["id"]: {
                "status": manual["call_sites"][item["id"]]["status"],
                "quote": short_quote(answer, item["quote_terms"]),
                "comment": manual["call_sites"][item["id"]]["comment"],
            }
            for item in req["call_sites"]
        }
        branches = {
            item["id"]: {
                "status": manual["branches"][item["id"]]["status"],
                "quote": short_quote(answer, item["quote_terms"]),
                "comment": manual["branches"][item["id"]]["comment"],
            }
            for item in req["branches"]
        }
        claimed_repos, claimed_commits, repo_quote, commit_quote = detect_source_claims(answer, run["language"], provenance)
        required_files = sorted({e["path"] for e in req["reference_evidence"]})
        reviews.append({
            "protocol_id": "agent-e2e-semantic-review-v6",
            "dataset_sha256": requirements["dataset_sha256"],
            "requirements_sha256": req_sha,
            "task_id": task_id,
            "group": arm,
            "repeat": repeat,
            "language": run["language"],
            "answer_sha256": answer_sha,
            "relations": relations,
            "call_sites": call_sites,
            "branches": branches,
            "uncertainty": {
                "required": req["uncertainty_required"],
                "present": uncertainty["present"],
                "accurate": uncertainty.get("accurate"),
                "quote": short_quote(answer, req["uncertainty_quote_terms"]) if req["uncertainty_required"] else "",
                "comment": uncertainty["comment"],
            },
            "source_provenance": {
                "correct": manual["source_correct"],
                "claims": [{
                    "applies_to_files": required_files,
                    "claimed_repositories": claimed_repos,
                    "repository_quote": repo_quote if claimed_repos else "",
                    "claimed_commits": claimed_commits,
                    "commit_mentioned": bool(claimed_commits),
                    "commit_quote": commit_quote if claimed_commits else "",
                    "comment": manual["source_comment"],
                }],
            },
            "issues": issues,
            "semantic_summary": manual["semantic_summary"],
            "declared_answer_correct": manual["declared_answer_correct"],
        })
    return {
        "schema_version": 6,
        "protocol_id": "agent-e2e-semantic-review-v6",
        "reviewed_at": "2026-12-21",
        "scope": "首次工具选择前调用链入口卡片扩展配对实验（每题每臂 10 次）：状态来自独立人工判定文件 manual-judgments.json；本脚本只格式化并抽取真实引文，不默认任何判定。",
        "dataset_sha256": requirements["dataset_sha256"],
        "requirements_sha256": req_sha,
        "reviews": reviews,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--manual", default=str(MANUAL))
    parser.add_argument("--output", default=str(EXP / "reviews-v6.json"))
    args = parser.parse_args()
    result = build_reviews(Path(args.manual))
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(output, len(result["reviews"]))


if __name__ == "__main__":
    main()
