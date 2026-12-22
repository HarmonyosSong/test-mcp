#!/usr/bin/env python3
"""Agent 端到端评分器：只读取冻结题库与真实运行产物，生成逐题/汇总评分 JSON。"""
from __future__ import annotations

import argparse
import hashlib
import json
import re
from pathlib import Path
from typing import Any

CITE_RE = re.compile(r"ev-[a-z0-9-]{8,80}")
REQUIRED_GROUPS = ("text", "index")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def load_dataset(path: Path) -> tuple[dict[str, Any], str]:
    raw = path.read_bytes()
    return json.loads(raw), hashlib.sha256(raw).hexdigest()


def _entry_path_start(entry: dict[str, Any]) -> tuple[str | None, int | None]:
    location = entry.get("location")
    if not isinstance(location, str):
        return None, None
    m = re.match(r"^(.*):(\d+)$", location)
    if not m:
        return location, None
    return m.group(1), int(m.group(2))


def _covered_by_pages(pages: list[dict[str, Any]], path: str, lines: list[int]) -> tuple[list[int], list[int]]:
    covered: list[int] = []
    missing: list[int] = []
    for line in lines:
        hit = False
        for page in pages:
            p, start = _entry_path_start(page)
            end = page.get("observation_context", {}).get("delivered_end_line")
            if p == path and isinstance(start, int) and isinstance(end, int) and start <= line <= end:
                hit = True
                break
        (covered if hit else missing).append(line)
    return covered, missing


def _cited_read_pages(run: dict[str, Any]) -> tuple[list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    text = str(run.get("text") or "")
    cited_ids = sorted(set(CITE_RE.findall(text)))
    state = run.get("evidence_state") or {}
    entries = state.get("entries") if isinstance(state, dict) else []
    if not isinstance(entries, list):
        entries = []
    by_id = {entry.get("id"): entry for entry in entries if isinstance(entry, dict)}
    cited_entries = [by_id[i] for i in cited_ids if i in by_id]
    cited_pages = [
        e for e in cited_entries
        if e.get("source") == "mcp:read_project_file"
        and isinstance(e.get("observation_context", {}).get("delivered_end_line"), int)
    ]
    return cited_ids, cited_entries, cited_pages


def score_run(run: dict[str, Any], task: dict[str, Any], dataset_sha: str, group: str, data: dict[str, Any]) -> dict[str, Any]:
    if run.get("task_id") != task["task_id"]:
        raise ValueError(f"task_id mismatch: {run.get('task_id')} != {task['task_id']}")
    if run.get("group") != group:
        raise ValueError(f"group mismatch for {task['task_id']}: {run.get('group')} != {group}")
    if run.get("dataset_sha256") != dataset_sha:
        raise ValueError(f"dataset hash mismatch for {task['task_id']}")
    source_group = data["groups"][task["group"]]
    if run.get("source_manifest_sha256") != source_group["source_manifest_sha256"]:
        raise ValueError(f"source manifest mismatch for {task['task_id']}")

    text = str(run.get("text") or "")
    lowered = text.casefold()

    checks = []
    for check in task.get("answer_checks", []):
        hit = any(str(term).casefold() in lowered for term in check["any_of"])
        checks.append({"id": check["id"], "passed": hit, "matched_any_of": check["any_of"]})
    edges = []
    for edge in task.get("edges", []):
        hit = any(str(term).casefold() in lowered for term in edge["any_of"])
        edges.append({"id": edge["id"], "passed": hit})
    forbidden = []
    for phrase in task.get("forbidden_claims", []):
        if str(phrase).casefold() in lowered:
            forbidden.append(phrase)

    cited_ids, cited_entries, cited_pages = _cited_read_pages(run)
    state = run.get("evidence_state") or {}
    all_entries = state.get("entries") if isinstance(state, dict) and isinstance(state.get("entries"), list) else []
    all_read_pages = [
        e for e in all_entries
        if isinstance(e, dict) and e.get("source") == "mcp:read_project_file"
        and isinstance(e.get("observation_context", {}).get("delivered_end_line"), int)
    ]

    evidence_checks = []
    for req in task.get("reference_evidence", []):
        path = req["path"]
        lines = req["lines"]
        covered, missing = _covered_by_pages(cited_pages, path, lines)
        read_any_covered, read_any_missing = _covered_by_pages(all_read_pages, path, lines)
        evidence_checks.append({
            "path": path,
            "required_lines": lines,
            "covered_lines": covered,
            "missing_lines": missing,
            "passed": len(missing) == 0,
            "read_any_covered_lines": read_any_covered,
            "read_any_missing_lines": read_any_missing,
        })

    steps = run.get("steps") if isinstance(run.get("steps"), list) else []
    tool_counts: dict[str, int] = {}
    for step in steps:
        if not isinstance(step, dict):
            continue
        tool = str(step.get("tool") or "unknown")
        tool_counts[tool] = tool_counts.get(tool, 0) + 1
    nav_tools = {"search_code_symbols", "get_code_outline", "trace_code_path"}
    nav_calls = sum(tool_counts.get(name, 0) for name in nav_tools)
    read_calls = tool_counts.get("read_project_file", 0)
    read_pages = len(all_read_pages)
    tokens = run.get("tokens") if isinstance(run.get("tokens"), dict) else {}
    input_tokens = tokens.get("input_tokens")
    output_tokens = tokens.get("output_tokens")
    context_tokens = tokens.get("context_tokens")
    cache_tokens = tokens.get("context_cache_read_tokens")
    billing_tokens = (
        input_tokens + output_tokens
        if isinstance(input_tokens, int) and isinstance(output_tokens, int)
        else None
    )

    answer_correct = bool(checks) and all(c["passed"] for c in checks) and not forbidden
    edges_all = all(e["passed"] for e in edges) if edges else True
    evidence_all = all(e["passed"] for e in evidence_checks) if evidence_checks else True
    uncertainty_checks = [
        c for c in checks
        if c["id"] in {"uncertainty", "virtual_boundary"} or "ambigu" in c["id"]
    ]
    uncertainty_passed = (
        all(c["passed"] for c in uncertainty_checks) if uncertainty_checks else None
    )

    return {
        "task_id": task["task_id"],
        "group": group,
        "language": task["language"],
        "dimension": task["dimension"],
        "terminal": run.get("terminal"),
        "verdict": run.get("verdict"),
        "completed": run.get("terminal") == "completed",
        "answer_correct": answer_correct,
        "checks": checks,
        "edges": edges,
        "edges_all_hit": edges_all,
        "missing_edges": [e["id"] for e in edges if not e["passed"]],
        "forbidden_hits": forbidden,
        "evidence_checks": evidence_checks,
        "evidence_all_cited_and_read": evidence_all,
        "evidence_missing": [
            {"path": e["path"], "missing_lines": e["missing_lines"]}
            for e in evidence_checks if not e["passed"]
        ],
        "uncertainty_passed": uncertainty_passed,
        "cited_ids": cited_ids,
        "cited_entries": [
            {"id": e.get("id"), "source": e.get("source"), "location": e.get("location")}
            for e in cited_entries
        ],
        "budget_exceeded": bool(run.get("budget_exceeded")),
        "failure_category": run.get("failure_category"),
        "elapsed_ms": run.get("elapsed_ms"),
        "tokens": {
            "input_tokens": input_tokens,
            "output_tokens": output_tokens,
            "billing_tokens": billing_tokens,
            "context_tokens": context_tokens,
            "context_cache_read_tokens": cache_tokens,
        },
        "tool_calls": len(steps),
        "tool_counts": tool_counts,
        "navigation_calls": nav_calls,
        "read_project_file_calls": read_calls,
        "read_pages": read_pages,
        "error": run.get("error"),
    }


def _sum_tokens(rows: list[dict[str, Any]], key: str) -> int | None:
    vals = [row["tokens"].get(key) for row in rows]
    if any(not isinstance(v, int) for v in vals):
        return None
    return sum(vals)


def summarize_group(rows: list[dict[str, Any]]) -> dict[str, Any]:
    n = len(rows)
    return {
        "tasks": n,
        "completed": sum(1 for r in rows if r["completed"]),
        "answer_correct": sum(1 for r in rows if r["answer_correct"]),
        "edges_all_hit": sum(1 for r in rows if r["edges_all_hit"]),
        "evidence_all_cited_and_read": sum(1 for r in rows if r["evidence_all_cited_and_read"]),
        "budget_exceeded": sum(1 for r in rows if r["budget_exceeded"]),
        "total_input_tokens": _sum_tokens(rows, "input_tokens"),
        "total_output_tokens": _sum_tokens(rows, "output_tokens"),
        "total_billing_tokens": _sum_tokens(rows, "billing_tokens"),
        "average_billing_tokens": (
            _sum_tokens(rows, "billing_tokens") / n
            if _sum_tokens(rows, "billing_tokens") is not None and n else None
        ),
        "total_elapsed_ms": sum(r["elapsed_ms"] for r in rows if isinstance(r["elapsed_ms"], int)),
        "total_tool_calls": sum(r["tool_calls"] for r in rows),
        "total_navigation_calls": sum(r["navigation_calls"] for r in rows),
        "total_read_project_file_calls": sum(r["read_project_file_calls"] for r in rows),
        "total_read_pages": sum(r["read_pages"] for r in rows),
        "tool_counts": {
            tool: sum(r["tool_counts"].get(tool, 0) for r in rows)
            for tool in sorted({k for r in rows for k in r["tool_counts"]})
        },
    }


def compare_pairs(text_rows: list[dict[str, Any]], index_rows: list[dict[str, Any]]) -> dict[str, Any]:
    text_by_id = {r["task_id"]: r for r in text_rows}
    index_by_id = {r["task_id"]: r for r in index_rows}
    if set(text_by_id) != set(index_by_id):
        missing = sorted(set(text_by_id) ^ set(index_by_id))
        raise ValueError(f"text/index 题目集合不一致: {missing}")
    pairs = []
    for task_id in sorted(text_by_id):
        t = text_by_id[task_id]
        i = index_by_id[task_id]
        tb, ib = t["tokens"].get("billing_tokens"), i["tokens"].get("billing_tokens")
        te, ie = t.get("elapsed_ms"), i.get("elapsed_ms")
        pairs.append({
            "task_id": task_id,
            "answer_correct": {"text": t["answer_correct"], "index": i["answer_correct"]},
            "evidence_all_cited_and_read": {
                "text": t["evidence_all_cited_and_read"], "index": i["evidence_all_cited_and_read"],
            },
            "missing_edges": {"text": t["missing_edges"], "index": i["missing_edges"]},
            "forbidden_hits": {"text": t["forbidden_hits"], "index": i["forbidden_hits"]},
            "billing_tokens": {"text": tb, "index": ib},
            "token_delta_index_minus_text": ib - tb if isinstance(tb, int) and isinstance(ib, int) else None,
            "elapsed_delta_ms_index_minus_text": ie - te if isinstance(te, int) and isinstance(ie, int) else None,
            "navigation_calls": {"text": t["navigation_calls"], "index": i["navigation_calls"]},
            "read_project_file_calls": {
                "text": t["read_project_file_calls"], "index": i["read_project_file_calls"],
            },
            "read_pages": {"text": t["read_pages"], "index": i["read_pages"]},
        })
    return {
        "tasks": len(pairs),
        "index_correct_text_incorrect": [p["task_id"] for p in pairs if p["answer_correct"]["index"] and not p["answer_correct"]["text"]],
        "index_incorrect_text_correct": [p["task_id"] for p in pairs if p["answer_correct"]["text"] and not p["answer_correct"]["index"]],
        "index_evidence_improved": [
            p["task_id"] for p in pairs
            if p["evidence_all_cited_and_read"]["index"] and not p["evidence_all_cited_and_read"]["text"]
        ],
        "index_evidence_regressed": [
            p["task_id"] for p in pairs
            if p["evidence_all_cited_and_read"]["text"] and not p["evidence_all_cited_and_read"]["index"]
        ],
        "index_lower_tokens": [
            p["task_id"] for p in pairs
            if isinstance(p["token_delta_index_minus_text"], int) and p["token_delta_index_minus_text"] < 0
        ],
        "index_higher_tokens": [
            p["task_id"] for p in pairs
            if isinstance(p["token_delta_index_minus_text"], int) and p["token_delta_index_minus_text"] > 0
        ],
        "index_used_navigation": [p["task_id"] for p in pairs if p["navigation_calls"]["index"] > 0],
        "pairs": pairs,
    }


def score_dirs(text_dir: Path, index_dir: Path, dataset_path: Path) -> dict[str, Any]:
    data, dataset_sha = load_dataset(dataset_path)
    tasks = data["tasks"]
    if len(tasks) != 10:
        raise ValueError("冻结题库必须包含 10 题")
    all_rows: dict[str, list[dict[str, Any]]] = {"text": [], "index": []}
    for group, directory in (("text", text_dir), ("index", index_dir)):
        for task in tasks:
            path = directory / f"{task['task_id']}.json"
            if not path.is_file():
                raise FileNotFoundError(f"缺少运行产物: {path}")
            raw = json.loads(path.read_text(encoding="utf-8"))
            all_rows[group].append(score_run(raw, task, dataset_sha, group, data))
    summary = {group: summarize_group(rows) for group, rows in all_rows.items()}
    paired = compare_pairs(all_rows["text"], all_rows["index"])
    return {
        "schema_version": 1,
        "dataset_sha256": dataset_sha,
        "text_dir": str(text_dir),
        "index_dir": str(index_dir),
        "rows": [row for group in REQUIRED_GROUPS for row in all_rows[group]],
        "summary": summary,
        "paired": paired,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--text", required=True)
    parser.add_argument("--index", required=True)
    parser.add_argument("--dataset", default=str(Path(__file__).parent / "dataset/tasks.json"))
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    result = score_dirs(Path(args.text), Path(args.index), Path(args.dataset))
    out = Path(args.output)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({
        "summary": result["summary"],
        "paired": {k: v for k, v in result["paired"].items() if k != "pairs"},
        "output": str(out),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
