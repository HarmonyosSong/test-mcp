"""Kotlin r2 配对评测的共享工具。

检索阶段只使用本模块投影出的无答案问题。评分器在原始结果落盘后另行读取完整标注。
"""

from __future__ import annotations

import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import tiktoken

APPROVED_LABELS_SHA256 = "d833c01b5d3ab75726bc392e77fd5370715cb065cf93eb2f57ffa2099b8759a7"
EXPECTED_SOURCE_COMMIT = "f604488268683e40fbed8d25c697969d6f8af3a2"


class ScoreError(ValueError):
    """冻结输入或机器结果不满足评测协议。"""


@dataclass(frozen=True)
class EvalBudget:
    max_tool_calls: int = 16
    max_read_pages: int = 12
    max_tokens: int = 30_000
    max_seconds: int = 60


class TokenCounter:
    encoding_name = "o200k_base"

    def __init__(self) -> None:
        self._encoding = tiktoken.get_encoding(self.encoding_name)

    def count(self, text: str) -> int:
        return len(self._encoding.encode(text, disallowed_special=()))


def load_approved_questions(labels_path: str | Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """校验已审核 r2，返回不含调用答案的来源元数据与检索问题。"""
    path = Path(labels_path)
    raw = path.read_bytes()
    digest = hashlib.sha256(raw).hexdigest()
    if digest != APPROVED_LABELS_SHA256:
        raise ScoreError(
            f"approved labels SHA-256 mismatch: expected {APPROVED_LABELS_SHA256}, got {digest}"
        )
    labels = json.loads(raw)
    if labels.get("schema_version") != 2:
        raise ScoreError("approved labels must use schema_version 2")
    snapshot = labels["snapshot"]
    if snapshot["resolved_commit"] != EXPECTED_SOURCE_COMMIT:
        raise ScoreError("source commit does not match the approved Kotlin r2 snapshot")
    source_files = labels["source_files"]
    if len(source_files) != 15:
        raise ScoreError("Kotlin r2 scope must contain exactly 15 source files")
    known_paths = {item["path"] for item in source_files}
    questions = []
    for target in labels["targets"]:
        declaration = target["declaration"]
        if declaration["path"] not in known_paths:
            raise ScoreError(f"target declaration is outside the 15-file scope: {target['target_id']}")
        questions.append(
            {
                "target_id": target["target_id"],
                "name": declaration["name"],
                "path": declaration["path"],
                "declaration_line": declaration["line"],
            }
        )
    if len(questions) != 6:
        raise ScoreError("Kotlin r2 must contain exactly six targets")
    metadata = {
        "labels_sha256": digest,
        "source_commit": snapshot["resolved_commit"],
        "workspace_path": snapshot["workspace_path"],
        "scope_directory": labels["scope"]["directory"],
        "source_manifest_sha256": labels["scope"]["source_manifest_sha256"],
        "source_files": [
            {
                "path": item["path"],
                "sha256": item["sha256"],
                "line_count": item["line_count"],
            }
            for item in source_files
        ],
    }
    return metadata, questions


def _blank(characters: list[str], start: int, stop: int) -> None:
    for index in range(start, min(stop, len(characters))):
        if characters[index] not in {"\n", "\r"}:
            characters[index] = " "


def _mask_kotlin_non_code(source: str) -> str:
    """遮蔽注释和字符串但保持偏移、花括号结构与换行可用于词法扫描。"""
    masked = list(source)
    length = len(source)
    index = 0
    while index < length:
        if source.startswith("//", index):
            end = source.find("\n", index + 2)
            end = length if end < 0 else end
            _blank(masked, index, end)
            index = end
            continue
        if source.startswith("/*", index):
            depth = 1
            cursor = index + 2
            while cursor < length and depth:
                if source.startswith("/*", cursor):
                    depth += 1
                    cursor += 2
                elif source.startswith("*/", cursor):
                    depth -= 1
                    cursor += 2
                else:
                    cursor += 1
            _blank(masked, index, cursor)
            index = cursor
            continue
        if source.startswith('"""', index):
            end = source.find('"""', index + 3)
            end = length if end < 0 else end + 3
            _blank(masked, index, end)
            index = end
            continue
        if source[index] in {'"', "'"}:
            quote = source[index]
            cursor = index + 1
            while cursor < length:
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


_CALL_PATTERN = re.compile(r"(?<![\w$])([A-Za-z_][A-Za-z0-9_]*)\s*(?:\(|\{)")
_CONTROL_WORDS = {
    "if",
    "for",
    "while",
    "when",
    "catch",
    "switch",
    "return",
    "throw",
    "super",
    "this",
}


def extract_call_occurrences(source: str, declaration_line: int) -> list[dict[str, Any]]:
    """从单个块体函数中提取显式 `name(` 与尾随 lambda 调用，不读取评测答案。"""
    if declaration_line < 1:
        raise ValueError("declaration_line must be positive")
    lines = source.splitlines(keepends=True)
    if declaration_line > len(lines):
        raise ValueError("declaration_line exceeds source line count")
    start = sum(len(line) for line in lines[: declaration_line - 1])
    masked = _mask_kotlin_non_code(source)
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
    masked_body = masked[opening + 1 : closing]
    occurrences = []
    for match in _CALL_PATTERN.finditer(masked_body):
        name = match.group(1)
        if name in _CONTROL_WORDS:
            continue
        absolute = opening + 1 + match.start(1)
        line_number = source.count("\n", 0, absolute) + 1
        source_line = source.splitlines()[line_number - 1]
        occurrences.append(
            {
                "callee_name": name,
                "line": line_number,
                "column": absolute - source.rfind("\n", 0, absolute),
                "expression": source_line.strip(),
            }
        )
    return occurrences


def canonical_json(value: Any) -> str:
    if hasattr(value, "model_dump"):
        value = value.model_dump()
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), default=str)


def _json_value(value: Any) -> Any:
    return json.loads(canonical_json(value))


def declaration_candidates_from_text(matches: list[dict[str, Any]], name: str) -> list[dict[str, Any]]:
    modifiers = (
        r"(?:(?:public|private|protected|internal|override|open|final|abstract|suspend|inline|operator|infix|external|tailrec)\s+)*"
    )
    pattern = re.compile(r"^\s*" + modifiers + r"fun\s+(?:<[^>]+>\s*)?" + re.escape(name) + r"\s*\(")
    candidates = []
    for match in matches:
        excerpt = match["excerpt"]
        if not pattern.search(excerpt):
            continue
        candidates.append(
            {
                "path": match["path"],
                "line": match["line"],
                "name": name,
                "source": "text_declaration",
            }
        )
    return candidates


def declaration_candidates_from_symbols(
    response: dict[str, Any], default_path: str | None = None, source: str = "builtin_symbol"
) -> list[dict[str, Any]]:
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


def call_candidates_from_trace(
    response: dict[str, Any], question: dict[str, Any]
) -> list[dict[str, Any]]:
    navigation = response.get("navigation", {})
    incomplete = navigation.get("callee_page", {}).get("scan_incomplete", False)
    candidates = []
    for site in navigation.get("callees", []):
        candidates.append(
            {
                "call_site": {
                    "path": site.get("caller_path") or question["path"],
                    "line": site["call_line"],
                },
                "callee_name": site["name"],
                "declaration_candidates": [
                    {
                        "path": site["path"],
                        "line": site["start_line"],
                        "name": site["name"],
                        "qn": site["qualified_name"],
                        "source": "builtin_trace",
                    }
                ],
                "resolution": site.get("resolution", "candidate"),
                "scan_incomplete": incomplete,
                "source": "builtin_trace",
            }
        )
    return candidates


class ToolLedger:
    """单题单方法的原始调用、失败、读取页与确定性 Token 成本账本。"""

    def __init__(self, method: str, target_id: str, budget: EvalBudget, counter: TokenCounter) -> None:
        import time

        self.method = method
        self.target_id = target_id
        self.budget = budget
        self.counter = counter
        self.started = time.perf_counter()
        self.tool_calls: list[dict[str, Any]] = []
        self.read_receipts: list[dict[str, Any]] = []
        self.failures: list[dict[str, str]] = []
        self.stop_reason: str | None = None

    def _budget_stop(self, tool: str, reason: str) -> None:
        self.stop_reason = reason
        self.failures.append({"tool": tool, "type": "budget_exhausted", "message": reason})

    async def call(
        self,
        tool: str,
        arguments: dict[str, Any],
        operation: Any,
        *,
        read: bool = False,
        evidence_line: int | None = None,
    ) -> Any:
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
        record: dict[str, Any] = {"request": request, "request_tokens": request_tokens}
        try:
            response = await operation()
        except Exception as error:  # noqa: BLE001  # 工具异常必须全部留在原始记录
            record.update(
                elapsed_ms=round((time.perf_counter() - began) * 1000, 3),
                response_tokens=0,
                error={"type": type(error).__name__, "message": str(error)},
            )
            self.tool_calls.append(record)
            self.failures.append({"tool": tool, "type": type(error).__name__, "message": str(error)})
            return None
        response_text = canonical_json(response)
        response_tokens = self.counter.count(response_text)
        record.update(
            response=_json_value(response),
            elapsed_ms=round((time.perf_counter() - began) * 1000, 3),
            response_tokens=response_tokens,
        )
        self.tool_calls.append(record)
        if read:
            value = response.model_dump() if hasattr(response, "model_dump") else response
            pages = [value, *value.get("additional_pages", [])]
            for page in pages:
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
                        "content_sha256": hashlib.sha256(page["content"].encode("utf-8")).hexdigest(),
                        "tool_call_index": len(self.tool_calls) - 1,
                    }
                )
        if self.cost()["total_tokens"] > self.budget.max_tokens:
            self._budget_stop(tool, "token_budget_exhausted")
        return response

    def cost(self) -> dict[str, Any]:
        import time

        request_tokens = sum(call["request_tokens"] for call in self.tool_calls)
        response_tokens = sum(call["response_tokens"] for call in self.tool_calls)
        return {
            "tool_call_count": len(self.tool_calls),
            "retrieval_call_count": sum(
                call["request"]["tool"] != "read_project_file" for call in self.tool_calls
            ),
            "read_call_count": sum(
                call["request"]["tool"] == "read_project_file" for call in self.tool_calls
            ),
            "read_pages": len(self.read_receipts),
            "request_tokens": request_tokens,
            "response_tokens": response_tokens,
            "total_tokens": request_tokens + response_tokens,
            "call_elapsed_ms": round(sum(call["elapsed_ms"] for call in self.tool_calls), 3),
            "target_elapsed_ms": round((time.perf_counter() - self.started) * 1000, 3),
        }
