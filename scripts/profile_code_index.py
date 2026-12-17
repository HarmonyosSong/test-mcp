"""Measure optional index lifecycle against an explicitly selected local repository.

No model calls or production configuration changes. Results contain navigation,
timings and sampled engine RSS, without source bodies. Use a new output filename.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import platform
import shutil
import statistics
import tempfile
import time
from collections import Counter
from pathlib import Path
from typing import Any

from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable
from harmony_repo_mcp.inspector import ProjectInspector


class MeasuredBackend(CodeIndexBackend):
    def __init__(self, inspector: ProjectInspector) -> None:
        super().__init__(inspector)
        self.operations: list[dict[str, Any]] = []
        self.snapshots: list[float] = []
        self.import_navigation_ms: list[float] = []

    async def _import_navigation(self, result, arguments, contents):
        start = time.monotonic()
        try:
            return await super()._import_navigation(result, arguments, contents)
        finally:
            self.import_navigation_ms.append((time.monotonic() - start) * 1000)

    async def _snapshot(self, **kwargs):
        start = time.monotonic()
        try:
            return await super()._snapshot(**kwargs)
        finally:
            self.snapshots.append((time.monotonic() - start) * 1000)

    async def _run_tool(self, tool: str, arguments: dict[str, Any]):
        start = time.monotonic()
        try:
            return await super()._run_tool(tool, arguments)
        finally:
            self.operations.append({"tool": tool, "elapsed_ms": (time.monotonic() - start) * 1000})


def parse_process_table(output: bytes) -> dict[int, tuple[int, int]]:
    """POSIX ps emits PID, parent PID and RSS in KiB, without command strings."""
    table = {}
    for line in output.splitlines():
        fields = line.split()
        if len(fields) != 3 or not all(field.isdigit() for field in fields):
            raise ValueError("Unexpected ps process table")
        pid, parent, rss = map(int, fields)
        if pid < 1:
            raise ValueError("Invalid ps process identifier")
        table[pid] = (parent, rss)
    return table


def descendant_rss(table: dict[int, tuple[int, int]], known: set[int]) -> dict[int, int]:
    """Keep previously observed descendants even if a launcher exits first."""
    selected = set(known)
    while True:
        children = {pid for pid, (parent, _) in table.items() if parent in selected}
        if children <= selected:
            break
        selected.update(children)
    return {pid: rss for pid, (_, rss) in table.items() if pid in selected}


async def process_table() -> dict[int, tuple[int, int]] | None:
    ps = shutil.which("ps") if platform.system() in {"Darwin", "Linux"} else None
    if not ps:
        return None
    probe = await asyncio.create_subprocess_exec(
        ps, "-axo", "pid=,ppid=,rss=",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
    )
    try:
        output, _ = await asyncio.wait_for(probe.communicate(), timeout=2)
        return parse_process_table(output) if probe.returncode == 0 else None
    finally:
        if probe.returncode is None:
            try:
                probe.kill()
            except ProcessLookupError:
                pass
            await probe.wait()


async def sample_rss(
    backend: MeasuredBackend, samples: list[dict[str, int]], known: set[int], interval: float,
) -> None:
    while True:
        process = backend._worker._process
        if process and process.returncode is None:
            known.add(process.pid)
            table = await process_table()
            if table is None:
                return
            tree = descendant_rss(table, known)
            known.update(tree)
            if tree:
                samples.append({"rss": sum(tree.values()), "processes": len(tree)})
        await asyncio.sleep(interval)


async def wait_descendants(known: set[int], timeout: float = 1) -> dict[str, Any]:
    start = time.monotonic()
    initial = None
    while True:
        table = await process_table()
        remaining = descendant_rss(table, known) if table is not None else None
        if initial is None and remaining is not None:
            initial = len(remaining)
        if remaining is None or not remaining or time.monotonic() - start >= timeout:
            return {"immediate_remaining": initial,
                    "remaining": len(remaining) if remaining is not None else None,
                    "wait_ms": round((time.monotonic() - start) * 1000, 3)}
        # Observe natural shutdown only. This profiling tool never kills processes.
        known.update(remaining)
        await asyncio.sleep(0.1)


async def profile(
    backend: MeasuredBackend, path: str, symbol: str, repeats: int, interval: float = 0.1,
) -> dict[str, Any]:
    fingerprint, contents = await backend._snapshot()
    backend.snapshots.clear()
    report: dict[str, Any] = {
        "source": {"sha256": fingerprint, "files": len(contents),
                   "bytes": sum(map(len, contents.values())),
                   "extensions": dict(sorted(Counter(Path(p).suffix for p in contents).items()))},
        "repeats": repeats, "queries": [], "errors": [],
    }
    samples: list[dict[str, int]] = []
    known: set[int] = set()
    sampler = asyncio.create_task(sample_rss(backend, samples, known, interval))
    processes: dict[int, asyncio.subprocess.Process] = {}
    start = time.monotonic()
    trace_symbol = symbol
    try:
        for repeat in range(repeats):
            for operation in ("outline", "symbols", "callers"):
                began = time.monotonic()
                if operation == "outline":
                    result = await backend.file_outline(path)
                    navigation = result.get("navigation", {})
                    columns = navigation.get("cols", [])
                    candidates = [dict(zip(columns, row, strict=False))
                                  for row in navigation.get("rows", [])]
                    exact = [row["qn"] for row in candidates if row.get("name") == symbol
                             and row.get("label") in {"Function", "Method", "Constructor"}
                             and isinstance(row.get("qn"), str)]
                    trace_symbol = exact[0] if len(exact) == 1 else symbol
                elif operation == "symbols":
                    result = await backend.search_symbols(symbol, limit=20)
                else:
                    result = await backend.trace(trace_symbol, depth=2)
                process = backend._worker._process
                if process:
                    processes[process.pid] = process
                report["queries"].append({
                    "repeat": repeat, "operation": operation,
                    "elapsed_ms": round((time.monotonic() - began) * 1000, 3),
                    "navigation": result,
                })
                if result["adapter_truncated"]:
                    report["errors"].append(f"{operation}: adapter output truncated")
    except (CodeIndexUnavailable, OSError, ValueError, TypeError, KeyError) as error:
        # Adapter errors are bounded, but arbitrary exception messages may contain source.
        report["errors"].append(type(error).__name__)
    finally:
        process = backend._worker._process
        if process:
            processes[process.pid] = process
        closing = time.monotonic()
        await backend.aclose()
        report["close_ms"] = round((time.monotonic() - closing) * 1000, 3)
        report["elapsed_ms"] = round((time.monotonic() - start) * 1000, 3)
        sampler.cancel()
        results = await asyncio.gather(sampler, return_exceptions=True)
        sampler_error = results[0]
        report["rss"] = {
            "unit": "KiB", "sample_interval_seconds": interval, "samples": len(samples),
            "sampled_peak": max(row["rss"] for row in samples) if samples else None,
            "last_running_sample": samples[-1]["rss"] if samples else None,
            "max_processes": max(row["processes"] for row in samples) if samples else None,
            "observed_processes": len(known),
            "error": type(sampler_error).__name__ if isinstance(sampler_error, Exception) else None,
            "scope": "Observed engine descendants, sampled RSS sum, excludes adapter and OS cache",
        }
        descendants = await wait_descendants(known | set(processes))
        report["lifecycle"] = {
            "worker_starts": len(processes),
            "exit_codes": [process.returncode for process in processes.values()],
            "all_exited": bool(processes) and all(p.returncode is not None for p in processes.values()),
            "descendants": descendants,
        }
    after, _ = await backend._snapshot()
    report["source_unchanged"] = after == fingerprint
    report["engine_operations"] = backend.operations
    report["import_navigation_ms"] = getattr(backend, "import_navigation_ms", [])
    report["snapshot_checks"] = {"count": len(backend.snapshots),
                                 "total_ms": round(sum(backend.snapshots), 3)}
    # Warm means repeated queries against this same process, after first outline/index.
    warm = [row["elapsed_ms"] for row in report["queries"]][1:]
    report["warm_queries"] = {
        "count": len(warm), "median_ms": statistics.median(warm) if warm else None,
        "max_ms": max(warm) if warm else None,
    }
    if len(processes) != 1 or not report["lifecycle"]["all_exited"]:
        report["errors"].append("Expected one reused engine process and complete shutdown")
    if report["lifecycle"]["descendants"]["remaining"]:
        report["errors"].append("Observed engine descendants remain after shutdown")
    if not report["source_unchanged"]:
        report["errors"].append("Selected source changed during profiling")
    return report


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--command", required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--outline", required=True)
    parser.add_argument("--symbol", required=True)
    parser.add_argument("--repeats", type=int, default=3)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not 1 <= args.repeats <= 20:
        parser.error("repeats must be between 1 and 20")
    if args.output.exists():
        parser.error("Output already exists, choose a new filename")
    executable = Path(args.command).resolve(strict=True)
    inspector = ProjectInspector(args.root)
    # Validate selection before launching a process or copying source.
    inspector.validate_project_text_file(args.outline)
    if not args.symbol.strip() or len(args.symbol) > 300:
        parser.error("symbol must contain 1–300 characters")
    temporary = tempfile.TemporaryDirectory(prefix="harmony-index-profile-")
    cleanup_error = None
    cleanup_attempts = 0
    try:
        os.environ.update({
            "HARMONY_AGENT_CODE_INDEX_COMMAND": str(executable),
            "HARMONY_AGENT_CODE_INDEX_TRANSPORT": "stdio",
            "HARMONY_AGENT_CODE_INDEX_MODE": "fast",
            "HARMONY_AGENT_CODE_INDEX_CACHE": temporary.name,
        })
        report = await profile(MeasuredBackend(inspector), args.outline, args.symbol, args.repeats)
    finally:
        # A packaged engine can finish background cache writes just after its
        # launcher exits. Preserve the report even if private-cache cleanup fails.
        for attempt in range(3):
            cleanup_attempts = attempt + 1
            try:
                temporary.cleanup()
                cleanup_error = None
                break
            except OSError as error:
                cleanup_error = type(error).__name__
                await asyncio.sleep(0.1 * (attempt + 1))
    report["cache_cleanup"] = {"attempts": cleanup_attempts, "error": cleanup_error}
    if cleanup_error:
        report["errors"].append("Private-cache cleanup failed")
    report.update({
        "engine": "codebase-memory-mcp 0.12.1", "transport": "stdio",
        "engine_sha256": hashlib.sha256(executable.read_bytes()).hexdigest(),
        "profiler_sha256": hashlib.sha256(Path(__file__).read_bytes()).hexdigest(),
        "host": {"os": platform.system(), "release": platform.release(),
                 "machine": platform.machine(), "python": platform.python_version()},
        "selected": {"outline": args.outline, "symbol": args.symbol},
    })
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as output:
        output.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if report["errors"]:
        raise SystemExit("Profile incomplete, inspect errors in the saved report")
    print(f"Profiled {report['source']['files']} files, {len(report['queries'])} queries")


if __name__ == "__main__":
    asyncio.run(main())
