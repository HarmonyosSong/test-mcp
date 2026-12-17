"""Compare ETS grammars, exercise the real index, and read actual Runtime windows.

Pass --root for the previously measured lc_stu_harmonyos checkout. Only counts,
navigation positions and hashes are written. No model or network calls.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import os
import subprocess
import tempfile
import time
from contextlib import contextmanager
from importlib.metadata import version
from pathlib import Path

from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.import_callers import ARKTS_LANGUAGE, LANGUAGE
from harmony_repo_mcp.inspector import ProjectInspector
from tree_sitter import Parser

ROOT = Path(__file__).resolve().parents[1]
WINDOWS = """
import {graphCallerPages} from './src/diagnosis/graph-callers.ts';
import fs from 'node:fs';
const trace=JSON.parse(fs.readFileSync(0,'utf8'));
console.log(JSON.stringify(graphCallerPages(trace, trace.snapshot_id, trace.navigation.function,
  process.argv[1], process.argv[2], 'harmony')));
"""


def compare_grammars(contents):
    results = {}
    for name, language in (("typescript", LANGUAGE), ("arkts", ARKTS_LANGUAGE)):
        parser = Parser(language)
        start = time.monotonic()
        rejected = {
            path for path, body in contents.items()
            if path.endswith(".ets") and parser.parse(body).root_node.has_error
        }
        results[name] = {
            "errors": len(rejected),
            "elapsed_ms": round((time.monotonic() - start) * 1000, 2),
            "rejected": rejected,
        }
    before = results["typescript"].pop("rejected")
    after = results["arkts"].pop("rejected")
    return {
        "ets_files": sum(path.endswith(".ets") for path in contents),
        "recovered": len(before - after), "regressed": len(after - before),
        **results,
    }


def read_windows(inspector, trace, origin_path="", question=""):
    args = ["node", "--import", "tsx", "--input-type=module", "-e", WINDOWS, origin_path, question]
    result = subprocess.run(
        args, input=json.dumps(trace), text=True, cwd=ROOT / "runtime",
        capture_output=True, check=True, timeout=20,
    )
    pages = []
    lines = {}
    for window in json.loads(result.stdout):
        line = window.pop("hitLine")
        callback = window.pop("eventCallback", False)
        window.pop("arrowCallback", None)
        window.pop("jsToTs", None)
        window.pop("packageImport", None)
        window.pop("defaultImport", None)
        window.pop("exportEndLine", None)
        window.pop("receiverBinding", None)
        window.pop("optionalReceiver", None)
        window.pop("secondReceiverHop", None)
        read = inspector.read_project_file(**window)
        for entry in read.content.splitlines():
            n, _, text = entry.partition(": ")
            lines[read.path, int(n)] = text
        pages.append({
            "file": Path(read.path).name, "start": read.start_line, "end": read.end_line,
            "hit": line, "event_callback": callback,
            "hit_delivered": any(s.startswith(f"{line}: ") for s in read.content.splitlines()),
        })
    return pages, lines


async def measure(root, targets):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    fingerprint, contents = await backend._snapshot()
    report = {"snapshot_sha256": fingerprint, "files": len(contents), "cases": []}
    try:
        report["grammar"] = compare_grammars(contents)
        for symbol in targets:
            filename = "Queue.ets" if symbol == "enqueue" else symbol + ".ets"
            paths = [p for p in contents if Path(p).name == filename]
            if len(paths) != 1:
                raise ValueError("Expected one source file for " + symbol)
            start = time.monotonic()
            outline = (await backend.file_outline(paths[0]))["navigation"]
            matches = [dict(zip(outline["cols"], row, strict=True)) for row in outline["rows"]]
            names = [r["qn"] for r in matches if r["name"] == symbol and r["label"] == "Function"]
            case = {"target": symbol, "unique_outline": len(names) == 1}
            report["cases"].append(case)
            if len(names) != 1:
                case["passed"] = False
                continue
            trace = await backend.trace(names[0], depth=2, limit=6)
            case["outline_trace_ms"] = round((time.monotonic() - start) * 1000, 2)
            nav = trace["navigation"]
            case["native_total"] = nav.get("callers_total")
            case["native_files"] = [Path(r["path"]).name for r in nav.get("locations", [])]
            case["coverage"] = trace.get("index_coverage")
            supplement = nav.get("import_navigation", {})
            rows = supplement.get("locations", [])
            case["supplement"] = {k: v for k, v in supplement.items()
                                  if k not in {"target", "locations"}}
            case["positions"] = [
                {"file": Path(r["path"]).name, "method": r["name"],
                 "import": r["import_line"], "event": r.get("event_line"), "call": r["call_line"]}
                for r in rows
            ]
            pages, lines = read_windows(inspector, trace)
            case["reads"] = pages
            case["delivered_calls"] = sum(
                r["local"] + "(" in lines.get((r["path"], r["call_line"]), "")
                for r in rows
            )
            case["delivered_imports"] = all(
                symbol in lines.get((r["path"], r["import_line"]), "") for r in rows
            )
            candidate_files = {p["file"] for p in case["positions"]}
            expected = ({"Confirm.ets"} if symbol == "enqueue" else
                        {"NavigationSettingView.ets", "PlaybackNavSettingView.ets"})
            visible = {(p["file"], p["hit"]) for p in pages if p["hit_delivered"]}
            visible_calls = {
                r["file"] for r in case["positions"] if (r["file"], r["call"]) in visible
            }
            case["passed"] = (
                candidate_files == expected and visible_calls == expected
                and case["delivered_calls"] == len(rows) and case["delivered_imports"]
                and supplement.get("ets_grammar") == "arkts" and len(pages) <= 6
            )
            if symbol == "enqueue":
                case["guard_spans"] = rows[0].get("guard_spans", []) if rows else []
                # A single contiguous page can deliver the event, guard and
                # call even though only the call is its pagination target.
                case["callback_complete"] = all(
                    ("Confirm.ets", n) in lines for n in range(100, 254)
                )
                case["passed"] &= (
                    len(rows) == 1 and rows[0].get("event") == "onClick"
                    and rows[0].get("event_line") == 100 and rows[0]["call_line"] == 253
                    and "enqueue as sendJob" in lines.get(("Confirm.ets", 1), "")
                    and ".onClick(" in lines.get(("Confirm.ets", 100), "")
                    and case["guard_spans"] == [{"start_line": 150, "end_line": 152}]
                    and "if (!this.ready)" in lines.get(("Confirm.ets", 150), "")
                    and lines.get(("Confirm.ets", 151), "").strip() == "return"
                    and "sendJob(this.key)" in lines.get(("Confirm.ets", 253), "")
                    and case["callback_complete"]
                    and all(p["event_callback"] for p in pages)
                )
    finally:
        await backend.aclose()
    report["source_unchanged"] = (await backend._snapshot())[0] == fingerprint
    return report


def fixture(root):
    (root / "Queue.ets").write_text("export function enqueue(k: string) { return k }\n")
    lines = [""] * 256
    lines[0] = "import { enqueue as sendJob } from './Queue'"
    lines[1:4] = ["@Component", "struct Confirm {", "  @State key: string = 'K'"]
    lines[4:6] = ["  @State ready: boolean = false", "  build() {"]
    lines[98:100] = ["    Column() {", "      Button('Confirm').onClick(() => {"]
    lines[149:152] = ["        if (!this.ready) {", "          return", "        }"]
    lines[252:256] = ["        sendJob(this.key)", "      })", "    }", "  }\n}"]
    text = "\n".join(lines)
    (root / "Confirm.ets").write_text(text)
    for name, body in {
        "Shadow": text.replace("() =>", "(sendJob: Fn) =>"),
        "Comment": text.replace("sendJob(this.key)", "// sendJob(this.key)"),
        "Nested": text.replace("sendJob(this.key)", "jobs.map(x => sendJob(x))"),
    }.items():
        (root / (name + ".ets")).write_text(body.replace("struct Confirm", "struct " + name))


@contextmanager
def temporary_cache(prefix):
    # The packaged worker can finish writing activity.db after the launcher
    # exits. Give it time to close, then retry removal of this private cache.
    temporary = tempfile.TemporaryDirectory(prefix=prefix)
    try:
        yield temporary.name
    finally:
        for attempt, delay in enumerate((0.6, 0.2, 0.4)):
            time.sleep(delay)
            try:
                temporary.cleanup()
                break
            except OSError:
                if attempt == 2:
                    raise


async def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--command", type=Path, required=True)
    parser.add_argument("--root", type=Path)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.output.exists() or not ARKTS_LANGUAGE:
        parser.error("Use a new output file and install requirements-arkts.txt first")
    command = args.command.resolve(strict=True)
    report = {
        "engine_sha256": hashlib.sha256(command.read_bytes()).hexdigest(),
        "grammar": version("tree-sitter-arkts"),
    }
    with temporary_cache(prefix="arkui-readback-") as tmp:
        path = Path(tmp)
        os.environ.update(
            HARMONY_AGENT_CODE_INDEX_COMMAND=str(command),
            HARMONY_AGENT_CODE_INDEX_TRANSPORT="stdio",
            HARMONY_AGENT_CODE_INDEX_CACHE=str(path / "cache"),
        )
        sample = path / "sample"
        sample.mkdir()
        fixture(sample)
        runs = [await measure(sample, ["enqueue"])]
        if args.root:
            runs.append(await measure(args.root, ["NavigationSettingLineCell",
                                                  "NavigationSettingCell"]))
    report["runs"] = runs
    with args.output.open("x") as out:
        out.write(json.dumps(report, ensure_ascii=False, indent=2) + "\n")
    if not all(r["source_unchanged"] and all(c["passed"] for c in r["cases"]) for r in runs):
        raise SystemExit("Readback incomplete. Inspect the saved report.")


if __name__ == "__main__":
    asyncio.run(main())
