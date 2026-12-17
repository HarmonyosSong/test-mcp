"""Compare expanded traces with raw same-struct calls on the local 7.106 snapshot.

Only the selected first-hop methods are in scope. This is a diagnostic of
second-hop recall, not a test of first-hop completeness or runtime execution.
No source, local paths or business identifiers are written to the report.
"""

import asyncio
import json
import os
import re
import sys
from collections import Counter
from functools import lru_cache
from pathlib import Path

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.builtin_index import BuiltinIndex
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.import_callers import ARKTS_LANGUAGE
from tree_sitter import Parser

PREFIXES = (
    "XesBusiness/XesBusinessComm/src/main/ets/",
    "XesUtilTool/src/main/ets/utils/",
)
EXTRA = {
    "isAvailable",
    "formatDistance",
    "getGuestInfo",
    "requestHomePageAdInfo",
    "setSessionUnread",
    "didReviceMessage",
}


def nodes(root):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def lexical_calls(tree, owner, name, declaration):
    """Collect syntax even for callbacks outside the index's allowlist."""
    targets = [
        n
        for n in nodes(tree.root_node)
        if n.type
        in {"method_definition", "public_field_definition", "property_declaration"}
        and n.start_point.row + 1 == declaration
        and n.parent.type == "struct_body"
        and n.child_by_field_name("name").text == name.encode()
        and n.parent.parent.child_by_field_name("name").text == owner.encode()
    ]
    assert len(targets) == 1
    (target,) = targets
    body = target.parent
    for call in nodes(body):
        if call.type != "call_expression":
            continue
        fn = call.child_by_field_name("function")
        if not fn or fn.type != "member_expression":
            continue
        obj = fn.child_by_field_name("object")
        prop = fn.child_by_field_name("property")
        if not obj or obj.type != "this" or not prop or prop.text != name.encode():
            continue
        if any(
            c.type in {"optional_chain", "?."} for x in (fn, call) for c in x.children
        ):
            continue
        current = call
        while current.parent != body:
            if current.type in {
                "function_expression",
                "function_declaration",
                "generator_function",
                "generator_function_declaration",
                "method_definition",
                "class_body",
                "struct_body",
            }:
                break
            current = current.parent
        else:
            if not any(c.type == "static" for c in current.children):
                yield (
                    fn.start_point.row + 1,
                    fn.start_point.column + 1,
                    current == target,
                )


async def audit(root):
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    backend = CodeIndexBackend(ProjectInspector(root.resolve()))
    _, files = await backend._snapshot()
    index = BuiltinIndex("audit")
    parser = Parser(ARKTS_LANGUAGE)
    counts = Counter()
    paths = []
    for path, data in files.items():
        if path.endswith((".ets", ".ts")):
            counts.update(re.findall(rb"\b(\w+)\s*\(", data))
            if path.startswith(PREFIXES) or path.endswith("NetworkUtil.ets"):
                paths.append(path)

    @lru_cache(maxsize=24)
    def parse(file):
        return parser.parse(files[file])

    report = []
    for path in sorted(paths):
        outline = await index.discover(files, {"file_path": path, "limit": 100}, 13000)
        for name, kind, _, symbol in outline["rows"]:
            if kind == "FieldInitializer" or index.known[symbol].component:
                continue
            if not (8 <= counts[name.encode()] <= 27 or name in EXTRA):
                continue
            args = {
                "function_name": symbol,
                "direction": "inbound",
                "limit": 6,
                "depth": 2,
            }
            nav = await index.trace(files, {**args, "expand_components": True})
            meta = nav.get("caller_page") or nav.get("method_page")
            if not meta or ("caller_page" not in nav and "direct_count" not in meta):
                continue
            remote = (
                nav.get("import_navigation") or nav.get("receiver_navigation") or {}
            )
            rows = remote.get("locations", [])
            direct = (rows + nav["locations"])[:24]
            assert len(direct) > 6 and all(r["hop"] == 1 for r in direct)
            parents = {
                (r["path"], r["struct_name"], r["name"], r["start_line"])
                for r in direct
                if "struct_name" in r
                and not any(k in r for k in ("event", "caller_kind", "callback_line"))
            }
            expected = set()
            recursive = recovered = 0
            for file, owner, method, declaration in parents:
                tree = parse(file)
                recovered += int(tree.root_node.has_error)
                for line, col, loop in lexical_calls(tree, owner, method, declaration):
                    if loop:
                        recursive += 1
                    else:
                        expected.add((file, owner, method, declaration, line, col))
            sites = nav.get("method_navigation", {}).get("locations", [])[
                : 24 - len(direct)
            ]
            attached = [
                dict(r["component_site"], path=r["path"], struct_name=r["struct_name"],
                     callee=r["name"], callee_line=r["start_line"])
                for r in direct if "component_site" in r
            ]
            actual = {
                (
                    r["path"],
                    r["struct_name"],
                    r["callee"],
                    r["callee_line"],
                    r["call_line"],
                    r["call_byte_column"],
                )
                for r in sites + attached
            }
            assert len(actual) == len(sites) + len(attached) and actual <= expected
            report.append(
                {
                    "direct": len(direct),
                    "parents": len(parents),
                    "recursive": recursive,
                    "recovered_parents": recovered,
                    "lexical": len(expected),
                    "separate": len(sites),
                    "attached": len(attached),
                    "returned": len(actual),
                    "missing": len(expected - actual),
                    "at_capacity": len(sites) + len(direct) == 24,
                    "unresolved": nav["scan"].get("unresolved_component_calls", 0),
                    "scan_incomplete": meta["scan_incomplete"],
                }
            )
    assert len(report) == 56
    # A missing edge must never be advertised as a complete scan.
    assert all(r["scan_incomplete"] for r in report if r["missing"])
    totals = {k: sum(r[k] for r in report) for k in report[0]}
    totals.update(
        targets=len(report), with_calls=sum(bool(r["lexical"]) for r in report)
    )
    assert totals["direct"] == 590 and totals["parents"] == 137
    assert totals["lexical"] == 135 and totals["returned"] == 135
    return {"totals": totals, "queries": report}


if __name__ == "__main__":
    result = asyncio.run(audit(Path(sys.argv[1])))
    print(result["totals"])
    with Path(sys.argv[2]).open("x") as output:
        json.dump(result, output, indent=2)
        output.write("\n")
