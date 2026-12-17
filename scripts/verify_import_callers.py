"""Verify native and supplemental import navigation with a real configured engine."""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import tempfile
import time
from pathlib import Path

from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable
from harmony_repo_mcp.inspector import ProjectInspector


def fixture(extension: str) -> dict[str, str]:
    statement = f"import {{enqueue as sendJob}} from '../net/Queue{extension}';\n"
    files = {
        f"net/Queue{extension}": "export function enqueue(key: string) { return {jobKey:key}; }",
        "ui/Alias.ts": statement
        + "export function alias(row: Row) { return sendJob(row.key); }",
        "ui/Shadow.ts": statement
        + 'function shadow(sendJob: Fn) { return sendJob("shadow"); }',
        "ui/Indirect.ts": statement
        + 'function indirect() { return ["x"].map(x => sendJob(x)); }',
        "ui/Fake.ts": statement + 'function fake() { return "sendJob(fake)"; }',
        "ui/Type.ts": statement.replace("import {", "import type {")
        + 'function typeOnly() { return sendJob("type"); }',
        "ui/Wrong.ts": "import {enqueue as sendJob} from '../other/Queue';\n"
        + 'function wrong() { return sendJob("wrong"); }',
        "other/Queue.ts": "export function enqueue(key: string) { return key; }",
        "ui/Ambiguous.ts": "import {enqueue as sendJob} from '../net/Queue';\n"
        + 'function ambiguous() { return sendJob("ambiguous"); }',
        "net/Queue/index.ts": "export function enqueue(key: string) { return key; }",
        "ui/Plain.ts": f"import {{enqueue}} from '../net/Queue{extension}';\n"
        + "export function plain(row: Row) { return enqueue(row.key); }",
        "ui/Distant.ts": statement
        + "export function distant(row: Row) {\n"
        + "\n" * 250
        + " return sendJob(row.key);\n}",
        "screen/Top.ts": "import {alias as submit} from '../ui/Alias';\n"
        + "export function top(row: Row) { return submit(row); }",
    }
    return files


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--command", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--shared-cache", action="store_true")
    args = parser.parse_args()
    os.environ["HARMONY_AGENT_CODE_INDEX_COMMAND"] = args.command
    report: dict = {
        "engine": "codebase-memory-mcp 0.12.1",
        "runs": [],
        "shared_cache": args.shared_cache,
    }
    with tempfile.TemporaryDirectory(prefix="harmony-import-bindings-") as directory:
        root = Path(directory)
        os.environ["HARMONY_AGENT_CODE_INDEX_CACHE"] = str(root / "cache")
        for extension in (".ets", ".ts"):
            files = fixture(extension)
            workspace = root / extension[1:]
            for relative, body in files.items():
                path = workspace / relative
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(body)
            for transport in ("stdio", "cli"):
                os.environ["HARMONY_AGENT_CODE_INDEX_TRANSPORT"] = transport
                if not args.shared_cache:
                    os.environ["HARMONY_AGENT_CODE_INDEX_CACHE"] = str(
                        root / f"cache-{extension[1:]}-{transport}"
                    )
                backend = CodeIndexBackend(ProjectInspector(workspace))
                start = time.monotonic()
                outline = None
                try:
                    outline = await backend.file_outline(f"net/Queue{extension}")
                    nav = outline["navigation"]
                    rows = [
                        dict(zip(nav["cols"], row, strict=False)) for row in nav["rows"]
                    ]
                    targets = [
                        row["qn"]
                        for row in rows
                        if row.get("name") == "enqueue"
                        and row.get("label") == "Function"
                    ]
                    if len(targets) != 1:
                        raise ValueError("No unique exported target")
                    trace = await backend.trace(targets[0], depth=2, limit=6)
                except (CodeIndexUnavailable, OSError, ValueError, TypeError, KeyError) as error:
                    report["runs"].append(
                        {
                            "extension": extension,
                            "transport": transport,
                            "error_type": type(error).__name__,
                            "outline": outline,
                            "elapsed_ms": round((time.monotonic() - start) * 1000, 3),
                            "passed": False,
                        }
                    )
                    continue
                finally:
                    await backend.aclose()
                supplement = trace["navigation"].get("import_navigation", {})
                observed = {row["path"] for row in supplement.get("locations", [])}
                expected = {
                    "ui/Alias.ts",
                    "ui/Plain.ts",
                    "ui/Distant.ts",
                    "screen/Top.ts",
                }
                row = {
                    "extension": extension,
                    "transport": transport,
                    "fixture_sha256": hashlib.sha256(
                        json.dumps(files, sort_keys=True).encode()
                    ).hexdigest(),
                    "elapsed_ms": round((time.monotonic() - start) * 1000, 3),
                    "outline": outline,
                    "trace": trace,
                    "expected_supplement_paths": sorted(expected),
                    "observed_supplement_paths": sorted(observed),
                    "passed": observed == expected,
                }
                report["runs"].append(row)
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if not all(row["passed"] for row in report["runs"]):
        raise SystemExit(
            "Supplemental binding verification failed, inspect saved report"
        )
    print(
        "Verified four real-engine runs with alias, two-hop, distant and negative binding cases"
    )


if __name__ == "__main__":
    asyncio.run(main())
