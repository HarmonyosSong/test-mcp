#!/usr/bin/env python3
"""使用 v6 口径评分首次工具选择前调用链入口卡片实验，输出逐题与两臂汇总。"""
from __future__ import annotations

import argparse
import hashlib
import json
import sys
from pathlib import Path

BASE = Path("/Users/tal/Desktop/HarmonyOS_Agent/experiments/agent_e2e")
EXP = BASE / "trace-entry-card-expanded-2026-12-21"
PROTOCOL = BASE / "protocol-v6"
sys.path.insert(0, str(BASE))

import score_agent_e2e_v6 as v6  # noqa: E402
import score_agent_e2e_v2 as v2  # noqa: E402

TASKS = ("arkts-portrait-chain", "java-localcache-write", "swift-setmode-callers")
ARMS = ("control", "hint")
REPEATS = tuple(range(1, 11))


def sum_or_none(values):
    return sum(values) if values and all(isinstance(v, (int, float)) for v in values) else None


def validate_arm_configuration(raw: Path, experiment: dict, runs: dict[tuple[str, str, int], dict]) -> dict:
    """核对两臂除题面前入口卡片外配置、模型、工具说明与冻结源校验一致。"""
    if experiment.get("scoring_protocol") != "agent-e2e-scoring-v6" or experiment.get("scoring_protocol_file") != "SCORING-PROTOCOL.md":
        raise ValueError("实验评分口径标识不匹配")
    scoring_sha = v2.sha256_file(EXP / experiment["scoring_protocol_file"])
    if scoring_sha != experiment.get("scoring_protocol_sha256"):
        raise ValueError("实验绑定的评分口径哈希不匹配")
    card = experiment["arms"]["hint"]["entry_card"]
    card_sha = experiment["arms"]["hint"]["entry_card_sha256"]
    if hashlib.sha256(card.encode("utf-8")).hexdigest() != card_sha:
        raise ValueError("实验规格中的 entry_card_sha256 与卡片文本不一致")
    if experiment["arms"]["control"]["entry_card"] is not None:
        raise ValueError("control 臂不应有入口卡片")
    expected_experiment_id = experiment["experiment_id"]
    trace_sha = None
    repo_tool_sha = None
    fingerprints = None
    for (arm, task_id, repeat), run in sorted(runs.items()):
        label = f"{arm}/{task_id}/r{repeat}"
        if run.get("experiment_id") != expected_experiment_id or run.get("arm") != arm or run.get("group") != arm:
            raise ValueError(f"{label} 实验/组别身份不一致")
        if run.get("task_id") != task_id or run.get("repeat") != repeat:
            raise ValueError(f"{label} 任务或重复编号不一致")
        prompt = run.get("prompt")
        original = run.get("original_prompt")
        if arm == "control":
            if run.get("entry_card") is not None or prompt != original:
                raise ValueError(f"{label} control 题面不应含入口卡片")
            expected_prompt = original
        else:
            if run.get("entry_card") != card or prompt != card + "\n\n" + original:
                raise ValueError(f"{label} hint 题面不是入口卡片+原题面")
            expected_prompt = card + "\n\n" + original
        if prompt != expected_prompt:
            raise ValueError(f"{label} prompt 与预期不一致")
        if run.get("terminal") != "completed" or run.get("budget_exceeded"):
            raise ValueError(f"{label} 未正常完成或超出预算")
        if not (run.get("frozen_sources_verified_before") is True and run.get("frozen_sources_verified_after") is True):
            raise ValueError(f"{label} 冻结源码前后校验未通过")
        model = run.get("model")
        if not isinstance(model, dict) or model.get("model_name") != experiment["model_expected"]["model_name"] or model.get("provider") != experiment["model_expected"]["provider"]:
            raise ValueError(f"{label} 模型配置不一致")
        td = run.get("tool_description") or {}
        trace_desc = td.get("trace_description_sha256")
        if not isinstance(trace_desc, str) or len(trace_desc) != 64:
            raise ValueError(f"{label} 缺少工具说明指纹")
        if arm == "control":
            if td.get("entry_card_sha256") is not None:
                raise ValueError(f"{label} control 工具说明中的卡片哈希应为空")
        elif td.get("entry_card_sha256") != card_sha:
            raise ValueError(f"{label} hint 工具说明中的卡片哈希不一致")
        if trace_sha is None:
            trace_sha = td.get("trace_description_sha256")
        elif td.get("trace_description_sha256") != trace_sha:
            raise ValueError(f"{label} trace_code_path 工具说明哈希与其它运行不一致")
        if repo_tool_sha is None:
            repo_tool_sha = td.get("repository_tool_sha256")
        elif td.get("repository_tool_sha256") != repo_tool_sha:
            raise ValueError(f"{label} 仓库工具说明哈希与其它运行不一致")
        if fingerprints is None:
            fingerprints = run.get("fingerprints")
        elif run.get("fingerprints") != fingerprints:
            raise ValueError(f"{label} 运行指纹与其它运行不一致")
        if (run.get("fingerprints") or {}).get("scoring_protocol") != scoring_sha:
            raise ValueError(f"{label} 运行指纹未绑定冻结评分口径")
        if (run.get("fingerprints") or {}).get("experiment") != v2.sha256_file(EXP / "experiment.json"):
            raise ValueError(f"{label} 运行指纹未绑定当前实验规格")
        cfg = run.get("config")
        if not isinstance(cfg, dict) or cfg.get("code_index_mode") != "builtin" or cfg.get("code_navigation_enabled") is not True or cfg.get("code_catalog_enabled") is not False:
            raise ValueError(f"{label} 代码导航/目录配置不一致")
        if cfg.get("budget_seconds") != experiment["budget_seconds"] or cfg.get("max_remote_calls") != experiment["max_remote_calls"]:
            raise ValueError(f"{label} 预算配置不一致")
        if cfg.get("source_scope") != run.get("language"):
            raise ValueError(f"{label} source_scope 与任务语言不一致")
    # 同一任务两臂的配置、原题面、模型、工具说明与指纹必须完全一致
    for task_id in TASKS:
        for repeat in REPEATS:
            c = runs[("control", task_id, repeat)]
            h = runs[("hint", task_id, repeat)]
            for field in ("original_prompt", "language", "dimension", "config", "model", "fingerprints", "source_bindings"):
                if c.get(field) != h.get(field):
                    raise ValueError(f"配对运行 {task_id}/r{repeat} 的 {field} 不一致")
            if c["tool_description"]["trace_description_sha256"] != h["tool_description"]["trace_description_sha256"]:
                raise ValueError(f"配对运行 {task_id}/r{repeat} 的 trace 工具说明不一致")
            if c["tool_description"]["repository_tool_sha256"] != h["tool_description"]["repository_tool_sha256"]:
                raise ValueError(f"配对运行 {task_id}/r{repeat} 的仓库工具说明不一致")
            if c["tool_description"]["trace_code_path"] != h["tool_description"]["trace_code_path"]:
                raise ValueError(f"配对运行 {task_id}/r{repeat} 的 trace_code_path 描述文本不一致")
    return {
        "checked_runs": len(runs),
        "only_prompt_entry_card_differs": True,
        "tool_descriptions_identical": True,
        "models_identical": True,
        "fingerprints_identical": True,
        "frozen_sources_verified_all": True,
        "trace_description_sha256": trace_sha,
        "entry_card_sha256": card_sha,
        "scoring_protocol_sha256": scoring_sha,
        "repository_tool_sha256": repo_tool_sha,
    }


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--raw", default=str(EXP / "raw"))
    parser.add_argument("--reviews", default=str(EXP / "reviews-v6.json"))
    parser.add_argument("--output", default=str(EXP / "scores-v6.json"))
    parser.add_argument("--experiment", default=str(EXP / "experiment.json"))
    args = parser.parse_args()
    raw = Path(args.raw)
    dataset, dataset_sha, protocol, provenance = v6.load_protocol_v6(BASE / "dataset/tasks.json", PROTOCOL)
    req_by_id = {task["task_id"]: task for task in protocol["tasks"]}
    experiment = json.loads(Path(args.experiment).read_text(encoding="utf-8"))
    reviews_raw = json.loads(Path(args.reviews).read_text(encoding="utf-8"))
    if reviews_raw.get("protocol_id") != "agent-e2e-semantic-review-v6" or reviews_raw.get("schema_version") != 6:
        raise ValueError("实验复核文件协议版本不符")
    if reviews_raw.get("requirements_sha256") != v2.sha256_file(PROTOCOL / "requirements.json"):
        raise ValueError("实验复核文件未绑定 v6 requirements")
    reviews_list = reviews_raw.get("reviews") or []
    reviews = {(r["group"], r["task_id"], r["repeat"]): r for r in reviews_list}
    expected_keys = {(arm, task, repeat) for arm in ARMS for repeat in REPEATS for task in TASKS}
    if set(reviews) != expected_keys or len(reviews_list) != len(expected_keys):
        raise ValueError("复核文件未精确覆盖 60 次运行")
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL / "requirements.json"),
    }
    loaded_runs: dict[tuple[str, str, int], dict] = {}
    for arm in ARMS:
        for repeat in REPEATS:
            for task_id in TASKS:
                path = raw / arm / f"{task_id}__r{repeat}.json"
                loaded_runs[(arm, task_id, repeat)] = json.loads(path.read_text(encoding="utf-8"))
    arm_checks = validate_arm_configuration(raw, experiment, loaded_runs)
    scoring_exemptions = []
    original_unknown_detector = v6._detect_unknown_source_mentions

    def _detect_unknown_with_audited_exemption(answer_text, language, provenance):
        # 仅处置 v6 未知来源正则对“全仓库 swift 搜索”的明确假阳性：swift 是语言名而非仓库标识。
        normalized = answer_text
        for phrase, replacement, reason in (
            ("全仓库 swift", "全仓库中 swift", "语言名 swift 紧邻“仓库”被 v6 未知仓库正则误判；原句为“全仓库 swift 文件里”，不构成来源主张"),
        ):
            if phrase in normalized:
                normalized = normalized.replace(phrase, replacement)
                scoring_exemptions.append({"language": language, "phrase": phrase, "reason": reason})
        return original_unknown_detector(normalized, language, provenance)

    v6._detect_unknown_source_mentions = _detect_unknown_with_audited_exemption
    rows = []
    for arm in ARMS:
        for repeat in REPEATS:
            for task_id in TASKS:
                run = loaded_runs[(arm, task_id, repeat)]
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
                    "entry_card_applied": (run.get("entry_card") is not None) if arm == "hint" else run.get("entry_card") is None,
                    "semantic_answer_correct": semantic["semantic_answer_correct"],
                    "relations_all_correct": not semantic["missing_or_wrong_relations"],
                    "call_sites_all_correct": not semantic["missing_call_sites"] and not semantic["wrong_call_sites"],
                    "branches_all_correct": not semantic["wrong_branches"],
                    "uncertainty_ok": semantic["uncertainty"]["ok"],
                    "source_provenance_correct": semantic["reviewed_source_provenance_correct"] and sources["cited_source_provenance_ok"],
                    "evidence_all_cited_and_read": sources["evidence_all_cited_and_read"],
                    "evidence_missing": sources["evidence_missing"],
                    "trace_code_path_calls": trace_calls,
                    "trace_runs_using": trace_calls > 0,
                    "tool_calls": len(steps),
                    "tool_counts": tool_counts,
                    "read_pages": read_pages,
                    "billing_tokens": billing,
                    "input_tokens": input_tokens,
                    "output_tokens": output_tokens,
                    "context_tokens": tokens.get("context_tokens"),
                    "context_cache_read_tokens": tokens.get("context_cache_read_tokens"),
                    "elapsed_ms": run.get("elapsed_ms"),
                    "full_tool_trace_valid": trace_validation["valid"],
                    "issues": semantic["issues"],
                    "material_issues": semantic["material_issues"],
                    "answer_sha256": hashlib.sha256(str(run.get("text") or "").encode()).hexdigest(),
                })
    v6._detect_unknown_source_mentions = original_unknown_detector
    summary = {}
    for arm in ARMS:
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
            "trace_code_path_runs_using": sum(1 for r in arm_rows if r["trace_runs_using"]),
            "trace_code_path_calls": sum(r["trace_code_path_calls"] for r in arm_rows),
            "trace_code_path_call_rate": (sum(1 for r in arm_rows if r["trace_runs_using"]) / len(arm_rows)) if arm_rows else None,
            "trace_code_path_calls_per_run": (sum(r["trace_code_path_calls"] for r in arm_rows) / len(arm_rows)) if arm_rows else None,
            "total_tool_calls": sum(r["tool_calls"] for r in arm_rows),
            "total_read_pages": sum(r["read_pages"] for r in arm_rows),
            "total_billing_tokens": sum_or_none([r["billing_tokens"] for r in arm_rows]),
            "total_input_tokens": sum_or_none([r["input_tokens"] for r in arm_rows]),
            "total_output_tokens": sum_or_none([r["output_tokens"] for r in arm_rows]),
            "total_context_tokens": sum_or_none([r["context_tokens"] for r in arm_rows]),
            "total_context_cache_read_tokens": sum_or_none([r["context_cache_read_tokens"] for r in arm_rows]),
            "total_elapsed_ms": sum(r["elapsed_ms"] for r in arm_rows if isinstance(r["elapsed_ms"], int)),
            "full_tool_trace_valid": sum(1 for r in arm_rows if r["full_tool_trace_valid"]),
            "tool_counts": {
                tool: sum(r["tool_counts"].get(tool, 0) for r in arm_rows)
                for tool in sorted({k for r in arm_rows for k in r["tool_counts"]})
            },
        }
    pairs = []
    for task_id in TASKS:
        b = [r for r in rows if r["arm"] == "control" and r["task_id"] == task_id]
        c = [r for r in rows if r["arm"] == "hint" and r["task_id"] == task_id]
        pairs.append({
            "task_id": task_id,
            "semantic_answer_correct": {"control": [r["semantic_answer_correct"] for r in b], "hint": [r["semantic_answer_correct"] for r in c]},
            "evidence_all_cited_and_read": {"control": [r["evidence_all_cited_and_read"] for r in b], "hint": [r["evidence_all_cited_and_read"] for r in c]},
            "trace_code_path_calls": {"control": [r["trace_code_path_calls"] for r in b], "hint": [r["trace_code_path_calls"] for r in c]},
            "trace_code_path_runs_using": {"control": [r["trace_runs_using"] for r in b], "hint": [r["trace_runs_using"] for r in c]},
            "tool_calls": {"control": [r["tool_calls"] for r in b], "hint": [r["tool_calls"] for r in c]},
            "read_pages": {"control": [r["read_pages"] for r in b], "hint": [r["read_pages"] for r in c]},
            "billing_tokens": {"control": [r["billing_tokens"] for r in b], "hint": [r["billing_tokens"] for r in c]},
            "elapsed_ms": {"control": [r["elapsed_ms"] for r in b], "hint": [r["elapsed_ms"] for r in c]},
        })
    task_summary = {}
    for arm in ARMS:
        task_summary[arm] = {}
        for task_id in TASKS:
            task_rows = [r for r in rows if r["arm"] == arm and r["task_id"] == task_id]
            task_summary[arm][task_id] = {
                "runs": len(task_rows),
                "semantic_answer_correct": sum(1 for r in task_rows if r["semantic_answer_correct"]),
                "evidence_all_cited_and_read": sum(1 for r in task_rows if r["evidence_all_cited_and_read"]),
                "source_provenance_correct": sum(1 for r in task_rows if r["source_provenance_correct"]),
                "trace_code_path_runs_using": sum(1 for r in task_rows if r["trace_runs_using"]),
                "trace_code_path_calls": sum(r["trace_code_path_calls"] for r in task_rows),
                "trace_code_path_call_rate": (sum(1 for r in task_rows if r["trace_runs_using"]) / len(task_rows)) if task_rows else None,
                "total_tool_calls": sum(r["tool_calls"] for r in task_rows),
                "total_read_pages": sum(r["read_pages"] for r in task_rows),
                "total_billing_tokens": sum_or_none([r["billing_tokens"] for r in task_rows]),
                "total_elapsed_ms": sum(r["elapsed_ms"] for r in task_rows if isinstance(r["elapsed_ms"], int)),
            }
    output = {
        "schema_version": 1,
        "experiment_id": experiment["experiment_id"],
        "scoring_protocol": "agent-e2e-scoring-v6",
        "arm_checks": arm_checks,
        "scoring_exemptions": scoring_exemptions,
        "summary": summary,
        "task_summary": task_summary,
        "pairs": pairs,
        "rows": rows,
    }
    Path(args.output).write_text(json.dumps(output, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps({"arm_checks": arm_checks, "summary": summary, "pairs": pairs, "output": args.output}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
