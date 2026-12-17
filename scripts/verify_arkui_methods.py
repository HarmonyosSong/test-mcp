"""Read back fixed ArkUI method calls on the measured lc_stu_harmonyos checkout."""

import argparse
import asyncio
import hashlib
import json
import os
import time
from pathlib import Path

from verify_arkui_callers import (
    CodeIndexBackend,
    ProjectInspector,
    read_windows,
    temporary_cache,
)

TARGETS = [
    ("EPointCardCardView", "clickCard", [504, 540, 576, 612]),
    ("ClassRankView", "requestOnlineStudentNum", [87]),
    ("SurveyExamItem", "getExam", [111, 113, 155, 157, 197, 199, 240, 242]),
    ("FullScreenEmojiTextInputView", "onSubmit", [106, 138]),
]


async def measure(root):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    fingerprint, contents = await backend._snapshot()
    cases = []
    try:
        for filename, name, lines in TARGETS:
            path, = [p for p in contents if Path(p).name == filename + ".ets"]
            expression = "this." + name + "("
            source = contents[path].decode().splitlines()
            if not all(expression in source[n - 1] for n in lines):
                raise ValueError("Source no longer matches the frozen target " + name)
            start = time.monotonic()
            outline = await backend.file_outline(path)
            nav = outline["navigation"]
            case = {"file": Path(path).name, "name": name, "expected": lines, "delivered": [],
                    "outline_truncated": outline["adapter_truncated"],
                    "outline_projection": nav.get("projection")}
            cases.append(case)
            rows = [dict(zip(nav["cols"], row, strict=True)) for row in nav.get("rows", [])]
            symbols = [r["qn"] for r in rows if r["name"] == name and r["label"] == "Method"]
            if len(symbols) != 1:
                continue
            trace = await backend.trace(symbols[0], depth=2, limit=6)
            nav = trace["navigation"]
            supplement = nav.get("method_navigation", {})
            pages, delivered = read_windows(inspector, trace, path)
            case.update(
                native_total=nav.get("callers_total"), limited=supplement.get("limited"),
                candidates=[r["call_line"] for r in supplement.get("locations", [])],
                reads=pages, elapsed_ms=round((time.monotonic() - start) * 1000),
                delivered=[n for n in lines if expression in delivered.get((path, n), "")],
            )
    finally:
        await backend.aclose()
    return {"snapshot_sha256": fingerprint, "files": len(contents), "cases": cases,
            "source_unchanged": (await backend._snapshot())[0] == fingerprint}


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--command", type=Path, required=True)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--baseline", action="store_true")
    args = parser.parse_args()
    command = args.command.resolve(strict=True)
    with temporary_cache(prefix="arkui-methods-") as tmp:
        os.environ.update(HARMONY_AGENT_CODE_INDEX_COMMAND=str(command),
                          HARMONY_AGENT_CODE_INDEX_TRANSPORT="stdio",
                          HARMONY_AGENT_CODE_INDEX_CACHE=tmp)
        report = await measure(args.root)
    report["engine_sha256"] = hashlib.sha256(command.read_bytes()).hexdigest()
    with args.output.open("x") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    for case in report["cases"]:
        print(case["name"], case["delivered"], case.get("candidates"))
    if not report["source_unchanged"] or (not args.baseline and not all(
        c["expected"] == c["delivered"] and len(c["reads"]) <= 6
        and set(c["candidates"]) & set(c["expected"]) for c in report["cases"]
    )):
        raise SystemExit("Incomplete readback. Inspect the saved record.")


if __name__ == "__main__":
    asyncio.run(main())
