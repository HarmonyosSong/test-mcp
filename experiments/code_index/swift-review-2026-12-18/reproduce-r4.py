"""Read-only review of interpolation repair and Swift regex literal screening.

Run with uv run --with tiktoken==0.12.0 --project mcp_server python
experiments/code_index/swift-review-2026-12-18/reproduce-r4.py
All Swift fixtures are compiler-checked in temporary directories.
"""

import asyncio
import contextlib
import io
import json
import os
import runpy
from pathlib import Path

from harmony_repo_mcp.import_callers import SWIFT_LANGUAGE
from harmony_repo_mcp.swift_index import _strip_swift_comments
from reproduce import inspect_case
from tree_sitter import Parser


async def main():
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    previous = runpy.run_path(str(Path(__file__).with_name("reproduce-r3.py")))
    stream = io.StringIO()
    with contextlib.redirect_stdout(stream):
        await previous["main"]()
    results = json.loads(stream.getvalue())
    for name, prefix in (
        ("raw_interpolation", 'let text = #"\\#(String(" /*"))"#\n'),
        ("multiline_interpolation", 'let text = """\n\\(String(" /*"))\n"""\n'),
        ("raw_multiline_interpolation", 'let text = #"""\n\\#(String(" /*"))\n"""#\n'),
        (
            "double_nested_interpolation",
            'let text = "\\(String("\\(String(" /*"))"))"\n',
        ),
        ("extended_regex_block_marker", "let pattern = #/ /* /#\n"),
        ("extended_regex_two_hashes", "let pattern = ##/ /* /##\n"),
        ("extended_regex_quote_control", 'let pattern = #/ " /* /#\n'),
        ("interpolation_block_comment", 'let text = "\\(String(/* ) */ "hello"))"\n'),
        (
            "nested_raw_interpolation",
            'let text = "\\(String(#"\\#(String(" /*"))"#))"\n',
        ),
    ):
        sources = {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": prefix + "extension Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        }
        result = await inspect_case(name, sources)
        result["candidate_text"] = _strip_swift_comments(
            sources["Ext.swift"].encode()
        ).decode()
        results.append(result)
    parser = Parser(SWIFT_LANGUAGE)
    for result in results:
        if "Ext.swift" in result["sources"]:
            root = parser.parse(result["sources"]["Ext.swift"].encode()).root_node
            result["extension_file_ast_has_error"] = root.has_error
            result["extension_file_ast"] = str(root)
    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
