#!/usr/bin/env python3
"""汇总证据纪律小批量观测结果并与历史无卡片基线做描述性对比。"""
from __future__ import annotations

import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
RAW = HERE / "raw"
EXPANDED_SCORES = HERE.parent / "trace-entry-card-expanded-2026-12-21" / "scores-v6.json"
OUTPUT = HERE / "observation-summary.json"


def num(value, default=0):
    return value if isinstance(value, (int, float)) else default


def mean(values):
    values = [v for v in values if isinstance(v, (int, float))]
    return sum(values) / len(values) if values else None


def row_summary(run: dict) -> dict:
    usage = run.get("tool_usage") or {}
    tokens = run.get("tokens") or {}
    inp, out = tokens.get("input_tokens"), tokens.get("output_tokens")
    billing = inp + out if isinstance(inp, int) and isinstance(out, int) else None
    entries = (run.get("evidence_state") or {}).get("entries") or []
    read_pages = sum(
        1 for entry in entries
        if isinstance(entry, dict) and entry.get("source") == "mcp:read_project_file"
        and isinstance((entry.get("observation_context") or {}).get("delivered_end_line"), int)
    )
    text = str(run.get("text") or "")
    fallback = run.get("verdict") is None or "未通过证据校验" in text
    return {
        "task_id": run.get("task_id"),
        "category": run.get("category"),
        "round": run.get("round"),
        "repeat": run.get("repeat"),
        "terminal": run.get("terminal"),
        "verdict": run.get("verdict"),
        "fallback": fallback,
        "source_read_validation_triggers": num(usage.get("source_read_validation_triggers")),
        "source_read_validation_retries": num(usage.get("source_read_validation_retries")),
        "source_read_validation_recovered": num(usage.get("source_read_validation_recovered")),
        "source_read_validation_fallbacks": num(usage.get("source_read_validation_fallbacks")),
        "validation_retries": num(usage.get("validation_retries")),
        "fixture_rejections": len(run.get("fixture_rejections") or []),
        "tool_calls": len(run.get("steps") or []),
        "read_pages": read_pages,
        "billing_tokens": billing,
        "input_tokens": inp,
        "output_tokens": out,
        "context_tokens": tokens.get("context_tokens"),
        "context_cache_read_tokens": tokens.get("context_cache_read_tokens"),
        "elapsed_ms": run.get("elapsed_ms"),
        "tool_counts": {},
        "text_excerpt": text[:300],
    }


def main():
    rows = []
    for path in sorted(RAW.glob("*__r*.json")):
        run = json.loads(path.read_text(encoding="utf-8"))
        summary = row_summary(run)
        for step in run.get("steps") or []:
            tool = str(step.get("tool") or "unknown")
            summary["tool_counts"][tool] = summary["tool_counts"].get(tool, 0) + 1
        rows.append(summary)

    def aggregate(items):
        triggered = [r for r in items if r["source_read_validation_triggers"] > 0]
        recovered = [r for r in triggered if r["source_read_validation_recovered"] == 1]
        fallbacks = [r for r in items if r["source_read_validation_fallbacks"] == 1]
        return {
            "runs": len(items),
            "completed": sum(1 for r in items if r["terminal"] == "completed"),
            "triggered_runs": len(triggered),
            "trigger_count": sum(r["source_read_validation_triggers"] for r in items),
            "retry_count": sum(r["source_read_validation_retries"] for r in items),
            "recovered_runs": len(recovered),
            "final_pass_rate_given_trigger": (len(recovered) / len(triggered)) if triggered else None,
            "fallback_count": len(fallbacks),
            "fallback_rate_given_trigger": (len(fallbacks) / len(triggered)) if triggered else None,
            "other_validation_retries": sum(r["validation_retries"] for r in items),
            "total_tool_calls": sum(r["tool_calls"] for r in items),
            "total_read_pages": sum(r["read_pages"] for r in items),
            "total_billing_tokens": sum(r["billing_tokens"] for r in items if isinstance(r["billing_tokens"], int)),
            "mean_billing_tokens": mean([r["billing_tokens"] for r in items]),
            "total_elapsed_ms": sum(r["elapsed_ms"] for r in items if isinstance(r["elapsed_ms"], int)),
            "mean_elapsed_ms": mean([r["elapsed_ms"] for r in items]),
        }

    source = [r for r in rows if r["category"] == "source"]
    ordinary = [r for r in rows if r["category"] == "ordinary"]
    lexical = [r for r in rows if r["category"] == "lexical_edge"]
    historical = json.loads(EXPANDED_SCORES.read_text(encoding="utf-8"))
    hist_rows = [r for r in historical["rows"] if r["arm"] == "control"]
    hist_summary = historical["summary"]["control"]
    comparison = {
        "historical_experiment": "trace-entry-card-expanded-2026-12-21",
        "historical_arm": "control",
        "historical_runs": len(hist_rows),
        "historical_mean_billing_tokens": (hist_summary["total_billing_tokens"] / len(hist_rows)) if hist_rows else None,
        "historical_mean_elapsed_ms": (hist_summary["total_elapsed_ms"] / len(hist_rows)) if hist_rows else None,
        "historical_semantic_correct": hist_summary["semantic_answer_correct"],
        "historical_evidence_all_cited_and_read": hist_summary["evidence_all_cited_and_read"],
        "source_batch_mean_billing_tokens": mean([r["billing_tokens"] for r in source]),
        "source_batch_mean_elapsed_ms": mean([r["elapsed_ms"] for r in source]),
        "source_batch_semantic_note": "需结合人工复核报告；本脚本仅汇总运行指标",
    }
    if comparison["source_batch_mean_billing_tokens"] and comparison["historical_mean_billing_tokens"]:
        comparison["source_batch_billing_ratio_vs_historical"] = (
            comparison["source_batch_mean_billing_tokens"] / comparison["historical_mean_billing_tokens"]
        )
    if comparison["source_batch_mean_elapsed_ms"] and comparison["historical_mean_elapsed_ms"]:
        comparison["source_batch_elapsed_ratio_vs_historical"] = (
            comparison["source_batch_mean_elapsed_ms"] / comparison["historical_mean_elapsed_ms"]
        )
    result = {
        "schema_version": 1,
        "experiment_id": "evidence-discipline-observation-2026-12-21",
        "total": len(rows),
        "summary": {
            "all": aggregate(rows),
            "source": aggregate(source),
            "ordinary": aggregate(ordinary),
            "lexical_edge": aggregate(lexical),
        },
        "misuse_watch": {
            "ordinary_triggered_runs": sum(1 for r in ordinary if r["source_read_validation_triggers"] > 0),
            "ordinary_fallback_runs": sum(1 for r in ordinary if r["fallback"]),
            "lexical_edge_triggered_runs": sum(1 for r in lexical if r["source_read_validation_triggers"] > 0),
            "lexical_edge_fallback_runs": sum(1 for r in lexical if r["fallback"]),
        },
        "historical_comparison": comparison,
        "rows": rows,
    }
    OUTPUT.write_text(json.dumps(result, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"summary": result["summary"], "misuse_watch": result["misuse_watch"],
                      "historical_comparison": comparison}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
