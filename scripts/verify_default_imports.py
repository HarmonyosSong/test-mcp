"""Check fixed default class imports against the 7.106 snapshot and Runtime reader."""

import argparse
import asyncio
import json
import os
from pathlib import Path

from verify_arkui_callers import (
    ARKTS_LANGUAGE,
    CodeIndexBackend,
    ProjectInspector,
    read_windows,
)

# Target declaration, followed by caller, import, optional field and call lines.
CASES = {
    ("RootTabsViewModel", "initLoadData", 45): [("CommonTabsRootPage", 11, 37, 81)],
    ("CourseListVModel", "loadData", 22): [("LearnListV2Page", 3, 15, 18)],
    ("TeacherDetailVModel", "loadData", 114): [("TeacherDetailV2Page", 8, 26, 39)],
    ("TeacherDetailVModel", "getSpace", 308): [("TeacherInfoCard", 3, 10, 27)],
    ("Utils", "jumpToWX", 114): [
        ("CoursePrepareTaskComponent", 1, None, 82),
        ("LearnDetailInfoComponent", 10, None, 504),
    ],
    ("Utils", "millisecondToMD", 17): [
        ("LearnDetailInfoComponent", 10, None, 137),
        ("LearnDetailInfoComponent", 10, None, 138),
    ],
}


async def verify(root):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    digest, contents = await backend._snapshot()
    cases = []

    def file(stem):
        (path,) = [
            p
            for p in contents
            if p.endswith("/" + stem + ".ets")
            and (stem != "Utils" or p.endswith("components/utils/Utils.ets"))
        ]
        return path

    async def outline(path):
        result = await backend.file_outline(path)
        assert not result["adapter_truncated"]
        return result["navigation"]["rows"]

    try:
        for (cls, method, line), expected in CASES.items():
            path = file(cls)
            (target,) = [
                row[3]
                for row in await outline(path)
                if row[3].endswith(f".{cls}.{method}") and row[2].startswith(f"{line}-")
            ]
            target_lines = contents[path].decode().splitlines()
            (export,) = [
                n
                for n, text in enumerate(target_lines, 1)
                if f"export default class {cls}" in text
            ]
            declaration = inspector.read_project_file(path, line, line)
            assert method in declaration.content
            trace = await backend.trace(target, depth=1, limit=6)
            nav = trace["navigation"]
            pages, lines = read_windows(inspector, trace, path)
            for caller, imp, field, call in expected:
                site = file(caller)
                source = contents[site].decode().splitlines()
                assert f"import {cls} from" in source[imp - 1]
                assert f".{method}(" in source[call - 1]
                if field:
                    assert cls in source[field - 1]
                key = "receiver_navigation" if field else "import_navigation"
                rows = nav.get(key, {}).get("locations", [])
                matches = [
                    row
                    for row in rows
                    if row["path"] == site
                    and row["call_line"] == call
                    and row["import_line"] == imp
                    and row.get("field_line") == field
                    and row.get("target_path") == path
                    and row.get("export_line") == row.get("export_end_line") == export
                    and row.get("import_kind") == "default"
                    and row.get("imported") == cls
                    and row["local"] == cls
                    and row["hop"] == 1
                ]
                required = [imp, call] + ([field] if field else [])
                read = all(lines.get((site, n)) == source[n - 1] for n in required)
                read = read and lines.get((path, export)) == target_lines[export - 1]
                cases.append(
                    {
                        "target": f"{cls}.{method}",
                        "declaration": line,
                        "export": export,
                        "caller": caller,
                        "required": required,
                        "pages": len(pages),
                        "read": read,
                        "matched": len(matches) == 1,
                        "scan": nav["scan"],
                        "passed": read
                        and len(matches) == 1
                        and len(pages) <= 6
                        and not nav["scan"]["limited"],
                    }
                )
    finally:
        await backend.aclose()
    unchanged = digest == (await backend._snapshot())[0]
    return {
        "snapshot_sha256": digest,
        "source_unchanged": unchanged,
        "cases": cases,
        "passed": unchanged and all(c["passed"] for c in cases),
    }


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not ARKTS_LANGUAGE or args.output.exists():
        parser.error("Install the ArkTS grammar and use a new output path")
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    report = asyncio.run(verify(args.root))
    with args.output.open("x") as output:
        output.write(json.dumps(report, indent=2) + "\n")
    print(sum(c["passed"] for c in report["cases"]), "/", len(report["cases"]))
    if not report["passed"]:
        raise SystemExit("Incomplete readback. Inspect the report.")
