"""Reproduce Kotlin navigation checks with observed source readback."""

import argparse
import asyncio
import hashlib
import json
import os
import tempfile
from importlib.metadata import version
from pathlib import Path

from harmony_repo_mcp import import_callers
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector

FILES = {
    "Api.kt": "package service\nfun send(value: String) {}\nprivate fun secret() {}\nfun overloaded(value: String) {}\nfun overloaded(value: Int) {}\n",
    "Alias.kt": 'package client\nimport service.send as dispatch\nfun submit() { dispatch("ok") }\n',
    "Top.kt": "package screen\nimport client.submit as launch\nfun top() { launch() }\n",
    "Local.kt": 'package client\nimport service.send as dispatch\nfun shadow() { val dispatch = { value: String -> value }; dispatch("local") }\n',
    "Field.kt": 'package client\nimport service.send as dispatch\nclass Field {\n val dispatch = { value: String -> value }\n fun shadowField() { dispatch("field") }\n}\n',
    "Private.kt": "package service\nfun leak() { secret() }\n",
    "Overload.kt": 'package client\nimport service.overloaded\nfun ambiguous() { overloaded("value") }\n',
    "Worker.kt": "package client\nclass Worker {\n fun work() {}\n fun run() { this.work() }\n}\n",
}


async def verify():
    os.environ.update(
        HARMONY_AGENT_CODE_INDEX_MODE="builtin", HARMONY_AGENT_CODE_INDEX_COMMAND=""
    )
    requests = 0
    reads = []
    cases = []
    with tempfile.TemporaryDirectory(prefix="kotlin-navigation-") as directory:
        root = Path(directory)
        for name, source in FILES.items():
            (root / name).write_text(source)
        inspector = ProjectInspector(root)
        backend = CodeIndexBackend(inspector)
        try:
            outlines = {}
            for name in FILES:
                requests += 1
                outlines[name] = await backend.file_outline(name)

            def symbols(path):
                nav = outlines[path]["navigation"]
                rows = [dict(zip(nav["cols"], row)) for row in nav["rows"]]
                for row in rows:
                    row["start"], row["end"] = map(int, row["lines"].split("-"))
                return rows

            def observe(path, start, end):
                nonlocal requests
                requests += 1
                result = inspector.read_project_file(
                    path, start_line=start, end_line=end
                )
                reads.append(
                    {
                        "path": path,
                        "start_line": start,
                        "end_line": end,
                        "content": result.content,
                    }
                )
                return result.content

            async def trace_case(label, path, name, expected):
                nonlocal requests
                target = next(row for row in symbols(path) if row["name"] == name)
                requests += 1
                trace = await backend.trace(target["qn"], depth=2, limit=20)
                nav = trace["navigation"]
                locations = list(nav.get("locations", []))
                for section in (
                    "import_navigation",
                    "receiver_navigation",
                    "method_navigation",
                ):
                    locations += nav.get(section, {}).get("locations", [])
                declaration = observe(path, target["start"], target["end"])
                observed = []
                for site in locations:
                    observe(site["caller_path"], site["call_line"], site["call_line"])
                    observe(site["path"], site["start_line"], site["end_line"])
                    observed.append([site["path"], site["name"], site["hop"]])
                cases.append(
                    {
                        "name": label,
                        "expected": expected,
                        "observed": observed,
                        "declaration_read": bool(declaration),
                        "scan": nav.get("scan", {}),
                        "passed": sorted(observed) == sorted(expected)
                        and bool(declaration),
                    }
                )

            await trace_case(
                "explicit_alias_and_two_hops",
                "Api.kt",
                "send",
                [["Alias.kt", "submit", 1], ["Top.kt", "top", 2]],
            )
            await trace_case(
                "same_class_this", "Worker.kt", "work", [["Worker.kt", "run", 1]]
            )
            await trace_case("private_cross_file", "Api.kt", "secret", [])
            observe("Private.kt", 2, 2)
            observe("Api.kt", 4, 5)
            observe("Field.kt", 4, 4)
            for label, path, name in [
                ("local_shadow", "Local.kt", "shadow"),
                ("field_shadow", "Field.kt", "shadowField"),
                ("overload", "Overload.kt", "ambiguous"),
            ]:
                target = next(row for row in symbols(path) if row["name"] == name)
                requests += 1
                trace = await backend.trace(
                    target["qn"], direction="outbound", depth=1, limit=20
                )
                nav = trace["navigation"]
                observed = nav.get("callees", [])
                observe(path, target["start"], target["end"])
                for site in observed:
                    observe(site["caller_path"], site["call_line"], site["call_line"])
                    observe(site["path"], site["start_line"], site["end_line"])
                cases.append(
                    {
                        "name": label,
                        "expected": [],
                        "observed": observed,
                        "scan": nav.get("scan", {}),
                        "passed": not observed,
                    }
                )
        finally:
            await backend.aclose()
        unchanged = all(
            (root / name).read_text() == source for name, source in FILES.items()
        )
    return {
        "engine": "builtin",
        "grammar": {
            "tree-sitter-kotlin": version("tree-sitter-kotlin"),
            "tree-sitter": version("tree-sitter"),
        },
        "fixture_sha256": hashlib.sha256(
            json.dumps(FILES, sort_keys=True).encode()
        ).hexdigest(),
        "fixture": FILES,
        "scan_budget": {
            "max_files": import_callers.MAX_FILES,
            "max_bytes": import_callers.MAX_BYTES,
            "max_file_bytes": import_callers.MAX_FILE_BYTES,
        },
        "tool_requests": requests,
        "read_requests": len(reads),
        "read_characters": sum(len(read["content"]) for read in reads),
        "source_unchanged": unchanged,
        "passed_count": sum(case["passed"] for case in cases),
        "failed_count": sum(not case["passed"] for case in cases),
        "cases": cases,
        "reads": reads,
    }


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    report = await verify()
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if report["failed_count"] or not report["source_unchanged"]:
        raise SystemExit(
            "Kotlin navigation verification failed. Inspect the saved report."
        )


if __name__ == "__main__":
    asyncio.run(main())
