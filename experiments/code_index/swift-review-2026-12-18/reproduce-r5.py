"""Read-only verification of regex repair, raw candidates and parse budget.

Run with uv run --with tiktoken==0.12.0 --project mcp_server python
experiments/code_index/swift-review-2026-12-18/reproduce-r5.py
Fixtures are compiler-checked in temporary directories. No product files change.
"""

import asyncio
import contextlib
import io
import json
import os
import runpy
from pathlib import Path
from unittest.mock import patch

from harmony_repo_mcp import import_callers, swift_index
from reproduce import inspect_case


def overloaded_sources(prefix):
    return {
        "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
        "Ext.swift": prefix + "extension Cell { func write() {} }\n",
        "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
    }


async def main():
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    previous = runpy.run_path(str(Path(__file__).with_name("reproduce-r4.py")))
    stream = io.StringIO()
    with contextlib.redirect_stdout(stream):
        await previous["main"]()
    results = json.loads(stream.getvalue())
    for name, prefix in (
        ("regex_line_comment_marker", "let pattern = #/ // /#\n"),
        ("regex_escaped_delimiter", "let pattern = #/ \\/# /* /#\n"),
        ("regex_multiline", "let pattern = #/\n /*\n/#\n"),
    ):
        sources = overloaded_sources(prefix)
        result = await inspect_case(name, sources)
        result["candidate_text"] = swift_index._strip_swift_comments(
            sources["Ext.swift"].encode()
        ).decode()
        results.append(result)

    sources = overloaded_sources("let marker = 0\n")
    original = swift_index._strip_swift_comments
    extension_bytes = sources["Ext.swift"].encode()

    def hide_extension_candidate(data):
        if data == extension_bytes:
            return bytes(10 if byte == 10 else 32 for byte in data)
        return original(data)

    with patch.object(swift_index, "_strip_swift_comments", hide_extension_candidate):
        result = await inspect_case(
            "raw_candidate_fallback_with_extension_masked", sources
        )
        result["fault_injection"] = "masked Ext.swift contains no declaration text"
        results.append(result)

    noise = {
        "Cell.swift": "struct Cell { func write() {} }\n",
        "Ext.swift": (
            "// extension Cell { func write() {} }\n"
            "// import struct Other.Cell\n"
            'let text = "struct Cell {} import class Other.Cell"\n'
        ),
        "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
    }
    results.append(
        await inspect_case("raw_comment_and_string_candidates_require_ast", noise)
    )

    with patch.object(import_callers, "MAX_FILES", 2):
        result = await inspect_case(
            "raw_candidate_fallback_obeys_parse_budget", sources
        )
        result["review_max_parse_files"] = 2
        results.append(result)

    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
