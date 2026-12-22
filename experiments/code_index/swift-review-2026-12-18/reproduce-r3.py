"""Read-only compiler-checked review of Swift interpolation scheduling.

Run with uv run --with tiktoken==0.12.0 --project mcp_server python
experiments/code_index/swift-review-2026-12-18/reproduce-r3.py
Output records observed behavior. Product code and old artifacts are untouched.
"""

import asyncio
import json
import os

from harmony_repo_mcp.swift_index import _strip_swift_comments
from reproduce import fixtures, inspect_case


async def main():
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    cases = fixtures()
    for name, prefix in (
        ("raw_string", 'let text = #" " /* "#\n'),
        ("raw_string_two_hashes", 'let text = ##" " /* "##\n'),
        ("ordinary_string_control", 'let text = "\\" /*"\n'),
        ("nested_comment_control", "/* outer /* inner */ comment */\n"),
        ("interpolated_nested_string", 'let text = "\\(String(" /*"))"\n'),
        ("interpolated_nested_string_control", 'let text = "\\(String("hello"))"\n'),
    ):
        cases[name] = {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": prefix + "extension Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        }
    results = []
    for name, sources in cases.items():
        result = await inspect_case(name, sources)
        if "Ext.swift" in sources:
            result["candidate_text"] = _strip_swift_comments(
                sources["Ext.swift"].encode()
            ).decode()
        results.append(result)
    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
