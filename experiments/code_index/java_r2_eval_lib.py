"""Java 固定版本回归集的配对评测工具；检索问题不携带调用答案。"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import tiktoken

EXPECTED_SOURCE_COMMIT = "595d4758c34fd5aafc915f384aeda9a095f9761a"
EXPECTED_LABELS_SHA256 = "dfc6481c05e8d3608b34653b530bff60993c273a3ea69093eaea72e95037bce2"


class ScoreError(ValueError):
    """冻结输入或机器结果不满足评测协议。"""


@dataclass(frozen=True)
class EvalBudget:
    max_tool_calls: int = 32
    max_read_pages: int = 20
    max_tokens: int = 60_000
    max_seconds: int = 90


class TokenCounter:
    encoding_name = "o200k_base"

    def __init__(self) -> None:
        self._encoding = tiktoken.get_encoding(self.encoding_name)

    def count(self, text: str) -> int:
        return len(self._encoding.encode(text, disallowed_special=()))


def canonical_json(value: Any) -> str:
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def _json_value(value: Any) -> Any:
    return json.loads(canonical_json(value))


def load_regression_labels(path: str | Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    raw = Path(path).read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != EXPECTED_LABELS_SHA256:
        raise ScoreError(f"Java regression labels SHA-256 mismatch: {digest}")
    labels = json.loads(raw)
    if labels["snapshot"]["resolved_commit"] != EXPECTED_SOURCE_COMMIT:
        raise ScoreError("Java regression source commit mismatch")
    if len(labels["source_files"]) != 9 or len(labels["targets"]) != 7:
        raise ScoreError("Java regression scope must contain nine files and seven targets")
    metadata = {
        "labels_sha256": digest,
        "source_commit": EXPECTED_SOURCE_COMMIT,
        "workspace_path": labels["snapshot"]["workspace_path"],
        "scope_directory": str(Path(path).resolve().parent / "sources"),
        "source_manifest_sha256": labels["scope"]["source_manifest_sha256"],
        "source_files": labels["source_files"],
    }
    questions = [
        {
            "target_id": target["target_id"],
            "name": target["declaration"]["name"],
            "path": target["declaration"]["path"],
            "declaration_line": target["declaration"]["line"],
            "direction": target["direction"],
            "depth": target["depth"],
        }
        for target in labels["targets"]
    ]
    return metadata, questions


def _blank(characters: list[str], start: int, stop: int) -> None:
    for index in range(start, min(stop, len(characters))):
        if characters[index] not in {"\n", "\r"}:
            characters[index] = " "


def _mask_java_non_code(source: str) -> str:
    masked = list(source)
    index = 0
    while index < len(source):
        if source.startswith("//", index):
            end = source.find("\n", index + 2)
            end = len(source) if end < 0 else end
            _blank(masked, index, end)
            index = end
            continue
        if source.startswith("/*", index):
            end = source.find("*/", index + 2)
            end = len(source) if end < 0 else end + 2
            _blank(masked, index, end)
            index = end
            continue
        if source.startswith('"""', index):
            end = source.find('"""', index + 3)
            end = len(source) if end < 0 else end + 3
            _blank(masked, index, end)
            index = end
            continue
        if source[index] in {'"', "'"}:
            quote = source[index]
            cursor = index + 1
            while cursor < len(source):
                if source[cursor] == "\\":
                    cursor += 2
                    continue
                if source[cursor] == quote:
                    cursor += 1
                    break
                if source[cursor] in {"\n", "\r"}:
                    break
                cursor += 1
            _blank(masked, index, cursor)
            index = cursor
            continue
        index += 1
    return "".join(masked)


_CALL_PATTERN = re.compile(r"(?<![\w$])([A-Za-z_$][\w$]*)\s*\(")
_CONTROL_WORDS = {
    "if",
    "for",
    "while",
    "switch",
    "catch",
    "synchronized",
    "return",
    "throw",
    "new",
    "super",
    "this",
}


def extract_call_occurrences(source: str, declaration_line: int) -> list[dict[str, Any]]:
    """从 Java 块体方法提取词法调用；注释和字符串保持偏移地被遮蔽。"""
    lines = source.splitlines(keepends=True)
    if declaration_line < 1 or declaration_line > len(lines):
        raise ValueError("declaration_line exceeds source line count")
    start = sum(len(line) for line in lines[: declaration_line - 1])
    masked = _mask_java_non_code(source)
    opening = masked.find("{", start)
    if opening < 0:
        raise ValueError("target must have a block body")
    depth = 0
    closing = -1
    for index in range(opening, len(masked)):
        if masked[index] == "{":
            depth += 1
        elif masked[index] == "}":
            depth -= 1
            if depth == 0:
                closing = index
                break
    if closing < 0:
        raise ValueError("target block body is not closed")
    occurrences = []
    for match in _CALL_PATTERN.finditer(masked, opening + 1, closing):
        name = match.group(1)
        if name in _CONTROL_WORDS:
            continue
        absolute = match.start(1)
        line_number = source.count("\n", 0, absolute) + 1
        occurrences.append(
            {
                "callee_name": name,
                "line": line_number,
                "column": absolute - source.rfind("\n", 0, absolute),
                "expression": source.splitlines()[line_number - 1].strip(),
            }
        )
    return occurrences


def declaration_candidates_from_text(matches, name: str) -> list[dict[str, Any]]:
    modifiers = r"(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|strictfp)\s+)*"
    pattern = re.compile(
        r"^\s*" + modifiers + r"(?:<[^>]+>\s*)?(?:[\w$.<>\[\],?]+\s+)+" + re.escape(name) + r"\s*\("
    )
    return [
        {"path": match["path"], "line": match["line"], "name": name, "source": "text_declaration"}
        for match in matches
        if pattern.search(_mask_java_non_code(match["excerpt"]))
    ]


def declaration_candidates_from_symbols(response, default_path=None, source="builtin_symbol"):
    navigation = response.get("navigation", {})
    columns = navigation.get("cols", [])
    candidates = []
    for values in navigation.get("rows", []):
        row = dict(zip(columns, values))
        path = row.get("file", default_path)
        if not path or "lines" not in row:
            continue
        candidates.append(
            {
                "path": path,
                "line": int(str(row["lines"]).split("-", 1)[0]),
                "name": row["name"],
                "qn": row["qn"],
                "source": source,
            }
        )
    return candidates


def call_candidates_from_trace(response, question, target_qn):
    navigation = response.get("navigation", {})
    scan = navigation.get("scan", {})
    incomplete = bool(scan.get("limited") or scan.get("parse_errors"))
    candidates = []
    inbound = question["direction"] == "inbound"
    sites = navigation.get("locations" if inbound else "callees", [])
    for site in sites:
        if inbound:
            declarations = [
                {
                    "path": question["path"],
                    "line": question["declaration_line"],
                    "name": question["name"],
                    "qn": target_qn,
                    "source": "builtin_trace",
                }
            ]
            caller_declaration = {
                "path": site["path"],
                "line": site["start_line"],
                "name": site["name"],
                "qn": site["qualified_name"],
            }
            callee_name = question["name"]
        else:
            declarations = [
                {
                    "path": site["path"],
                    "line": site["start_line"],
                    "name": site["name"],
                    "qn": site["qualified_name"],
                    "source": "builtin_trace",
                }
            ]
            caller_declaration = None
            callee_name = site["name"]
        resolution = (
            "virtual_candidate"
            if site.get("dispatch") == "virtual_candidate"
            else site.get("resolution") or "deterministic"
        )
        candidate = {
            "call_site": {
                "path": site.get("caller_path") or site["path"],
                "line": site["call_line"],
            },
            "callee_name": callee_name,
            "direction": question["direction"],
            "hop": site.get("hop", 1),
            "declaration_candidates": declarations,
            "resolution": resolution,
            "dispatch": site.get("dispatch"),
            "scan_incomplete": incomplete,
            "source": "builtin_trace",
        }
        if caller_declaration:
            candidate["caller_declaration"] = caller_declaration
        candidates.append(candidate)
    return candidates


class ToolLedger:
    """单题单方法的工具、回读、失败、token 和耗时账本。"""

    def __init__(self, method, target_id, budget: EvalBudget, counter: TokenCounter):
        import time

        self.method = method
        self.target_id = target_id
        self.budget = budget
        self.counter = counter
        self.started = time.perf_counter()
        self.tool_calls = []
        self.read_receipts = []
        self.failures = []
        self.stop_reason = None

    def _budget_stop(self, tool, reason):
        self.stop_reason = reason
        self.failures.append({"tool": tool, "type": "budget_exhausted", "message": reason})

    async def call(self, tool, arguments, operation, *, read=False, evidence_line=None):
        import time

        if self.stop_reason:
            return None
        if len(self.tool_calls) >= self.budget.max_tool_calls:
            self._budget_stop(tool, "tool_call_budget_exhausted")
            return None
        if read and len(self.read_receipts) >= self.budget.max_read_pages:
            self._budget_stop(tool, "read_page_budget_exhausted")
            return None
        if time.perf_counter() - self.started >= self.budget.max_seconds:
            self._budget_stop(tool, "time_budget_exhausted")
            return None
        request = {"tool": tool, "arguments": _json_value(arguments)}
        request_tokens = self.counter.count(canonical_json(request))
        began = time.perf_counter()
        record = {"request": request, "request_tokens": request_tokens}
        try:
            response = await operation()
        except Exception as error:  # noqa: BLE001 - 原始记录必须保留工具失败
            record.update(
                elapsed_ms=round((time.perf_counter() - began) * 1000, 3),
                response_tokens=0,
                error={"type": type(error).__name__, "message": str(error)},
            )
            self.tool_calls.append(record)
            self.failures.append({"tool": tool, "type": type(error).__name__, "message": str(error)})
            return None
        record.update(
            response=_json_value(response),
            elapsed_ms=round((time.perf_counter() - began) * 1000, 3),
            response_tokens=self.counter.count(canonical_json(response)),
        )
        self.tool_calls.append(record)
        if read:
            value = response.model_dump() if hasattr(response, "model_dump") else response
            for page in [value, *value.get("additional_pages", [])]:
                delivered = not page["truncated"]
                if evidence_line is not None:
                    delivered = delivered and page["start_line"] <= evidence_line <= page["end_line"]
                self.read_receipts.append(
                    {
                        "path": page["path"],
                        "start_line": page["start_line"],
                        "end_line": page["end_line"],
                        "truncated": page["truncated"],
                        "delivered": delivered,
                        "content_sha256": hashlib.sha256(page["content"].encode()).hexdigest(),
                        "tool_call_index": len(self.tool_calls) - 1,
                    }
                )
        if self.cost()["total_tokens"] > self.budget.max_tokens:
            self._budget_stop(tool, "token_budget_exhausted")
        return response

    def cost(self):
        import time

        request = sum(call["request_tokens"] for call in self.tool_calls)
        response = sum(call["response_tokens"] for call in self.tool_calls)
        return {
            "tool_call_count": len(self.tool_calls),
            "retrieval_call_count": sum(
                call["request"]["tool"] != "read_project_file" for call in self.tool_calls
            ),
            "read_call_count": sum(
                call["request"]["tool"] == "read_project_file" for call in self.tool_calls
            ),
            "read_pages": len(self.read_receipts),
            "request_tokens": request,
            "response_tokens": response,
            "total_tokens": request + response,
            "call_elapsed_ms": round(sum(call["elapsed_ms"] for call in self.tool_calls), 3),
            "target_elapsed_ms": round((time.perf_counter() - self.started) * 1000, 3),
        }


def _rate(numerator, denominator):
    return numerator / denominator if denominator else None


def _validate_inputs(questions_document, raw_records):
    questions = questions_document["questions"]
    digest = hashlib.sha256(canonical_json(questions).encode()).hexdigest()
    if questions_document["questions_sha256"] != digest:
        raise ScoreError("questions_sha256 mismatch")
    expected = {question["target_id"] for question in questions}
    if set(raw_records) != {"text", "builtin"}:
        raise ScoreError("both text and builtin raw records are required")
    for method, raw in raw_records.items():
        if not raw.get("complete") or raw.get("source_unchanged") is not True:
            raise ScoreError(f"raw {method} is incomplete or source changed")
        if raw.get("labels_sha256") != questions_document["labels_sha256"]:
            raise ScoreError(f"raw {method} labels hash mismatch")
        if raw.get("questions_sha256") != digest or raw.get("method") != method:
            raise ScoreError(f"raw {method} identity mismatch")
        ids = [record["target_id"] for record in raw["targets"]]
        if len(ids) != len(expected) or set(ids) != expected:
            raise ScoreError(f"raw {method} target set mismatch")
        by_id = {record["target_id"]: record for record in raw["targets"]}
        for question in questions:
            if by_id[question["target_id"]]["question"] != question:
                raise ScoreError(f"raw {method} question payload mismatch")
    return questions


def _candidate_locations(record):
    question = record["question"]
    locations = [(question["path"], question["declaration_line"])]
    locations.extend((row["path"], row["line"]) for row in record["declaration_candidates"])
    for call in record["call_candidates"]:
        locations.append((call["call_site"]["path"], call["call_site"]["line"]))
        locations.extend((row["path"], row["line"]) for row in call["declaration_candidates"])
        if call.get("caller_declaration"):
            row = call["caller_declaration"]
            locations.append((row["path"], row["line"]))
    return list(dict.fromkeys(locations))


def _readback(receipts, records=None):
    result = {
        "attempted_pages": len(receipts),
        "delivered_pages": sum(bool(row["delivered"]) for row in receipts),
    }
    result["success_rate"] = _rate(result["delivered_pages"], result["attempted_pages"])
    if records is not None:
        required = covered = 0
        uncovered = []
        for record in records:
            for path, line in _candidate_locations(record):
                required += 1
                if any(
                    row["delivered"]
                    and row["path"] == path
                    and row["start_line"] <= line <= row["end_line"]
                    for row in record["read_receipts"]
                ):
                    covered += 1
                else:
                    uncovered.append({"target_id": record["target_id"], "path": path, "line": line})
        result.update(
            required_locations=required,
            covered_locations=covered,
            coverage_rate=_rate(covered, required),
            coverage_complete=covered == required,
            uncovered_locations=uncovered,
        )
    return result


def _sum_costs(targets):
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
        field: round(sum(record["cost"].get(field, 0) for record in targets), 3)
        if field.endswith("_ms")
        else sum(record["cost"].get(field, 0) for record in targets)
        for field in fields
    }


def _matching_calls(record, gold):
    return [
        call
        for call in record["call_candidates"]
        if call["direction"] == gold["direction"]
        and call["call_site"] == gold["call_site"]
        and call["callee_name"] == gold["callee_name"]
    ]


def score_records(labels, questions_document, raw_records, run_config=None):
    questions = _validate_inputs(questions_document, raw_records)
    if run_config is not None:
        if not run_config.get("complete") or not run_config.get("source_unchanged"):
            raise ScoreError("run config is incomplete")
        if run_config.get("questions_sha256") != questions_document["questions_sha256"]:
            raise ScoreError("run config questions hash mismatch")
    gold_by_id = {target["target_id"]: target for target in labels["targets"]}
    methods = {}
    for method, raw in raw_records.items():
        records = {record["target_id"]: record for record in raw["targets"]}
        per_category = {
            "deterministic": {"denominator": 0, "hits": 0, "per_call": {}},
            "virtual_candidates": {"denominator": 0, "hits": 0, "per_call": {}},
        }
        unresolved_per_call = {}
        target_scores = {}
        failures = []
        candidate_counts = {"declaration_candidates": 0, "call_candidates": 0, "unlabeled_calls": 0}
        declaration_hits = 0
        for question in questions:
            gold = gold_by_id[question["target_id"]]
            record = records[question["target_id"]]
            declaration = gold["declaration"]
            declaration_hits += any(
                row["path"] == declaration["path"] and row["line"] == declaration["line"]
                for row in record["declaration_candidates"]
            )
            for expected in gold["expected_calls"]:
                category_name = (
                    "virtual_candidates"
                    if expected["classification"] == "virtual_candidate"
                    else expected["classification"]
                )
                category = per_category[category_name]
                category["denominator"] += 1
                matches = _matching_calls(record, expected)
                target_declaration = expected["target_declaration"]
                declaration_matches = [
                    match
                    for match in matches
                    if any(
                        row["path"] == target_declaration["path"]
                        and row["line"] == target_declaration["line"]
                        for row in match["declaration_candidates"]
                    )
                ]
                expected_hop = expected.get("hop")
                hit = any(
                    expected_hop is None or match.get("hop") == expected_hop
                    for match in declaration_matches
                )
                category["hits"] += hit
                if hit:
                    status = "hit"
                elif declaration_matches:
                    status = "wrong_hop"
                else:
                    status = "declaration_not_matched" if matches else "not_returned"
                category["per_call"][expected["call_id"]] = status
            for expected in gold["unresolved_calls"]:
                matches = _matching_calls(record, expected)
                if not matches:
                    status = "not_returned"
                elif any(match["resolution"] in {"deterministic", "virtual_candidate"} for match in matches):
                    status = "resolved_despite_barrier"
                else:
                    status = "lexical_or_unresolved_candidate"
                unresolved_per_call[expected["call_id"]] = status
            gold_locations = {
                (item["direction"], item["call_site"]["path"], item["call_site"]["line"], item["callee_name"])
                for item in [*gold["expected_calls"], *gold["unresolved_calls"]]
            }
            candidate_counts["declaration_candidates"] += len(record["declaration_candidates"])
            candidate_counts["call_candidates"] += len(record["call_candidates"])
            candidate_counts["unlabeled_calls"] += sum(
                (
                    call["direction"],
                    call["call_site"]["path"],
                    call["call_site"]["line"],
                    call["callee_name"],
                )
                not in gold_locations
                for call in record["call_candidates"]
            )
            failures.extend(
                {"target_id": question["target_id"], **failure} for failure in record["failures"]
            )
            target_scores[question["target_id"]] = {
                "readback": _readback(record["read_receipts"], [record]),
                "stop_reason": record["stop_reason"],
                "cost": record["cost"],
                "call_candidate_count": len(record["call_candidates"]),
            }
        for category in per_category.values():
            category["misses"] = category["denominator"] - category["hits"]
            category["recall"] = _rate(category["hits"], category["denominator"])
        methods[method] = {
            "declaration": {
                "hits": declaration_hits,
                "total": len(questions),
                "rate": _rate(declaration_hits, len(questions)),
            },
            **per_category,
            "unresolved": {
                "total": len(unresolved_per_call),
                "per_call": unresolved_per_call,
                "resolved_despite_barrier": sum(
                    status == "resolved_despite_barrier" for status in unresolved_per_call.values()
                ),
            },
            "candidate_counts": candidate_counts,
            "readback": _readback(
                [row for record in raw["targets"] for row in record["read_receipts"]],
                raw["targets"],
            ),
            "cost": _sum_costs(raw["targets"]),
            "failures": failures,
            "targets": target_scores,
        }
    return {
        "schema_version": 1,
        "labels_sha256": questions_document["labels_sha256"],
        "questions_sha256": questions_document["questions_sha256"],
        "source_commit": labels["snapshot"]["resolved_commit"],
        "source_scope": labels["scope"],
        "methods": methods,
        "run": run_config,
        "limitations": [
            "同一快照曾参与 Java 开发，本结果仅为固定版本回归，不是独立 holdout",
            "确定目标和虚方法候选分别统计，不合并且不将候选算作确定命中",
            "未解析记录用于检查保守屏障，不进入确定目标召回分母",
            "token 是 canonical JSON 工具请求与响应 token，不是模型计费 token",
        ],
    }


def render_report(scores):
    lines = [
        "# Java 固定版本文本检索与内置索引配对评测",
        "",
        f"- 固定 commit：`{scores['source_commit']}`；这是开发使用过的固定回归集，不是独立 holdout。",
        "- 确定目标与虚方法候选分开统计；未解析屏障单列，不计入确定命中。",
        "",
        "| 方法 | 声明命中 | 确定目标 | 虚方法候选 | 屏障误连 | 回读覆盖 | 工具调用 | 读取页 | 总 token | 耗时和 (ms) |",
        "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ]
    for method, label in (("text", "文本检索"), ("builtin", "内置索引")):
        result = scores["methods"][method]
        direct = result["deterministic"]
        virtual = result["virtual_candidates"]
        readback = result["readback"]
        cost = result["cost"]
        lines.append(
            f"| {label} | {result['declaration']['hits']}/{result['declaration']['total']} "
            f"| {direct['hits']}/{direct['denominator']} | {virtual['hits']}/{virtual['denominator']} "
            f"| {result['unresolved']['resolved_despite_barrier']} "
            f"| {readback['covered_locations']}/{readback['required_locations']} "
            f"| {cost['tool_call_count']} | {cost['read_pages']} | {cost['total_tokens']} "
            f"| {cost['target_elapsed_ms']:.3f} |"
        )
    lines.extend(["", "## 逐调用状态", "", "| call_id | 文本 | 内置索引 |", "| --- | --- | --- |"])
    for category in ("deterministic", "virtual_candidates"):
        for call_id in scores["methods"]["builtin"][category]["per_call"]:
            lines.append(
                f"| `{call_id}` | {scores['methods']['text'][category]['per_call'][call_id]} "
                f"| {scores['methods']['builtin'][category]['per_call'][call_id]} |"
            )
    lines.extend(["", "## 未解析屏障", "", "| call_id | 文本 | 内置索引 |", "| --- | --- | --- |"])
    for call_id, status in scores["methods"]["builtin"]["unresolved"]["per_call"].items():
        lines.append(
            f"| `{call_id}` | {scores['methods']['text']['unresolved']['per_call'][call_id]} | {status} |"
        )
    lines.extend(["", "## 限制", ""])
    lines.extend(f"- {item}" for item in scores["limitations"])
    return "\n".join(lines) + "\n"
