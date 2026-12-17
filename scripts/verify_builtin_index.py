"""Read back the frozen ArkUI cases through the in-process index and Runtime."""

import argparse
import asyncio
import json
import os
import tempfile
from importlib.metadata import version
from pathlib import Path

import verify_arkui_callers as events
import verify_arkui_methods as methods
import verify_receiver_calls as receivers


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists() or not events.ARKTS_LANGUAGE:
        parser.error("Use a new output file and install requirements-arkts.txt first")
    os.environ.update(
        HARMONY_AGENT_CODE_INDEX_MODE="builtin", HARMONY_AGENT_CODE_INDEX_COMMAND=""
    )
    with tempfile.TemporaryDirectory(prefix="builtin-readback-") as directory:
        sample = Path(directory)
        events.fixture(sample)
        fixture = await events.measure(sample, ["enqueue"])
    runs = {
        "events": await events.measure(
            args.root, ["NavigationSettingLineCell", "NavigationSettingCell"]
        ),
        "methods": await methods.measure(args.root),
        "receivers": await receivers.measure(args.root),
    }
    passed = (
        len({r["snapshot_sha256"] for r in runs.values()}) == 1
        and all(r["source_unchanged"] for r in [fixture, *runs.values()])
        and all(c["passed"] for r in [fixture, runs["events"]] for c in r["cases"])
        and all(
            c["expected"] == c["delivered"]
            and len(c["reads"]) <= 6
            and set(c["expected"]).intersection(c["candidates"])
            for c in runs["methods"]["cases"]
        )
        and all(
            c["declarations_read"]
            and c["calls"] == c["delivered"]
            and len(c["reads"]) <= 6
            and set(c["calls"]) <= set(c["candidates"])
            for c in runs["receivers"]["cases"]
        )
    )
    report = {
        "engine": "builtin",
        "grammar": version("tree-sitter-arkts"),
        "fixture": fixture,
        **runs,
        "passed": bool(passed),
    }
    with args.output.open("x") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    if not passed:
        raise SystemExit("Readback incomplete. Inspect the saved report.")


if __name__ == "__main__":
    asyncio.run(main())
