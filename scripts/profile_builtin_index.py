"""Measure local builtin navigation. Report hashes and counters without storing source."""

import argparse
import asyncio
import hashlib
import json
import os
import platform
import resource
import tempfile
import time
from pathlib import Path

from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.inspector import ProjectInspector


class MeasuredBackend(CodeIndexBackend):
    def __init__(self, root):
        super().__init__(ProjectInspector(root))
        self.scans = []

    async def _snapshot(self, **kwargs):
        start = time.perf_counter()
        digest, contents = await super()._snapshot(**kwargs)
        ms = (time.perf_counter() - start) * 1000
        self.scans.append(
            {
                "snapshot": digest,
                "retained_bytes": sum(map(len, contents.values())),
                "ms": round(ms, 2),
            }
        )
        return digest, contents


def generate(root, count):
    (root / "Engine.ts").write_text("export class Engine { getDuration() {return 1} }")
    (root / "Player.ts").write_text(
        "import {Engine} from './Engine'\n"
        "class Player { engine = new Engine(); read(){ return this.engine.getDuration() } }"
    )
    for i in range(count - 2):
        directory = (
            root / "packages" / str(i // 100) / "src" / "main" / "ts" / "components"
        )
        directory.mkdir(parents=True, exist_ok=True)
        (directory / f"Item{i}.ts").write_bytes(
            f"export function item{i}() {{ return {i} }}\n//".encode().ljust(8192, b"x")
        )


async def measure(root, path, name):
    backend = MeasuredBackend(root)
    queries = []
    expected = {}
    try:
        for operation in (
            "outline",
            "trace",
            "cached_trace",
            "symbols",
            "outline",
            "cached_trace",
        ):
            scan_start = len(backend.scans)
            start = time.perf_counter()
            cpu = time.process_time()
            if operation == "outline":
                result = await backend.file_outline(path)
                (qn,) = [
                    row[3] for row in result["navigation"]["rows"] if row[0] == name
                ]
            elif operation == "symbols":
                result = await backend.search_symbols(name)
                if not any(r[3] == qn for r in result["navigation"]["rows"]):
                    raise ValueError("Search did not return the selected symbol")
            else:
                result = await backend.trace(qn, depth=2)
                if not result["navigation"]["receiver_navigation"]["locations"]:
                    raise ValueError("Missing receiver")
            cpu_ms = (time.process_time() - cpu) * 1000
            elapsed = (time.perf_counter() - start) * 1000
            if result["adapter_truncated"]:
                raise ValueError("Unexpected output truncation")
            # Project ids include the workspace root, which differs across temporary fixtures.
            data = json.dumps(result, sort_keys=True).replace(
                backend.project_name, "<project>"
            )
            digest = hashlib.sha256(data.encode()).hexdigest()
            key = operation.removeprefix("cached_")
            if expected.setdefault(key, digest) != digest:
                raise ValueError("Repeated query results changed")
            scans = backend.scans[scan_start:]
            queries.append(
                {
                    "operation": operation,
                    "ms": round(elapsed, 2),
                    "cpu_ms": round(cpu_ms, 2),
                    "scan_ms": [s["ms"] for s in scans],
                    "retained_bytes_per_scan": [s["retained_bytes"] for s in scans],
                    "result_sha256": digest,
                }
            )
        (snapshot,) = {s["snapshot"] for s in backend.scans}
        return {
            "platform": platform.system(),
            "python": platform.python_version(),
            "snapshot_sha256": snapshot,
            "coverage": result["index_coverage"],
            "queries": queries,
            "total_ms": round(sum(q["ms"] for q in queries), 2),
            "peak_rss_kib": int(
                resource.getrusage(resource.RUSAGE_SELF).ru_maxrss
                / (1024 if platform.system() == "Darwin" else 1)
            ),
        }
    finally:
        await backend.aclose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--root", type=Path)
    source.add_argument("--synthetic-files", type=int)
    parser.add_argument(
        "--path",
        default="XesMediaModule/src/main/ets/MediaCorePlay/AbstractBasePlayer.ets",
    )
    parser.add_argument("--method", default="getDuration")
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--baseline", type=Path)
    args = parser.parse_args()
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    if args.output.exists():
        parser.error("Choose a new output file")
    if args.root:
        report = asyncio.run(measure(args.root, args.path, args.method))
    else:
        if not 2 <= args.synthetic_files <= 30000:
            parser.error("Use between 2 and 30000 synthetic files")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            generate(root, args.synthetic_files)
            report = asyncio.run(measure(root, "Engine.ts", "getDuration"))
    if args.baseline:
        baseline = json.loads(args.baseline.read_text())
        for field in ("snapshot_sha256", "coverage"):
            if baseline[field] != report[field]:
                raise ValueError("Different snapshots or coverage")
        for before, after in zip(baseline["queries"], report["queries"], strict=True):
            if any(before[k] != after[k] for k in ("operation", "result_sha256")):
                raise ValueError("Navigation results changed")
    with args.output.open("x") as output:
        output.write(json.dumps(report, indent=2) + "\n")
    print(report["coverage"], report["total_ms"], report["peak_rss_kib"])
