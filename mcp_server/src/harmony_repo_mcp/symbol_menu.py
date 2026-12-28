"""Single-file AST symbol menu and URL literals via existing Tree-sitter parsers.

Pure navigation metadata (no source bodies): methods/functions with exact 1-based
line spans plus string URL literals (used to cross-check ontology page routes).
Never requires the optional external code graph backend.
"""
from __future__ import annotations

import re
from typing import Any

from tree_sitter import Node

from .builtin_index import BUILTIN_EXTENSIONS, _definitions
from .import_callers import snapshot_parser
from .inspector import ProjectInspector

_URL_RE = re.compile(r"\b[a-zA-Z][a-zA-Z0-9+.-]*://[^\s\"'\\<>\]\)、，。]+")
_MAX_PATHS = 60
_MAX_SYMBOLS_PER_FILE = 120
_MAX_URLS_PER_FILE = 40
_MAX_FILE_BYTES = 900_000
_STRING_NODE_TYPES = {"string", "string_literal", "string_literal_expr", "quoted_string"}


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


def build_symbol_menu(inspector: ProjectInspector, relative_paths: list[str]) -> dict[str, Any]:
    if not isinstance(relative_paths, list) or not relative_paths:
        raise ValueError("relative_paths must be a non-empty list")
    if len(relative_paths) > _MAX_PATHS:
        raise ValueError(f"relative_paths is limited to {_MAX_PATHS} paths per call")

    files: list[dict[str, Any]] = []
    for raw in relative_paths:
        if not isinstance(raw, str) or not raw.strip():
            continue
        rel = raw.strip()
        entry: dict[str, Any] = {
            "relative_path": rel, "symbols": [], "fields": [], "route_urls": [],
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
            report, parse = snapshot_parser({safe_rel: data}, recover_styles=True)
            root = parse(safe_rel)
            symbols: list[dict[str, Any]] = []
            fields: list[dict[str, Any]] = []
            if root is not None:
                try:
                    definitions = _definitions(root, safe_rel, "symbol-menu")
                except Exception:
                    definitions = []
                for item in definitions:
                    symbol = item[0] if isinstance(item, tuple) else item
                    if getattr(symbol, "initializer", False):
                        fstart, fend = int(symbol.start), int(symbol.end)
                        if fend >= fstart and fend - fstart + 1 <= 20 and len(fields) < 30:
                            fields.append(
                                {"name": str(symbol.name), "start_line": fstart, "end_line": fend}
                            )
                        continue
                    kind = "method" if symbol.owner and not symbol.namespace else "function"
                    start, end = int(symbol.start), int(symbol.end)
                    if end < start or end - start + 1 > 4000:
                        continue
                    symbols.append(
                        {
                            "name": str(symbol.name),
                            "owner": str(symbol.owner or ""),
                            "kind": kind,
                            "start_line": start,
                            "end_line": end,
                            "lines": end - start + 1,
                        }
                    )
                    if len(symbols) >= _MAX_SYMBOLS_PER_FILE:
                        break
                entry["route_urls"] = _collect_urls(root)
            symbols.sort(key=lambda s: (s["start_line"], s["name"]))
            fields.sort(key=lambda f: f["start_line"])
            entry["symbols"] = symbols
            entry["fields"] = fields
            parse_errors = int(report.get("parse_errors", 0))
            entry["parse_errors"] = parse_errors
            entry["outline_degraded"] = root is None or (not symbols and parse_errors > 0)
            files.append(entry)
        except Exception as error:
            entry["outline_degraded"] = True
            entry["degraded_reason"] = "read_or_parse_failed"
            entry["error_type"] = type(error).__name__
            files.append(entry)

    return {"files": files, "count": len(files)}
