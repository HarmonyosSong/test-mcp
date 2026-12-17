"""Enumerate four methods independently of graph binding, pagination and ranking.

Use the index's authorized snapshot bytes and grammars, but walk raw syntax
nodes and check the explicit imports in this fixed 7.106 sample. Fail on
unexpected receiver names, modules or syntax errors in candidate files.
"""

import asyncio
import json
import os
import sys
from pathlib import Path

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.import_callers import ARKTS_LANGUAGE, LANGUAGE
from tree_sitter import Parser

# Expected source module for each observed local spelling. Check the actual
# named import as well, so a same-name call from another package is not a hit.
TARGETS = {
    "isAvailable": ("@xes/util-tool", {"NetworkUtil", "XesAppNetWorkUtil"}),
    "getNavigationIndicatorHeight": ("@xes/util-tool", {"AppUtil"}),
    "savePixelMap": ("@xes/util-tool", {"ImageUtil"}),
    "getChildPrivacyUrl": ("@xes/business-comm", {"ProtocolUtil"}),
}


def nodes(root):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def inspect_calls(root, path):
    assert not root.has_error, path
    imports = {}
    for statement in root.named_children:
        if statement.type != "import_statement":
            continue
        for item in nodes(statement):
            if item.type != "import_specifier":
                continue
            name = item.child_by_field_name("name").text.decode()
            if not any(name in names for _, names in TARGETS.values()):
                continue
            assert not item.child_by_field_name("alias") and name not in imports
            imports[name] = (
                statement.child_by_field_name("source").text[1:-1].decode(),
                statement.start_point.row + 1,
                statement.end_point.row + 1,
            )
    for call in nodes(root):
        if call.type != "call_expression":
            continue
        member = call.child_by_field_name("function")
        if not member or member.type != "member_expression":
            continue
        method = member.child_by_field_name("property").text.decode()
        if method not in TARGETS:
            continue
        package, aliases = TARGETS[method]
        local = member.child_by_field_name("object").text.decode()
        assert local in aliases
        source, start, end = imports[local]
        assert source.removesuffix("/Index") == package or (
            local == "AppUtil" and source == "@pura/harmony-utils"
        )
        yield dict(
            method=method,
            path=path,
            at=call.start_point.row + 1,
            column=call.start_point.column + 1,
            local=local,
            start=start,
            end=end,
            source=source,
            external=source.removesuffix("/Index") != package,
        )


async def main():
    assert ARKTS_LANGUAGE
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    backend = CodeIndexBackend(ProjectInspector(Path(sys.argv[1]).resolve()))
    fingerprint, files = await backend._snapshot()
    eligible = parsed = 0
    sites = []
    for path, data in files.items():
        if not path.endswith((".ets", ".ts")):
            continue
        eligible += 1
        if not any(method.encode() in data for method in TARGETS):
            continue
        parsed += 1
        parser = Parser(ARKTS_LANGUAGE if path.endswith(".ets") else LANGUAGE)
        sites.extend(inspect_calls(parser.parse(data).root_node, path))
    # Use the public outline to bind this enumeration to the same snapshot
    # identity used by the separate Runtime stdio session.
    outline = await backend.file_outline("XesUtilTool/Index.ets")
    assert fingerprint == backend._fingerprint
    print(
        json.dumps(
            dict(
                snapshot=outline["snapshot_id"],
                eligible=eligible,
                parsed=parsed,
                sites=sites,
            )
        )
    )


if __name__ == "__main__":
    asyncio.run(main())
