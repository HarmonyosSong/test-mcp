#!/usr/bin/env python3
"""Agent 端到端评分协议 v3：在 v2 自动校验基础上，要求人工复核引文与答案原文绑定、来源按文件声明仓库与完整 commit。"""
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

RELATION_STATUSES = v2.RELATION_STATUSES
BRANCH_STATUSES = v2.BRANCH_STATUSES
ISSUE_SEVERITIES = v2.ISSUE_SEVERITIES
INTERNAL_LANGUAGE_NAMES = {"arkts", "kotlin", "java", "swift", "objc"}


def load_protocol_v3(dataset_path: Path, protocol_dir: Path):
    dataset_raw = dataset_path.read_bytes()
    dataset = json.loads(dataset_raw)
    dataset_sha = hashlib.sha256(dataset_raw).hexdigest()
    requirements = json.loads((protocol_dir / "requirements.json").read_text(encoding="utf-8"))
    provenance = json.loads((protocol_dir / "source-provenance.json").read_text(encoding="utf-8"))
    if requirements.get("schema_version") != 3 or requirements.get("dataset_sha256") != dataset_sha:
        raise ValueError("v3 requirements.json 未绑定当前冻结题库哈希")
    if provenance.get("schema_version") != 1 or provenance.get("dataset_sha256") != dataset_sha:
        raise ValueError("v3 source-provenance.json 未绑定当前冻结题库哈希")
    if requirements.get("source_provenance_sha256") != v2.sha256_file(protocol_dir / "source-provenance.json"):
        raise ValueError("v3 requirements.json 绑定的来源映射哈希不匹配")
    if len(dataset.get("tasks", [])) != 10:
        raise ValueError("冻结题库必须包含 10 题")
    return dataset, dataset_sha, requirements, provenance


def _sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _quote(entry: dict[str, Any], field_name: str, item_id: str, answer_text: str, terms: list[str], required: bool = True) -> str:
    quote = entry.get("quote")
    if not isinstance(quote, str) or (required and not quote.strip()):
        raise ValueError(f"复核 {field_name}.{item_id} 缺少答案原文引文")
    if not quote:
        return ""
    if quote not in answer_text:
        raise ValueError(f"复核 {field_name}.{item_id} 引文不在绑定答案原文中: {quote[:80]!r}")
    if len(quote.strip()) < 4:
        raise ValueError(f"复核 {field_name}.{item_id} 引文过短")
    if terms and not any(str(term).casefold() in quote.casefold() for term in terms):
        raise ValueError(f"复核 {field_name}.{item_id} 引文与条目无关（未命中 quote_terms）")
    return quote


def _status_map(review: dict[str, Any], field: str, items: list[dict[str, Any]], allowed: set[str], answer_text: str) -> dict[str, str]:
    entries = review.get(field)
    if not isinstance(entries, dict):
        raise ValueError(f"复核记录缺少字段 {field}: {review.get('group')}/{review.get('task_id')}")
    required_ids = [item["id"] for item in items]
    missing = sorted(set(required_ids) - set(entries))
    extra = sorted(set(entries) - set(required_ids))
    if missing or extra:
        raise ValueError(f"复核 {field} 覆盖不完整: missing={missing} extra={extra}")
    result: dict[str, str] = {}
    for item in items:
        item_id = item["id"]
        entry = entries[item_id]
        if not isinstance(entry, dict) or entry.get("status") not in allowed:
            raise ValueError(f"复核 {field}.{item_id} 状态非法")
        terms = item.get("quote_terms")
        if not isinstance(terms, list) or not terms:
            raise ValueError(f"v3 requirements 缺少 {field}.{item_id} 的 quote_terms")
        _quote(entry, field, item_id, answer_text, terms)
        result[item_id] = entry["status"]
    return result


def _find_quote_for_terms(answer_text: str, terms: list[str]) -> str:
    lines = answer_text.splitlines()
    for term in sorted(terms, key=lambda value: (value.isdigit(), value)):
        if not term:
            continue
        for line in lines:
            if term in line and len(line.strip()) >= 4:
                return line.strip()
    return ""


def _validate_source_claims(
    prov_review: Any,
    answer_text: str,
    requirements_task: dict[str, Any],
    language: str,
    provenance: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(prov_review, dict):
        raise ValueError("复核记录缺少 source_provenance")
    claims = prov_review.get("claims")
    if not isinstance(claims, list):
        raise ValueError("source_provenance 缺少按文件 claims 列表")
    expected_by_file, _ = v2.source_provenance_index(provenance, language)
    required_files = sorted({evidence["path"] for evidence in requirements_task.get("reference_evidence", [])})
    claim_by_file: dict[str, dict[str, Any]] = {}
    for claim in claims:
        if not isinstance(claim, dict):
            raise ValueError("source_provenance.claims 条目必须是对象")
        file = claim.get("file")
        if not isinstance(file, str) or file not in expected_by_file:
            raise ValueError(f"source_provenance claim 文件不在冻结来源映射: {file!r}")
        if file in claim_by_file:
            raise ValueError(f"source_provenance 重复文件 claim: {file}")
        claim_by_file[file] = claim
    missing = sorted(set(required_files) - set(claim_by_file))
    extra = sorted(set(claim_by_file) - set(required_files))
    if missing or extra:
        raise ValueError(f"source_provenance.claims 文件覆盖不完整: missing={missing} extra={extra}")

    group_repos = provenance["groups"][language]["repositories"]
    repos_by_id = {repo["repository_id"]: repo for repo in group_repos}
    allowed_commits = {repo["resolved_commit"] for repo in group_repos}
    requested_ref_counts: dict[str, int] = {}
    for repo in group_repos:
        requested_ref_counts[repo["requested_ref"]] = requested_ref_counts.get(repo["requested_ref"], 0) + 1

    all_consistent = True
    validated_claims = []
    for file in required_files:
        claim = claim_by_file[file]
        expected = expected_by_file[file]
        claimed_repos = claim.get("claimed_repositories", [])
        if not isinstance(claimed_repos, list) or not all(isinstance(x, str) for x in claimed_repos):
            raise ValueError(f"source claim {file} claimed_repositories 必须是字符串数组")
        repo_quote = claim.get("repository_quote", "")
        if not isinstance(repo_quote, str):
            raise ValueError(f"source claim {file} repository_quote 必须是字符串")
        if claimed_repos:
            if not repo_quote.strip():
                raise ValueError(f"source claim {file} 声称仓库但缺少 repository_quote")
            if repo_quote not in answer_text:
                raise ValueError(f"source claim {file} repository_quote 不在答案原文中")
            for repo_id in claimed_repos:
                if repo_id not in repos_by_id:
                    raise ValueError(f"source claim {file} 声称未知仓库: {repo_id}")
                repo = repos_by_id[repo_id]
                support_terms = [repo["repository_id"], repo["repository_name"], repo["repository_name"].split("/")[-1]]
                if requested_ref_counts.get(repo["requested_ref"]) == 1:
                    support_terms.append(repo["requested_ref"])
                if not any(term and term in repo_quote for term in support_terms):
                    raise ValueError(f"source claim {file} repository_quote 不支持仓库声称: {repo_id}")
                if repo_id != expected["repository_id"]:
                    all_consistent = False
        elif repo_quote and repo_quote not in answer_text:
            raise ValueError(f"source claim {file} repository_quote 不在答案原文中")

        claimed_commits = claim.get("claimed_commits", [])
        if not isinstance(claimed_commits, list) or not all(isinstance(x, str) for x in claimed_commits):
            raise ValueError(f"source claim {file} claimed_commits 必须是字符串数组，不能使用语言名")
        commit_mentioned = claim.get("commit_mentioned")
        if not isinstance(commit_mentioned, bool):
            raise ValueError(f"source claim {file} commit_mentioned 必须是布尔值")
        if commit_mentioned != bool(claimed_commits):
            raise ValueError(f"source claim {file} commit_mentioned 与 claimed_commits 不一致")
        commit_quote = claim.get("commit_quote", "")
        if not isinstance(commit_quote, str):
            raise ValueError(f"source claim {file} commit_quote 必须是字符串")
        if claimed_commits:
            if not commit_quote.strip():
                raise ValueError(f"source claim {file} 声称 commit 但缺少 commit_quote")
            if commit_quote not in answer_text:
                raise ValueError(f"source claim {file} commit_quote 不在答案原文中")
            for commit in claimed_commits:
                if not re.fullmatch(r"[0-9a-f]{40}", commit):
                    raise ValueError(f"source claim {file} commit 不是完整 40 位 SHA: {commit}")
                if commit not in allowed_commits:
                    raise ValueError(f"source claim {file} commit 不属于该语言组 provenance: {commit}")
                prefix = commit[:7]
                if commit.casefold() not in commit_quote.casefold() and prefix.casefold() not in commit_quote.casefold():
                    raise ValueError(f"source claim {file} commit_quote 不支持 commit 声称: {commit}")
                if commit != expected["resolved_commit"]:
                    all_consistent = False
        elif commit_quote and commit_quote not in answer_text:
            raise ValueError(f"source claim {file} commit_quote 不在答案原文中")

        comment = claim.get("comment")
        if not isinstance(comment, str) or not comment.strip():
            raise ValueError(f"source claim {file} 缺少 comment")
        validated_claims.append({
            "file": file,
            "expected_repository_id": expected["repository_id"],
            "expected_commit": expected["resolved_commit"],
            "claimed_repositories": claimed_repos,
            "claimed_commits": claimed_commits,
            "commit_mentioned": commit_mentioned,
            "consistent": (
                all(repo == expected["repository_id"] for repo in claimed_repos)
                and all(commit == expected["resolved_commit"] for commit in claimed_commits)
            ),
        })
    declared = prov_review.get("correct")
    if not isinstance(declared, bool):
        raise ValueError("source_provenance.correct 必须是布尔值")
    if declared != all_consistent:
        raise ValueError("source_provenance.correct 与逐文件来源核验结果矛盾")
    return {
        "reviewed_source_provenance_correct": all_consistent,
        "claims": validated_claims,
    }


def validate_review_v3(
    review: dict[str, Any],
    run: dict[str, Any],
    requirements_task: dict[str, Any],
    protocol: dict[str, Any],
    provenance: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(review, dict):
        raise ValueError("复核记录必须是对象")
    if review.get("protocol_id") != "agent-e2e-semantic-review-v3":
        raise ValueError("复核记录 protocol_id 非 v3")
    if review.get("dataset_sha256") != protocol["dataset_sha256"]:
        raise ValueError(f"复核记录绑定题库哈希不匹配: {review.get('task_id')}")
    if review.get("requirements_sha256") != protocol["requirements_sha256"]:
        raise ValueError(f"复核记录绑定要求哈希不匹配: {review.get('task_id')}")
    if review.get("task_id") != run.get("task_id") or review.get("group") != run.get("group"):
        raise ValueError("复核记录与运行产物任务/组别不匹配")
    answer_text = str(run.get("text") or "")
    if review.get("answer_sha256") != _sha256_text(answer_text):
        raise ValueError(f"复核记录答案哈希不匹配: {review.get('group')}/{review.get('task_id')}")

    relation_statuses = _status_map(review, "relations", requirements_task["relations"], RELATION_STATUSES, answer_text)
    call_statuses = _status_map(review, "call_sites", requirements_task["call_sites"], RELATION_STATUSES, answer_text)
    branch_statuses = _status_map(review, "branches", requirements_task["branches"], BRANCH_STATUSES, answer_text)

    uncertainty = review.get("uncertainty")
    if not isinstance(uncertainty, dict):
        raise ValueError("复核记录缺少 uncertainty")
    if uncertainty.get("required") is not requirements_task["uncertainty_required"]:
        raise ValueError("uncertainty.required 与要求不一致")
    if not isinstance(uncertainty.get("present"), bool):
        raise ValueError("uncertainty.present 必须是布尔值")
    if not isinstance(uncertainty.get("comment"), str) or not uncertainty["comment"].strip():
        raise ValueError("uncertainty 缺少说明")
    unc_terms = requirements_task.get("uncertainty_quote_terms", [])
    if requirements_task["uncertainty_required"]:
        _quote(uncertainty, "uncertainty", "required", answer_text, unc_terms)
        uncertainty_ok = uncertainty.get("present") is True and uncertainty.get("accurate") is True
    else:
        if uncertainty.get("quote") not in (None, "") and not isinstance(uncertainty.get("quote"), str):
            raise ValueError("uncertainty.quote 必须是字符串")
        if isinstance(uncertainty.get("quote"), str) and uncertainty["quote"]:
            if uncertainty["quote"] not in answer_text:
                raise ValueError("uncertainty.quote 不在答案原文中")
        uncertainty_ok = True

    source_validation = _validate_source_claims(
        review.get("source_provenance"), answer_text, requirements_task, run["language"], provenance
    )

    issues = review.get("issues")
    if not isinstance(issues, list):
        raise ValueError("复核记录缺少 issues")
    for issue in issues:
        if not isinstance(issue, dict) or issue.get("severity") not in ISSUE_SEVERITIES:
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
        "issues": issues,
        "material_issues": material_issues,
        "reviewer_notes": review.get("semantic_summary"),
        "quote_validation": {"all_quotes_bound_to_answer": True},
    }


def score_runs_v3(
    text_dir: Path,
    index_dir: Path,
    reviews_path: Path,
    dataset_path: Path,
    protocol_dir: Path,
    raw_runner_path: Path,
    raw_scorer_path: Path,
    raw_protocol_dir: Path | None = None,
) -> dict[str, Any]:
    dataset, dataset_sha, protocol, provenance = load_protocol_v3(dataset_path, protocol_dir)
    requirements_by_id = {item["task_id"]: item for item in protocol["tasks"]}
    if set(requirements_by_id) != {task["task_id"] for task in dataset["tasks"]}:
        raise ValueError("requirements 与题库任务集合不一致")
    root = v2.repo_root_from_protocol(protocol_dir)
    raw_protocol_dir = raw_protocol_dir or (protocol_dir.parent / "protocol-v2")
    # raw 运行是在 v2 运行器/协议下产生的，先核对原指纹未被追认或篡改。
    expected_fingerprints = v2.collect_current_fingerprints(root, dataset_path, raw_protocol_dir, raw_runner_path, raw_scorer_path)

    reviews_raw = json.loads(reviews_path.read_text(encoding="utf-8"))
    if reviews_raw.get("schema_version") != 3 or reviews_raw.get("protocol_id") != "agent-e2e-semantic-review-v3":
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
        semantic = validate_review_v3(review, run, req, protocol_view, provenance)
        automatic_provenance_ok = sources["cited_source_provenance_ok"]
        source_provenance_correct = semantic["reviewed_source_provenance_correct"] and automatic_provenance_ok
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
            "task_id": run["task_id"],
            "group": run["group"],
            "language": run["language"],
            "dimension": run["dimension"],
            "terminal": run["terminal"],
            "verdict": run.get("verdict"),
            "completed": run.get("terminal") == "completed",
            "semantic": semantic,
            "source_provenance_correct": source_provenance_correct,
            "sources": sources,
            "trace_validation": trace_validation,
            "keyword_screen": v2.keyword_screen(run, task),
            "budget_exceeded": bool(run.get("budget_exceeded")),
            "failure_category": run.get("failure_category"),
            "elapsed_ms": run.get("elapsed_ms"),
            "tokens": {
                "input_tokens": input_tokens,
                "output_tokens": output_tokens,
                "billing_tokens": billing_tokens,
                "context_tokens": tokens.get("context_tokens"),
                "context_cache_read_tokens": tokens.get("context_cache_read_tokens"),
            },
            "tool_counts": tool_counts,
            "navigation_calls": nav_calls,
            "read_project_file_calls": tool_counts.get("read_project_file", 0),
            "read_pages": read_pages,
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
    v3_hashes = {
        "protocol": v2.sha256_file(protocol_dir / "PROTOCOL.md"),
        "provenance": v2.sha256_file(protocol_dir / "source-provenance.json"),
        "requirements": v2.sha256_file(protocol_dir / "requirements.json"),
        "reviews": v2.sha256_file(reviews_path),
        "scorer": v2.sha256_file(Path(__file__).resolve()),
    }
    return {
        "schema_version": 3,
        "protocol_id": "agent-e2e-scoring-v3",
        "dataset_sha256": dataset_sha,
        "input_dirs": {"text": str(text_dir), "index": str(index_dir)},
        "reviews": str(reviews_path),
        "fingerprints": expected_fingerprints,
        "v3_protocol_hashes": v3_hashes,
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
    parser.add_argument("--protocol-dir", default=str(BASE / "protocol-v3"))
    parser.add_argument("--raw-protocol-dir", default=str(BASE / "protocol-v2"))
    args = parser.parse_args()
    result = score_runs_v3(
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
