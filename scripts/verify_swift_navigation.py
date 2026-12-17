"""Audit local Swift navigation with source-selected calls and bounded evidence reads.

Run with PYTHONPATH=mcp_server/src and the mcp_server Python environment.
The JSON contains navigation metadata and read receipts, never source bodies.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import re
import time
from datetime import date
from collections import Counter
from pathlib import Path

from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector


def source_candidates(root: Path, paths: list[str]) -> list[dict]:
    """Select lexical self calls independently of navigation output.

    The nearest preceding function is only a lexical caller hint. This includes
    closure calls deliberately, and does not claim type or scope resolution.
    """
    candidates = []
    for path in paths:
        lines = (root / path).read_text(encoding="utf-8", errors="replace").splitlines()
        declared = set(re.findall(r"\bfunc\s+(\w+)\s*\(", "\n".join(lines)))
        caller = None
        for number, line in enumerate(lines, 1):
            declaration = re.search(r"\bfunc\s+(\w+)\s*\(", line)
            if declaration:
                caller = declaration.group(1)
            for call in re.finditer(r"\bself\.(\w+)\s*\(", line):
                if call.group(1) in declared:
                    candidates.append({"path": path, "line": number,
                                       "caller_hint": caller, "callee": call.group(1)})
    return candidates


def read_receipt(inspector: ProjectInspector, path: str, line: int) -> dict:
    page = inspector.read_project_file(path, start_line=line, end_line=line, max_chars=4000)
    return {"path": path, "requested_line": line, "start_line": page.start_line,
            "end_line": page.end_line, "truncated": page.truncated,
            "delivered": page.start_line <= line <= page.end_line and not page.truncated,
            "content_sha256": hashlib.sha256(page.content.encode()).hexdigest()}


async def audit(root: Path, label: str) -> dict:
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    started = time.monotonic()
    fingerprint, contents = await backend._snapshot()
    extensions = Counter(Path(path).suffix.lower() for path in contents)
    swift_paths = sorted(path for path in contents if path.endswith(".swift"))
    candidates = source_candidates(root, swift_paths)
    report = {"component": label, "snapshot_sha256": fingerprint,
              "snapshot_files": len(contents), "snapshot_bytes": sum(map(len, contents.values())),
              "file_counts": {suffix: extensions[suffix] for suffix in (".swift", ".m", ".mm")},
              "all_extensions": dict(sorted(extensions.items())),
              "source_selected_candidates": len(candidates), "candidate_limit": 12,
              "outlines": [], "queries": [], "examples": [], "read_receipts": []}
    receipts = {}

    def read(path: str, line: int) -> None:
        key = (path, line)
        if key not in receipts:
            receipts[key] = read_receipt(inspector, path, line)

    async def query(symbol: str, direction: str) -> dict:
        began = time.monotonic()
        result = await backend.trace(symbol, direction=direction, limit=20)
        report["queries"].append({"symbol": symbol, "direction": direction,
                                  "elapsed_ms": round((time.monotonic() - began) * 1000, 3),
                                  "result": result})
        navigation = result["navigation"]
        for site in navigation.get("locations", []) + navigation.get("callees", []):
            declaration_path = site.get("path")
            if declaration_path and isinstance(site.get("start_line"), int):
                read(declaration_path, site["start_line"])
            call_path = site.get("caller_path", declaration_path)
            if call_path and isinstance(site.get("call_line"), int):
                read(call_path, site["call_line"])
        return navigation

    try:
        outlines = {}
        for path in swift_paths:
            began = time.monotonic()
            result = await backend.file_outline(path)
            report["outlines"].append({"path": path,
                                       "elapsed_ms": round((time.monotonic() - began) * 1000, 3),
                                       "result": result})
            rows = [dict(zip(result["navigation"]["cols"], row))
                    for row in result["navigation"]["rows"]]
            outlines[path] = rows
            for row in rows:
                read(path, int(row["lines"].split("-")[0]))
        cache = {}
        selected = candidates
        if len(candidates) > 12:
            selected = [candidates[index * (len(candidates) - 1) // 11] for index in range(12)]
        for candidate in selected:
            read(candidate["path"], candidate["line"])
            rows = outlines[candidate["path"]]
            callers = [row for row in rows if row["name"] == candidate["caller_hint"]]
            callees = [row for row in rows if row["name"] == candidate["callee"]]
            example = dict(candidate, caller_outline_count=len(callers), callee_outline_count=len(callees))
            for matches, direction in ((callers, "outbound"), (callees, "inbound")):
                found = False
                for row in matches:
                    key = (row["qn"], direction)
                    if key not in cache:
                        cache[key] = await query(*key)
                    navigation = cache[key]
                    if direction == "inbound":
                        found |= any(site.get("call_line") == candidate["line"]
                                     and site.get("path") == candidate["path"]
                                     and site.get("name") == candidate["caller_hint"]
                                     and str(site.get("callee", "")).endswith("." + candidate["callee"])
                                     for site in navigation.get("locations", []))
                    else:
                        found |= any(site.get("call_line") == candidate["line"]
                                     and site.get("caller_path") == candidate["path"]
                                     and site.get("name") == candidate["callee"]
                                     and site.get("qualified_name") in {r["qn"] for r in callees}
                                     for site in navigation.get("callees", []))
                example[direction + "_matched"] = found
            report["examples"].append(example)
        after, _ = await backend._snapshot(fingerprint_only=True)
        report["source_unchanged"] = after == fingerprint
    finally:
        await backend.aclose()
    report["read_receipts"] = list(receipts.values())
    report["elapsed_ms"] = round((time.monotonic() - started) * 1000, 3)
    report["summary"] = {"outline_symbols": sum(len(x["result"]["navigation"]["rows"])
                                                for x in report["outlines"]),
                         "examples": len(report["examples"]),
                         "inbound_matches": sum(x["inbound_matched"] for x in report["examples"]),
                         "outbound_matches": sum(x["outbound_matched"] for x in report["examples"]),
                         "read_pages": len(receipts),
                         "all_reads_delivered": all(x["delivered"] for x in receipts.values())}
    return report


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--snapshot", type=Path, required=True,
                        help="Local snapshot containing components/XesAppMain")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--additional-component", type=Path, action="append", default=[])
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a new output filename")
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    report = {"engine": "builtin", "date": date.today().isoformat(),
              "selection": "Existing local iOS snapshots, XesAppMain and XesAppOrder plus explicitly supplied additional components; all Swift outlines; up to 12 lexical self calls to same-file declared methods per component, evenly spaced across sorted path and source order including first and last candidates.",
              "limitations": ["Lexical caller hints are independently selected and include closures.",
                              "Returned matches are static navigation and read receipts verify delivered line pages only.",
                              "Swift includes simple same-owner extension members and explicit self calls, including calls inside closures. Overload ambiguity, inherited lookup and runtime dispatch remain partial.",
                              "Objective-C and Objective-C++ counts measure included snapshot files, not call-graph support.",
                              "Component roots constrain search scope. This sample does not estimate repository-wide recall.",
                              "Timings include snapshot hashing and evidence reads; no model tokens or RSS measured."],
              "components": []}
    for label in ("XesAppMain", "XesAppOrder"):
        report["components"].append(await audit(args.snapshot / "components" / label, label))
    for root in args.additional_component:
        report["components"].append(await audit(root, root.name))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as output:
        json.dump(report, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps([dict(component=c["component"], **c["summary"]) for c in report["components"]]))


if __name__ == "__main__":
    asyncio.run(main())
