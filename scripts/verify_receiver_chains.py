"""Check fixed 7.106 call sites with the builtin index and Runtime read windows."""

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

# Each source tuple includes the actual import, field, assignment or callback and call.
CASES = [
    (
        "AbstractBasePlayer",
        "getDuration",
        107,
        [
            ("XesPlayer", [2, 19, 24, 115, 116], "this.player.getDuration(", {}),
            (
                "XesAppAudioPlayerPage",
                [9, 51, 144, 90],
                "this.player?.getDuration(",
                {
                    "optional_receiver": True,
                    "target_path": "XesPlayer",
                    "callee_line": 115,
                },
            ),
        ],
    ),
    (
        "AbstractBasePlayer",
        "start",
        37,
        [
            ("XesPlayer", [2, 19, 24, 32, 37], "this.player.start(", {}),
            (
                "XesAppAudioPlayerPage",
                [9, 51, 144, 355],
                "this.player?.start(",
                {
                    "optional_receiver": True,
                    "target_path": "XesPlayer",
                    "callee_line": 32,
                },
            ),
        ],
    ),
    (
        "CartRootListDataSource",
        "initCheckMap",
        35,
        [
            (
                "BuyClassListPager",
                [7, 52, 115, 127],
                "this.cardRootDataSource.initCheckMap(",
                {"callback_line": 115},
            ),
        ],
    ),
]


async def measure(root):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    fingerprint, contents = await backend._snapshot()
    report = {"snapshot_sha256": fingerprint, "cases": []}

    def path(stem):
        (file,) = [p for p in contents if p.endswith("/" + stem + ".ets")]
        return file

    try:
        for cls, method, declaration, chain in CASES:
            origin = path(cls)
            outline = (await backend.file_outline(origin))["navigation"]
            (qn,) = [
                r[3]
                for r in outline["rows"]
                if r[3].endswith(f".{cls}.{method}")
                and r[2].startswith(f"{declaration}-")
            ]
            trace = await backend.trace(qn, depth=2, limit=6)
            pages, lines = read_windows(inspector, trace, origin)
            nav = trace["navigation"]
            sites = nav["receiver_navigation"]["locations"]
            checks = []
            for hop, (name, required, expression, metadata) in enumerate(chain, 1):
                file = path(name)
                source = contents[file].decode().splitlines()
                call = required[-1]
                if expression not in source[call - 1]:
                    raise ValueError(f"Wrong source for {name} at {call}")
                matches = [
                    row
                    for row in sites
                    if row["path"] == file
                    and row["hop"] == hop
                    and row["call_line"] == call
                    and row["import_line"] == required[0]
                    and row["field_line"] == required[1]
                    and all(
                        row.get(k) == (path(v) if k == "target_path" else v)
                        for k, v in metadata.items()
                    )
                ]
                delivered = [
                    n for n in required if lines.get((file, n)) == source[n - 1]
                ]
                checks.append(
                    {
                        "caller": name,
                        "hop": hop,
                        "required": required,
                        "delivered": delivered,
                        "matched": len(matches) == 1,
                    }
                )
            report["cases"].append(
                {
                    "target": f"{cls}.{method}",
                    "checks": checks,
                    "pages": pages,
                    "scan": nav["scan"],
                    "passed": all(
                        c["matched"] and c["required"] == c["delivered"] for c in checks
                    )
                    and len(pages) <= 6
                    and not nav["scan"]["limited"],
                }
            )
    finally:
        await backend.aclose()
    report["source_unchanged"] = (await backend._snapshot())[0] == fingerprint
    report["passed"] = report["source_unchanged"] and all(
        c["passed"] for c in report["cases"]
    )
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not ARKTS_LANGUAGE or args.output.exists():
        parser.error("Install requirements-arkts.txt and choose a new output file")
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    result = asyncio.run(measure(args.root.resolve()))
    with args.output.open("x") as out:
        out.write(json.dumps(result, indent=2) + "\n")
    if not result["passed"]:
        raise SystemExit("Receiver chain readback incomplete")
