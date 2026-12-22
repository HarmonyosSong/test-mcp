"""在原始配对结果落盘后独立评分；不执行任何检索。"""

from __future__ import annotations

import argparse
import contextlib
import hashlib
import json
import os
import sys
import tempfile
from collections import Counter
from pathlib import Path
from typing import Any

# python -I 不会自动加入脚本目录；本目录是受信任的评测脚本目录。
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from kotlin_r2_eval_lib import (
    APPROVED_LABELS_SHA256,
    ScoreError,
    canonical_json,
    load_approved_questions,
)


def _atomic_write(path: Path, content: str) -> None:
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            output.write(content)
        os.replace(temporary, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
        raise


def _rate(numerator: int, denominator: int) -> float | None:
    return numerator / denominator if denominator else None


def _validate_inputs(
    questions_document: dict[str, Any], raw_records: dict[str, dict[str, Any]]
) -> list[dict[str, Any]]:
    questions = questions_document["questions"]
    questions_sha256 = hashlib.sha256(canonical_json(questions).encode("utf-8")).hexdigest()
    if questions_document["questions_sha256"] != questions_sha256:
        raise ScoreError("questions_sha256 does not match the question document")
    if questions_document["labels_sha256"] != APPROVED_LABELS_SHA256:
        raise ScoreError("labels_sha256 is not the approved r2 hash")
    expected_ids = {question["target_id"] for question in questions}
    if set(raw_records) != {"text", "builtin"}:
        raise ScoreError("both text and builtin raw records are required")
    for method, raw in raw_records.items():
        if not raw.get("complete"):
            raise ScoreError(f"raw {method} is not complete")
        if raw.get("source_unchanged") is not True:
            raise ScoreError(f"raw {method} does not prove source_unchanged")
        if raw.get("labels_sha256") != questions_document["labels_sha256"]:
            raise ScoreError(f"raw {method} labels_sha256 mismatch")
        if raw.get("questions_sha256") != questions_sha256:
            raise ScoreError(f"raw {method} questions_sha256 mismatch")
        if raw.get("method") != method:
            raise ScoreError(f"raw {method} method identity mismatch")
        ids = [target["target_id"] for target in raw["targets"]]
        if len(ids) != len(expected_ids) or set(ids) != expected_ids:
            raise ScoreError(f"raw {method} target set mismatch")
        by_id = {target["target_id"]: target for target in raw["targets"]}
        for question in questions:
            if by_id[question["target_id"]]["question"] != question:
                raise ScoreError(f"raw {method} question payload mismatch: {question['target_id']}")
    return questions


def _matching_calls(record: dict[str, Any], declaration_path: str, gold_call: dict[str, Any]) -> list[dict[str, Any]]:
    return [
        call
        for call in record["call_candidates"]
        if call["call_site"]["path"] == declaration_path
        and call["call_site"]["line"] == gold_call["line"]
        and call["callee_name"] == gold_call["callee_name"]
    ]


def _candidate_locations(record: dict[str, Any]) -> list[tuple[str, int]]:
    question = record["question"]
    locations = [(question["path"], question["declaration_line"])]
    locations.extend(
        (candidate["path"], candidate["line"])
        for candidate in record["declaration_candidates"]
    )
    for call in record["call_candidates"]:
        locations.append((call["call_site"]["path"], call["call_site"]["line"]))
        locations.extend(
            (candidate["path"], candidate["line"])
            for candidate in call["declaration_candidates"]
        )
    return list(dict.fromkeys(locations))


def _readback(
    receipts: list[dict[str, Any]], records: list[dict[str, Any]] | None = None
) -> dict[str, Any]:
    attempted = len(receipts)
    delivered = sum(bool(receipt["delivered"]) for receipt in receipts)
    result = {
        "attempted_pages": attempted,
        "delivered_pages": delivered,
        "success_rate": _rate(delivered, attempted),
    }
    if records is not None:
        required = 0
        covered = 0
        uncovered = []
        for record in records:
            for path, line in _candidate_locations(record):
                required += 1
                location_covered = any(
                    receipt["delivered"]
                    and receipt["path"] == path
                    and receipt["start_line"] <= line <= receipt["end_line"]
                    for receipt in record["read_receipts"]
                )
                if location_covered:
                    covered += 1
                else:
                    uncovered.append(
                        {"target_id": record["target_id"], "path": path, "line": line}
                    )
        result.update(
            required_locations=required,
            covered_locations=covered,
            coverage_rate=_rate(covered, required),
            uncovered_locations=uncovered,
        )
    return result


def _sum_costs(targets: list[dict[str, Any]]) -> dict[str, Any]:
    fields = (
        "tool_call_count",
        "retrieval_call_count",
        "read_call_count",
        "read_pages",
        "request_tokens",
        "response_tokens",
        "total_tokens",
        "call_elapsed_ms",
        "target_elapsed_ms",
    )
    return {
        field: round(sum(target["cost"].get(field, 0) for target in targets), 3)
        if field.endswith("_ms")
        else sum(target["cost"].get(field, 0) for target in targets)
        for field in fields
    }


def score_records(
    labels: dict[str, Any],
    questions_document: dict[str, Any],
    raw_records: dict[str, dict[str, Any]],
    run_config: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """按冻结标注评分；外部未核实项永不进入误报或整体精确率。"""
    questions = _validate_inputs(questions_document, raw_records)
    if run_config is not None:
        if not run_config.get("complete"):
            raise ScoreError("run config is not complete")
        if run_config.get("labels_sha256") != questions_document["labels_sha256"]:
            raise ScoreError("run config labels_sha256 mismatch")
        if run_config.get("questions_sha256") != questions_document["questions_sha256"]:
            raise ScoreError("run config questions_sha256 mismatch")
    gold_by_target = {target["target_id"]: target for target in labels["targets"]}
    positive_count = sum(
        call["resolution_status"] == "resolved_in_scope"
        for target in labels["targets"]
        for call in target["direct_calls"]
    )
    external_count = sum(
        call["resolution_status"] == "undetermined_external_declaration"
        for target in labels["targets"]
        for call in target["direct_calls"]
    )
    if positive_count != 4 or external_count != 21:
        raise ScoreError("approved r2 must contain four project positives and 21 external boundary calls")

    methods: dict[str, Any] = {}
    for method, raw in raw_records.items():
        raw_by_id = {target["target_id"]: target for target in raw["targets"]}
        declaration_hits = 0
        positive_per_call: dict[str, str] = {}
        external_per_call: dict[str, str] = {}
        target_scores: dict[str, Any] = {}
        failures: list[dict[str, Any]] = []
        candidate_counts = Counter()
        all_receipts = []
        for question in questions:
            target_id = question["target_id"]
            gold = gold_by_target[target_id]
            declaration = gold["declaration"]
            record = raw_by_id[target_id]
            declaration_hit = any(
                candidate["path"] == declaration["path"] and candidate["line"] == declaration["line"]
                for candidate in record["declaration_candidates"]
            )
            declaration_hits += declaration_hit
            negative_count = 0
            for similar in gold.get("similar_name_interference", {}).get("items", []):
                negative_count += sum(
                    candidate["path"] == similar["path"]
                    and candidate["line"] == similar["line"]
                    and candidate["name"] == similar["name"]
                    for candidate in record["declaration_candidates"]
                )
            gold_calls = gold["direct_calls"]
            matching_gold_ids = set()
            target_positive: dict[str, int] = {"denominator": 0, "hits": 0, "misses": 0}
            target_external = Counter()
            for gold_call in gold_calls:
                matches = _matching_calls(record, declaration["path"], gold_call)
                call_id = gold_call["call_id"]
                if gold_call["resolution_status"] == "resolved_in_scope":
                    matching_gold_ids.add(call_id)
                    target_positive["denominator"] += 1
                    expected = gold_call["target_declaration"]
                    hit = any(
                        candidate["path"] == expected["path"] and candidate["line"] == expected["line"]
                        for match in matches
                        for candidate in match["declaration_candidates"]
                    )
                    if hit:
                        status = "hit"
                        target_positive["hits"] += 1
                    elif matches:
                        status = "declaration_not_matched"
                        target_positive["misses"] += 1
                    else:
                        status = "not_returned"
                        target_positive["misses"] += 1
                    positive_per_call[call_id] = status
                else:
                    if not matches:
                        status = "not_returned"
                    elif any(
                        match["declaration_candidates"] and match.get("resolution") != "unresolved"
                        for match in matches
                    ):
                        status = "returned_with_in_scope_candidate"
                    else:
                        status = "unresolved_candidate"
                    external_per_call[call_id] = status
                    target_external[status] += 1
            gold_locations = {
                (declaration["path"], call["line"], call["callee_name"]) for call in gold_calls
            }
            unlabeled_calls = sum(
                (call["call_site"]["path"], call["call_site"]["line"], call["callee_name"])
                not in gold_locations
                for call in record["call_candidates"]
            )
            receipts = record["read_receipts"]
            all_receipts.extend(receipts)
            readback = _readback(receipts, [record])
            candidate_counts["declaration_candidates"] += len(record["declaration_candidates"])
            candidate_counts["call_candidates"] += len(record["call_candidates"])
            candidate_counts["unresolved_candidates"] += len(record["unresolved_candidates"])
            candidate_counts["known_negative_declaration_candidates"] += negative_count
            candidate_counts["unlabeled_call_candidates"] += unlabeled_calls
            candidate_counts["scan_incomplete_candidates"] += sum(
                bool(call.get("scan_incomplete")) for call in record["call_candidates"]
            )
            for failure in record["failures"]:
                failures.append({"target_id": target_id, **failure})
            target_scores[target_id] = {
                "declaration_hit": declaration_hit,
                "declaration_candidate_count": len(record["declaration_candidates"]),
                "call_candidate_count": len(record["call_candidates"]),
                "unresolved_candidate_count": len(record["unresolved_candidates"]),
                "known_negative_declaration_candidates": negative_count,
                "unlabeled_call_candidates": unlabeled_calls,
                "project_source_calls": {
                    **target_positive,
                    "recall": _rate(target_positive["hits"], target_positive["denominator"]),
                },
                "external_boundary": dict(target_external),
                "readback": readback,
                "stop_reason": record["stop_reason"],
                "failure_count": len(record["failures"]),
                "cost": record["cost"],
            }
        hits = sum(status == "hit" for status in positive_per_call.values())
        external_counts = Counter(external_per_call.values())
        methods[method] = {
            "declaration": {"hits": declaration_hits, "total": len(questions), "rate": _rate(declaration_hits, len(questions))},
            "project_source_calls": {
                "denominator": positive_count,
                "hits": hits,
                "misses": positive_count - hits,
                "recall": _rate(hits, positive_count),
                "per_call": positive_per_call,
            },
            "external_boundary": {
                "total": external_count,
                "unresolved_candidate": external_counts["unresolved_candidate"],
                "not_returned": external_counts["not_returned"],
                "returned_with_in_scope_candidate": external_counts["returned_with_in_scope_candidate"],
                "false_positive_count": 0,
                "per_call": external_per_call,
                "note": "外部声明未核实项只分类记录，不计误报，不进入项目源码调用边召回率",
            },
            "candidate_counts": dict(candidate_counts),
            "readback": _readback(all_receipts, raw["targets"]),
            "cost": _sum_costs(raw["targets"]),
            "failures": failures,
            "targets": target_scores,
        }
    return {
        "schema_version": 1,
        "labels_sha256": questions_document["labels_sha256"],
        "questions_sha256": questions_document["questions_sha256"],
        "source_commit": labels["snapshot"]["resolved_commit"],
        "source_scope": {"files": 15, "directory": labels["scope"]["directory"], "unchanged": True},
        "review_context": "用户已审核通过 r2 作为冻结草案；为保持审核哈希，样本文件及其原 human_review 字段未改动",
        "methods": methods,
        "run": run_config,
        "limitations": [
            "结果只覆盖冻结的 15 个 Kotlin 文件和六个目标，不外推全仓召回或线上诊断效果",
            "不计算整体精确率；范围外新候选和外部未核实项需要另行判定",
            "Token 是固定编码下的工具请求与响应 Token，不是模型计费 Token",
        ],
    }


def _percent(value: float | None) -> str:
    return "—" if value is None else f"{value * 100:.2f}%"


def render_report(scores: dict[str, Any]) -> str:
    """生成面向人工审核的简短中文报告。"""
    lines = [
        "# Kotlin r2 文本检索与内置索引配对评测",
        "",
        "## 基准与口径",
        "",
        f"- 标注 SHA-256：`{scores['labels_sha256']}`",
        f"- 问题 SHA-256：`{scores['questions_sha256']}`",
        f"- 固定 commit：`{scores['source_commit']}`；范围仅为 15 个 Kotlin 文件。",
        "- 项目源码调用边召回率分母为 4；21 条外部声明未核实项单独统计，不计误报。",
        "- 不计算整体精确率，不将本样本结果外推为全仓召回率或线上诊断质量。",
        "- Token 使用固定 `o200k_base` 计算规范化工具请求与响应，不是模型计费 Token。",
        "",
    ]
    if scores.get("run"):
        run = scores["run"]
        budget = run["budget"]
        lines.extend(
            [
                (
                    f"- 单题单方法预算：{budget['max_tool_calls']} 次工具调用、{budget['max_read_pages']} 页读取、"
                    f"{budget['max_tokens']} Token、{budget['max_seconds']} 秒。"
                ),
                f"- 原始运行完成：`{run['complete']}`；源码未变：`{run.get('source_unchanged')}`。",
                "",
            ]
        )
    lines.extend(
        [
            "## 汇总",
            "",
            "| 方法 | 声明命中 | 项目源码边召回 | 外部未解析 / 未返回 / 有候选 | 读取页成功 | 候选位置覆盖 | 工具调用 | 读取页 | 请求 Token | 响应 Token | 总 Token | 逐题耗时和 (ms) |",
            "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
        ]
    )
    labels = {"text": "文本检索", "builtin": "内置 AST / 调用索引"}
    for method in ("text", "builtin"):
        result = scores["methods"][method]
        positive = result["project_source_calls"]
        external = result["external_boundary"]
        readback = result["readback"]
        cost = result["cost"]
        lines.append(
            f"| {labels[method]} | {result['declaration']['hits']}/{result['declaration']['total']} "
            f"| {positive['hits']}/{positive['denominator']} ({_percent(positive['recall'])}) "
            f"| {external['unresolved_candidate']} / {external['not_returned']} / {external['returned_with_in_scope_candidate']} "
            f"| {readback['delivered_pages']}/{readback['attempted_pages']} ({_percent(readback['success_rate'])}) "
            f"| {readback['covered_locations']}/{readback['required_locations']} ({_percent(readback['coverage_rate'])}) "
            f"| {cost['tool_call_count']} | {cost['read_pages']} | {cost['request_tokens']} | {cost['response_tokens']} "
            f"| {cost['total_tokens']} | {cost['target_elapsed_ms']:.3f} |"
        )
    lines.extend(
        [
            "",
            "## 四条已确认项目源码调用边",
            "",
            "| call_id | 文本检索 | 内置索引 |",
            "| --- | --- | --- |",
        ]
    )
    call_ids = list(scores["methods"]["text"]["project_source_calls"]["per_call"])
    for call_id in call_ids:
        lines.append(
            f"| `{call_id}` | {scores['methods']['text']['project_source_calls']['per_call'][call_id]} "
            f"| {scores['methods']['builtin']['project_source_calls']['per_call'][call_id]} |"
        )
    lines.extend(
        [
            "",
            "## 逐题结果与成本",
            "",
            "| 目标 | 方法 | 声明命中 | 正例命中 | 外部状态 | 未解析候选 | 读取页成功 | 候选位置覆盖 | 工具调用 | 读取页 | 总 Token | 耗时 (ms) | 停止原因 |",
            "| --- | --- | ---: | ---: | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |",
        ]
    )
    for target_id in scores["methods"]["text"]["targets"]:
        for method in ("text", "builtin"):
            target = scores["methods"][method]["targets"][target_id]
            positive = target["project_source_calls"]
            external = target["external_boundary"]
            external_text = ", ".join(f"{key}={value}" for key, value in sorted(external.items())) or "—"
            lines.append(
                f"| `{target_id}` | {labels[method]} | {target['declaration_hit']} "
                f"| {positive['hits']}/{positive['denominator']} | {external_text} "
                f"| {target['unresolved_candidate_count']} "
                f"| {target['readback']['delivered_pages']}/{target['readback']['attempted_pages']} "
                f"| {target['readback']['covered_locations']}/{target['readback']['required_locations']} ({_percent(target['readback']['coverage_rate'])}) "
                f"| {target['cost']['tool_call_count']} | {target['cost']['read_pages']} "
                f"| {target['cost']['total_tokens']} | {target['cost']['target_elapsed_ms']:.3f} | {target['stop_reason']} |"
            )
    lines.extend(["", "## 失败、截断与待复核项", ""])
    any_failure = False
    for method in ("text", "builtin"):
        result = scores["methods"][method]
        for failure in result["failures"]:
            any_failure = True
            lines.append(
                f"- **{labels[method]} / `{failure['target_id']}`**：{failure['type']} — {failure['message']}（{failure['tool']}）"
            )
        for call_id, status in result["project_source_calls"]["per_call"].items():
            if status != "hit":
                any_failure = True
                lines.append(f"- **{labels[method]}**：项目源码正例 `{call_id}` 未命中，状态为 `{status}`；仅记录，不修复。")
        incomplete = result["candidate_counts"].get("scan_incomplete_candidates", 0)
        if incomplete:
            any_failure = True
            lines.append(f"- **{labels[method]}**：{incomplete} 个调用候选带 `scan_incomplete` 标记，不能按完整扫描解释。")
        uncovered = result["readback"]["uncovered_locations"]
        if uncovered:
            any_failure = True
            locations = "、".join(
                f"`{item['path']}:{item['line']}`" for item in uncovered
            )
            lines.append(
                f"- **{labels[method]}**：{len(uncovered)} 个声明或调用位置未覆盖源码回读：{locations}。"
            )
        unlabeled = result["candidate_counts"].get("unlabeled_call_candidates", 0)
        if unlabeled:
            lines.append(f"- **{labels[method]}**：{unlabeled} 个候选不在冻结标注中，保留为待复核，不直接计误报。")
    if not any_failure:
        lines.append("原始记录中未出现工具失败、正例漏召或扫描不完整标记。")
    lines.extend(
        [
            "",
            "## 证据边界",
            "",
            "本报告只描述上述冻结样本和预算内的导航结果。外部声明未核实项未算误报；未计算整体精确率。所有失败保留在原始 JSON 中，索引实现与评测样本均未修改。",
            "",
        ]
    )
    return "\n".join(lines)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    score_parser = subparsers.add_parser("score")
    score_parser.add_argument("--labels", type=Path, required=True)
    score_parser.add_argument("--run-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "score":
        load_approved_questions(args.labels)
        labels = json.loads(args.labels.read_text(encoding="utf-8"))
        questions_document = json.loads((args.run_dir / "questions.json").read_text(encoding="utf-8"))
        run_config = json.loads((args.run_dir / "run-config.json").read_text(encoding="utf-8"))
        raw_records = {
            method: json.loads((args.run_dir / f"raw-{method}.json").read_text(encoding="utf-8"))
            for method in ("text", "builtin")
        }
        scores = score_records(labels, questions_document, raw_records, run_config)
        _atomic_write(
            args.run_dir / "scores.json", json.dumps(scores, ensure_ascii=False, indent=2) + "\n"
        )
        _atomic_write(args.run_dir / "REPORT.md", render_report(scores))


if __name__ == "__main__":
    main()
