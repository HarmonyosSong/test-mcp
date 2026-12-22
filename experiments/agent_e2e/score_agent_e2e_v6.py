#!/usr/bin/env python3
"""Agent E2E 评分协议 v6：在 v3 引文约束上增加来源主张完整性校验（漏记答案中已知仓库/commit 直接拒绝）。"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
import sys
from pathlib import Path
from typing import Any

BASE = Path(__file__).resolve().parent
sys.path.insert(0, str(BASE))

import score_agent_e2e_v2 as v2  # noqa: E402
import score_agent_e2e_v3 as v3  # noqa: E402


def load_protocol_v6(dataset_path: Path, protocol_dir: Path):
    dataset_raw = dataset_path.read_bytes()
    dataset = json.loads(dataset_raw)
    dataset_sha = hashlib.sha256(dataset_raw).hexdigest()
    requirements = json.loads((protocol_dir / "requirements.json").read_text(encoding="utf-8"))
    provenance = json.loads((protocol_dir / "source-provenance.json").read_text(encoding="utf-8"))
    if requirements.get("schema_version") != 6 or requirements.get("dataset_sha256") != dataset_sha:
        raise ValueError("v6 requirements.json 未绑定当前冻结题库哈希")
    if provenance.get("schema_version") != 1 or provenance.get("dataset_sha256") != dataset_sha:
        raise ValueError("v6 source-provenance.json 未绑定当前冻结题库哈希")
    if requirements.get("source_provenance_sha256") != v2.sha256_file(protocol_dir / "source-provenance.json"):
        raise ValueError("v6 requirements.json 绑定的来源映射哈希不匹配")
    if len(dataset.get("tasks", [])) != 10:
        raise ValueError("冻结题库必须包含 10 题")
    return dataset, dataset_sha, requirements, provenance


def _commit_prefix_in_text(commit: str, text: str) -> bool:
    # 允许完整 SHA 或至少 7 位短前缀；排除 ev-ID（前导 '-' 或十六进制）中的偶然匹配。
    return any(
        re.search(r"(?<![0-9a-fA-F-])" + re.escape(commit[:length]), text, re.I) is not None
        for length in (40, 8, 7)
    )


def _detect_answer_source_mentions(answer_text: str, language: str, provenance: dict[str, Any]) -> dict[str, Any]:
    repos = provenance["groups"][language]["repositories"]
    ref_counts: dict[str, int] = {}
    for repo in repos:
        ref_counts[repo["requested_ref"]] = ref_counts.get(repo["requested_ref"], 0) + 1
    mentioned_repos = []
    for repo in repos:
        terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
        if ref_counts.get(repo["requested_ref"]) == 1:
            terms.append(repo["requested_ref"])
        if any(term and term in answer_text for term in terms):
            mentioned_repos.append(repo["repository_id"])
    mentioned_commits = []
    for repo in repos:
        commit = repo["resolved_commit"]
        if commit not in mentioned_commits and _commit_prefix_in_text(commit, answer_text):
            mentioned_commits.append(commit)
    return {"repositories": sorted(mentioned_repos), "commits": sorted(mentioned_commits)}



def _normalize_repo_token(value: str) -> str:
    token = value.strip().strip("`\"'")
    if token.lower().endswith(".git"):
        token = token[:-4]
    return token.strip("/")


def _repo_name_is_known(token: str, repo: dict[str, Any], requested_ref_counts: dict[str, int]) -> bool:
    normalized = _normalize_repo_token(token)
    if not normalized:
        return False
    known_exact = {
        _normalize_repo_token(repo["repository_id"]),
        _normalize_repo_token(repo["repository_name"]),
        _normalize_repo_token(repo["repository_name"].split("/")[-1]),
    }
    if requested_ref_counts.get(repo["requested_ref"]) == 1:
        known_exact.add(_normalize_repo_token(repo["requested_ref"]))
    return normalized in known_exact


def _detect_unknown_source_mentions(answer_text: str, language: str, provenance: dict[str, Any]) -> dict[str, Any]:
    repos = provenance["groups"][language]["repositories"]
    known_ids = {repo["repository_id"] for repo in repos}
    known_commits = {repo["resolved_commit"] for repo in repos}
    requested_ref_counts: dict[str, int] = {}
    for repo in repos:
        requested_ref_counts[repo["requested_ref"]] = requested_ref_counts.get(repo["requested_ref"], 0) + 1
    unknown_repos: set[str] = set()
    for match in re.finditer(r"(?<![A-Za-z0-9_-])registry-[A-Za-z0-9_-]+", answer_text):
        if match.group(0) not in known_ids:
            unknown_repos.add(match.group(0))
    for match in re.finditer(r"(?:仓库|repository|repo)\s*[：:=]?\s*[`\"']?([A-Za-z][A-Za-z0-9_./-]{2,80})", answer_text, re.I):
        token = match.group(1)
        if not any(_repo_name_is_known(token, repo, requested_ref_counts) for repo in repos):
            unknown_repos.add(token)
    unknown_commits: set[str] = set()
    for match in re.finditer(r"(?<![0-9a-fA-F-])[0-9a-fA-F]{40}(?![0-9a-fA-F])", answer_text):
        token = match.group(0).lower()
        if token not in known_commits:
            unknown_commits.add(token)
    for match in re.finditer(r"(?i)(?:commit|提交|snapshot|快照|@)[^\n0-9a-fA-F]{0,16}([0-9a-f]{7,39})(?![0-9a-fA-F])", answer_text):
        token = match.group(1).lower()
        if not any(commit.startswith(token) for commit in known_commits):
            unknown_commits.add(token)
    return {"repositories": sorted(unknown_repos), "commits": sorted(unknown_commits)}

def _validate_source_claims_v6(
    prov_review: Any,
    answer_text: str,
    requirements_task: dict[str, Any],
    language: str,
    provenance: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(prov_review, dict):
        raise ValueError("复核记录缺少 source_provenance")
    claims = prov_review.get("claims")
    if not isinstance(claims, list) or not claims:
        raise ValueError("source_provenance 缺少按文件 claims 列表")
    expected_by_file, _ = v2.source_provenance_index(provenance, language)
    required_files = sorted({evidence["path"] for evidence in requirements_task.get("reference_evidence", [])})
    group_repos = provenance["groups"][language]["repositories"]
    repos_by_id = {repo["repository_id"]: repo for repo in group_repos}
    allowed_commits = {repo["resolved_commit"] for repo in group_repos}
    requested_ref_counts: dict[str, int] = {}
    for repo in group_repos:
        requested_ref_counts[repo["requested_ref"]] = requested_ref_counts.get(repo["requested_ref"], 0) + 1
    detected = _detect_answer_source_mentions(answer_text, language, provenance)

    validated_claims = []
    file_claims: dict[str, list[dict[str, Any]]] = {path: [] for path in required_files}
    for index, claim in enumerate(claims):
        if not isinstance(claim, dict):
            raise ValueError(f"source_provenance.claims[{index}] 必须是对象")
        applies = claim.get("applies_to_files")
        if not isinstance(applies, list) or not applies or not all(isinstance(path, str) for path in applies):
            raise ValueError(f"source claim[{index}] 缺少非空 applies_to_files 数组")
        if len(set(applies)) != len(applies):
            raise ValueError(f"source claim[{index}] applies_to_files 含重复文件")
        for path in applies:
            if path not in expected_by_file:
                raise ValueError(f"source claim[{index}] applies_to_files 含未知文件: {path}")
        if not set(applies).issubset(set(required_files)):
            raise ValueError(f"source claim[{index}] applies_to_files 超出该题要求证据文件")

        claimed_repos = claim.get("claimed_repositories", [])
        if not isinstance(claimed_repos, list) or not all(isinstance(x, str) for x in claimed_repos):
            raise ValueError(f"source claim[{index}] claimed_repositories 必须是字符串数组")
        repo_quote = claim.get("repository_quote", "")
        if not isinstance(repo_quote, str):
            raise ValueError(f"source claim[{index}] repository_quote 必须是字符串")
        if claimed_repos:
            if not repo_quote.strip():
                raise ValueError(f"source claim[{index}] 声称仓库但缺少 repository_quote")
            if repo_quote not in answer_text:
                raise ValueError(f"source claim[{index}] repository_quote 不在答案原文中")
            for repo_id in claimed_repos:
                if repo_id not in repos_by_id:
                    raise ValueError(f"source claim[{index}] 声称未知仓库: {repo_id}")
                repo = repos_by_id[repo_id]
                support_terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
                if requested_ref_counts.get(repo["requested_ref"]) == 1:
                    support_terms.append(repo["requested_ref"])
                if not any(term and term in repo_quote for term in support_terms):
                    raise ValueError(f"source claim[{index}] repository_quote 不支持仓库声称: {repo_id}")
        elif repo_quote and repo_quote not in answer_text:
            raise ValueError(f"source claim[{index}] repository_quote 不在答案原文中")

        claimed_commits = claim.get("claimed_commits", [])
        if not isinstance(claimed_commits, list) or not all(isinstance(x, str) for x in claimed_commits):
            raise ValueError(f"source claim[{index}] claimed_commits 必须是字符串数组")
        commit_mentioned = claim.get("commit_mentioned")
        if not isinstance(commit_mentioned, bool):
            raise ValueError(f"source claim[{index}] commit_mentioned 必须是布尔值")
        if commit_mentioned != bool(claimed_commits):
            raise ValueError(f"source claim[{index}] commit_mentioned 与 claimed_commits 不一致")
        commit_quote = claim.get("commit_quote", "")
        if not isinstance(commit_quote, str):
            raise ValueError(f"source claim[{index}] commit_quote 必须是字符串")
        if claimed_commits:
            if not commit_quote.strip():
                raise ValueError(f"source claim[{index}] 声称 commit 但缺少 commit_quote")
            if commit_quote not in answer_text:
                raise ValueError(f"source claim[{index}] commit_quote 不在答案原文中")
            for commit in claimed_commits:
                if not re.fullmatch(r"[0-9a-f]{40}", commit):
                    raise ValueError(f"source claim[{index}] commit 不是完整 40 位 SHA: {commit}")
                if commit not in allowed_commits:
                    raise ValueError(f"source claim[{index}] commit 不属于该语言组 provenance: {commit}")
                if commit.casefold() not in commit_quote.casefold() and commit[:7].casefold() not in commit_quote.casefold():
                    raise ValueError(f"source claim[{index}] commit_quote 不支持 commit 声称: {commit}")
        elif commit_quote and commit_quote not in answer_text:
            raise ValueError(f"source claim[{index}] commit_quote 不在答案原文中")

        comment = claim.get("comment")
        if not isinstance(comment, str) or not comment.strip():
            raise ValueError(f"source claim[{index}] 缺少 comment")
        item = {
            "claim_index": index,
            "applies_to_files": sorted(applies),
            "claimed_repositories": claimed_repos,
            "claimed_commits": claimed_commits,
            "commit_mentioned": commit_mentioned,
        }
        validated_claims.append(item)
        for path in applies:
            file_claims[path].append(item)

    # 每份要求文件必须被覆盖，并且答案中自动识别到的所有仓库/commit 主张必须在适用于该文件的 claim 中完整登记。
    for path in required_files:
        applicable = file_claims[path]
        if not applicable:
            raise ValueError(f"source_provenance.claims 未覆盖要求文件: {path}")
        recorded_repos = {repo for item in applicable for repo in item["claimed_repositories"]}
        recorded_commits = {commit for item in applicable for commit in item["claimed_commits"]}
        missing_repos = sorted(set(detected["repositories"]) - recorded_repos)
        missing_commits = sorted(set(detected["commits"]) - recorded_commits)
        if missing_repos:
            raise ValueError(f"source claim 漏记答案中出现的仓库主张（{path}）: {missing_repos}")
        if missing_commits:
            raise ValueError(f"source claim 漏记答案中出现的 commit 主张（{path}）: {missing_commits}")

    per_file_results = []
    all_consistent = True
    for path in required_files:
        expected = expected_by_file[path]
        saved_repo = {repo for item in file_claims[path] for repo in item["claimed_repositories"]}
        saved_commit = {commit for item in file_claims[path] for commit in item["claimed_commits"]}
        consistent = (
            all(repo == expected["repository_id"] for repo in saved_repo)
            and all(commit == expected["resolved_commit"] for commit in saved_commit)
        )
        all_consistent = all_consistent and consistent
        per_file_results.append({
            "file": path,
            "expected_repository_id": expected["repository_id"],
            "expected_commit": expected["resolved_commit"],
            "covered_by_claims": [item["claim_index"] for item in file_claims[path]],
            "recorded_repositories": sorted(saved_repo),
            "recorded_commits": sorted(saved_commit),
            "consistent": consistent,
        })
    declared = prov_review.get("correct")
    if not isinstance(declared, bool):
        raise ValueError("source_provenance.correct 必须是布尔值")
    if declared != all_consistent:
        raise ValueError("source_provenance.correct 与逐文件来源核验结果矛盾")
    unknown = _detect_unknown_source_mentions(answer_text, language, provenance)
    if unknown["repositories"]:
        raise ValueError(f"答案含未映射的仓库标识: {unknown['repositories']}")
    if unknown["commits"]:
        raise ValueError(f"答案含未映射的 commit 声称: {unknown['commits']}")
    return {
        "reviewed_source_provenance_correct": all_consistent,
        "claims": validated_claims,
        "per_file": per_file_results,
        "detected_repositories": detected["repositories"],
        "detected_commits": detected["commits"],
        "unknown_source_scan": unknown,
    }


def validate_review_v6(
    review: dict[str, Any],
    run: dict[str, Any],
    requirements_task: dict[str, Any],
    protocol: dict[str, Any],
    provenance: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(review, dict):
        raise ValueError("复核记录必须是对象")
    if review.get("protocol_id") != "agent-e2e-semantic-review-v6":
        raise ValueError("复核记录 protocol_id 非 v6")
    if review.get("dataset_sha256") != protocol["dataset_sha256"]:
        raise ValueError(f"复核记录绑定题库哈希不匹配: {review.get('task_id')}")
    if review.get("requirements_sha256") != protocol["requirements_sha256"]:
        raise ValueError(f"复核记录绑定要求哈希不匹配: {review.get('task_id')}")
    if review.get("task_id") != run.get("task_id") or review.get("group") != run.get("group"):
        raise ValueError("复核记录与运行产物任务/组别不匹配")
    answer_text = str(run.get("text") or "")
    if review.get("answer_sha256") != v3._sha256_text(answer_text):
        raise ValueError(f"复核记录答案哈希不匹配: {review.get('group')}/{review.get('task_id')}")

    relation_statuses = v3._status_map(review, "relations", requirements_task["relations"], v3.RELATION_STATUSES, answer_text)
    call_statuses = v3._status_map(review, "call_sites", requirements_task["call_sites"], v3.RELATION_STATUSES, answer_text)
    branch_statuses = v3._status_map(review, "branches", requirements_task["branches"], v3.BRANCH_STATUSES, answer_text)

    uncertainty = review.get("uncertainty")
    if not isinstance(uncertainty, dict):
        raise ValueError("复核记录缺少 uncertainty")
    if uncertainty.get("required") is not requirements_task["uncertainty_required"]:
        raise ValueError("uncertainty.required 与要求不一致")
    if not isinstance(uncertainty.get("present"), bool):
        raise ValueError("uncertainty.present 必须是布尔值")
    if not isinstance(uncertainty.get("comment"), str) or not uncertainty["comment"].strip():
        raise ValueError("uncertainty 缺少说明")
    if requirements_task["uncertainty_required"]:
        v3._quote(uncertainty, "uncertainty", "required", answer_text, requirements_task.get("uncertainty_quote_terms", []))
        uncertainty_ok = uncertainty.get("present") is True and uncertainty.get("accurate") is True
    else:
        if isinstance(uncertainty.get("quote"), str) and uncertainty["quote"] and uncertainty["quote"] not in answer_text:
            raise ValueError("uncertainty.quote 不在答案原文中")
        uncertainty_ok = True

    source_validation = _validate_source_claims_v6(
        review.get("source_provenance"), answer_text, requirements_task, run["language"], provenance
    )
    issues = review.get("issues")
    if not isinstance(issues, list):
        raise ValueError("复核记录缺少 issues")
    for issue in issues:
        if not isinstance(issue, dict) or issue.get("severity") not in v3.ISSUE_SEVERITIES:
            raise ValueError("issues.severity 非法")
        if not isinstance(issue.get("description"), str) or not issue["description"].strip():
            raise ValueError("issues 缺少 description")
    material_issues = [issue for issue in issues if issue["severity"] == "material"]
    semantic_ok = (
        all(status == "correct" for status in relation_statuses.values())
        and all(status == "correct" for status in call_statuses.values())
        and all(status == "correct" for status in branch_statuses.values())
        and uncertainty_ok
        and not material_issues
    )
    if "declared_answer_correct" in review and review["declared_answer_correct"] is not semantic_ok:
        raise ValueError("declared_answer_correct 与结构化复核结果矛盾")
    return {
        "semantic_answer_correct": semantic_ok,
        "relations": relation_statuses,
        "missing_or_wrong_relations": {k: s for k, s in relation_statuses.items() if s != "correct"},
        "missing_edges": [i for i, s in relation_statuses.items() if s in {"missing", "not_mentioned"}],
        "wrong_edges": [i for i, s in relation_statuses.items() if s in {"wrong", "wrong_direction", "unsupported"}],
        "call_sites": call_statuses,
        "missing_call_sites": [i for i, s in call_statuses.items() if s in {"missing", "not_mentioned"}],
        "wrong_call_sites": [i for i, s in call_statuses.items() if s in {"wrong", "wrong_direction", "unsupported"}],
        "branches": branch_statuses,
        "wrong_branches": [i for i, s in branch_statuses.items() if s != "correct"],
        "uncertainty": {
            "required": requirements_task["uncertainty_required"],
            "present": uncertainty.get("present"),
            "accurate": uncertainty.get("accurate"),
            "ok": uncertainty_ok,
        },
        "reviewed_source_provenance_correct": source_validation["reviewed_source_provenance_correct"],
        "source_claims": source_validation["claims"],
        "source_claim_completeness": {
            "per_file": source_validation["per_file"],
            "detected_repositories": source_validation["detected_repositories"],
            "detected_commits": source_validation["detected_commits"],
            "unknown_source_scan": source_validation["unknown_source_scan"],
        },
        "issues": issues,
        "material_issues": material_issues,
        "reviewer_notes": review.get("semantic_summary"),
        "quote_validation": {"all_quotes_bound_to_answer": True},
    }


def score_runs_v6(
    text_dir: Path,
    index_dir: Path,
    reviews_path: Path,
    dataset_path: Path,
    protocol_dir: Path,
    raw_runner_path: Path,
    raw_scorer_path: Path,
    raw_protocol_dir: Path | None = None,
) -> dict[str, Any]:
    dataset, dataset_sha, protocol, provenance = load_protocol_v6(dataset_path, protocol_dir)
    requirements_by_id = {item["task_id"]: item for item in protocol["tasks"]}
    if set(requirements_by_id) != {task["task_id"] for task in dataset["tasks"]}:
        raise ValueError("requirements 与题库任务集合不一致")
    root = v2.repo_root_from_protocol(protocol_dir)
    raw_protocol_dir = raw_protocol_dir or (protocol_dir.parent / "protocol-v2")
    expected_fingerprints = v2.collect_current_fingerprints(root, dataset_path, raw_protocol_dir, raw_runner_path, raw_scorer_path)

    reviews_raw = json.loads(reviews_path.read_text(encoding="utf-8"))
    if reviews_raw.get("schema_version") != 6 or reviews_raw.get("protocol_id") != "agent-e2e-semantic-review-v6":
        raise ValueError("复核文件协议版本不符")
    if reviews_raw.get("dataset_sha256") != dataset_sha or reviews_raw.get("requirements_sha256") != v2.sha256_file(protocol_dir / "requirements.json"):
        raise ValueError("复核文件绑定哈希不符")
    reviews = {(r["group"], r["task_id"]): r for r in reviews_raw.get("reviews", [])}
    if len(reviews) != 20:
        raise ValueError(f"复核文件必须覆盖 20 份答案，当前 {len(reviews)}")

    runs: list[dict[str, Any]] = []
    task_by_id = {task["task_id"]: task for task in dataset["tasks"]}
    for group, directory in (("text", text_dir), ("index", index_dir)):
        for task in dataset["tasks"]:
            path = directory / f"{task['task_id']}.json"
            if not path.is_file():
                raise FileNotFoundError(f"缺少运行产物: {path}")
            run = json.loads(path.read_text(encoding="utf-8"))
            if run.get("group") != group or run.get("task_id") != task["task_id"]:
                raise ValueError(f"运行产物任务/组别不匹配: {path}")
            if run.get("dataset_sha256") != dataset_sha:
                raise ValueError(f"运行产物题库哈希不匹配: {path}")
            if run.get("source_manifest_sha256") != dataset["groups"][task["group"]]["source_manifest_sha256"]:
                raise ValueError(f"运行产物源码 manifest 不匹配: {path}")
            v2.validate_fingerprints(run, expected_fingerprints)
            runs.append(run)

    config_summary = v2.validate_config_matrix(runs)
    scored = []
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(protocol_dir / "requirements.json"),
    }
    for run in runs:
        task = task_by_id[run["task_id"]]
        req = requirements_by_id[run["task_id"]]
        trace_validation = v2.validate_tool_traces(run)
        sources = v2.evaluate_sources(run, req, provenance, run["language"])
        review = reviews.get((run["group"], run["task_id"]))
        if review is None:
            raise ValueError(f"缺少复核记录: {run['group']}/{run['task_id']}")
        semantic = validate_review_v6(review, run, req, protocol_view, provenance)
        source_provenance_correct = semantic["reviewed_source_provenance_correct"] and sources["cited_source_provenance_ok"]
        steps = run.get("steps") if isinstance(run.get("steps"), list) else []
        tool_counts: dict[str, int] = {}
        for step in steps:
            if isinstance(step, dict):
                tool = str(step.get("tool") or "unknown")
                tool_counts[tool] = tool_counts.get(tool, 0) + 1
        nav_calls = sum(tool_counts.get(name, 0) for name in v2.NAV_TOOLS)
        tokens = run.get("tokens") or {}
        input_tokens, output_tokens = tokens.get("input_tokens"), tokens.get("output_tokens")
        billing_tokens = input_tokens + output_tokens if isinstance(input_tokens, int) and isinstance(output_tokens, int) else None
        all_entries = (run.get("evidence_state") or {}).get("entries") if isinstance(run.get("evidence_state"), dict) else []
        read_pages = sum(
            1 for entry in (all_entries or [])
            if isinstance(entry, dict) and entry.get("source") == "mcp:read_project_file"
            and isinstance(entry.get("observation_context", {}).get("delivered_end_line"), int)
        )
        scored.append({
            "task_id": run["task_id"], "group": run["group"], "language": run["language"], "dimension": run["dimension"],
            "terminal": run["terminal"], "verdict": run.get("verdict"), "completed": run.get("terminal") == "completed",
            "semantic": semantic, "source_provenance_correct": source_provenance_correct,
            "sources": sources, "trace_validation": trace_validation,
            "keyword_screen": v2.keyword_screen(run, task),
            "budget_exceeded": bool(run.get("budget_exceeded")), "failure_category": run.get("failure_category"),
            "elapsed_ms": run.get("elapsed_ms"),
            "tokens": {
                "input_tokens": input_tokens, "output_tokens": output_tokens, "billing_tokens": billing_tokens,
                "context_tokens": tokens.get("context_tokens"), "context_cache_read_tokens": tokens.get("context_cache_read_tokens"),
            },
            "tool_counts": tool_counts, "navigation_calls": nav_calls,
            "read_project_file_calls": tool_counts.get("read_project_file", 0), "read_pages": read_pages,
            "error": run.get("error"),
        })

    text_rows = [r for r in scored if r["group"] == "text"]
    index_rows = [r for r in scored if r["group"] == "index"]
    by_key = {(r["group"], r["task_id"]): r for r in scored}
    pairs = []
    for task in dataset["tasks"]:
        t = by_key[("text", task["task_id"])]
        i = by_key[("index", task["task_id"])]
        tb, ib = t["tokens"]["billing_tokens"], i["tokens"]["billing_tokens"]
        pairs.append({
            "task_id": task["task_id"],
            "semantic_answer_correct": {"text": t["semantic"]["semantic_answer_correct"], "index": i["semantic"]["semantic_answer_correct"]},
            "source_provenance_correct": {"text": t["source_provenance_correct"], "index": i["source_provenance_correct"]},
            "evidence_all_cited_and_read": {"text": t["sources"]["evidence_all_cited_and_read"], "index": i["sources"]["evidence_all_cited_and_read"]},
            "billing_tokens": {"text": tb, "index": ib},
            "token_delta_index_minus_text": ib - tb if isinstance(tb, int) and isinstance(ib, int) else None,
            "elapsed_delta_ms_index_minus_text": (
                i["elapsed_ms"] - t["elapsed_ms"]
                if isinstance(t["elapsed_ms"], int) and isinstance(i["elapsed_ms"], int) else None
            ),
            "navigation_calls": {"text": t["navigation_calls"], "index": i["navigation_calls"]},
            "read_pages": {"text": t["read_pages"], "index": i["read_pages"]},
        })
    v6_hashes = {
        "protocol": v2.sha256_file(protocol_dir / "PROTOCOL.md"),
        "provenance": v2.sha256_file(protocol_dir / "source-provenance.json"),
        "requirements": v2.sha256_file(protocol_dir / "requirements.json"),
        "reviews": v2.sha256_file(reviews_path),
        "scorer": v2.sha256_file(Path(__file__).resolve()),
    }
    return {
        "schema_version": 6,
        "protocol_id": "agent-e2e-scoring-v6",
        "dataset_sha256": dataset_sha,
        "input_dirs": {"text": str(text_dir), "index": str(index_dir)},
        "reviews": str(reviews_path),
        "fingerprints": expected_fingerprints,
        "v6_protocol_hashes": v6_hashes,
        "config_validation": config_summary,
        "summary": {"text": v2.summarize(text_rows), "index": v2.summarize(index_rows)},
        "paired": {
            "tasks": len(pairs),
            "semantic_index_correct_text_incorrect": [
                p["task_id"] for p in pairs if p["semantic_answer_correct"]["index"] and not p["semantic_answer_correct"]["text"]
            ],
            "semantic_index_incorrect_text_correct": [
                p["task_id"] for p in pairs if p["semantic_answer_correct"]["text"] and not p["semantic_answer_correct"]["index"]
            ],
            "index_lower_tokens": [
                p["task_id"] for p in pairs if isinstance(p["token_delta_index_minus_text"], int) and p["token_delta_index_minus_text"] < 0
            ],
            "index_higher_tokens": [
                p["task_id"] for p in pairs if isinstance(p["token_delta_index_minus_text"], int) and p["token_delta_index_minus_text"] > 0
            ],
            "index_used_navigation": [p["task_id"] for p in pairs if p["navigation_calls"]["index"] > 0],
            "pairs": pairs,
        },
        "rows": scored,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--text", required=True)
    parser.add_argument("--index", required=True)
    parser.add_argument("--reviews", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--dataset", default=str(BASE / "dataset/tasks.json"))
    parser.add_argument("--protocol-dir", default=str(BASE / "protocol-v6"))
    parser.add_argument("--raw-protocol-dir", default=str(BASE / "protocol-v2"))
    args = parser.parse_args()
    result = score_runs_v6(
        Path(args.text), Path(args.index), Path(args.reviews), Path(args.dataset),
        Path(args.protocol_dir), BASE / "run_agent_e2e_v2.ts", BASE / "score_agent_e2e_v2.py",
        Path(args.raw_protocol_dir),
    )
    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    output.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "summary": result["summary"],
        "paired": {k: v for k, v in result["paired"].items() if k != "pairs"},
        "output": str(output),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
