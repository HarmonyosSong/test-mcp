"""Run the real optional AST engine against fixed cross-platform caller cases.

Run with uv run --project mcp_server python scripts/verify_graph_callers.py
--command /path/to/codebase-memory-mcp --output /path/to/results.json.
The executable must report version 0.12.1. No model or production config is used.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import tempfile
import time
from pathlib import Path

from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector


def compare_reports(previous: dict, current: dict) -> dict:
    """Compare all navigation fields except the temporary source root identity."""
    if (
        previous["dataset_sha256"] != current["dataset_sha256"]
        or previous["engine"] != current["engine"]
    ):
        raise ValueError("Engine or dataset changed")

    def navigation(row: dict) -> str:
        snapshot = row["outline"]["snapshot_id"]
        if (
            not snapshot
            or row["trace"]["snapshot_id"] != snapshot
            or row["outline"]["adapter_truncated"]
            or row["trace"]["adapter_truncated"]
        ):
            raise ValueError("Incomplete or stale navigation")
        fields = (
            "case",
            "platform",
            "outline",
            "trace",
            "expected_paths",
            "observed_paths",
        )
        return json.dumps({k: row[k] for k in fields}, sort_keys=True).replace(
            snapshot, "<root>"
        )

    if len(current["cases"]) != 6 or len(previous["cases"]) != 6:
        raise ValueError("Expected six platform cases")
    mismatches = [
        [old["case"], old["platform"]]
        for old, new in zip(previous["cases"], current["cases"], strict=True)
        if navigation(old) != navigation(new)
    ]
    return {
        "baseline_transport": previous["transport"],
        "mismatches": mismatches,
        "baseline_ms": sum(row["elapsed_ms"] for row in previous["cases"]),
        "candidate_ms": sum(row["elapsed_ms"] for row in current["cases"]),
    }


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--command", required=True)
    parser.add_argument("--transport", choices=("cli", "stdio"), default="stdio")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args()
    if args.baseline and args.output.resolve() == args.baseline.resolve():
        parser.error("Use a different output path from the baseline")
    root = Path(__file__).resolve().parents[1]
    dataset = root / "runtime/src/evaluation/datasets/async-object-callers.jsonl"
    raw = dataset.read_bytes()
    symbols = {
        "awaited-transport": "upload",
        "object-wrapper": "assemble",
        "awaited-alias": "enqueue",
    }
    os.environ["HARMONY_AGENT_CODE_INDEX_COMMAND"] = args.command
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "fast"
    os.environ["HARMONY_AGENT_CODE_INDEX_TRANSPORT"] = args.transport
    report: dict = {
        "transport": args.transport,
        "engine": "codebase-memory-mcp 0.12.1",
        "dataset_sha256": hashlib.sha256(raw).hexdigest(),
        "cases": [],
    }
    with tempfile.TemporaryDirectory(prefix="harmony-graph-contract-") as directory:
        temporary = Path(directory)
        os.environ["HARMONY_AGENT_CODE_INDEX_CACHE"] = str(temporary / "cache")
        for case in map(json.loads, raw.decode().splitlines()):
            for platform, files in case["platform_files"].items():
                work = temporary / "fixtures" / case["id"] / platform
                work.mkdir(parents=True)
                for relative, body in files.items():
                    path = work / relative
                    path.parent.mkdir(parents=True, exist_ok=True)
                    path.write_text(body)
                backend = CodeIndexBackend(ProjectInspector(work))
                start = time.monotonic()
                try:
                    outline = await backend.file_outline(next(iter(files)))
                    first = time.monotonic()
                    navigation = outline["navigation"]
                    columns = navigation.get("cols", [])
                    rows = [
                        dict(zip(columns, row, strict=False))
                        for row in navigation.get("rows", [])
                    ]
                    matches = [
                        row["qn"]
                        for row in rows
                        if row.get("name") == symbols[case["id"]]
                        and row.get("label") in {"Function", "Method"}
                        and isinstance(row.get("qn"), str)
                    ]
                    if len(matches) != 1:
                        raise ValueError(
                            f"No unique outlined target for {case['id']}/{platform}"
                        )
                    trace = await backend.trace(matches[0], depth=2)
                    traced = time.monotonic()
                finally:
                    await backend.aclose()
                locations = trace["navigation"].get("locations", [])
                expected = {path for path in files if not path.startswith("net/")}
                native = {item["path"] for item in locations}
                supplement = {
                    item["path"]
                    for item in trace["navigation"]
                    .get("import_navigation", {})
                    .get("locations", [])
                }
                observed = native | supplement
                row = {
                    "case": case["id"],
                    "platform": platform,
                    "outline_with_index_ms": round((first - start) * 1000),
                    "trace_with_locations_ms": round((traced - first) * 1000),
                    "close_ms": round((time.monotonic() - traced) * 1000),
                    "elapsed_ms": round((time.monotonic() - start) * 1000),
                    "outline": outline,
                    "trace": trace,
                    "expected_paths": sorted(expected),
                    "observed_paths": sorted(observed),
                    "native_paths": sorted(native),
                    "supplement_paths": sorted(supplement),
                    "missing_paths": sorted(expected - observed),
                }
                report["cases"].append(row)
                if case["id"] == "awaited-alias" and platform == "harmony":
                    row["native_alias_gap"] = bool(expected - native)
                if not expected <= observed:
                    row["failed"] = True
    if args.baseline:
        report["comparison"] = compare_reports(
            json.loads(args.baseline.read_text()), report
        )
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if report.get("comparison", {}).get("mismatches"):
        raise SystemExit("Navigation changed from baseline")
    if any(row.get("failed") for row in report["cases"]):
        raise SystemExit("Real graph navigation missed required caller locations")
    print(
        f"Verified {len(report['cases'])} platform cases, native and supplemental navigation recorded"
    )


if __name__ == "__main__":
    asyncio.run(main())
