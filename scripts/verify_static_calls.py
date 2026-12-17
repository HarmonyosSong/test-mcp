"""Audit relative static calls and verify source readback on the 7.106 snapshot."""

import argparse
import asyncio
import json
import os
from pathlib import Path

from harmony_repo_mcp.import_callers import (
    ARKTS_LANGUAGE,
    _bindings,
    _exported_member,
    _nodes,
    _static_method,
    _static_references,
)
from tree_sitter import Parser
from verify_arkui_callers import CodeIndexBackend, ProjectInspector, read_windows

# Only store positions. Avoid copying source or local workspace paths to the report.
# Caller basename, import, call, event registration or arrow argument.
CASES = {
    ("WebSocketClient", "connectWs", 253): [
        ("AIWebViewModel", 13, 236, None),
        ("AISendTTSMsg", 6, 175, 174),
    ],
    ("BridgeUtil", "webViewLoadLocalJs", 17): [
        ("WebView", 8, 228, 223),
        ("WebViewV2", 8, 200, 195),
        ("WebViewV2", 8, 225, 220),
    ],
    ("BuyClassListViewModel", "requestJointReportDetails", 123): [
        ("BuyClassListPager", 8, 851, None),
        ("CartUniteinfoView", 5, 221, None),
    ],
}


def audit(contents):
    """Unbudgeted AST census, independent of trace pagination and read windows."""
    parser = Parser(ARKTS_LANGUAGE)
    trees = {
        path: parser.parse(data).root_node
        for path, data in contents.items()
        if path.endswith(".ets")
    }
    clean = {p: t for p, t in trees.items() if not t.has_error}
    candidates, supported = [], []
    for path, root in clean.items():
        bindings = {
            local.text: (local, module, name)
            for local, module, name, *_ in _bindings(root, path, contents, None)
            if module in clean and module != path
        }
        if not bindings:
            continue
        classes = {alias: item[0] for alias, item in bindings.items()}
        eligible = {n.id for n, _, _ in _static_references(root, classes)}
        for call in _nodes(root):
            if call.type != "call_expression":
                continue
            fn = call.child_by_field_name("function")
            if not fn or fn.type != "member_expression":
                continue
            obj, key = (
                fn.child_by_field_name("object"),
                fn.child_by_field_name("property"),
            )
            if (
                not obj
                or obj.type != "identifier"
                or not key
                or obj.text not in bindings
            ):
                continue
            _, module, cls = bindings[obj.text]
            member = _exported_member(clean[module], cls, key.text)
            if member and _static_method(member):
                candidates.append(path)
                if obj.id in eligible:
                    supported.append(path)
    return {
        "ets_files": len(trees),
        "parse_errors": len(trees) - len(clean),
        "candidates": len(candidates),
        "caller_files": len(set(candidates)),
        "eligible_before_query_limits": len(supported),
        "eligible_files": len(set(supported)),
    }


async def measure(root):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    fingerprint, contents = await backend._snapshot()
    report = {"snapshot_sha256": fingerprint, "audit": audit(contents), "cases": []}
    try:
        for (cls, method, declaration), expected in CASES.items():
            (path,) = [p for p in contents if p.endswith("/" + cls + ".ets")]
            nav = (await backend.file_outline(path))["navigation"]
            (qn,) = [
                row[3]
                for row in nav["rows"]
                if row[3].endswith(f".{cls}.{method}")
                and row[2].startswith(f"{declaration}-")
            ]
            trace = await backend.trace(qn, depth=1, limit=6)
            nav = trace["navigation"]
            pages, lines = read_windows(inspector, trace, path)
            sites = nav["import_navigation"]["locations"]
            verified = []
            for caller, imp, call, callback in expected:
                matches = [
                    row
                    for row in sites
                    if Path(row["path"]).stem == caller
                    and row["call_line"] == call
                    and row["import_line"] == imp
                    and row["target_path"] == path
                    and row["binding"] == "static_method"
                    and row["method"] == method
                    and row.get("event_line", row.get("callback_line")) == callback
                ]
                if len(matches) != 1:
                    continue
                file = matches[0]["path"]
                source = contents[file].decode().splitlines()
                required = [imp, call] + ([callback] if callback else [])
                if (
                    f"{cls}.{method}(" in source[call - 1]
                    and cls in source[imp - 1]
                    and all(lines.get((file, n)) == source[n - 1] for n in required)
                ):
                    verified.append((caller, imp, call, callback))
            report["cases"].append(
                {
                    "target": f"{cls}.{method}",
                    "declaration": declaration,
                    "expected": expected,
                    "verified": verified,
                    "scan": nav["scan"],
                    "read_windows": len(pages),
                    "passed": verified == expected
                    and len(pages) <= 6
                    and not nav["scan"]["limited"],
                }
            )
    finally:
        await backend.aclose()
    report["source_unchanged"] = (await backend._snapshot())[0] == fingerprint
    report["passed"] = report["source_unchanged"] and all(
        c["passed"] for c in report["cases"]
    )
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not ARKTS_LANGUAGE or args.output.exists():
        parser.error("Install requirements-arkts.txt and choose a new output file")
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    result = asyncio.run(measure(args.root.resolve()))
    with args.output.open("x") as out:
        out.write(json.dumps(result, indent=2) + "\n")
    print(result)
    if not result["passed"]:
        raise SystemExit("Static method readback incomplete")
