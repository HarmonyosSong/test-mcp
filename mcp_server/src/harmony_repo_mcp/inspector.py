from __future__ import annotations

import base64
import hashlib
import json
import re
from collections.abc import Iterator
from itertools import islice
from pathlib import Path

from .schemas import (
    DEFAULT_READ_CHARS,
    DEFAULT_SEARCH_LIMIT,
    MAX_READ_CHARS,
    MAX_READ_LINES,
    MAX_SEARCH_LIMIT,
    BusinessContextDocument,
    FileContent,
    FilePage,
    HilogSummary,
    LogLine,
    ReadRange,
    ReferencedFile,
    SearchMatch,
    SearchPage,
)


class InspectionBoundaryError(ValueError):
    pass


class ProjectInspector:
    TEXT_EXTENSIONS = {
        ".ets",
        ".ts",
        ".tsx",
        ".js",
        ".jsx",
        ".py",
        ".sh",
        ".toml",
        ".ini",
        ".cfg",
        ".mk",
        ".properties",
        ".gradle",
        ".json5",
        ".json",
        ".xml",
        ".yaml",
        ".yml",
        ".md",
        ".txt",
        ".log",
        ".cpp",
        ".cc",
        ".c",
        ".h",
        ".hpp",
        ".swift",
        ".m",
        ".mm",
        ".java",
        ".kt",
        ".kts",
    }
    TEXT_FILENAMES = {"Makefile", "Dockerfile", "Justfile", ".gitignore", ".dockerignore"}
    EXCLUDED_DIRS = {
        ".git",
        ".hvigor",
        ".idea",
        ".data",
        "build",
        "dist",
        "node_modules",
        "oh_modules",
    }
    BUSINESS_CONTEXT_PATTERNS = (
        "skills/*/SKILL.md",
        "harness_Engineering/knowledge/contracts/*.md",
        "harness_Engineering/knowledge/module_refs/*.md",
        "harness_Engineering/archive/v2/knowledge/module_refs/*.md",
        "docs/**/*.md",
        "xes_Harness.md",
        "README.md",
    )
    DOMAIN_TERMS = (
        "订单",
        "支付",
        "退款",
        "合同",
        "购物车",
        "课程",
        "学生",
        "登录",
        "账号",
        "webview",
        "媒体",
        "埋点",
        "权限",
    )

    def __init__(
        self,
        root: Path,
        *,
        max_file_bytes: int = 512_000,
        max_search_files: int = 50_000,
    ) -> None:
        resolved = root.expanduser().resolve(strict=True)
        if not resolved.is_dir():
            raise InspectionBoundaryError("workspace must be a directory")
        self.root = resolved
        self.max_file_bytes = max_file_bytes
        if max_search_files < 1:
            raise ValueError("max_search_files must be positive")
        self.max_search_files = max_search_files

    def list_project_files(
        self,
        pattern: str = "**/*",
        limit: int = 100,
        allowed_files: list[str] | None = None,
    ) -> list[str]:
        safe_limit = max(1, min(limit, 500))
        allowed = self._normalize_allowed_files(allowed_files)
        files: list[str] = []
        for path in self._iter_project_files(self._normalize_file_glob(pattern)):
            relative = str(path.relative_to(self.root))
            if allowed is not None and relative not in allowed:
                continue
            files.append(relative)
            if len(files) >= safe_limit:
                break
        return sorted(files)

    def all_project_files(
        self,
        pattern: str = "**/*",
        max_files: int = 50_000,
    ) -> dict[str, object]:
        """全量排序文本相对路径索引：供 Ontology 路径解析与页面菜单定位内部使用（非源码证据）。

        与 list_project_files 的区别：先收集全部匹配文本文件再按字典序排序，
        绝不在文件系统遍历序上先截断前 500 个；仅在超过 max_files 时做确定性字典序截断并披露 total。
        """
        safe_cap = max(1, min(int(max_files), 100_000))
        matched = sorted(
            str(path.relative_to(self.root))
            for path in self._iter_project_files(self._normalize_file_glob(pattern))
        )
        files = matched[:safe_cap]
        return {"files": files, "total": len(matched), "truncated": len(matched) > len(files)}

    @staticmethod
    def _normalize_allowed_files(allowed_files: list[str] | None) -> set[str] | None:
        """把 Runtime 传入的 allowedFiles 规范为快照相对路径白名单。"""
        if allowed_files is None:
            return None
        if len(allowed_files) > 1024:
            raise ValueError("allowed_files is limited to 1024 paths")
        normalized: set[str] = set()
        for value in allowed_files:
            if not isinstance(value, str):
                raise ValueError("allowed_files must contain relative path strings")
            path = value.strip().replace("\\", "/").removeprefix("./")
            if not path or path.startswith("/") or ".." in Path(path).parts or len(path) > 400:
                raise ValueError("allowed_files must be bounded relative paths inside the snapshot")
            normalized.add(path)
        return normalized

    @staticmethod
    def _normalize_file_glob(file_glob: str | None) -> str:
        """file_glob 归一为递归形态（ripgrep 语义）。

        pathlib glob 两处非直觉语义：无斜杠 "*"/"*.h" 只匹配根目录一层；尾部 "/**" 只匹配
        目录本身而不递归文件（过滤 is_file 后 scanned_files=0 造成假空）。分别补 **/ 与 /*。
        """
        value = (file_glob or "").strip()
        if not value or value.lower() in {"null", "none"} or value == "**":
            return "**/*"
        if value.endswith("/**"):
            value = f"{value}/*"
        elif value.endswith("/"):
            value = f"{value}**/*"
        if "/" not in value:
            return f"**/{value}"
        return value

    def search_project_text(
        self,
        query: str,
        file_glob: str = "**/*",
        limit: int = DEFAULT_SEARCH_LIMIT,
        cursor: str | None = None,
        allowed_files: list[str] | None = None,
    ) -> SearchPage:
        """有界搜索页:遍历顺序确定,达到结果/文件数上限如实披露。

        每页最多读取 max_search_files 个文件。游标同时记录文件窗口与窗口内
        已交付的命中数，未命中也可续查。只适用于相同条件和不可变快照。
        allowed_files 是 Runtime 路由下传的精确文件白名单，优先后端收窄扫描范围。
        """
        if not query.strip():
            raise ValueError("query cannot be empty")
        safe_limit = max(1, min(limit, MAX_SEARCH_LIMIT))
        file_glob = self._normalize_file_glob(file_glob)
        allowed = self._normalize_allowed_files(allowed_files)
        allowed_key = (
            hashlib.sha256("\0".join(sorted(allowed)).encode()).hexdigest()
            if allowed is not None
            else ""
        )
        offset, skip = (
            self._decode_cursor(
                cursor, query=query, file_glob=file_glob, allowed_key=allowed_key
            ) if cursor else (0, 0)
        )
        needle = query.casefold()
        # Preserve the original first window and its sort order. Only enumerate
        # paths before the window, never read their contents again.
        paths = self._iter_project_files(file_glob)
        if allowed is not None:
            paths = (path for path in paths if str(path.relative_to(self.root)) in allowed)
        candidates = list(islice(paths, offset, offset + self.max_search_files + 1))
        scan_limit_reached = len(candidates) > self.max_search_files
        if scan_limit_reached:
            candidates.pop()
        candidates.sort(key=lambda item: str(item.relative_to(self.root)))
        matches: list[SearchMatch] = []
        seen = 0
        scanned_files = 0
        unreadable_files = 0
        truncated = False
        for path in candidates:
            try:
                lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
            except OSError:
                unreadable_files += 1
                continue
            scanned_files += 1
            for number, line in enumerate(lines, start=1):
                if needle not in line.casefold():
                    continue
                if seen < skip:
                    seen += 1
                    continue
                matches.append(
                    SearchMatch(
                        path=str(path.relative_to(self.root)),
                        line=number,
                        excerpt=self._search_excerpt(line, needle),
                    )
                )
                if len(matches) >= safe_limit:
                    truncated = True
                    break
            if truncated:
                break
        next_cursor = None
        if truncated or scan_limit_reached:
            next_cursor = self._encode_cursor(
                query=query,
                file_glob=file_glob,
                allowed_key=allowed_key,
                offset=offset if truncated else offset + len(candidates),
                skip=skip + len(matches) if truncated else 0,
            )
        return SearchPage(
            query=query,
            file_glob=file_glob,
            matches=matches,
            truncated=truncated,
            scanned_files=scanned_files,
            unreadable_files=unreadable_files,
            scan_limit_reached=scan_limit_reached,
            next_cursor=next_cursor,
        )

    @staticmethod
    def _search_excerpt(line: str, needle: str, max_chars: int = 500) -> str:
        """Return a verbatim bounded slice around the first case-insensitive hit.

        Case folding can expand characters, so folded offsets cannot directly
        index the original line. Preserve source characters and line numbers.
        Long literals may exceed the display budget and require a file read.
        """
        text = line.strip()
        if len(text) <= max_chars:
            return text
        position = text.casefold().find(needle)
        if position < 0:
            return text[:max_chars]
        folded_offset = 0
        start = 0
        end = len(text)
        for index, char in enumerate(text):
            next_offset = folded_offset + len(char.casefold())
            if folded_offset <= position < next_offset:
                start = index
            if next_offset >= position + len(needle):
                end = index + 1
                break
            folded_offset = next_offset
        # Reserve surrounding context only when the complete literal fits.
        context = max(0, (max_chars - (end - start)) // 2)
        offset = min(max(0, start - context), len(text) - max_chars)
        return text[offset : offset + max_chars]

    def read_project_file(
        self,
        relative_path: str,
        start_line: int = 1,
        end_line: int = 200,
        max_chars: int = DEFAULT_READ_CHARS,
        additional_ranges: list[ReadRange] | None = None,
    ) -> FileContent:
        """按行范围 + 字符预算读取单个文件,返回有界分页(字段语义见 FileContent)。

        行号与换行开销计入预算,整行交付、绝不把某行切一半再声称读完。
        非法范围(end_line < start_line)、预算连一行都容不下、起点超过 EOF 一律
        显式报错,不返回伪造的完整页,也不给出原地踏步的续读游标。
        """
        path = self._resolve_inside(self.root / relative_path)
        if not path.is_file() or not self._is_text_candidate(path):
            raise InspectionBoundaryError("file type is not allowed")
        if path.stat().st_size > self.max_file_bytes:
            raise InspectionBoundaryError("file exceeds read size limit")
        start = max(1, start_line)
        if end_line < start:
            raise ValueError(f"非法行范围:end_line({end_line}) 小于 start_line({start})")
        budget = max(1, min(max_chars, MAX_READ_CHARS))
        window_end = start + MAX_READ_LINES - 1  # 400 行窗口上限,字符预算不能绕过
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
        total = len(lines)
        relative = str(path.relative_to(self.root))
        if additional_ranges:
            # One immutable read and one shared budget. Reject partial batches
            # so an omitted range cannot be mistaken for delivered evidence.
            if len(additional_ranges) > 5:
                raise ValueError("at most five additional ranges")
            pages = []
            previous = used_lines = used_chars = 0
            for span in [ReadRange(start_line=start_line, end_line=end_line), *additional_ranges]:
                first, last = span.start_line, span.end_line
                if first <= previous or first > last or first > total:
                    raise ValueError("ranges must be ordered, disjoint and start within the file")
                previous = last
                used_lines += last - first + 1
                if used_lines > MAX_READ_LINES:
                    raise ValueError("combined ranges exceed the line limit")
                stop = min(last, total)
                content = "\n".join(f"{i}: {lines[i - 1]}" for i in range(first, stop + 1))
                used_chars += len(content.encode("utf-16-le")) // 2 + 1
                if used_chars > budget:
                    raise ValueError("combined ranges exceed max_chars, request shorter ranges")
                pages.append(
                    FilePage(
                        path=relative, start_line=first, end_line=stop, requested_end_line=last,
                        total_lines=total, content=content, truncated=False,
                        has_more_in_file=stop < total,
                    )
                )
            return FileContent(**pages[0].model_dump(), additional_pages=pages[1:])
        if total == 0:
            # 空文件:明确的空页(total_lines=0),不假装交付了内容
            return FileContent(
                path=relative,
                start_line=start,
                end_line=start - 1,
                requested_end_line=end_line,
                total_lines=0,
                content="",
                truncated=False,
                next_line=None,
                has_more_in_file=False,
            )
        if start > total:
            raise InspectionBoundaryError(
                f"start_line({start}) 超出文件末尾(共 {total} 行);请按 total_lines 调整范围"
            )
        target_end = min(end_line, window_end, total)
        delivered_end = start - 1
        skipped: list[int] = []
        reason: str | None = None
        resume: int | None = None
        used = 0
        selected: list[str] = []
        number = start
        while number <= target_end:
            line = lines[number - 1]
            cost = len(f"{number}: {line}") + 1  # 行号与换行计入预算
            if cost > MAX_READ_CHARS:
                # 单行连硬上限都放不下:结构化披露并越过该行,游标前进、禁止原地循环
                reason = "line_too_long"
                skipped.append(number)
                resume = number + 1 if number + 1 <= min(end_line, total) else None
                break
            if used + cost > budget:
                if not selected:
                    raise ValueError(
                        f"字符预算 {budget} 连第 {number} 行(含行号需 {cost} 字符)都容不下;"
                        f"请提高 max_chars(上限 {MAX_READ_CHARS})"
                    )
                reason = "character_budget"
                resume = number
                break
            selected.append(f"{number}: {line}")
            used += cost
            delivered_end = number
            number += 1
        if reason is None and end_line > window_end and window_end < total:
            # 请求超出 400 行窗口:窗口内已全量交付,但请求范围仍未完成
            reason = "line_range_limit"
            resume = window_end + 1
        return FileContent(
            path=relative,
            start_line=start,
            end_line=delivered_end,
            requested_end_line=end_line,
            total_lines=total,
            content="\n".join(selected),
            truncated=reason is not None,
            next_line=resume,
            has_more_in_file=delivered_end < total,
            truncation_reason=reason,
            skipped_lines=skipped,
        )

    def validate_project_text_file(self, relative_path: str) -> str:
        """Validate and normalize a relative path accepted by source inspection."""
        path = self._resolve_inside(self.root / relative_path)
        if not path.is_file() or not self._is_text_candidate(path):
            raise InspectionBoundaryError("file type is not allowed")
        return str(path.relative_to(self.root))

    def load_business_context(
        self,
        query: str,
        limit: int = 8,
    ) -> list[BusinessContextDocument]:
        terms = self._context_terms(query)
        safe_limit = max(1, min(limit, 20))
        candidates: dict[str, BusinessContextDocument] = {}
        for pattern in self.BUSINESS_CONTEXT_PATTERNS:
            for path in self._iter_project_files(pattern):
                relative = str(path.relative_to(self.root))
                try:
                    content = path.read_text(encoding="utf-8", errors="replace")[:40_000]
                except OSError:
                    continue
                folded_path = relative.casefold()
                folded_content = content.casefold()
                score = sum(
                    8 * folded_path.count(term) + min(5, folded_content.count(term))
                    for term in terms
                )
                if score == 0:
                    continue
                candidates[relative] = BusinessContextDocument(
                    path=relative,
                    title=self._markdown_title(content, path.stem),
                    score=score,
                    excerpt=self._context_excerpt(content, terms),
                )
        return sorted(candidates.values(), key=lambda item: (-item.score, item.path))[:safe_limit]

    @staticmethod
    def parse_hilog(log_text: str, limit: int = 50) -> HilogSummary:
        lines = log_text.splitlines()
        error_pattern = re.compile(
            r"(?:\bE\b|ERROR|FATAL|Exception|\bTypeError\b|\bReferenceError\b|\bError:)"
        )
        path_pattern = re.compile(r"([\w./-]+\.(?:ets|ts|js|json5|cpp|cc|c|h))(?::(\d+))?")
        errors: list[LogLine] = []
        requests: list[LogLine] = []
        request_pattern = re.compile(r"""(?<![\w-])(?:request|trace)[_-]?id["']?\s*[:=：]""", re.I)
        status_pattern = re.compile(r"\b(?:INFO|WARN|WARNING|I|W)\b")
        files: list[ReferencedFile] = []
        for number, line in enumerate(lines, start=1):
            if error_pattern.search(line):
                if len(errors) < limit:
                    errors.append(LogLine(line=number, excerpt=line.strip()[:600]))
            elif (
                len(requests) < limit
                and status_pattern.search(line)
                and request_pattern.search(line)
            ):
                requests.append(LogLine(line=number, excerpt=line.strip()[:600]))
            for match in path_pattern.finditer(line):
                item = ReferencedFile(
                    path=match.group(1),
                    line=int(match.group(2) or 0) or None,
                )
                if item not in files:
                    files.append(item)
        return HilogSummary(
            line_count=len(lines),
            error_lines=errors,
            request_lines=requests[:max(0, limit - len(errors))],
            referenced_files=files[:limit],
        )

    def _iter_project_files(self, pattern: str) -> Iterator[Path]:
        for candidate in self.root.glob(pattern):
            if not candidate.is_file() or not self._is_text_candidate(candidate):
                continue
            try:
                yield self._resolve_inside(candidate)
            except InspectionBoundaryError:
                continue

    def _scope_token(self) -> str:
        # 游标绑定工作区快照:快照路径含 repository_id/commit,换快照即失效;
        # 用哈希避免把本机绝对路径泄漏进对话。
        return hashlib.sha256(str(self.root).encode()).hexdigest()[:12]

    def _encode_cursor(
        self, *, query: str, file_glob: str, allowed_key: str = "", offset: int, skip: int
    ) -> str:
        payload = {
            "v": 2,
            "offset": offset,
            "window": self.max_search_files,
            "query": query,
            "file_glob": file_glob,
            "allowed_files": allowed_key,
            "skip": skip,
            "scope": self._scope_token(),
        }
        return base64.urlsafe_b64encode(json.dumps(payload, ensure_ascii=False).encode()).decode()

    def _decode_cursor(
        self, cursor: str, *, query: str, file_glob: str, allowed_key: str = ""
    ) -> tuple[int, int]:
        try:
            payload = json.loads(base64.urlsafe_b64decode(cursor.encode()).decode())
        except ValueError as exc:
            raise ValueError("续查游标无法解析;请去掉 cursor 重新搜索") from exc
        skip = payload.get("skip") if isinstance(payload, dict) else None
        if (
            not isinstance(payload, dict)
            or payload.get("v") not in (1, 2)
            or not isinstance(skip, int)
            or isinstance(skip, bool)
            or skip < 0
        ):
            raise ValueError("续查游标格式无效;请去掉 cursor 重新搜索")
        if payload.get("scope") != self._scope_token():
            raise ValueError("续查游标绑定的是另一个工作区快照,不能跨快照复用;请重新搜索")
        if payload.get("query") != query or payload.get("file_glob") != file_glob:
            raise ValueError(
                "续查游标绑定了不同的 query/file_glob,不能跨条件复用;请保持原条件或重新搜索"
            )
        if payload.get("allowed_files", "") != allowed_key:
            raise ValueError(
                "续查游标绑定了不同的 allowed_files 范围,不能跨条件复用;请保持原条件或重新搜索"
            )
        if payload["v"] == 1:
            return 0, skip
        offset = payload.get("offset")
        if (
            type(offset) is not int
            or not 0 <= offset <= 2**53
            or offset % self.max_search_files
            or payload.get("window") != self.max_search_files
        ):
            raise ValueError("续查游标文件窗口无效;请去掉 cursor 重新搜索")
        return offset, skip

    def allows_text_name(self, path: Path) -> bool:
        """Check the name only. Callers must also enforce containment and size."""
        return path.suffix.lower() in self.TEXT_EXTENSIONS or path.name in self.TEXT_FILENAMES

    def _is_text_candidate(self, path: Path) -> bool:
        try:
            relative = path.relative_to(self.root)
        except ValueError:
            return False
        if any(part in self.EXCLUDED_DIRS for part in relative.parts):
            return False
        try:
            return self.allows_text_name(path) and path.stat().st_size <= self.max_file_bytes
        except OSError:
            return False

    def _resolve_inside(self, path: Path) -> Path:
        try:
            resolved = path.resolve(strict=True)
        except (FileNotFoundError, OSError) as exc:
            raise InspectionBoundaryError("path does not exist") from exc
        if resolved != self.root and self.root not in resolved.parents:
            raise InspectionBoundaryError("path escapes the authorized workspace")
        return resolved

    def _context_terms(self, query: str) -> list[str]:
        folded = query.casefold()
        terms = [term.casefold() for term in self.DOMAIN_TERMS if term.casefold() in folded]
        terms.extend(re.findall(r"[a-z][a-z0-9_-]{2,}", folded))
        return list(dict.fromkeys(terms)) or [folded.strip()]

    @staticmethod
    def _markdown_title(content: str, fallback: str) -> str:
        for line in content.splitlines():
            if line.startswith("# "):
                return line[2:].strip()[:120]
        return fallback

    @staticmethod
    def _context_excerpt(content: str, terms: list[str]) -> str:
        folded = content.casefold()
        positions = [folded.find(term) for term in terms if folded.find(term) >= 0]
        start = max(0, min(positions) - 300) if positions else 0
        return content[start : start + 1_500].strip()
