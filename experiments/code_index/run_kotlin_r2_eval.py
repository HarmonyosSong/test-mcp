"""执行 Kotlin r2 原始配对检索；本进程不做任何评分。"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import datetime
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tempfile
from dataclasses import asdict
from pathlib import Path
from typing import Any

# python -I 不会自动加入脚本目录；本目录是受信任的评测脚本目录。
_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import tiktoken
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector
from kotlin_r2_eval_lib import (
    EvalBudget,
    ScoreError,
    TokenCounter,
    ToolLedger,
    call_candidates_from_trace,
    canonical_json,
    declaration_candidates_from_symbols,
    declaration_candidates_from_text,
    extract_call_occurrences,
    load_approved_questions,
)


def _utc_now() -> str:
    return datetime.datetime.now(datetime.UTC).isoformat()


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _atomic_write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            json.dump(value, output, ensure_ascii=False, indent=2)
            output.write("\n")
        os.replace(temporary, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
        raise


@contextlib.contextmanager
def temporary_scope(metadata: dict[str, Any]):
    """只复制清单文件到临时范围，退出前再次验证原件与副本哈希。"""
    source_root = Path(metadata["workspace_path"]).resolve(strict=True)
    items = metadata["source_files"]
    with tempfile.TemporaryDirectory(prefix="kotlin-r2-eval-") as directory:
        scope_root = Path(directory)
        for item in items:
            relative = Path(item["path"])
            if relative.is_absolute() or ".." in relative.parts:
                raise ScoreError(f"unsafe source path: {item['path']}")
            source = source_root / relative
            if _sha256(source) != item["sha256"]:
                raise ScoreError(f"source hash changed before run: {item['path']}")
            destination = scope_root / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(source, destination)
            if _sha256(destination) != item["sha256"]:
                raise ScoreError(f"copied source hash mismatch: {item['path']}")
        try:
            yield scope_root
        finally:
            for item in items:
                if _sha256(source_root / item["path"]) != item["sha256"]:
                    raise ScoreError(f"source cache changed during run: {item['path']}")
                if _sha256(scope_root / item["path"]) != item["sha256"]:
                    raise ScoreError(f"temporary scope changed during run: {item['path']}")


def _response_dict(response: Any) -> dict[str, Any]:
    return response.model_dump() if hasattr(response, "model_dump") else response


async def _search_text(
    inspector: ProjectInspector, ledger: ToolLedger, query: str, cursor: str | None = None
) -> dict[str, Any] | None:
    arguments: dict[str, Any] = {"query": query, "file_glob": "**/*.kt", "limit": 50}
    if cursor:
        arguments["cursor"] = cursor
    response = await ledger.call(
        "search_project_text",
        arguments,
        lambda: asyncio.to_thread(
            inspector.search_project_text,
            query,
            "**/*.kt",
            50,
            cursor=cursor,
        ),
    )
    return _response_dict(response) if response is not None else None


async def _read_page(
    inspector: ProjectInspector,
    ledger: ToolLedger,
    path: str,
    start: int,
    end: int,
    evidence_line: int,
) -> Any:
    return await ledger.call(
        "read_project_file",
        {
            "relative_path": path,
            "start_line": start,
            "end_line": end,
            "max_chars": 12_000,
        },
        lambda: asyncio.to_thread(
            inspector.read_project_file,
            path,
            start_line=start,
            end_line=end,
            max_chars=12_000,
        ),
        read=True,
        evidence_line=evidence_line,
    )


def _page_source(page: Any) -> tuple[str, int]:
    """移除 read_project_file 的行号前缀，保留相对行位置。"""
    value = _response_dict(page)
    content = "\n".join(re.sub(r"^\d+: ?", "", line) for line in value["content"].splitlines())
    return content, value["start_line"]


def _covered(ledger: ToolLedger, path: str, line: int) -> bool:
    return any(
        receipt["delivered"]
        and receipt["path"] == path
        and receipt["start_line"] <= line <= receipt["end_line"]
        for receipt in ledger.read_receipts
    )


def _unique_locations(record: dict[str, Any]) -> list[tuple[str, int]]:
    locations: list[tuple[str, int]] = []
    for candidate in record["declaration_candidates"]:
        locations.append((candidate["path"], candidate["line"]))
    for call in record["call_candidates"]:
        locations.append((call["call_site"]["path"], call["call_site"]["line"]))
        for declaration in call["declaration_candidates"]:
            locations.append((declaration["path"], declaration["line"]))
    return list(dict.fromkeys(locations))


async def _add_readbacks(
    inspector: ProjectInspector, ledger: ToolLedger, record: dict[str, Any]
) -> None:
    for path, line in _unique_locations(record):
        if ledger.stop_reason:
            break
        if _covered(ledger, path, line):
            continue
        await _read_page(inspector, ledger, path, max(1, line - 2), line + 2, line)


def _finish_record(
    ledger: ToolLedger,
    question: dict[str, Any],
    declaration_candidates: list[dict[str, Any]],
    call_candidates: list[dict[str, Any]],
    finalize: bool = True,
    **extra: Any,
) -> dict[str, Any]:
    unresolved = [
        call["candidate_id"]
        for call in call_candidates
        if not call["declaration_candidates"]
        or call.get("resolution") in {"unknown", "unresolved", "supertype_resolution=unknown"}
    ]
    if finalize and ledger.stop_reason is None:
        ledger.stop_reason = "completed_with_failures" if ledger.failures else "completed"
    return {
        "target_id": question["target_id"],
        "question": question,
        "declaration_candidates": declaration_candidates,
        "call_candidates": call_candidates,
        "unresolved_candidates": unresolved,
        "tool_calls": ledger.tool_calls,
        "read_receipts": ledger.read_receipts,
        "failures": ledger.failures,
        "stop_reason": ledger.stop_reason,
        "cost": ledger.cost(),
        **extra,
    }


async def run_text_target(
    question: dict[str, Any],
    inspector: ProjectInspector,
    budget: EvalBudget,
    counter: TokenCounter,
) -> dict[str, Any]:
    """文本策略：字面量声明搜索、函数体词法调用提取、被调名声明搜索。"""
    ledger = ToolLedger("text", question["target_id"], budget, counter)
    declarations: list[dict[str, Any]] = []
    calls: list[dict[str, Any]] = []
    lexical_occurrences = 0
    try:
        async with asyncio.timeout(budget.max_seconds):
            cursor = None
            while not ledger.stop_reason:
                page = await _search_text(inspector, ledger, question["name"], cursor)
                if page is None:
                    break
                declarations.extend(declaration_candidates_from_text(page["matches"], question["name"]))
                cursor = page.get("next_cursor")
                if not cursor:
                    break
            declarations = list({(row["path"], row["line"]): row for row in declarations}.values())
            page = await _read_page(
                inspector,
                ledger,
                question["path"],
                question["declaration_line"],
                question["declaration_line"] + 199,
                question["declaration_line"],
            )
            if page is not None:
                source, first_line = _page_source(page)
                try:
                    occurrences = extract_call_occurrences(source, 1)
                    lexical_occurrences = len(occurrences)
                    declaration_cache: dict[str, list[dict[str, Any]]] = {}
                    for occurrence in occurrences:
                        name = occurrence["callee_name"]
                        if name not in declaration_cache and not ledger.stop_reason:
                            found: list[dict[str, Any]] = []
                            cursor = None
                            while not ledger.stop_reason:
                                found_page = await _search_text(inspector, ledger, name, cursor)
                                if found_page is None:
                                    break
                                found.extend(declaration_candidates_from_text(found_page["matches"], name))
                                cursor = found_page.get("next_cursor")
                                if not cursor:
                                    break
                            declaration_cache[name] = list(
                                {(row["path"], row["line"]): row for row in found}.values()
                            )
                        candidates = declaration_cache.get(name, [])
                        calls.append(
                            {
                                "candidate_id": f"{question['target_id']}-text-call-{len(calls) + 1:03d}",
                                "call_site": {
                                    "path": question["path"],
                                    "line": occurrence["line"] + first_line - 1,
                                },
                                "callee_name": name,
                                "expression": occurrence["expression"],
                                "declaration_candidates": candidates,
                                "resolution": "candidate" if candidates else "unresolved",
                                "source": "text_lexical_call",
                            }
                        )
                except ValueError as error:
                    ledger.failures.append(
                        {"tool": "lexical_body_extraction", "type": type(error).__name__, "message": str(error)}
                    )
                    ledger.stop_reason = "lexical_extraction_failed"
            record = _finish_record(ledger, question, declarations, calls, finalize=False)
            record["lexical_call_occurrences"] = lexical_occurrences
            await _add_readbacks(inspector, ledger, record)
            return _finish_record(
                ledger,
                question,
                declarations,
                calls,
                lexical_call_occurrences=lexical_occurrences,
            )
    except TimeoutError:
        ledger.failures.append(
            {"tool": "target", "type": "timeout", "message": "target exceeded 60 seconds"}
        )
        ledger.stop_reason = "time_budget_exhausted"
        return _finish_record(ledger, question, declarations, calls)


async def run_builtin_target(
    question: dict[str, Any],
    backend: CodeIndexBackend,
    budget: EvalBudget,
    counter: TokenCounter,
) -> dict[str, Any]:
    """内置策略：符号搜索、精确文件 outline、outbound depth-1 trace。"""
    inspector = backend.inspector
    ledger = ToolLedger("builtin", question["target_id"], budget, counter)
    declarations: list[dict[str, Any]] = []
    outline_candidates: list[dict[str, Any]] = []
    calls: list[dict[str, Any]] = []
    try:
        async with asyncio.timeout(budget.max_seconds):
            searched = await ledger.call(
                "search_code_symbols",
                {"query": question["name"], "file_pattern": "**/*.kt", "limit": 50},
                lambda: backend.search_symbols(question["name"], file_pattern="**/*.kt", limit=50),
            )
            if searched is not None:
                declarations = declaration_candidates_from_symbols(searched)
            outlined = await ledger.call(
                "get_code_outline",
                {"relative_path": question["path"], "limit": 100},
                lambda: backend.file_outline(question["path"], limit=100),
            )
            if outlined is not None:
                outline_candidates = declaration_candidates_from_symbols(
                    outlined, default_path=question["path"], source="builtin_outline"
                )
            target = next(
                (
                    row
                    for row in outline_candidates
                    if row["name"] == question["name"] and row["line"] == question["declaration_line"]
                ),
                None,
            )
            await _read_page(
                inspector,
                ledger,
                question["path"],
                question["declaration_line"],
                question["declaration_line"] + 199,
                question["declaration_line"],
            )
            if target is None:
                ledger.failures.append(
                    {
                        "tool": "get_code_outline",
                        "type": "target_qn_not_found",
                        "message": "question declaration was not present in outline",
                    }
                )
                ledger.stop_reason = "target_qn_not_found"
            cursor = None
            while target is not None and not ledger.stop_reason:
                arguments: dict[str, Any] = {
                    "function_name": target["qn"],
                    "direction": "outbound",
                    "depth": 1,
                    "limit": 6,
                }
                if cursor:
                    arguments["callee_cursor"] = cursor
                traced = await ledger.call(
                    "trace_code_path",
                    arguments,
                    lambda arguments=arguments: backend.trace(
                        arguments["function_name"],
                        direction="outbound",
                        depth=1,
                        limit=6,
                        callee_cursor=arguments.get("callee_cursor"),
                    ),
                )
                if traced is None:
                    break
                for call in call_candidates_from_trace(traced, question):
                    call["candidate_id"] = f"{question['target_id']}-builtin-call-{len(calls) + 1:03d}"
                    calls.append(call)
                cursor = traced.get("navigation", {}).get("callee_page", {}).get("next_cursor")
                if not cursor:
                    break
            record = _finish_record(
                ledger,
                question,
                declarations,
                calls,
                finalize=False,
                outline_candidates=outline_candidates,
                target_qn=target["qn"] if target else None,
            )
            await _add_readbacks(inspector, ledger, record)
            return _finish_record(
                ledger,
                question,
                declarations,
                calls,
                outline_candidates=outline_candidates,
                target_qn=target["qn"] if target else None,
            )
    except TimeoutError:
        ledger.failures.append(
            {"tool": "target", "type": "timeout", "message": "target exceeded 60 seconds"}
        )
        ledger.stop_reason = "time_budget_exhausted"
        return _finish_record(ledger, question, declarations, calls, outline_candidates=outline_candidates)


async def _run(labels_path: Path, output_dir: Path) -> None:
    metadata, questions = load_approved_questions(labels_path)
    budget = EvalBudget()
    counter = TokenCounter()
    output_dir.mkdir(parents=True, exist_ok=False)
    questions_sha256 = hashlib.sha256(canonical_json(questions).encode("utf-8")).hexdigest()
    _atomic_write_json(
        output_dir / "questions.json",
        {"labels_sha256": metadata["labels_sha256"], "questions_sha256": questions_sha256, "questions": questions},
    )
    repo_root = Path(__file__).resolve().parents[2]
    agent_commit = await asyncio.to_thread(
        subprocess.check_output, ["git", "rev-parse", "HEAD"], cwd=repo_root, text=True
    )
    config: dict[str, Any] = {
        "schema_version": 1,
        "complete": False,
        "started_at": _utc_now(),
        "agent_commit": agent_commit.strip(),
        "labels_path": str(labels_path.resolve()),
        "labels_sha256": metadata["labels_sha256"],
        "questions_sha256": questions_sha256,
        "source_commit": metadata["source_commit"],
        "source_files": metadata["source_files"],
        "scope": "temporary directory containing exactly the approved 15 files",
        "budget": asdict(budget),
        "tokenizer": {"library": "tiktoken", "version": tiktoken.__version__, "encoding": counter.encoding_name},
        "token_meaning": "canonical JSON tool request and response tokens; not model billing tokens",
        "method_order": "alternated by target index; no concurrent model calls",
        "runner_sha256": _sha256(Path(__file__)),
        "library_sha256": _sha256(Path(__file__).with_name("kotlin_r2_eval_lib.py")),
        "platform": {"system": platform.platform(), "python": platform.python_version(), "machine": platform.machine()},
    }
    _atomic_write_json(output_dir / "run-config.json", config)
    raw = {
        method: {
            "schema_version": 1,
            "method": method,
            "complete": False,
            "labels_sha256": metadata["labels_sha256"],
            "questions_sha256": questions_sha256,
            "budget": asdict(budget),
            "targets": [],
        }
        for method in ("text", "builtin")
    }
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    os.environ["HARMONY_AGENT_CODE_INDEX_COMMAND"] = ""
    os.environ["HARMONY_AGENT_CODE_INDEX_TIMEOUT_SECONDS"] = str(budget.max_seconds)
    with temporary_scope(metadata) as scope_root:
        text_inspector = ProjectInspector(scope_root)
        builtin = CodeIndexBackend(ProjectInspector(scope_root))
        try:
            for index, question in enumerate(questions):
                methods = ("text", "builtin") if index % 2 == 0 else ("builtin", "text")
                for method in methods:
                    if method == "text":
                        result = await run_text_target(question, text_inspector, budget, counter)
                    else:
                        result = await run_builtin_target(question, builtin, budget, counter)
                    result["execution_order"] = index * 2 + methods.index(method) + 1
                    raw[method]["targets"].append(result)
                    _atomic_write_json(output_dir / f"raw-{method}.json", raw[method])
        finally:
            await builtin.aclose()
    for method in raw.values():
        method["complete"] = True
        method["source_unchanged"] = True
        _atomic_write_json(output_dir / f"raw-{method['method']}.json", method)
    config.update(complete=True, finished_at=_utc_now(), source_unchanged=True)
    _atomic_write_json(output_dir / "run-config.json", config)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    run_parser = subparsers.add_parser("run")
    run_parser.add_argument("--labels", type=Path, required=True)
    run_parser.add_argument("--output-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "run":
        asyncio.run(_run(args.labels, args.output_dir))


if __name__ == "__main__":
    main()
