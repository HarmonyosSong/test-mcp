from __future__ import annotations

import asyncio
import copy
import hashlib
import json
import os
import re
import shlex
import shutil
import signal
import stat
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any

import anyio

from .code_index_stdio import MAX_PROCESS_OUTPUT_BYTES, CodeIndexUnavailable, IndexWorker
from .inspector import ProjectInspector

MAX_INDEX_OUTPUT_CHARS = 16_000
MAX_INDEX_FILES = 50_000
MAX_INDEX_BYTES = 256_000_000
USE_DIRECTORY_FDS = (
    hasattr(os, "fwalk")
    and hasattr(os, "O_NOFOLLOW")
    and hasattr(os, "O_NONBLOCK")
    and os.open in os.supports_dir_fd
    and os.stat in os.supports_dir_fd
    and os.stat in os.supports_follow_symlinks
)
INDEX_EXCLUDED_DIRS = {
    ".venv",
    "venv",
    "Pods",
    "Carthage",
    ".gradle",
    ".build",
    "DerivedData",
    "vendor",
    ".next",
    "coverage",
    ".cxx",
}
CODE_EXTENSIONS = {
    ".ets",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".py",
    ".swift",
    ".m",
    ".mm",
    ".h",
    ".hpp",
    ".c",
    ".cc",
    ".cpp",
    ".java",
    ".kt",
    ".kts",
}
NAVIGATION_BOUNDARY = (
    "Static navigation only, not observed evidence. Read the same snapshot with "
    "read_project_file before citing source. Empty results do not exclude dynamic calls."
)


class CodeIndexBackend:
    """Snapshot-scoped navigation via Tree-sitter or a private CBM adapter.

    For CBM, index a copy of allowed code, not the authorized repository itself. The copy
    excludes symlinks, dependencies, binaries and generated directories. Its
    identity includes source bytes, original root, engine build and adapter mode.
    """

    def __init__(self, inspector: ProjectInspector) -> None:
        self.inspector = inspector
        self.workspace = inspector.root
        command_text = os.environ.get("HARMONY_AGENT_CODE_INDEX_COMMAND", "").strip()
        self.mode = os.environ.get("HARMONY_AGENT_CODE_INDEX_MODE", "fast").strip() or "fast"
        if self.mode == "builtin":
            command_text = ""
        self._configured = bool(command_text) or self.mode == "builtin"
        self._builtin = None
        self._traces: dict[tuple, dict] = {}
        # Treat an existing absolute path with spaces as one executable.
        try:
            self.command = (
                (
                    (command_text,)
                    if Path(command_text).is_file()
                    else tuple(shlex.split(command_text))
                )
                if command_text
                else ()
            )
        except (ValueError, OSError):
            self.command = ()
        cache = os.environ.get("HARMONY_AGENT_CODE_INDEX_CACHE", "").strip()
        self.cache_dir = Path(cache or ".data/codebase-memory").expanduser().resolve()
        try:
            self.timeout_seconds = max(
                5, min(int(os.environ.get("HARMONY_AGENT_CODE_INDEX_TIMEOUT_SECONDS", "90")), 600)
            )
        except ValueError:
            self.timeout_seconds = 90
        self.transport = os.environ.get("HARMONY_AGENT_CODE_INDEX_TRANSPORT", "stdio").strip()
        self._worker = IndexWorker()
        self._lock = asyncio.Lock()
        self._fingerprint: str | None = None
        self._engine_identity: str | None = None
        self.project_name = ""
        self._source_dir: Path | None = None
        self._coverage: dict[str, Any] = {}
        self._outline_files: dict[str, dict[str, tuple[str, str | None]]] = {}

    @property
    def configured(self) -> bool:
        return self._configured

    async def aclose(self) -> None:
        async with self._lock:
            await self._worker.close()
            self._builtin = None
            self._traces.clear()

    async def search_symbols(
        self,
        query: str,
        *,
        file_pattern: str = "**/*",
        limit: int = 20,
        allowed_files: list[str] | None = None,
    ) -> dict[str, Any]:
        if not query.strip() or len(query) > 300:
            raise ValueError("query must contain 1–300 characters")
        if (
            not file_pattern.strip()
            or len(file_pattern) > 300
            or Path(file_pattern).is_absolute()
            or ".." in Path(file_pattern).parts
        ):
            raise ValueError("file_pattern must be a bounded relative glob")
        arguments: dict[str, Any] = {
            "query": query.strip(),
            "file_pattern": file_pattern,
            "limit": max(1, min(limit, 50)),
            "format": "json",
            "max_output_tokens": 3000,
        }
        if allowed_files is not None:
            if len(allowed_files) > 1024:
                raise ValueError("allowed_files is limited to 1024 paths")
            normalized: list[str] = []
            for value in allowed_files:
                if not isinstance(value, str) or not value.strip():
                    raise ValueError("allowed_files must contain relative path strings")
                path = value.strip().replace("\\", "/").removeprefix("./")
                if path.startswith("/") or ".." in Path(path).parts or len(path) > 400:
                    raise ValueError("allowed_files must be bounded relative paths")
                normalized.append(path)
            arguments["allowed_files"] = sorted(set(normalized))
        return await self._query("search_graph", arguments)

    async def file_outline(self, relative_path: str, *, limit: int = 100) -> dict[str, Any]:
        if Path(relative_path).is_absolute() or ".." in Path(relative_path).parts:
            raise ValueError("relative_path must stay inside the authorized snapshot")
        path = self.inspector.validate_project_text_file(relative_path)
        if Path(path).suffix.lower() not in CODE_EXTENSIONS:
            raise ValueError("file type is not supported by code navigation")
        return await self._query(
            "get_file_outline",
            {
                "file_path": path,
                "limit": max(1, min(limit, 100)),
                "format": "json",
            },
        )

    async def trace(
        self,
        function_name: str,
        *,
        direction: str = "inbound",
        depth: int = 1,
        limit: int = 20,
        preferred_caller: str | None = None,
        caller_cursor: str | None = None,
        callee_cursor: str | None = None,
        expand_components: bool = False,
    ) -> dict[str, Any]:
        if not function_name.strip() or len(function_name) > 300:
            raise ValueError("function_name must contain 1–300 characters")
        if direction not in {"inbound", "outbound", "both"} or not 1 <= depth <= 5:
            raise ValueError("direction must be inbound/outbound/both and depth between 1 and 5")
        if expand_components and (self.mode != "builtin" or direction != "inbound" or depth != 2):
            raise ValueError("expand_components requires builtin inbound depth 2")
        if caller_cursor is not None and (
            self.mode != "builtin"
            or direction != "inbound"
            or not re.fullmatch(r"[a-f0-9]{32}", caller_cursor)
        ):
            raise ValueError("caller_cursor requires a builtin inbound continuation")
        if callee_cursor is not None and (
            self.mode != "builtin"
            or direction != "outbound"
            or not re.fullmatch(r"[a-f0-9]{32}", callee_cursor)
        ):
            raise ValueError("callee_cursor requires a builtin outbound continuation")
        if preferred_caller is not None and (
            self.mode != "builtin"
            or direction == "outbound"
            or not preferred_caller.endswith(
                (".ets", ".ts", ".kt", ".kts", ".swift", ".java", ".m", ".mm")
            )
            or len(preferred_caller) > 320
            or any(part in {"", ".", ".."} for part in preferred_caller.split("/"))
            or re.search(r"[\\:\x00-\x1f]", preferred_caller)
        ):
            raise ValueError(
                "preferred_caller requires a relative supported-source path and builtin callers"
            )
        return await self._query(
            "trace_path",
            {
                "function_name": function_name.strip(),
                **({"preferred_caller": preferred_caller} if preferred_caller else {}),
                **({"caller_cursor": caller_cursor} if caller_cursor else {}),
                **({"expand_components": True} if expand_components else {}),
                **({"callee_cursor": callee_cursor} if callee_cursor else {}),
                "direction": direction,
                "depth": depth,
                "limit": max(1, min(limit, 50)),
                "format": "json",
                "include_evidence": True,
                "max_output_tokens": 3000,
            },
        )

    def _trace_pages(self, result: dict, key: tuple, size: int) -> dict[str, dict]:
        """Keep each page under the adapter cap and evict a whole query together."""
        meta_key = next(k for k in ("caller_page", "callee_page", "method_page") if k in result)
        bridges = meta_key == "method_page"
        native = "callees" if meta_key == "callee_page" else "locations"
        groups = [
            k
            for k in ("import_navigation", "receiver_navigation", "method_navigation")
            if k in result
        ]
        local_first = result[meta_key].get("local_first", True)
        # Always keep component callers after all direct locations, even
        # when a preferred remote file ranks before local calls.
        order = [native, *groups] if local_first else [*groups, native]
        if bridges and not local_first:
            order.remove("method_navigation")
            order.append("method_navigation")
        sections = {k: result[k] if k == native else result[k]["locations"] for k in order}
        length = min(4 * size, sum(map(len, sections.values())))
        pages = {}
        omitted_sites = False
        cursor = ""
        for number, offset in enumerate(range(0, length, size), 1):
            stop = min(offset + size, length)
            meta = {
                "scan_incomplete": result[meta_key]["scan_incomplete"],
                "number": number,
                "direct_only": not bridges,
            }
            if bridges and "direct_count" in result[meta_key]:
                meta.update(
                    direct_count=result[meta_key]["direct_count"],
                    total_count=length,
                    page_size=size,
                )
            if stop < length:
                identity = json.dumps([self.project_name, key, number])
                meta["next_cursor"] = hashlib.sha256(identity.encode()).hexdigest()[:32]
            page = {**result, meta_key: meta}
            start = 0
            for name, rows in sections.items():
                batch = rows[max(0, offset - start) : max(0, stop - start)]
                start += len(rows)
                if name == native:
                    page[name] = batch
                elif bridges and not batch:
                    # Keep empty direct sections for caller_page compatibility.
                    page.pop(name)
                else:
                    page[name] = {**result[name], "locations": batch}
            bounded = self._bound_result(page)
            if bounded["adapter_truncated"] and bridges:
                # An optional attachment must never displace the direct page.
                for group in ("import_navigation", "receiver_navigation"):
                    batch = page.get(group, {}).get("locations", [])
                    if any("component_site" in row for row in batch):
                        omitted_sites = True
                        page[group]["locations"] = [
                            {k: v for k, v in row.items() if k != "component_site"} for row in batch
                        ]
                        bounded = self._bound_result(page)
            pages[cursor] = bounded
            cursor = meta.get("next_cursor", "")
        if omitted_sites:
            for bounded in pages.values():
                if meta_key in bounded["navigation"]:
                    bounded["navigation"][meta_key]["scan_incomplete"] = True
        return pages

    async def _builtin_query(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        from .builtin_index import BuiltinIndex

        key = None
        if tool == "trace_path":
            key = tuple(arguments[k] for k in ("function_name", "direction", "depth", "limit"))
            key += (arguments.get("preferred_caller"), arguments.get("expand_components", False))
        cached = self._traces.get(key) if key is not None else None
        cursor = arguments.get("caller_cursor") or arguments.get("callee_cursor", "")
        if cursor and (cached is None or cursor not in cached):
            raise CodeIndexUnavailable(
                "code_index_cursor_invalid: repeat the original query without its cursor"
            )
        fingerprint, contents = await self._snapshot(fingerprint_only=cached is not None)
        if self._fingerprint and fingerprint != self._fingerprint:
            raise CodeIndexUnavailable("code_index_stale: workspace changed")
        if cached is not None:
            return copy.deepcopy(cached[cursor])
        if self._builtin is None:
            digest = hashlib.sha256(
                f"builtin-v1\0{self.workspace}\0{fingerprint}".encode()
            ).hexdigest()[:32]
            self.project_name = "harmony-" + digest
            self._builtin = BuiltinIndex(self.project_name)
            self._fingerprint = fingerprint
            manifests = sum(p.endswith(".json5") for p in contents)
            self._coverage = {
                "engine": "builtin",
                "ets_grammar": self._builtin.grammar,
                "kotlin_grammar": "tree-sitter-kotlin",
                "swift_grammar": "tree-sitter-swift",
                "java_grammar": "tree-sitter-java",
                "objc_grammar": "tree-sitter-objc",
                "source_files": len(contents) - manifests,
                **({"package_manifests": manifests} if manifests else {}),
                "eligible_files": sum(
                    p.endswith((".ets", ".ts", ".kt", ".kts", ".swift", ".java", ".m", ".mm"))
                    for p in contents
                ),
            }
        if key is not None:
            result = await self._builtin.trace(contents, arguments)
        else:
            result = await self._builtin.discover(
                contents,
                arguments,
                MAX_INDEX_OUTPUT_CHARS - 1500,
            )
        after, _ = await self._snapshot(fingerprint_only=True)
        if after != fingerprint:
            raise CodeIndexUnavailable("code_index_stale: workspace changed during query")
        if key is not None and result.keys() & {"caller_page", "callee_page", "method_page"}:
            pages = self._trace_pages(result, key, min(6, arguments["limit"]))
        else:
            pages = {"": self._bound_result(result)}
        bounded = pages[""]
        if key is not None and not bounded["adapter_truncated"]:
            self._traces[key] = copy.deepcopy(pages)
            if len(self._traces) > 32:
                self._traces.pop(next(iter(self._traces)))
        return bounded

    async def _query(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if self.mode == "builtin":
            async with self._lock:
                try:
                    async with asyncio.timeout(self.timeout_seconds):
                        return await self._builtin_query(tool, arguments)
                except TimeoutError as error:
                    raise CodeIndexUnavailable("code_index_timeout: use text search") from error
        if not self.command or not shutil.which(self.command[0]):
            raise CodeIndexUnavailable(
                "code_index_unavailable: command is not executable; use search_project_text"
            )
        if self.transport not in {"stdio", "cli"}:
            raise CodeIndexUnavailable("code_index_configuration_error: unknown transport")
        if self.mode != "fast":
            raise CodeIndexUnavailable("code_index_unsupported: only fast mode is accepted")
        if self.cache_dir == self.workspace:
            raise CodeIndexUnavailable(
                "code_index_configuration_error: cache must not be workspace"
            )
        async with self._lock:
            # First navigation builds; later calls reject source changes rather than
            # silently mixing graph nodes from one tree with another tree's source.
            fingerprint, contents = await self._snapshot()
            if self._fingerprint and fingerprint != self._fingerprint:
                raise CodeIndexUnavailable(
                    "code_index_stale: workspace changed; "
                    "start a new round or use live search_project_text"
                )
            # Preserve the original source fingerprint even if the private worker
            # timed out or was cancelled. A fresh worker must build its own index.
            if not self._fingerprint or (self.transport == "stdio" and not self._worker.running):
                engine = await self._engine_version()
                digest = hashlib.sha256(
                    f"v2\0{self.workspace}\0{fingerprint}\0{engine}\0fast".encode()
                ).hexdigest()[:32]
                self.project_name = f"harmony-{digest}"
                self._source_dir = self._materialize(contents)
                indexed = await self._run_tool(
                    "index_repository",
                    {
                        "repo_path": str(self._source_dir),
                        "name": self.project_name,
                        "mode": "fast",
                        "persistence": False,
                    },
                )
                if indexed.get("status") != "indexed":
                    raise CodeIndexUnavailable("code_index_failed: index did not complete")
                self._coverage = {
                    key: indexed[key]
                    for key in (
                        "not_indexed_files_count",
                        "not_indexed_dirs_count",
                        "skipped_count",
                        "parse_partial_count",
                        "parse_unusable_count",
                        "nodes",
                        "edges",
                    )
                    if key in indexed
                }
                self._coverage["source_files"] = len(contents)
                self._fingerprint = fingerprint
            result = await self._run_tool(tool, {
                "project": self.project_name,
                **{k: v for k, v in arguments.items() if k != "allowed_files"},
            })
            if tool == "trace_path":
                native_ready = False
                try:
                    async with asyncio.timeout(self.timeout_seconds):
                        result = await self._locate_callers(result)
                        native_ready = True
                        if arguments["direction"] != "outbound":
                            result = await self._import_navigation(result, arguments, contents)
                except TimeoutError:
                    if native_ready:
                        result = {**result, "import_navigation_error": "code_index_import_timeout"}
                    else:
                        result = {
                            **result,
                            "locations": [],
                            "locations_unresolved": True,
                            "location_error": "code_index_location_timeout",
                        }
            after, _ = await self._snapshot(fingerprint_only=True)
            if after != self._fingerprint or not self._view_matches(self._source_dir, contents):
                raise CodeIndexUnavailable(
                    "code_index_stale: workspace changed during query; use search_project_text"
                )
            bounded = self._bound_result(result)
            if tool == "get_file_outline":
                if bounded["navigation"].get("reason") == "output_budget":
                    bounded = self._callable_outline(result, bounded)
                if not bounded["adapter_truncated"]:
                    self._remember_outline(arguments["file_path"], bounded["navigation"])
            return bounded

    def _callable_outline(self, outline: dict[str, Any], fallback: dict[str, Any]):
        """Keep every callable on the native page if the full page cannot fit."""
        cols, rows = outline.get("cols"), outline.get("rows")
        if (
            not isinstance(cols, list)
            or cols.count("label") != 1
            or not isinstance(rows, list)
            or len(rows) > 100
            or not all(isinstance(row, list) and len(row) == len(cols) for row in rows)
        ):
            return fallback
        index = cols.index("label")
        selected = [row for row in rows if row[index] in ("Method", "Function", "Constructor")]
        if not selected:
            return fallback
        compact = {
            **outline,
            "rows": selected,
            "returned": len(selected),
            "projection": "callables_only",
            "omitted_on_page": len(rows) - len(selected),
        }
        return self._bound_result(compact)

    def _remember_outline(self, path: str, result: dict[str, Any]) -> None:
        """Never reconstruct a repository path by splitting a qualified name."""
        cols, rows = result.get("cols"), result.get("rows")
        if (
            not path.endswith((".ets", ".ts"))
            or result.get("file_path") != path
            or not isinstance(cols, list)
            or not all(isinstance(c, str) for c in cols)
            or not isinstance(rows, list)
        ):
            return
        functions = {}
        duplicates = set()
        for row in rows:
            if not isinstance(row, list):
                continue
            item = dict(zip(cols, row, strict=False))
            qn, name = item.get("qn"), item.get("name")
            if (
                not isinstance(qn, str)
                or not qn.startswith(self.project_name + ".")
                or not isinstance(name, str)
                or not qn.endswith("." + name)
            ):
                continue
            if qn in functions:
                duplicates.add(qn)
            if item.get("label") == "Function":
                functions[qn] = (name, None)
            elif (
                item.get("label") == "Method"
                and path.endswith((".ets", ".ts"))
                and isinstance(item.get("lines"), str)
            ):
                functions[qn] = (name, item["lines"])
        for qn in duplicates:
            functions.pop(qn, None)
        self._outline_files[path] = functions
        if len(self._outline_files) > 32:
            del self._outline_files[next(iter(self._outline_files))]

    async def _import_navigation(
        self,
        result: dict[str, Any],
        arguments: dict[str, Any],
        contents: dict[str, bytes],
    ) -> dict[str, Any]:
        symbol = arguments["function_name"]
        origins = [
            (path, names[symbol]) for path, names in self._outline_files.items() if symbol in names
        ]
        if len(origins) != 1:
            return result
        from .import_callers import import_callers, method_callers

        path, (name, lines) = origins[0]
        if lines is not None:
            methods = method_callers(
                contents[path], path, symbol, lines, arguments["depth"], arguments["limit"]
            )
            if methods is not None:
                return {**result, "method_navigation": {**methods, "target": symbol}}
            from .import_callers import snapshot_parser, static_method_callers
            from .receiver_callers import receiver_callers

            parser = snapshot_parser(contents)
            args = (contents, path, symbol, lines, arguments["depth"], arguments["limit"])
            supplement = await static_method_callers(*args, parser=parser)
            key = "import_navigation"
            if supplement is None:
                supplement = await receiver_callers(*args, parser=parser)
                key = "receiver_navigation"
            if supplement is None:
                return result
        else:
            key = "import_navigation"
            supplement = await import_callers(
                contents,
                path,
                name,
                arguments["depth"],
                arguments["limit"],
            )
        sites = supplement.pop("method_locations", [])
        if sites:
            result = {
                **result,
                "method_navigation": {
                    "target": symbol,
                    "locations": sites,
                    "limited": supplement["limited"],
                },
            }
        # Keep native counts and positions untouched, even on a native miss.
        return {**result, key: {**supplement, "target": symbol}}

    async def _locate_callers(self, result: dict[str, Any]) -> dict[str, Any]:
        """Resolve bounded graph names through exact symbol rows, never guessed paths.

        CBM's grouped trace omits file locations. BM25 symbol search is fuzzy,
        so only an exact qualified-name match can supply a source-read hint.
        """
        callers = result.get("callers", {})
        groups = callers.get("groups", []) if isinstance(callers, dict) else []
        columns = callers.get("cols", []) if isinstance(callers, dict) else []
        if (
            not isinstance(groups, list)
            or not isinstance(columns, list)
            or not all(isinstance(col, str) for col in columns)
        ):
            return {**result, "locations": [], "locations_unresolved": True}
        candidates: dict[str, dict[str, Any]] = {}
        for group in groups:
            if not isinstance(group, dict) or not isinstance(group.get("rows"), list):
                continue
            prefix = group.get("qn_prefix")
            if not isinstance(prefix, str):
                continue
            for row in group["rows"]:
                if not isinstance(row, list):
                    continue
                item = dict(zip(columns, row, strict=False))
                name = item.get("name")
                if not isinstance(name, str) or not name:
                    continue
                qualified = f"{prefix}.{name}" if prefix else name
                if qualified.startswith(self.project_name + ".") and len(qualified) <= 300:
                    candidates[qualified] = item
        locations: list[dict[str, Any]] = []
        unresolved = False
        # Each lookup is a separate bounded engine operation within this MCP call.
        # Six locations suffice for the automatic two-hop precheck. The original
        # trace remains available when this location budget is exhausted.
        for qualified, item in list(candidates.items())[:6]:
            try:
                found = await self._run_tool(
                    "search_graph",
                    {
                        "project": self.project_name,
                        "query": qualified,
                        "limit": 50,
                        "format": "json",
                        "max_output_tokens": 3000,
                    },
                )
                cols, rows = found.get("cols", []), found.get("rows", [])
                if (
                    not isinstance(cols, list)
                    or not all(isinstance(col, str) for col in cols)
                    or not isinstance(rows, list)
                ):
                    unresolved = True
                    continue
                exact = [
                    dict(zip(cols, row, strict=False)) for row in rows if isinstance(row, list)
                ]
                exact = [row for row in exact if row.get("qn") == qualified]
                if len(exact) != 1:
                    unresolved = True
                    continue
                row = exact[0]
                path, lines = row.get("file"), row.get("lines")
                span = re.fullmatch(r"([1-9]\d*)-([1-9]\d*)", str(lines))
                if not isinstance(path, str) or not span:
                    unresolved = True
                    continue
                path = self.inspector.validate_project_text_file(path)
                start, end = map(int, span.groups())
                if end < start:
                    unresolved = True
                    continue
                locations.append(
                    {
                        "qualified_name": qualified,
                        "path": path,
                        "start_line": start,
                        "end_line": end,
                        **{
                            key: item[key]
                            for key in ("name", "hop", "strategy", "confidence")
                            if key in item
                        },
                    }
                )
            except (CodeIndexUnavailable, ValueError, TypeError, KeyError):
                unresolved = True
        return {
            **result,
            "locations": locations,
            "locations_unresolved": unresolved,
            "locations_limited": len(candidates) > 6,
            "location_lookups": min(len(candidates), 6),
        }

    def _source_directories(self):
        def fail(error: OSError) -> None:
            raise error

        if USE_DIRECTORY_FDS:
            # Each descriptor stays valid until fwalk advances to the next directory.
            yield from os.fwalk(self.workspace, follow_symlinks=False, onerror=fail)
        else:
            for root, dirs, files in os.walk(self.workspace, followlinks=False, onerror=fail):
                yield root, dirs, files, None

    def _read_source(self, directory: Path, name: str, parent_fd: int | None) -> bytes | None:
        limit = self.inspector.max_file_bytes
        if parent_fd is None:
            path = directory / name
            meta = path.lstat()
        else:
            meta = os.stat(name, dir_fd=parent_fd, follow_symlinks=False)
        if not stat.S_ISREG(meta.st_mode) or meta.st_size > limit:
            return None

        def open_file(filename: str, flags: int) -> int:
            if parent_fd is None:
                path = directory / filename
                relative = str(path.relative_to(self.workspace))
                if self.inspector.validate_project_text_file(relative) != relative:
                    raise CodeIndexUnavailable("code_index_stale: source path changed")
                return os.open(path, flags)
            return os.open(filename, flags | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent_fd)

        with open(name, "rb", opener=open_file) as stream:
            opened = os.fstat(stream.fileno())
            if not os.path.samestat(meta, opened) or not stat.S_ISREG(opened.st_mode):
                raise CodeIndexUnavailable("code_index_stale: source file replaced")
            if opened.st_size > limit:
                raise CodeIndexUnavailable("code_index_stale: source file grew")
            data = stream.read(opened.st_size + 1)
            if len(data) != opened.st_size:
                raise CodeIndexUnavailable("code_index_stale: source size changed")
            return data

    async def _snapshot(self, *, fingerprint_only: bool = False) -> tuple[str, dict[str, bytes]]:
        try:
            return await self._scan_sources(fingerprint_only)
        except OSError as exc:
            raise CodeIndexUnavailable("code_index_unavailable: cannot read snapshot") from exc

    async def _scan_sources(self, fingerprint_only: bool) -> tuple[str, dict[str, bytes]]:
        """Hash the same ordered source bytes even when no caller needs a copy."""
        digest = hashlib.sha256()
        contents: dict[str, bytes] = {}
        excluded = self.inspector.EXCLUDED_DIRS | INDEX_EXCLUDED_DIRS
        count = total = visited = 0
        with closing(self._source_directories()) as walk:
            for root, dirs, files, parent_fd in walk:
                directory = Path(root)
                prefix = directory.relative_to(self.workspace)
                dirs[:] = sorted(
                    name
                    for name in dirs
                    if name not in excluded
                    and directory / name != self.cache_dir
                    and (parent_fd is not None or not (directory / name).is_symlink())
                )
                visited += 1
                if visited % 100 == 0:
                    await anyio.lowlevel.checkpoint()
                for name in sorted(files):
                    visited += 1
                    if visited % 100 == 0:
                        await anyio.lowlevel.checkpoint()
                    filename = Path(name)
                    is_manifest = self.mode == "builtin" and name == "oh-package.json5"
                    if (
                        name in excluded
                        or (not is_manifest and filename.suffix.lower() not in CODE_EXTENSIONS)
                        or not self.inspector.allows_text_name(filename)
                    ):
                        continue
                    data = self._read_source(directory, name, parent_fd)
                    if data is None:
                        continue
                    count += 1
                    total += len(data)
                    if count > MAX_INDEX_FILES or total > MAX_INDEX_BYTES:
                        raise CodeIndexUnavailable(
                            "code_index_scope_limit: narrow the workspace "
                            "or use search_project_text"
                        )
                    relative = str(prefix / name)
                    digest.update(relative.encode() + b"\0" + hashlib.sha256(data).digest())
                    if not fingerprint_only:
                        contents[relative] = data
                    del data
        if not visited:
            raise CodeIndexUnavailable("code_index_stale: workspace unavailable")
        return digest.hexdigest(), contents

    async def _engine_version(self) -> str:
        if self._engine_identity is None:
            version = await self._process(["--version"], timeout=5)
            if version.strip() != "codebase-memory-mcp 0.12.1":
                raise CodeIndexUnavailable("code_index_unsupported: expected CBM 0.12.1")
            executable = Path(shutil.which(self.command[0]) or self.command[0]).resolve()
            stat = executable.stat()
            self._engine_identity = (
                f"{version.strip()}:{executable}:{stat.st_size}:{stat.st_mtime_ns}"
            )
        return self._engine_identity

    @staticmethod
    def _view_matches(directory: Path | None, contents: dict[str, bytes]) -> bool:
        if directory is None or not directory.is_dir() or directory.is_symlink():
            return False
        try:
            seen = 0
            for root, dirs, files in os.walk(directory, followlinks=False):
                if any((Path(root) / name).is_symlink() for name in dirs):
                    return False
                for name in files:
                    path = Path(root) / name
                    relative = str(path.relative_to(directory))
                    if path.is_symlink() or relative not in contents:
                        return False
                    if path.read_bytes() != contents[relative]:
                        return False
                    seen += 1
            return seen == len(contents)
        except OSError:
            return False

    def _materialize(self, contents: dict[str, bytes]) -> Path:
        self.cache_dir.mkdir(parents=True, exist_ok=True, mode=0o700)
        views = self.cache_dir / "source-views"
        views.mkdir(exist_ok=True, mode=0o700)
        destination = views / self.project_name
        # Always publish a complete view; another process can reuse it. Source
        # hashes make concurrent publishers equivalent. No hard links to originals.
        if destination.is_dir():
            if self._view_matches(destination, contents):
                return destination
            raise CodeIndexUnavailable(
                "code_index_cache_invalid: cached source view changed; "
                "clear the derived cache before retrying"
            )
        with TemporaryDirectory(prefix="staging-", dir=views) as temporary:
            stage = Path(temporary) / "source"
            stage.mkdir(mode=0o700)
            for relative, data in contents.items():
                path = stage / relative
                path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                path.write_bytes(data)
                path.chmod(0o600)
            try:
                stage.rename(destination)
            except OSError:
                if not self._view_matches(destination, contents):
                    raise
        return destination

    async def _run_tool(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        if self.transport == "stdio":
            try:
                async with asyncio.timeout(self.timeout_seconds):
                    if tool == "index_repository":
                        await self._worker.close()
                        assert self._source_dir
                        env = self._environment()
                        # Keep long-lived process settings out of the user's home.
                        env["HOME"] = env["USERPROFILE"] = env["CBM_CACHE_DIR"]
                        await self._worker.start(self.command, self._source_dir, env)
                    envelope = await self._worker.call(tool, arguments)
                    if not (
                        isinstance(envelope.get("structuredContent"), dict)
                        or isinstance(envelope.get("content"), list)
                    ):
                        raise CodeIndexUnavailable("code_index_protocol_error: invalid tool result")
                    decoded = self._decode(envelope)
                    if tool == "index_repository" and decoded.get("status") != "indexed":
                        raise CodeIndexUnavailable("code_index_failed: index did not complete")
                    return decoded
            except BaseException as exc:
                # Never reuse a stream after an interrupted or malformed reply.
                await self._worker.close()
                if isinstance(exc, TimeoutError):
                    raise CodeIndexUnavailable("code_index_timeout: backend deadline") from exc
                if isinstance(exc, OSError):
                    raise CodeIndexUnavailable("code_index_failed: worker pipe closed") from exc
                raise
        return await self._run_cli(tool, arguments)

    async def _run_cli(self, tool: str, arguments: dict[str, Any]) -> dict[str, Any]:
        # A single JSON positional argument avoids flag injection and shell
        # interpretation, including names beginning with '-' and arbitrary '$()'.
        output = await self._process(
            [
                "cli",
                "--quiet",
                "--json",
                tool,
                json.dumps(arguments, ensure_ascii=False),
            ]
        )
        try:
            envelope = json.loads(output)
        except json.JSONDecodeError as error:
            raise CodeIndexUnavailable("code_index_protocol_error: invalid JSON") from error
        return self._decode(envelope)

    @staticmethod
    def _decode(envelope: Any) -> dict[str, Any]:
        structured = envelope.get("structuredContent") if isinstance(envelope, dict) else None
        if isinstance(structured, dict) and structured.get("error") == "function not found":
            raise CodeIndexUnavailable(
                "code_index_symbol_not_found: find the qualified name with search_code_symbols; "
                "no indexed match does not exclude source code; use search_project_text"
            )
        if not isinstance(envelope, dict) or envelope.get("isError") is True:
            raise CodeIndexUnavailable(
                "code_index_failed: backend rejected the request; use search_project_text"
            )
        if isinstance(structured, dict):
            return structured
        if "content" in envelope and not isinstance(envelope["content"], list):
            raise CodeIndexUnavailable("code_index_protocol_error: invalid content")
        for block in envelope.get("content", []):
            if isinstance(block, dict) and block.get("type") == "text":
                try:
                    value = json.loads(block.get("text", ""))
                except (ValueError, TypeError, RecursionError):
                    continue
                if isinstance(value, dict):
                    return value
        if "content" not in envelope:
            return envelope
        raise CodeIndexUnavailable("code_index_protocol_error: missing structured result")

    def _environment(self) -> dict[str, str]:
        environment = {
            key: value
            for key, value in os.environ.items()
            if key
            in {
                "PATH",
                "HOME",
                "USERPROFILE",
                "SYSTEMROOT",
                "WINDIR",
                "TMPDIR",
                "TMP",
                "TEMP",
            }
        }
        # CBM deliberately skips descendants of its engine cache during discovery.
        # Keep source copies beside that cache, never inside it.
        engine_cache = self.cache_dir / "engine"
        environment["CBM_CACHE_DIR"] = str(engine_cache)
        engine_cache.mkdir(parents=True, exist_ok=True, mode=0o700)
        return environment

    async def _process(self, arguments: list[str], *, timeout: int | None = None) -> str:
        environment = self._environment()
        try:
            process = await asyncio.create_subprocess_exec(
                *self.command,
                *arguments,
                cwd=self._source_dir or self.cache_dir,
                env=environment,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
                start_new_session=os.name != "nt",
            )
        except OSError as error:
            raise CodeIndexUnavailable("code_index_unavailable: cannot start backend") from error

        async def read_bounded(stream: asyncio.StreamReader | None) -> bytes:
            result = bytearray()
            assert stream is not None
            while chunk := await stream.read(16_384):
                result.extend(chunk)
                if len(result) > MAX_PROCESS_OUTPUT_BYTES:
                    raise CodeIndexUnavailable("code_index_output_limit: use a narrower query")
            return bytes(result)

        readers = [
            asyncio.create_task(read_bounded(stream)) for stream in (process.stdout, process.stderr)
        ]
        try:
            async with asyncio.timeout(timeout or self.timeout_seconds):
                stdout, _ = await asyncio.gather(*readers)
                await process.wait()
            if process.returncode != 0:
                # CLI errors can be valid MCP envelopes even with exit code 1.
                # Decode those in _run_cli; never expose raw stderr.
                if arguments[0] == "cli" and stdout.lstrip().startswith(b"{"):
                    return stdout.decode("utf-8")
                # Raw stderr can contain source text, local paths or credentials.
                raise CodeIndexUnavailable(
                    "code_index_failed: backend process failed; "
                    "check deployment or use search_project_text"
                )
            return stdout.decode("utf-8")
        except TimeoutError as error:
            raise CodeIndexUnavailable(
                "code_index_timeout: backend deadline exceeded; use search_project_text"
            ) from error
        finally:
            with anyio.CancelScope(shield=True):
                for reader in readers:
                    reader.cancel()
                await asyncio.gather(*readers, return_exceptions=True)
                if process.returncode is None:
                    try:
                        if os.name != "nt":
                            os.killpg(process.pid, signal.SIGTERM)
                        else:
                            process.terminate()
                        try:
                            await asyncio.wait_for(process.wait(), timeout=2)
                        except TimeoutError:
                            if os.name != "nt":
                                os.killpg(process.pid, signal.SIGKILL)
                            else:
                                process.kill()
                            await process.wait()
                    except ProcessLookupError:
                        pass

    def _bound_result(self, result: dict[str, Any]) -> dict[str, Any]:
        # Retain nested grouped rows (trace_path uses them). Disclose trimming;
        # omit navigation altogether when it exceeds the final response budget.
        truncated = False

        def bound(value: Any) -> Any:
            nonlocal truncated
            if isinstance(value, str) and len(value) > 1500:
                truncated = True
                return value[:1500] + "[truncated]"
            if isinstance(value, list):
                if len(value) > 100:
                    truncated = True
                return [bound(item) for item in value[:100]]
            if isinstance(value, dict):
                return {key: bound(item) for key, item in value.items()}
            return value

        navigation = bound(result)
        if len(json.dumps(navigation, ensure_ascii=False)) > MAX_INDEX_OUTPUT_CHARS - 1500:
            navigation = {
                "truncated": True,
                "reason": "output_budget",
                "hint": "Narrow the symbol or file; graph output omitted.",
            }
            truncated = True
        return {
            "navigation": navigation,
            "snapshot_id": self.project_name,
            "index_coverage": self._coverage,
            "adapter_truncated": truncated,
            "evidence_boundary": NAVIGATION_BOUNDARY,
            "scope": (
                "Allowed code files and oh-package.json5 manifests"
                if self._coverage.get("package_manifests")
                else "Allowed code files only"
            )
            + "; known dependency/build directories, symlinks "
            "and oversized files excluded. Language and dynamic-call coverage are partial.",
        }
