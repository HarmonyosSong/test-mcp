"""Read-only Swift acceptance counterexamples using the production backend.

Run from the repository root with
uv run --with tiktoken==0.12.0 --project mcp_server python \
    experiments/code_index/swift-review-2026-12-18/reproduce.py

All Swift fixtures live in temporary directories. JSON is written to stdout.
The script records observed behavior without changing the index or evaluations.
"""

import asyncio
import json
import os
import sys
import tempfile
from pathlib import Path

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from swift_r2_eval_lib import call_candidates_from_trace


def fixtures():
    cases = {}
    for kind, comment in (
        ("comment_extension", "/* comment */ "),
        ("plain_extension", ""),
    ):
        cases[kind] = {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": f"extension {comment}Cell {{ func write() {{}} }}\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        }
    shared = (
        "protocol Writer { func write() }\nstruct Cell: Writer { func write() {} }\n"
    )
    for kind, caller in (
        (
            "generic_method",
            "struct Page { func run<Cell: Writer>(_ cell: Cell) { cell.write() } }\n",
        ),
        (
            "generic_owner",
            "struct Page<Cell: Writer> { func run(_ cell: Cell) { cell.write() } }\n",
        ),
        (
            "concrete_receiver",
            "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        ),
    ):
        cases[kind] = {"Cell.swift": shared, "Page.swift": caller}
    cases["overridable_class_method"] = {
        "Cell.swift": (
            "class Cell { class func write() {}\n"
            " class func run() { self.write() } }\n"
            "class Child: Cell { override class func write() {} }\n"
        ),
    }
    cases["static_method_control"] = {
        "Cell.swift": "class Cell { static func write() {}\n static func run() { self.write() } }\n",
    }
    return cases


async def inspect_case(name, sources):
    with tempfile.TemporaryDirectory(prefix="swift-acceptance-review-") as directory:
        root = Path(directory)
        for path, source in sources.items():
            (root / path).write_text(source, encoding="utf-8")
        compiler = await asyncio.create_subprocess_exec(
            "/usr/bin/swiftc",
            "-typecheck",
            *[str(root / path) for path in sources],
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        _, stderr = await compiler.communicate()
        compiler_stderr = stderr.decode()
        if compiler.returncode:
            raise RuntimeError(f"Invalid fixture {name}\n{compiler_stderr}")
        backend = CodeIndexBackend(ProjectInspector(root))
        try:
            caller_path = "Page.swift" if "Page.swift" in sources else "Cell.swift"
            caller_rows = (await backend.file_outline(caller_path))["navigation"][
                "rows"
            ]
            target_rows = (await backend.file_outline("Cell.swift"))["navigation"][
                "rows"
            ]
            caller_qn = next(row[3] for row in caller_rows if row[0] == "run")
            target_qn = next(row[3] for row in target_rows if row[0] == "write")
            outbound = await backend.trace(caller_qn, direction="outbound")
            inbound = await backend.trace(target_qn, direction="inbound")
            question = {
                "name": "run",
                "path": caller_path,
                "declaration_line": next(
                    int(row[2].split("-", 1)[0])
                    for row in caller_rows
                    if row[0] == "run"
                ),
                "direction": "outbound",
            }
            return {
                "case": name,
                "sources": sources,
                "swiftc_exit_code": compiler.returncode,
                "swiftc_stderr": compiler_stderr,
                "outbound": outbound["navigation"],
                "inbound": inbound["navigation"],
                "eval_projection": call_candidates_from_trace(
                    outbound, question, caller_qn
                ),
            }
        finally:
            await backend.aclose()


async def main():
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    results = [
        await inspect_case(name, sources) for name, sources in fixtures().items()
    ]
    print(json.dumps(results, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    asyncio.run(main())
