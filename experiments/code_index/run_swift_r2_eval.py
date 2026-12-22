"""执行 Swift 固定回归集的原始配对检索；本进程不读取调用答案进行评分。"""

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

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

import tiktoken
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector
from swift_r2_eval_lib import (
    EvalBudget,
    ScoreError,
    TokenCounter,
    ToolLedger,
    _mask_swift_non_code,
    call_candidates_from_trace,
    canonical_json,
    declaration_candidates_from_symbols,
    declaration_candidates_from_text,
    extract_call_occurrences,
    load_regression_labels,
    unresolved_diagnostics_from_trace,
)


def _utc_now():
    return datetime.datetime.now(datetime.UTC).isoformat()


def _targets_complete(targets):
    return bool(targets) and all(
        target.get("stop_reason") == "completed" and not target.get("failures")
        for target in targets
    )


def _sha256(path):
    return hashlib.sha256(Path(path).read_bytes()).hexdigest()


def _atomic_write_json(path, value):
    path = Path(path)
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
def temporary_scope(metadata):
    """校验原始缓存和冻结副本，只把清单文件复制到临时运行范围。"""
    original = Path(metadata["workspace_path"]).resolve(strict=True)
    frozen = Path(metadata["scope_directory"]).resolve(strict=True)
    manifest = frozen.parent / "manifest.json"
    if _sha256(manifest) != metadata["source_manifest_sha256"]:
        raise ScoreError("Swift source manifest hash mismatch")
    items = metadata["source_files"]
    with tempfile.TemporaryDirectory(prefix="swift-regression-eval-") as directory:
        scope = Path(directory)
        for item in items:
            relative = Path(item["path"])
            if relative.is_absolute() or ".." in relative.parts:
                raise ScoreError(f"unsafe source path: {item['path']}")
            for root in (original, frozen):
                if _sha256(root / relative) != item["sha256"]:
                    raise ScoreError(f"source hash changed before run: {root / relative}")
            destination = scope / relative
            destination.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(frozen / relative, destination)
            if _sha256(destination) != item["sha256"]:
                raise ScoreError(f"temporary copy hash mismatch: {item['path']}")
        try:
            yield scope
        finally:
            for item in items:
                for root in (original, frozen, scope):
                    if _sha256(root / item["path"]) != item["sha256"]:
                        raise ScoreError(f"source changed during run: {root / item['path']}")


def _response_dict(response):
    return response.model_dump() if hasattr(response, "model_dump") else response


async def _search_text(inspector, ledger, query, cursor=None):
    arguments = {"query": query, "file_glob": "**/*.swift", "limit": 100}
    if cursor:
        arguments["cursor"] = cursor
    response = await ledger.call(
        "search_project_text",
        arguments,
        lambda: asyncio.to_thread(
            inspector.search_project_text, query, "**/*.swift", 100, cursor=cursor
        ),
    )
    return _response_dict(response) if response is not None else None


async def _read_page(inspector, ledger, path, start, end, evidence_line):
    return await ledger.call(
        "read_project_file",
        {
            "relative_path": path,
            "start_line": start,
            "end_line": end,
            "max_chars": 16_000,
        },
        lambda: asyncio.to_thread(
            inspector.read_project_file,
            path,
            start_line=start,
            end_line=end,
            max_chars=16_000,
        ),
        read=True,
        evidence_line=evidence_line,
    )


def _page_source(page):
    value = _response_dict(page)
    content = "\n".join(
        re.sub(r"^\d+: ?", "", line) for line in value["content"].splitlines()
    )
    return content, value["start_line"]


def _covered(ledger, path, line):
    return any(
        row["delivered"]
        and row["path"] == path
        and row["start_line"] <= line <= row["end_line"]
        for row in ledger.read_receipts
    )


def _unique_locations(record):
    locations = []
    for row in record["declaration_candidates"]:
        locations.append((row["path"], row["line"]))
    for call in record["call_candidates"]:
        locations.append((call["call_site"]["path"], call["call_site"]["line"]))
        for row in call["declaration_candidates"]:
            locations.append((row["path"], row["line"]))
        if call.get("caller_declaration"):
            row = call["caller_declaration"]
            locations.append((row["path"], row["line"]))
    return list(dict.fromkeys(locations))


async def _add_readbacks(inspector, ledger, record):
    for path, line in _unique_locations(record):
        if ledger.stop_reason:
            break
        if not _covered(ledger, path, line):
            await _read_page(inspector, ledger, path, max(1, line - 2), line + 2, line)


def _finish_record(ledger, question, declarations, calls, finalize=True, **extra):
    if finalize and ledger.stop_reason is None:
        ledger.stop_reason = "completed_with_failures" if ledger.failures else "completed"
    return {
        "target_id": question["target_id"],
        "question": question,
        "declaration_candidates": declarations,
        "call_candidates": calls,
        "unresolved_candidates": [
            call["candidate_id"] for call in calls if call["resolution"] == "unresolved"
        ],
        "tool_calls": ledger.tool_calls,
        "read_receipts": ledger.read_receipts,
        "failures": ledger.failures,
        "stop_reason": ledger.stop_reason,
        "cost": ledger.cost(),
        **extra,
    }


async def run_text_target(question, inspector, budget, counter):
    """文本策略：声明搜索、inbound 字面调用或 outbound 有界词法 BFS。"""
    ledger = ToolLedger("text", question["target_id"], budget, counter)
    declarations = []
    calls = []
    declaration_cache = {}

    async def search_declarations(name):
        if name in declaration_cache:
            return declaration_cache[name]
        found = []
        cursor = None
        while not ledger.stop_reason:
            page = await _search_text(inspector, ledger, name, cursor)
            if page is None:
                break
            found.extend(declaration_candidates_from_text(page["matches"], name))
            cursor = page.get("next_cursor")
            if not cursor:
                break
        declaration_cache[name] = list({(row["path"], row["line"]): row for row in found}.values())
        return declaration_cache[name]

    try:
        async with asyncio.timeout(budget.max_seconds):
            declarations = list(await search_declarations(question["name"]))
            if question["direction"] == "inbound":
                cursor = None
                declaration_locations = {(row["path"], row["line"]) for row in declarations}
                pattern = re.compile(r"(?<![\w$])" + re.escape(question["name"]) + r"\s*\(")
                while not ledger.stop_reason:
                    page = await _search_text(inspector, ledger, question["name"], cursor)
                    if page is None:
                        break
                    for match in page["matches"]:
                        location = (match["path"], match["line"])
                        if location in declaration_locations:
                            continue
                        excerpt = match["excerpt"]
                        masked = _mask_swift_non_code(excerpt)
                        if not pattern.search(masked):
                            continue
                        calls.append(
                            {
                                "candidate_id": f"{question['target_id']}-text-call-{len(calls) + 1:03d}",
                                "call_site": {"path": match["path"], "line": match["line"]},
                                "callee_name": question["name"],
                                "direction": "inbound",
                                "hop": 1,
                                "expression": excerpt.strip(),
                                "declaration_candidates": declarations,
                                "resolution": "lexical_candidate" if declarations else "unresolved",
                                "source": "text_lexical_call",
                            }
                        )
                    cursor = page.get("next_cursor")
                    if not cursor:
                        break
                await _read_page(
                    inspector,
                    ledger,
                    question["path"],
                    max(1, question["declaration_line"] - 2),
                    question["declaration_line"] + 2,
                    question["declaration_line"],
                )
            else:
                pending = [
                    {
                        "path": question["path"],
                        "line": question["declaration_line"],
                        "name": question["name"],
                        "_hop": 0,
                    }
                ]
                visited = {(question["path"], question["declaration_line"])}
                while pending and not ledger.stop_reason:
                    declaration = pending.pop(0)
                    page = await _read_page(
                        inspector,
                        ledger,
                        declaration["path"],
                        declaration["line"],
                        declaration["line"] + 199,
                        declaration["line"],
                    )
                    if page is None:
                        break
                    source, first_line = _page_source(page)
                    try:
                        occurrences = extract_call_occurrences(source, 1)
                    except ValueError as error:
                        ledger.failures.append(
                            {
                                "tool": "lexical_body_extraction",
                                "type": type(error).__name__,
                                "message": str(error),
                            }
                        )
                        continue
                    for occurrence in occurrences:
                        found = list(await search_declarations(occurrence["callee_name"]))
                        call = {
                            "candidate_id": f"{question['target_id']}-text-call-{len(calls) + 1:03d}",
                            "call_site": {
                                "path": declaration["path"],
                                "line": occurrence["line"] + first_line - 1,
                            },
                            "callee_name": occurrence["callee_name"],
                            "direction": "outbound",
                            "hop": declaration["_hop"] + 1,
                            "expression": occurrence["expression"],
                            "declaration_candidates": found,
                            "resolution": "lexical_candidate" if found else "unresolved",
                            "source": "text_lexical_call",
                        }
                        calls.append(call)
                        if call["hop"] < question["depth"]:
                            for target in found:
                                key = (target["path"], target["line"])
                                if key not in visited:
                                    visited.add(key)
                                    pending.append({**target, "_hop": call["hop"]})
            record = _finish_record(
                ledger, question, declarations, calls, finalize=False,
                unresolved_diagnostics=[], unresolved_limited=False,
            )
            await _add_readbacks(inspector, ledger, record)
            return _finish_record(
                ledger, question, declarations, calls,
                unresolved_diagnostics=[], unresolved_limited=False,
            )
    except TimeoutError:
        ledger.failures.append(
            {"tool": "target", "type": "timeout", "message": "target exceeded time budget"}
        )
        ledger.stop_reason = "time_budget_exhausted"
        return _finish_record(
            ledger, question, declarations, calls,
            unresolved_diagnostics=[], unresolved_limited=False,
        )


async def run_builtin_target(question, backend, budget, counter):
    """内置策略：符号搜索、精确 outline、同方向/深度的 trace 和统一回读。"""
    inspector = backend.inspector
    ledger = ToolLedger("builtin", question["target_id"], budget, counter)
    declarations = []
    outline_candidates = []
    calls = []
    unresolved_diagnostics = []
    unresolved_limited = False
    target = None
    try:
        async with asyncio.timeout(budget.max_seconds):
            searched = await ledger.call(
                "search_code_symbols",
                {"query": question["name"], "file_pattern": "**/*.swift", "limit": 100},
                lambda: backend.search_symbols(question["name"], file_pattern="**/*.swift", limit=100),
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
                max(1, question["declaration_line"] - 2),
                question["declaration_line"] + 2,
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
                arguments = {
                    "function_name": target["qn"],
                    "direction": question["direction"],
                    "depth": question["depth"],
                    "limit": 6,
                }
                cursor_name = "caller_cursor" if question["direction"] == "inbound" else "callee_cursor"
                if cursor:
                    arguments[cursor_name] = cursor
                traced = await ledger.call(
                    "trace_code_path",
                    arguments,
                    lambda arguments=arguments: backend.trace(
                        arguments["function_name"],
                        direction=arguments["direction"],
                        depth=arguments["depth"],
                        limit=arguments["limit"],
                        caller_cursor=arguments.get("caller_cursor"),
                        callee_cursor=arguments.get("callee_cursor"),
                    ),
                )
                if traced is None:
                    break
                for call in call_candidates_from_trace(traced, question, target["qn"]):
                    call["candidate_id"] = f"{question['target_id']}-builtin-call-{len(calls) + 1:03d}"
                    calls.append(call)
                page_diagnostics, limited = unresolved_diagnostics_from_trace(traced, question)
                unresolved_diagnostics.extend(page_diagnostics)
                unresolved_limited = unresolved_limited or limited
                page_key = "caller_page" if question["direction"] == "inbound" else "callee_page"
                cursor = traced.get("navigation", {}).get(page_key, {}).get("next_cursor")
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
                unresolved_diagnostics=unresolved_diagnostics,
                unresolved_limited=unresolved_limited,
            )
            await _add_readbacks(inspector, ledger, record)
            return _finish_record(
                ledger,
                question,
                declarations,
                calls,
                outline_candidates=outline_candidates,
                target_qn=target["qn"] if target else None,
                unresolved_diagnostics=unresolved_diagnostics,
                unresolved_limited=unresolved_limited,
            )
    except TimeoutError:
        ledger.failures.append(
            {"tool": "target", "type": "timeout", "message": "target exceeded time budget"}
        )
        ledger.stop_reason = "time_budget_exhausted"
        return _finish_record(
            ledger,
            question,
            declarations,
            calls,
            outline_candidates=outline_candidates,
            unresolved_diagnostics=unresolved_diagnostics,
            unresolved_limited=unresolved_limited,
        )


async def _run(labels_path, output_dir):
    metadata, questions = load_regression_labels(labels_path)
    budget = EvalBudget()
    counter = TokenCounter()
    output_dir.mkdir(parents=True, exist_ok=False)
    questions_sha256 = hashlib.sha256(canonical_json(questions).encode()).hexdigest()
    _atomic_write_json(
        output_dir / "questions.json",
        {
            "labels_sha256": metadata["labels_sha256"],
            "questions_sha256": questions_sha256,
            "questions": questions,
        },
    )
    repo_root = Path(__file__).resolve().parents[2]
    agent_commit = await asyncio.to_thread(
        subprocess.check_output, ["git", "rev-parse", "HEAD"], cwd=repo_root, text=True
    )
    config = {
        "schema_version": 1,
        "complete": False,
        "started_at": _utc_now(),
        "agent_commit": agent_commit.strip(),
        "labels_path": str(labels_path.resolve()),
        "labels_sha256": metadata["labels_sha256"],
        "questions_sha256": questions_sha256,
        "source_commit": metadata["source_commit"],
        "source_files": metadata["source_files"],
        "source_manifest_sha256": metadata["source_manifest_sha256"],
        "scope": "original cache + frozen copies verified; temporary directory contains exactly eleven files",
        "budget": asdict(budget),
        "tokenizer": {
            "library": "tiktoken",
            "version": tiktoken.__version__,
            "encoding": counter.encoding_name,
        },
        "token_meaning": "canonical JSON tool request and response tokens; not model billing tokens",
        "method_order": "alternated by target index; no concurrent model calls",
        "runner_sha256": _sha256(Path(__file__)),
        "library_sha256": _sha256(Path(__file__).with_name("swift_r2_eval_lib.py")),
        "implementation_sha256": {
            name: _sha256(repo_root / "mcp_server/src/harmony_repo_mcp" / name)
            for name in ("swift_index.py", "builtin_index.py")
        },
        "platform": {
            "system": platform.platform(),
            "python": platform.python_version(),
            "machine": platform.machine(),
        },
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
    with temporary_scope(metadata) as scope:
        text_inspector = ProjectInspector(scope)
        builtin = CodeIndexBackend(ProjectInspector(scope))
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
    for value in raw.values():
        value["complete"] = _targets_complete(value["targets"])
        value["source_unchanged"] = True
        _atomic_write_json(output_dir / f"raw-{value['method']}.json", value)
    config.update(
        complete=all(value["complete"] for value in raw.values()),
        finished_at=_utc_now(),
        source_unchanged=True,
    )
    _atomic_write_json(output_dir / "run-config.json", config)


def main():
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
