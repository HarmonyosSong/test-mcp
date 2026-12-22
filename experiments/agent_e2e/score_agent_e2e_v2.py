#!/usr/bin/env python3
"""Agent 端到端评分协议 v2：配置/来源/完整轨迹自动校验 + 结构化人工语义复核。

关键词筛选仅作为诊断字段，不再决定 answer_correct 或调用边命中。
"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

CITE_RE = re.compile(r"ev-[a-z0-9-]{8,80}")
STATUS_OK = "correct"
RELATION_STATUSES = {"correct", "missing", "not_mentioned", "wrong", "wrong_direction", "unsupported"}
BRANCH_STATUSES = {"correct", "missing", "not_mentioned", "wrong", "wrong_branch", "unsupported"}
ISSUE_SEVERITIES = {"none", "minor", "material"}
NAV_TOOLS = {"search_code_symbols", "get_code_outline", "trace_code_path"}
CATALOG_TOOLS = {"search_code_index", "list_code_index_scopes", "get_code_index_entry"}
RUNTIME_FILES = [
    "src/app.ts",
    "src/config.ts",
    "src/capabilities/lazy-source.ts",
    "src/capabilities/mcp.ts",
    "src/capabilities/session.ts",
    "src/diagnosis/agent.ts",
    "src/diagnosis/final-answer-validator.ts",
    "src/diagnosis/observations.ts",
    "src/diagnosis/run-round.ts",
    "src/diagnosis/source-binding.ts",
    "src/evaluation/live.ts",
    "src/http/conversations.ts",
    "src/model/configuration.ts",
    "src/security/redaction.ts",
]


def sha256_bytes(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def sha256_file(path: Path) -> str:
    return sha256_bytes(path.read_bytes())


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


def repo_root_from_protocol(protocol_dir: Path) -> Path:
    return protocol_dir.resolve().parents[2]


def load_protocol(dataset_path: Path, protocol_dir: Path) -> tuple[dict[str, Any], str, dict[str, Any], dict[str, Any]]:
    dataset_raw = dataset_path.read_bytes()
    dataset = json.loads(dataset_raw)
    dataset_sha = sha256_bytes(dataset_raw)
    requirements = read_json(protocol_dir / "requirements.json")
    provenance = read_json(protocol_dir / "source-provenance.json")
    if requirements.get("schema_version") != 2 or requirements.get("dataset_sha256") != dataset_sha:
        raise ValueError("requirements.json 未绑定当前冻结题库哈希")
    if provenance.get("schema_version") != 1 or provenance.get("dataset_sha256") != dataset_sha:
        raise ValueError("source-provenance.json 未绑定当前冻结题库哈希")
    if requirements.get("source_provenance_sha256") != sha256_file(protocol_dir / "source-provenance.json"):
        raise ValueError("requirements.json 绑定的来源映射哈希不匹配")
    if len(dataset.get("tasks", [])) != 10:
        raise ValueError("冻结题库必须包含 10 题")
    for language, group in dataset["groups"].items():
        mapped = sorted(p for repo in provenance["groups"][language]["repositories"] for p in repo["files"])
        expected = sorted(f["path"] for f in group["files"])
        if mapped != expected:
            raise ValueError(f"来源映射文件集合不匹配: {language}")
        if provenance["groups"][language]["source_manifest_sha256"] != group["source_manifest_sha256"]:
            raise ValueError(f"来源映射 manifest 不匹配: {language}")
    return dataset, dataset_sha, requirements, provenance


def collect_current_fingerprints(root: Path, dataset_path: Path, protocol_dir: Path, runner_path: Path, scorer_path: Path) -> dict[str, Any]:
    runtime_files = {rel: sha256_file(root / "runtime" / rel) for rel in RUNTIME_FILES}
    protocol_files = {
        "protocol": sha256_file(protocol_dir / "PROTOCOL.md"),
        "provenance": sha256_file(protocol_dir / "source-provenance.json"),
        "requirements": sha256_file(protocol_dir / "requirements.json"),
        "scorer": sha256_file(scorer_path),
    }
    return {
        "runner": sha256_file(runner_path),
        "dataset": sha256_file(dataset_path),
        "protocol_files": protocol_files,
        "runtime_files": runtime_files,
    }


def validate_fingerprints(run: dict[str, Any], expected: dict[str, Any]) -> None:
    fingerprints = run.get("fingerprints")
    if fingerprints != expected:
        raise ValueError(f"runner/协议/运行时指纹不匹配: {run.get('group')}/{run.get('task_id')}")


def validate_config_matrix(runs: list[dict[str, Any]]) -> dict[str, Any]:
    if len(runs) != 20:
        raise ValueError(f"必须提供 20 份运行产物，当前 {len(runs)}")
    models = {json.dumps(run.get("model"), sort_keys=True, ensure_ascii=False) for run in runs}
    if len(models) != 1:
        raise ValueError("两组模型不一致")
    budgets = {run.get("config", {}).get("budget_seconds") for run in runs}
    if len(budgets) != 1:
        raise ValueError("两组预算不一致")
    context_fields = ("history_budget_chars", "context_eviction_enabled", "context_eviction_budget_tokens", "max_remote_calls")
    for field in context_fields:
        values = {json.dumps(run.get("config", {}).get(field), sort_keys=True) for run in runs}
        if len(values) != 1:
            raise ValueError(f"两组上下文/预算字段不一致: {field}")
    for run in runs:
        group = run.get("group")
        cfg = run.get("config", {})
        if run.get("schema_version") != 2:
            raise ValueError("运行产物不是 v2 schema")
        if cfg.get("protocol_version") != 2 or cfg.get("max_remote_calls") != 0:
            raise ValueError("协议版本或远程调用预算异常")
        if cfg.get("code_catalog_enabled") is not False:
            raise ValueError("生产代码目录索引必须关闭")
        if group == "text":
            if cfg.get("code_index_mode") != "fast" or cfg.get("code_navigation_enabled") is not False:
                raise ValueError("文本组配置异常")
        elif group == "index":
            if cfg.get("code_index_mode") != "builtin" or cfg.get("code_navigation_enabled") is not True:
                raise ValueError("索引组配置异常")
        else:
            raise ValueError(f"未知组别: {group}")
        if run.get("frozen_sources_verified_before") is not True or run.get("frozen_sources_verified_after") is not True:
            raise ValueError("缺少运行前后冻结源码校验")
        tools: set[str] = set()
        for step in run.get("steps") or []:
            if isinstance(step, dict) and isinstance(step.get("tool"), str):
                tools.add(step["tool"])
        for trace in run.get("tool_traces") or []:
            if isinstance(trace, dict) and trace.get("phase") == "request" and isinstance(trace.get("tool"), str):
                tools.add(trace["tool"])
        if group == "text" and tools & (NAV_TOOLS | CATALOG_TOOLS):
            raise ValueError(f"文本组越权使用索引工具: {sorted(tools & (NAV_TOOLS | CATALOG_TOOLS))}")
        if group == "index" and tools & CATALOG_TOOLS:
            raise ValueError(f"索引组使用了未隔离的目录索引工具: {sorted(tools & CATALOG_TOOLS)}")
    return {"model": json.loads(next(iter(models))), "budget_seconds": next(iter(budgets))}


def validate_tool_traces(run: dict[str, Any]) -> dict[str, Any]:
    traces = run.get("tool_traces")
    if not isinstance(traces, list):
        raise ValueError(f"缺少完整 tool_traces: {run.get('group')}/{run.get('task_id')}")
    requests: dict[str, dict[str, Any]] = {}
    responses: dict[str, dict[str, Any]] = {}
    for entry in traces:
        if not isinstance(entry, dict) or not isinstance(entry.get("call_id"), str):
            raise ValueError("工具轨迹条目缺少 call_id")
        call_id = entry["call_id"]
        if entry.get("phase") == "request":
            if call_id in requests:
                raise ValueError(f"重复工具请求 call_id: {call_id}")
            if not isinstance(entry.get("arguments"), dict):
                raise ValueError(f"工具请求 arguments 不是对象: {call_id}")
            requests[call_id] = entry
        elif entry.get("phase") == "response":
            if call_id in responses:
                raise ValueError(f"重复工具响应 call_id: {call_id}")
            if "result" not in entry:
                raise ValueError(f"工具响应缺少完整 result 字段: {call_id}")
            if entry.get("status") not in {"completed", "failed"}:
                raise ValueError(f"工具响应状态非法: {call_id}")
            responses[call_id] = entry
        else:
            raise ValueError(f"工具轨迹 phase 非法: {entry.get('phase')}")
    if set(requests) != set(responses):
        missing = sorted(set(requests) ^ set(responses))
        raise ValueError(f"工具请求与响应 call_id 不配对: {missing[:5]}")
    step_ids = {step.get("id") for step in run.get("steps") or [] if isinstance(step, dict)}
    if step_ids and step_ids != set(requests):
        raise ValueError(f"工具摘要与完整轨迹 call_id 不一致: {run.get('group')}/{run.get('task_id')}")
    full_bytes = sum(len(json.dumps(e.get("result"), ensure_ascii=False)) for e in responses.values())
    return {
        "valid": True,
        "calls": len(requests),
        "responses": len(responses),
        "full_result_chars": full_bytes,
    }


def source_provenance_index(provenance: dict[str, Any], language: str) -> tuple[dict[str, dict[str, Any]], dict[str, dict[str, Any]]]:
    by_file: dict[str, dict[str, Any]] = {}
    by_workspace_path: dict[str, dict[str, Any]] = {}
    for repo in provenance["groups"][language]["repositories"]:
        for path in repo["files"]:
            workspace_path = f"{repo['mount_path']}/{path}" if repo["mount_path"] else path
            item = {
                "path": path,
                "workspace_path": workspace_path,
                "mount_path": repo["mount_path"],
                "repository_id": repo["repository_id"],
                "resolved_commit": repo["resolved_commit"],
            }
            by_file[path] = item
            by_workspace_path[workspace_path] = item
    return by_file, by_workspace_path


def _entry_path_start(entry: dict[str, Any]) -> tuple[str | None, int | None]:
    location = entry.get("location")
    if not isinstance(location, str):
        return None, None
    match = re.match(r"^(.*):(\d+)$", location)
    if not match:
        return location, None
    return match.group(1), int(match.group(2))


def _cited_ids(text: str) -> list[str]:
    return sorted(set(CITE_RE.findall(text)))


def evaluate_sources(run: dict[str, Any], requirements_task: dict[str, Any], provenance: dict[str, Any], language: str) -> dict[str, Any]:
    text = str(run.get("text") or "")
    cited_ids = _cited_ids(text)
    state = run.get("evidence_state") or {}
    entries = state.get("entries") if isinstance(state, dict) else []
    if not isinstance(entries, list):
        entries = []
    by_id = {entry.get("id"): entry for entry in entries if isinstance(entry, dict)}
    cited_entries = [by_id[i] for i in cited_ids if i in by_id]
    cited_read_pages = [
        e for e in cited_entries
        if e.get("source") == "mcp:read_project_file"
        and isinstance(e.get("observation_context", {}).get("delivered_end_line"), int)
    ]
    by_file, by_workspace_path = source_provenance_index(provenance, language)

    evidence_checks = []
    for req in requirements_task.get("reference_evidence", []):
        path = req["path"]
        expected = by_file.get(path)
        if not expected:
            raise ValueError(f"证据路径不在来源映射: {path}")
        covered: list[int] = []
        missing: list[int] = []
        provenance_ok = False
        for line in req["lines"]:
            hit = False
            for page in cited_read_pages:
                p, start = _entry_path_start(page)
                end = page.get("observation_context", {}).get("delivered_end_line")
                context = page.get("source_context") or {}
                same_source = (
                    context.get("repository_id") == expected["repository_id"]
                    and context.get("resolved_commit") == expected["resolved_commit"]
                    and context.get("path") == expected["path"]
                )
                if (
                    p == expected["workspace_path"]
                    and isinstance(start, int) and isinstance(end, int)
                    and start <= line <= end
                    and same_source
                ):
                    hit = True
                    provenance_ok = True
                    break
            (covered if hit else missing).append(line)
        evidence_checks.append({
            "path": path,
            "workspace_path": expected["workspace_path"],
            "expected_repository_id": expected["repository_id"],
            "expected_commit": expected["resolved_commit"],
            "required_lines": req["lines"],
            "covered_lines": covered,
            "missing_lines": missing,
            "provenance_ok": provenance_ok,
            "passed": not missing and provenance_ok,
        })

    provenance_errors = []
    for entry in cited_entries:
        if entry.get("source") not in {"mcp:read_project_file", "mcp:search_project_text"}:
            continue
        path, _ = _entry_path_start(entry)
        expected = by_workspace_path.get(path or "")
        context = entry.get("source_context") or {}
        if not expected:
            provenance_errors.append({
                "id": entry.get("id"), "location": entry.get("location"), "reason": "unknown_workspace_path",
                "source_context": context,
            })
            continue
        expected_context = {
            "repository_id": expected["repository_id"],
            "resolved_commit": expected["resolved_commit"],
            "path": expected["path"],
        }
        observed_context = {key: context.get(key) for key in ("repository_id", "resolved_commit", "path")}
        if observed_context != expected_context:
            provenance_errors.append({
                "id": entry.get("id"), "location": entry.get("location"), "reason": "source_context_mismatch",
                "expected": expected_context, "observed": observed_context,
            })

    return {
        "cited_ids": cited_ids,
        "cited_entries": [
            {"id": e.get("id"), "source": e.get("source"), "location": e.get("location"), "source_context": e.get("source_context")}
            for e in cited_entries
        ],
        "evidence_checks": evidence_checks,
        "evidence_all_cited_and_read": all(e["passed"] for e in evidence_checks),
        "evidence_missing": [
            {"path": e["path"], "missing_lines": e["missing_lines"], "provenance_ok": e["provenance_ok"]}
            for e in evidence_checks if not e["passed"]
        ],
        "cited_source_provenance_errors": provenance_errors,
        "cited_source_provenance_ok": not provenance_errors,
    }


def keyword_screen(run: dict[str, Any], task: dict[str, Any]) -> dict[str, Any]:
    text = str(run.get("text") or "").casefold()
    checks = []
    for check in task.get("answer_checks", []):
        hit = any(str(term).casefold() in text for term in check["any_of"])
        checks.append({"id": check["id"], "matched": hit})
    edges = []
    for edge in task.get("edges", []):
        hit = any(str(term).casefold() in text for term in edge["any_of"])
        edges.append({"id": edge["id"], "matched": hit})
    forbidden = [phrase for phrase in task.get("forbidden_claims", []) if str(phrase).casefold() in text]
    return {
        "informational_only": True,
        "all_answer_terms_present": bool(checks) and all(c["matched"] for c in checks),
        "all_edge_terms_present": all(e["matched"] for e in edges) if edges else True,
        "checks": checks,
        "edges": edges,
        "forbidden_hits": forbidden,
    }


def validate_review(
    review: dict[str, Any],
    run: dict[str, Any],
    requirements_task: dict[str, Any],
    protocol: dict[str, Any],
) -> dict[str, Any]:
    if not isinstance(review, dict):
        raise ValueError("复核记录必须是对象")
    if review.get("protocol_id") != "agent-e2e-semantic-review-v2":
        raise ValueError("复核记录 protocol_id 非 v2")
    if review.get("dataset_sha256") != protocol["dataset_sha256"]:
        raise ValueError(f"复核记录绑定题库哈希不匹配: {review.get('task_id')}")
    if review.get("requirements_sha256") != sha256_file(Path(protocol["requirements_path"])):
        raise ValueError(f"复核记录绑定要求哈希不匹配: {review.get('task_id')}")
    if review.get("task_id") != run.get("task_id") or review.get("group") != run.get("group"):
        raise ValueError("复核记录与运行产物任务/组别不匹配")
    answer_sha = sha256_bytes(str(run.get("text") or "").encode("utf-8"))
    if review.get("answer_sha256") != answer_sha:
        raise ValueError(f"复核记录答案哈希不匹配: {review.get('group')}/{review.get('task_id')}")

    def check_status_map(field: str, required_ids: list[str], allowed: set[str]) -> dict[str, str]:
        entries = review.get(field)
        if not isinstance(entries, dict):
            raise ValueError(f"复核记录缺少字段 {field}: {review.get('group')}/{review.get('task_id')}")
        missing = sorted(set(required_ids) - set(entries))
        extra = sorted(set(entries) - set(required_ids))
        if missing or extra:
            raise ValueError(f"复核 {field} 覆盖不完整: missing={missing} extra={extra}")
        result: dict[str, str] = {}
        for item_id in required_ids:
            item = entries[item_id]
            if not isinstance(item, dict) or item.get("status") not in allowed:
                raise ValueError(f"复核 {field}.{item_id} 状态非法")
            if not isinstance(item.get("quote"), str) or not item["quote"].strip():
                raise ValueError(f"复核 {field}.{item_id} 缺少答案原文引用")
            result[item_id] = item["status"]
        return result

    relation_statuses = check_status_map(
        "relations", [item["id"] for item in requirements_task["relations"]], RELATION_STATUSES
    )
    call_statuses = check_status_map(
        "call_sites", [item["id"] for item in requirements_task["call_sites"]], RELATION_STATUSES
    )
    branch_statuses = check_status_map(
        "branches", [item["id"] for item in requirements_task["branches"]], BRANCH_STATUSES
    )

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
        uncertainty_ok = uncertainty.get("present") is True and uncertainty.get("accurate") is True
    else:
        uncertainty_ok = True

    provenance_review = review.get("source_provenance")
    if not isinstance(provenance_review, dict) or not isinstance(provenance_review.get("correct"), bool):
        raise ValueError("复核记录缺少 source_provenance.correct")
    expected_repos = set(requirements_task["expected_repositories"])
    observed_repos = set(provenance_review.get("observed_repositories") or [])
    if provenance_review["correct"] and not expected_repos.issubset(observed_repos):
        raise ValueError("source_provenance.correct=true 但未记录正确仓库")

    issues = review.get("issues")
    if not isinstance(issues, list):
        raise ValueError("复核记录缺少 issues")
    for issue in issues:
        if not isinstance(issue, dict) or issue.get("severity") not in ISSUE_SEVERITIES:
            raise ValueError("issues.severity 非法")
        if not isinstance(issue.get("description"), str) or not issue["description"].strip():
            raise ValueError("issues 缺少 description")
    material_issues = [i for i in issues if i["severity"] == "material"]

    semantic_ok = (
        all(status == STATUS_OK for status in relation_statuses.values())
        and all(status == STATUS_OK for status in call_statuses.values())
        and all(status == STATUS_OK for status in branch_statuses.values())
        and uncertainty_ok
        and not material_issues
    )
    if "declared_answer_correct" in review and review["declared_answer_correct"] is not semantic_ok:
        raise ValueError("declared_answer_correct 与结构化复核结果矛盾")
    return {
        "semantic_answer_correct": semantic_ok,
        "relations": relation_statuses,
        "missing_or_wrong_relations": {
            item_id: status for item_id, status in relation_statuses.items() if status != STATUS_OK
        },
        "missing_edges": [i for i, s in relation_statuses.items() if s in {"missing", "not_mentioned"}],
        "wrong_edges": [i for i, s in relation_statuses.items() if s in {"wrong", "wrong_direction", "unsupported"}],
        "call_sites": call_statuses,
        "missing_call_sites": [i for i, s in call_statuses.items() if s in {"missing", "not_mentioned"}],
        "wrong_call_sites": [i for i, s in call_statuses.items() if s in {"wrong", "wrong_direction", "unsupported"}],
        "branches": branch_statuses,
        "wrong_branches": [i for i, s in branch_statuses.items() if s != STATUS_OK],
        "uncertainty": {
            "required": requirements_task["uncertainty_required"],
            "present": uncertainty.get("present"),
            "accurate": uncertainty.get("accurate"),
            "ok": uncertainty_ok,
        },
        "reviewed_source_provenance_correct": provenance_review["correct"],
        "issues": issues,
        "material_issues": material_issues,
        "reviewer_notes": review.get("semantic_summary"),
    }


def _sum_int(rows: list[dict[str, Any]], getter) -> int | None:
    vals = [getter(row) for row in rows]
    return sum(vals) if all(isinstance(v, int) for v in vals) else None


def summarize(rows: list[dict[str, Any]]) -> dict[str, Any]:
    return {
        "tasks": len(rows),
        "completed": sum(1 for r in rows if r["terminal"] == "completed"),
        "budget_exceeded": sum(1 for r in rows if r["budget_exceeded"]),
        "semantic_answer_correct": sum(1 for r in rows if r["semantic"]["semantic_answer_correct"]),
        "relations_all_correct": sum(1 for r in rows if not r["semantic"]["missing_or_wrong_relations"]),
        "call_sites_all_correct": sum(
            1 for r in rows
            if not r["semantic"]["missing_call_sites"] and not r["semantic"]["wrong_call_sites"]
        ),
        "branches_all_correct": sum(1 for r in rows if not r["semantic"]["wrong_branches"]),
        "uncertainty_ok": sum(1 for r in rows if r["semantic"]["uncertainty"]["ok"]),
        "source_provenance_correct": sum(1 for r in rows if r["source_provenance_correct"]),
        "required_evidence_all_cited_and_read": sum(1 for r in rows if r["sources"]["evidence_all_cited_and_read"]),
        "cited_source_provenance_ok": sum(1 for r in rows if r["sources"]["cited_source_provenance_ok"]),
        "full_tool_trace_valid": sum(1 for r in rows if r["trace_validation"]["valid"]),
        "total_tool_calls": sum(r["trace_validation"]["calls"] for r in rows),
        "total_navigation_calls": sum(r["navigation_calls"] for r in rows),
        "total_read_project_file_calls": sum(r["read_project_file_calls"] for r in rows),
        "total_read_pages": sum(r["read_pages"] for r in rows),
        "total_input_tokens": _sum_int(rows, lambda r: r["tokens"]["input_tokens"]),
        "total_output_tokens": _sum_int(rows, lambda r: r["tokens"]["output_tokens"]),
        "total_billing_tokens": _sum_int(rows, lambda r: r["tokens"]["billing_tokens"]),
        "total_elapsed_ms": sum(r["elapsed_ms"] for r in rows if isinstance(r["elapsed_ms"], int)),
        "keyword_screen_only_answer_terms": sum(1 for r in rows if r["keyword_screen"]["all_answer_terms_present"]),
        "tool_counts": {
            tool: sum(r["tool_counts"].get(tool, 0) for r in rows)
            for tool in sorted({k for r in rows for k in r["tool_counts"]})
        },
    }


def score_runs(
    text_dir: Path,
    index_dir: Path,
    reviews_path: Path,
    dataset_path: Path,
    protocol_dir: Path,
    runner_path: Path,
    scorer_path: Path,
) -> dict[str, Any]:
    dataset, dataset_sha, protocol, provenance = load_protocol(dataset_path, protocol_dir)
    requirements_by_id = {item["task_id"]: item for item in protocol["tasks"]}
    if set(requirements_by_id) != {task["task_id"] for task in dataset["tasks"]}:
        raise ValueError("requirements 与题库任务集合不一致")
    root = repo_root_from_protocol(protocol_dir)
    expected_fingerprints = collect_current_fingerprints(root, dataset_path, protocol_dir, runner_path, scorer_path)

    reviews_raw = read_json(reviews_path)
    if reviews_raw.get("schema_version") != 2 or reviews_raw.get("protocol_id") != "agent-e2e-semantic-review-v2":
        raise ValueError("复核文件协议版本不符")
    if reviews_raw.get("dataset_sha256") != dataset_sha or reviews_raw.get("requirements_sha256") != sha256_file(protocol_dir / "requirements.json"):
        raise ValueError("复核文件绑定哈希不符")
    reviews = {(r["group"], r["task_id"]): r for r in reviews_raw.get("reviews", [])}
    if len(reviews) != 20:
        raise ValueError(f"复核文件必须覆盖 20 份答案，当前 {len(reviews)}")

    runs: list[dict[str, Any]] = []
    scored: list[dict[str, Any]] = []
    task_by_id = {task["task_id"]: task for task in dataset["tasks"]}
    for group, directory in (("text", text_dir), ("index", index_dir)):
        for task in dataset["tasks"]:
            path = directory / f"{task['task_id']}.json"
            if not path.is_file():
                raise FileNotFoundError(f"缺少运行产物: {path}")
            run = read_json(path)
            if run.get("group") != group or run.get("task_id") != task["task_id"]:
                raise ValueError(f"运行产物任务/组别不匹配: {path}")
            if run.get("dataset_sha256") != dataset_sha:
                raise ValueError(f"运行产物题库哈希不匹配: {path}")
            if run.get("source_manifest_sha256") != dataset["groups"][task["group"]]["source_manifest_sha256"]:
                raise ValueError(f"运行产物源码 manifest 不匹配: {path}")
            validate_fingerprints(run, expected_fingerprints)
            runs.append(run)

    config_summary = validate_config_matrix(runs)
    for run in runs:
        task = task_by_id[run["task_id"]]
        req = requirements_by_id[run["task_id"]]
        trace_validation = validate_tool_traces(run)
        sources = evaluate_sources(run, req, provenance, run["language"])
        review = reviews.get((run["group"], run["task_id"]))
        if review is None:
            raise ValueError(f"缺少复核记录: {run['group']}/{run['task_id']}")
        protocol_view = dict(protocol)
        protocol_view["requirements_path"] = str(protocol_dir / "requirements.json")
        semantic = validate_review(review, run, req, protocol_view)
        automatic_provenance_ok = sources["cited_source_provenance_ok"]
        source_provenance_correct = semantic["reviewed_source_provenance_correct"] and automatic_provenance_ok
        steps = run.get("steps") if isinstance(run.get("steps"), list) else []
        tool_counts: dict[str, int] = {}
        for step in steps:
            if isinstance(step, dict):
                tool = str(step.get("tool") or "unknown")
                tool_counts[tool] = tool_counts.get(tool, 0) + 1
        nav_calls = sum(tool_counts.get(name, 0) for name in NAV_TOOLS)
        tokens = run.get("tokens") or {}
        input_tokens, output_tokens = tokens.get("input_tokens"), tokens.get("output_tokens")
        billing_tokens = input_tokens + output_tokens if isinstance(input_tokens, int) and isinstance(output_tokens, int) else None
        all_entries = (run.get("evidence_state") or {}).get("entries") if isinstance(run.get("evidence_state"), dict) else []
        read_pages = sum(
            1 for e in (all_entries or [])
            if isinstance(e, dict) and e.get("source") == "mcp:read_project_file"
            and isinstance(e.get("observation_context", {}).get("delivered_end_line"), int)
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
            "keyword_screen": keyword_screen(run, task),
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
    pairs = []
    by_key = {(r["group"], r["task_id"]): r for r in scored}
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
    return {
        "schema_version": 2,
        "protocol_id": "agent-e2e-scoring-v2",
        "dataset_sha256": dataset_sha,
        "input_dirs": {"text": str(text_dir), "index": str(index_dir)},
        "reviews": str(reviews_path),
        "fingerprints": expected_fingerprints,
        "config_validation": config_summary,
        "summary": {"text": summarize(text_rows), "index": summarize(index_rows)},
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
    parser.add_argument("--dataset", default=str(Path(__file__).resolve().parent / "dataset/tasks.json"))
    parser.add_argument("--protocol-dir", default=str(Path(__file__).resolve().parent / "protocol-v2"))
    args = parser.parse_args()
    result = score_runs(
        Path(args.text),
        Path(args.index),
        Path(args.reviews),
        Path(args.dataset),
        Path(args.protocol_dir),
        Path(__file__).resolve().parent / "run_agent_e2e_v2.ts",
        Path(__file__).resolve(),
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
