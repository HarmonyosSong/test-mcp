#!/usr/bin/env python3
"""使用 v6 口径评分 trace_code_path 工具说明配对实验，输出逐题与两臂汇总。"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

BASE = Path("/Users/tal/Desktop/HarmonyOS_Agent/experiments/agent_e2e")
EXP = BASE / "trace-search-result-hint-2026-12-21"
PROTOCOL = BASE / "protocol-v6"
sys.path.insert(0, str(BASE))

import score_agent_e2e_v6 as v6  # noqa: E402
import score_agent_e2e_v2 as v2  # noqa: E402


def sum_or_none(values):
    return sum(values) if values and all(isinstance(v, (int, float)) for v in values) else None


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", default=str(EXP / "raw"))
    parser.add_argument("--reviews", default=str(EXP / "reviews-v6.json"))
    parser.add_argument("--output", default=str(EXP / "scores-v6.json"))
    args = parser.parse_args()
    raw = Path(args.raw)
    dataset, dataset_sha, protocol, provenance = v6.load_protocol_v6(
        BASE / "dataset/tasks.json", PROTOCOL
    )
    req_by_id = {task["task_id"]: task for task in protocol["tasks"]}
    reviews_raw = json.loads(Path(args.reviews).read_text(encoding="utf-8"))
    if reviews_raw.get("protocol_id") != "agent-e2e-semantic-review-v6" or reviews_raw.get("schema_version") != 6:
        raise ValueError("实验复核文件协议版本不符")
    if reviews_raw.get("requirements_sha256") != v2.sha256_file(PROTOCOL / "requirements.json"):
        raise ValueError("实验复核文件未绑定 v6 requirements")
    reviews = {(r["group"], r["task_id"], r["repeat"]): r for r in reviews_raw["reviews"]}
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL / "requirements.json"),
    }
    rows = []
    for arm in ("control", "hint"):
        for repeat in (1, 2):
            for task_id in ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers"):
                path = raw / arm / f"{task_id}__r{repeat}.json"
                run = json.loads(path.read_text(encoding="utf-8"))
                req = req_by_id[task_id]
                review = reviews[(arm, task_id, repeat)]
                semantic = v6.validate_review_v6(review, run, req, protocol_view, provenance)
                sources = v2.evaluate_sources(run, req, provenance, run["language"])
                trace_validation = v2.validate_tool_traces(run)
                steps = run.get("steps") or []
                tool_counts: dict[str, int] = {}
                for step in steps:
                    tool = str(step.get("tool") or "unknown")
                    tool_counts[tool] = tool_counts.get(tool, 0) + 1
                trace_calls = sum(
                    1 for trace in run.get("tool_traces") or []
                    if trace.get("phase") == "request" and trace.get("tool") == "trace_code_path"
                )
                hint_delivered = 0
                for trace in run.get("tool_traces") or []:
                    if trace.get("phase") != "response" or not isinstance(trace.get("result"), dict):
                        continue
                    result = trace["result"]
                    nested = result.get("result")
                    if (isinstance(nested, dict) and "discovery_hint" in nested) or "discovery_hint" in result:
                        hint_delivered += 1
                tokens = run.get("tokens") or {}
                input_tokens, output_tokens = tokens.get("input_tokens"), tokens.get("output_tokens")
                billing = input_tokens + output_tokens if isinstance(input_tokens, int) and isinstance(output_tokens, int) else None
                entries = (run.get("evidence_state") or {}).get("entries") or []
                read_pages = sum(
                    1 for entry in entries if isinstance(entry, dict)
                    and entry.get("source") == "mcp:read_project_file"
                    and isinstance(entry.get("observation_context", {}).get("delivered_end_line"), int)
                )
                rows.append({
                    "arm": arm,
                    "task_id": task_id,
                    "repeat": repeat,
                    "language": run["language"],
                    "terminal": run["terminal"],
                    "verdict": run.get("verdict"),
                    "semantic_answer_correct": semantic["semantic_answer_correct"],
                    "relations_all_correct": not semantic["missing_or_wrong_relations"],
                    "call_sites_all_correct": not semantic["missing_call_sites"] and not semantic["wrong_call_sites"],
                    "branches_all_correct": not semantic["wrong_branches"],
                    "uncertainty_ok": semantic["uncertainty"]["ok"],
                    "source_provenance_correct": semantic["reviewed_source_provenance_correct"] and sources["cited_source_provenance_ok"],
                    "evidence_all_cited_and_read": sources["evidence_all_cited_and_read"],
                    "evidence_missing": sources["evidence_missing"],
                    "trace_code_path_calls": trace_calls,
                    "hint_delivered_responses": hint_delivered,
                    "tool_calls": len(steps),
                    "tool_counts": tool_counts,
                    "read_pages": read_pages,
                    "billing_tokens": billing,
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "elapsed_ms": run.get("elapsed_ms"),
                    "full_tool_trace_valid": trace_validation["valid"],
                    "issues": semantic["issues"],
                    "answer_sha256": hashlib.sha256(str(run.get("text") or "").encode()).hexdigest(),
                })
    summary = {}
    for arm in ("control", "hint"):
        arm_rows = [r for r in rows if r["arm"] == arm]
        summary[arm] = {
            "runs": len(arm_rows),
            "completed": sum(1 for r in arm_rows if r["terminal"] == "completed"),
            "semantic_answer_correct": sum(1 for r in arm_rows if r["semantic_answer_correct"]),
            "relations_all_correct": sum(1 for r in arm_rows if r["relations_all_correct"]),
            "call_sites_all_correct": sum(1 for r in arm_rows if r["call_sites_all_correct"]),
            "branches_all_correct": sum(1 for r in arm_rows if r["branches_all_correct"]),
            "uncertainty_ok": sum(1 for r in arm_rows if r["uncertainty_ok"]),
            "source_provenance_correct": sum(1 for r in arm_rows if r["source_provenance_correct"]),
            "evidence_all_cited_and_read": sum(1 for r in arm_rows if r["evidence_all_cited_and_read"]),
            "trace_code_path_runs_using": sum(1 for r in arm_rows if r["trace_code_path_calls"] > 0),
            "trace_code_path_calls": sum(r["trace_code_path_calls"] for r in arm_rows),
            "runs_with_hint_delivered": sum(1 for r in arm_rows if r["hint_delivered_responses"] > 0),
            "hint_delivered_responses": sum(r["hint_delivered_responses"] for r in arm_rows),
            "total_tool_calls": sum(r["tool_calls"] for r in arm_rows),
            "total_read_pages": sum(r["read_pages"] for r in arm_rows),
            "total_billing_tokens": sum_or_none([r["billing_tokens"] for r in arm_rows]),
            "total_elapsed_ms": sum(r["elapsed_ms"] for r in arm_rows if isinstance(r["elapsed_ms"], int)),
            "full_tool_trace_valid": sum(1 for r in arm_rows if r["full_tool_trace_valid"]),
            "tool_counts": {
                tool: sum(r["tool_counts"].get(tool, 0) for r in arm_rows)
                for tool in sorted({k for r in arm_rows for k in r["tool_counts"]})
            },
        }
    pairs = []
    for task_id in ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers"):
        b = [r for r in rows if r["arm"] == "control" and r["task_id"] == task_id]
        c = [r for r in rows if r["arm"] == "hint" and r["task_id"] == task_id]
        pairs.append({
            "task_id": task_id,
            "semantic_answer_correct": {
                "control": [r["semantic_answer_correct"] for r in b],
                "hint": [r["semantic_answer_correct"] for r in c],
            },
            "evidence_all_cited_and_read": {
                "control": [r["evidence_all_cited_and_read"] for r in b],
                "hint": [r["evidence_all_cited_and_read"] for r in c],
            },
            "trace_code_path_calls": {
                "control": [r["trace_code_path_calls"] for r in b],
                "hint": [r["trace_code_path_calls"] for r in c],
            },
            "billing_tokens": {
                "control": [r["billing_tokens"] for r in b],
                "hint": [r["billing_tokens"] for r in c],
            },
            "elapsed_ms": {
                "control": [r["elapsed_ms"] for r in b],
                "hint": [r["elapsed_ms"] for r in c],
            },
        })
    output = {
        "schema_version": 1,
        "experiment_id": "trace-search-result-hint-2026-12-21",
        "scoring_protocol": "agent-e2e-scoring-v6",
        "summary": summary,
        "pairs": pairs,
        "rows": rows,
    }
    Path(args.output).write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"summary": summary, "pairs": pairs, "output": args.output}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
