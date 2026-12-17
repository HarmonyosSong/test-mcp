"""Audit local Java and Objective-C navigation with source-selected calls and bounded evidence reads.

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
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector


def source_candidates(root: Path, paths: list[str]) -> list[dict]:
    """Select lexical same-file calls independently of navigation output.

    Uses single-line declarations and no-argument Objective-C self messages.
    Caller names are nearest preceding declaration hints, including closures.
    """
    candidates = []
    java_declaration = re.compile(
        r"^\s*(?:(?:public|private|protected|static|final|synchronized|default|abstract|native|strictfp)\s+)*"
        r"[\w<>\[\],.?]+\s+(\w+)\s*\([^;]*\)\s*(?:throws[^{}]+)?\{"
    )
    objc_declaration = re.compile(r"^\s*([-+])\s*\([^)]*\)\s*(\w+)([^\n]*)")
    for path in paths:
        lines = (root / path).read_text(encoding="utf-8", errors="replace").splitlines()
        declarations = {}
        for number, line in enumerate(lines, 1):
            match = (java_declaration if path.endswith(".java") else objc_declaration).search(line)
            if match:
                if path.endswith(".java"):
                    declarations[number] = match.group(1)
                else:
                    tail = match.group(2) + match.group(3)
                    parts = re.findall(r"(\w+)\s*:", tail)
                    declarations[number] = match.group(1) + (
                        "".join(part + ":" for part in parts) if parts else match.group(2)
                    )
        declared = set(declarations.values())
        caller = None
        for number, line in enumerate(lines, 1):
            if number in declarations:
                caller = declarations[number]
                continue
            if path.endswith(".java"):
                names = re.findall(r"(?<![\w.])(?:this\.)?(\w+)\s*\(", line)
            else:
                names = ["-" + name for name in re.findall(r"\[\s*self\s+(\w+)\s*\]", line)]
            for name in names:
                if caller and name in declared and name != caller:
                    candidates.append({"path": path, "line": number,
                                       "caller_hint": caller, "callee": name})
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
    native_paths = sorted(path for path in contents if path.endswith((".java", ".m", ".mm")))
    candidates = source_candidates(root, native_paths)
    report = {"component": label, "source_root": str(root), "snapshot_sha256": fingerprint,
              "snapshot_files": len(contents), "snapshot_bytes": sum(map(len, contents.values())),
              "file_counts": {suffix: extensions[suffix] for suffix in (".java", ".m", ".mm")},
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
        selected = candidates
        if len(candidates) > 12:
            selected = [candidates[index * (len(candidates) - 1) // 11] for index in range(12)]
        outlines = {}
        for path in sorted({c["path"] for c in selected} | {p for p in native_paths if p.endswith(".mm")}):
            if path.endswith(".mm"):
                for number, line in enumerate((root / path).read_text(errors="replace").splitlines(), 1):
                    if re.match(r"\s*(?:class\s|@implementation\s)", line):
                        read(path, number)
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
        for candidate in selected:
            read(candidate["path"], candidate["line"])
            rows = outlines[candidate["path"]]
            callers = [row for row in rows if row["name"] == candidate["caller_hint"]]
            callees = [row for row in rows if row["name"] == candidate["callee"]]
            example = dict(candidate, caller_outline_count=len(callers), callee_outline_count=len(callees))
            for matches, direction in ((callers, "outbound"), (callees, "inbound")):
                matched_site = None
                example[direction + "_status"] = "queried" if matches else "no_outline_target"
                for row in matches:
                    key = (row["qn"], direction)
                    if key not in cache:
                        cache[key] = await query(*key)
                    navigation = cache[key]
                    if direction == "inbound":
                        matched_site = next(
                            (site for site in navigation.get("locations", [])
                             if site.get("call_line") == candidate["line"]
                             and site.get("path") == candidate["path"]
                             and site.get("name") == candidate["caller_hint"]
                             and str(site.get("callee", "")).endswith("." + candidate["callee"])),
                            None,
                        )
                    else:
                        callee_qns = {callee["qn"] for callee in callees}
                        matched_site = next(
                            (site for site in navigation.get("callees", [])
                             if site.get("call_line") == candidate["line"]
                             and site.get("caller_path") == candidate["path"]
                             and site.get("name") == candidate["callee"]
                             and site.get("qualified_name") in callee_qns),
                            None,
                        )
                    if matched_site:
                        break
                example[direction + "_matched"] = matched_site is not None
                if matched_site:
                    # Missing metadata still means a graph candidate. Do not
                    # label it as resolved, especially for Objective-C's
                    # dynamically dispatched self messages.
                    example[direction + "_resolution"] = matched_site.get("resolution", "candidate")
                    if matched_site.get("dispatch"):
                        example[direction + "_dispatch"] = matched_site["dispatch"]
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
                         "trace_queries": len(report["queries"]),
                         "trace_result_chars": sum(len(json.dumps(q["result"], ensure_ascii=False)) for q in report["queries"]),
                         "inbound_matches": sum(x["inbound_matched"] for x in report["examples"]),
                         "outbound_matches": sum(x["outbound_matched"] for x in report["examples"]),
                         "inbound_unresolved_candidates": sum(
                             x["inbound_matched"] and x.get("inbound_resolution") != "resolved"
                             for x in report["examples"]),
                         "outbound_unresolved_candidates": sum(
                             x["outbound_matched"] and x.get("outbound_resolution") != "resolved"
                             for x in report["examples"]),
                         "read_pages": len(receipts),
                         "all_reads_delivered": all(x["delivered"] for x in receipts.values())}
    return report


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--component", type=Path, action="append", required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists():
        parser.error("Choose a new output filename")
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    report = {
        "engine": "builtin", "date": datetime.now(timezone.utc).date().isoformat(),
        "selection": "Explicit cached component roots. Independently select same-file lexical calls in sorted source order before outlines. Up to 12 evenly spaced candidates per component. Outline selected files and all .mm files, then query both directions when an outline target exists. Missing outline targets are explicit.",
        "limitations": [
            "Lexical selection uses single-line Java declarations and no-argument Objective-C self messages. Comments, strings and nearest-declaration scope can mislead selection.",
            "Java overloads, inherited binding, lambdas and named nested types may be omitted by conservative navigation. Candidate edges do not establish virtual dispatch.",
            "The Objective-C source selector is limited to no-argument self messages. Dynamic, inherited and category dispatch may be omitted.",
            "Objective-C++ uses an Objective-C grammar. C++ parse errors can suppress implementations. Outlines for mixed-language files are recorded.",
            "Matches require returned trace edges at the independently selected call line in each direction. Read receipts establish delivered pages only.",
            "Bounded component samples do not estimate recall or semantic correctness. Timings include hashing and reads. Model token cost and RSS are unmeasured.",
        ],
        "components": [],
    }
    for root in args.component:
        report["components"].append(await audit(root, root.name))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    with args.output.open("x") as output:
        json.dump(report, output, ensure_ascii=False, indent=2)
        output.write("\n")
    print(json.dumps([dict(component=c["component"], **c["summary"]) for c in report["components"]]))


if __name__ == "__main__":
    asyncio.run(main())
