"""Single-file AST symbol menu and URL literals via direct Tree-sitter parses.

Outline/navigation metadata only (method/function names and exact line spans plus
string URL literals). Unlike strict call-graph indexing, a local syntax error or
preprocessor construct never discards the whole file's methods.
"""

from __future__ import annotations

import re
from typing import Any
from collections.abc import Callable

from tree_sitter import Node, Parser

from .builtin_index import BUILTIN_EXTENSIONS, _definitions, _objc_selector
from .import_callers import (
    ARKTS_LANGUAGE,
    JAVA_LANGUAGE,
    KOTLIN_LANGUAGE,
    LANGUAGE,
    OBJC_LANGUAGE,
    SWIFT_LANGUAGE,
)
from .inspector import ProjectInspector

_URL_RE = re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s\"'\\<>\]\)、，。]+")
_MAX_PATHS = 60
_MAX_SYMBOLS_PER_FILE = 120
_MAX_URLS_PER_FILE = 40
_MAX_FILE_BYTES = 900_000
_STRING_NODE_TYPES = {
    "string",
    "string_literal",
    "string_literal_expr",
    "quoted_string",
}


def _collect_urls(root: Node) -> list[dict[str, Any]]:
    urls: list[dict[str, Any]] = []
    seen: set[tuple[str, int]] = set()
    stack = [root]
    while stack and len(urls) < _MAX_URLS_PER_FILE:
        node = stack.pop()
        if node.type in _STRING_NODE_TYPES and node.text:
            raw = node.text.decode("utf-8", errors="replace")
            if len(raw) <= 600:
                for match in _URL_RE.finditer(raw):
                    value = match.group(0).rstrip(".,;)")
                    key = (value, node.start_point.row + 1)
                    if value and key not in seen:
                        seen.add(key)
                        urls.append({"url": value, "line": node.start_point.row + 1})
        stack.extend(reversed(node.named_children))
    urls.sort(key=lambda item: item["line"])
    return urls


def _node_name(node: Node) -> str:
    field = node.child_by_field_name("name")
    if field is not None and field.text:
        return field.text.decode("utf-8", errors="replace")
    return ""


def _objc_method_name(node: Node) -> str:
    sign = "+" if node.children and node.children[0].text == b"+" else "-"
    return sign + _objc_selector(node)


def _walk_outline(
    root: Node,
    *,
    method_types: set[str],
    owner_types: set[str],
    name_fn: Callable[[Node], str],
    owner_name_fn: Callable[[Node], str] = _node_name,
) -> list[dict[str, Any]]:
    out: list[dict[str, Any]] = []
    seen: set[tuple[str, int, int]] = set()
    stack: list[tuple[Node, str]] = [(root, "")]
    while stack and len(out) < _MAX_SYMBOLS_PER_FILE:
        node, owner = stack.pop()
        current_owner = (owner_name_fn(node) or owner) if node.type in owner_types else owner
        if node.type in method_types:
            name = name_fn(node).strip()
            start, end = node.start_point.row + 1, node.end_point.row + 1
            if name and end >= start and end - start + 1 <= 4000:
                key = (f"{current_owner}.{name}", start, end)
                if key not in seen:
                    seen.add(key)
                    out.append(
                        {
                            "name": name,
                            "owner": current_owner,
                            "kind": "method" if current_owner else "function",
                            "start_line": start,
                            "end_line": end,
                            "lines": end - start + 1,
                        }
                    )
            continue
        for child in reversed(node.named_children):
            stack.append((child, current_owner))
    out.sort(key=lambda s: (s["start_line"], s["name"]))
    return out


def _ts_symbols(root: Node, safe_rel: str) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    symbols: list[dict[str, Any]] = []
    fields: list[dict[str, Any]] = []
    try:
        definitions = _definitions(root, safe_rel, "symbol-menu")
    except Exception:
        definitions = []
    for item in definitions:
        try:
            symbol = item[0] if isinstance(item, tuple) else item
            start, end = int(symbol.start), int(symbol.end)
            if getattr(symbol, "initializer", False):
                if 1 <= end - start + 1 <= 20 and len(fields) < 30:
                    fields.append({"name": str(symbol.name), "start_line": start, "end_line": end})
                continue
            if end < start or end - start + 1 > 4000:
                continue
            owner = str(symbol.owner or "")
            symbols.append(
                {
                    "name": str(symbol.name),
                    "owner": owner,
                    "kind": "method" if owner and not symbol.namespace else "function",
                    "start_line": start,
                    "end_line": end,
                    "lines": end - start + 1,
                }
            )
            if len(symbols) >= _MAX_SYMBOLS_PER_FILE:
                break
        except Exception:
            continue
    if not symbols:
        symbols = _walk_outline(
            root,
            method_types={"method_definition", "function_declaration"},
            owner_types={"class_declaration"},
            name_fn=_node_name,
        )
    symbols.sort(key=lambda s: (s["start_line"], s["name"]))
    fields.sort(key=lambda f: f["start_line"])
    return symbols[:_MAX_SYMBOLS_PER_FILE], fields


def _parsers() -> dict[str, Parser]:
    return {
        "ts": Parser(LANGUAGE),
        "ets": Parser(ARKTS_LANGUAGE) if ARKTS_LANGUAGE is not None else Parser(LANGUAGE),
        "kotlin": Parser(KOTLIN_LANGUAGE),
        "java": Parser(JAVA_LANGUAGE),
        "objc": Parser(OBJC_LANGUAGE),
        "swift": Parser(SWIFT_LANGUAGE),
    }


def _lang_key(rel: str) -> str:
    if rel.endswith(".ets"):
        return "ets"
    if rel.endswith((".kt", ".kts")):
        return "kotlin"
    if rel.endswith(".java"):
        return "java"
    if rel.endswith((".m", ".mm")):
        return "objc"
    if rel.endswith(".swift"):
        return "swift"
    return "ts"


def _extract_symbols(
    root: Node, safe_rel: str, lang: str
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    if lang in ("ts", "ets"):
        return _ts_symbols(root, safe_rel)
    if lang == "kotlin":
        return _walk_outline(
            root,
            method_types={"function_declaration"},
            owner_types={"class_declaration", "object_declaration", "interface_declaration"},
            name_fn=_node_name,
        ), []
    if lang == "java":
        return _walk_outline(
            root,
            method_types={"method_declaration", "constructor_declaration"},
            owner_types={
                "class_declaration",
                "interface_declaration",
                "enum_declaration",
                "record_declaration",
            },
            name_fn=_node_name,
        ), []
    if lang == "objc":
        return _walk_outline(
            root,
            method_types={"method_definition"},
            owner_types={"class_implementation", "class_interface"},
            name_fn=_objc_method_name,
            owner_name_fn=lambda n: next(
                (
                    c.text.decode("utf-8", errors="replace")
                    for c in n.named_children
                    if c.type == "identifier"
                ),
                "",
            ),
        ), []
    return _walk_outline(
        root,
        method_types={"function_declaration", "init_declaration"},
        owner_types={"class_declaration", "protocol_declaration"},
        name_fn=_node_name,
        owner_name_fn=lambda n: (
            _node_name(n)
            or next(
                (
                    c.text.decode("utf-8", errors="replace")
                    for c in n.named_children
                    if c.type in ("simple_identifier", "type_identifier")
                ),
                "",
            )
        ),
    ), []


def build_symbol_menu(inspector: ProjectInspector, relative_paths: list[str]) -> dict[str, Any]:
    if not isinstance(relative_paths, list) or not relative_paths:
        raise ValueError("relative_paths must be a non-empty list")
    if len(relative_paths) > _MAX_PATHS:
        raise ValueError(f"relative_paths is limited to {_MAX_PATHS} paths per call")

    parsers = _parsers()
    files: list[dict[str, Any]] = []
    for raw in relative_paths:
        if not isinstance(raw, str) or not raw.strip():
            continue
        rel = raw.strip()
        entry: dict[str, Any] = {
            "relative_path": rel,
            "symbols": [],
            "fields": [],
            "route_urls": [],
        }
        try:
            safe_rel = inspector.validate_project_text_file(rel)
            if not safe_rel.endswith(BUILTIN_EXTENSIONS):
                entry["outline_degraded"] = True
                entry["degraded_reason"] = "unsupported_extension"
                files.append(entry)
                continue
            full = inspector.root / safe_rel
            size = full.stat().st_size
            if size > _MAX_FILE_BYTES:
                entry["outline_degraded"] = True
                entry["degraded_reason"] = "file_too_large"
                files.append(entry)
                continue
            data = full.read_bytes()
            lang = _lang_key(safe_rel)
            root = parsers[lang].parse(data).root_node
            symbols, fields = _extract_symbols(root, safe_rel, lang)
            entry["route_urls"] = _collect_urls(root)
            entry["symbols"] = symbols
            entry["fields"] = fields
            entry["parse_errors"] = 1 if root.has_error else 0
            entry["outline_degraded"] = not symbols
            files.append(entry)
        except Exception as error:
            entry["outline_degraded"] = True
            entry["degraded_reason"] = "read_or_parse_failed"
            entry["error_type"] = type(error).__name__
            files.append(entry)

    return {"files": files, "count": len(files)}
