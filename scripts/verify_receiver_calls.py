"""Check real ArkTS receiver call, field and class import readback on a fixed snapshot."""

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path

from verify_arkui_callers import (
    CodeIndexBackend,
    ProjectInspector,
    read_windows,
    temporary_cache,
)

# Definition, method, caller, receiver, import row, field row, call rows, field binding.
TARGETS = [
    ("FillInOneFillInViewModel", "reportAnswerWithActionHandle", "FillInOneFillInView",
     "viewModel", 8, 18, [200, 795], "declared_type"),
    ("EPointCardViewModel", "acceptButtonClicked", "EPointCardCardView",
     "activityViewModel", 3, 8, [642], "declared_type"),
    ("FunnyPhotoViewModel", "uploadImageToServer", "FunnyPhotoView",
     "activityViewModel", 3, 7, [94], "declared_type"),
    ("VoiceTopicAudio", "stopRecording", "VoiceTopicViewModel",
     "audioRecorder", 29, 84, [373, 476, 543], "constructor"),
    ("InteractionDownloader", "getInteractionData", "InteractionDataChannel",
     "interactionDataDownLoader", 16, 58, [220], "constructor"),
    ("MySeatViewModel", "setMyTheSeatInfoModel", "UserSeatLiveManager",
     "_myViewModel", 16, 430, [1062], "reassigned_type"),
]


async def measure(root):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    fingerprint, contents = await backend._snapshot()
    cases = []
    try:
        for origin, name, caller, field, imp, decl, calls, kind in TARGETS:
            prefix = "/XOL_Interaction/FunnyPhotoBScreen/" if caller == "FunnyPhotoView" else ""
            path, = [p for p in contents if prefix in p and Path(p).name == origin + ".ets"]
            page, = [p for p in contents if prefix in p and Path(p).name == caller + ".ets"]
            source = contents[page].decode().splitlines()
            required = [imp, decl] + ([433] if kind == "reassigned_type" else [])
            if (field not in source[decl-1] or not all(
                "this." + field + "." + name in source[n-1] for n in calls
            )):
                raise ValueError("Snapshot changed for " + name)
            outline = await backend.file_outline(path)
            nav = outline["navigation"]
            rows = [dict(zip(nav["cols"], row, strict=True)) for row in nav.get("rows", [])]
            symbols = [r for r in rows if r["name"] == name and r["label"] == "Method"]
            case = {"origin": origin, "name": name, "caller": caller, "calls": calls,
                    "import": imp, "field": decl, "binding": kind, "required_lines": required, "delivered": [],
                    "declarations_read": False, "outline_matches": len(symbols)}
            cases.append(case)
            if len(symbols) != 1:
                continue
            trace = await backend.trace(symbols[0]["qn"], depth=2, limit=6)
            nav = trace["navigation"]
            supplement = nav.get("receiver_navigation", {})
            reads, delivered = read_windows(inspector, trace, path)
            candidates = [r["call_line"] for r in supplement.get("locations", [])
                          if r["path"] == page and r["receiver"] == field and r["binding"] == kind
                          and r["import_line"] == imp and r["field_line"] == decl]
            case.update(
                native_total=nav.get("callers_total"), reads=reads, candidates=candidates,
                limited=supplement.get("limited"), lines=symbols[0]["lines"],
                delivered=[n for n in calls if delivered.get((page, n)) == source[n-1]],
                declarations_read=all(delivered.get((page, n)) == source[n-1] for n in required),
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
    with temporary_cache(prefix="arkui-receivers-") as tmp:
        os.environ.update(HARMONY_AGENT_CODE_INDEX_COMMAND=str(command),
                          HARMONY_AGENT_CODE_INDEX_TRANSPORT="stdio",
                          HARMONY_AGENT_CODE_INDEX_CACHE=tmp)
        report = await measure(args.root)
    report["engine_sha256"] = hashlib.sha256(command.read_bytes()).hexdigest()
    with args.output.open("x") as out:
        out.write(json.dumps(report, indent=2) + "\n")
    for c in report["cases"]:
        print(c["name"], c.get("lines"), c["delivered"], c["declarations_read"], c.get("candidates"))
    if not report["source_unchanged"] or (not args.baseline and not all(
        c["declarations_read"] and c["calls"] == c["delivered"] and len(c["reads"]) <= 6
        and set(c["calls"]) <= set(c["candidates"]) for c in report["cases"]
    )):
        raise SystemExit("Incomplete readback. Inspect the saved record.")


if __name__ == "__main__":
    asyncio.run(main())
