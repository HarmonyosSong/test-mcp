"""Read fixed package imports, entry points and call sites on the 7.106 snapshot."""

import argparse
import asyncio
import hashlib
import json
import os
from pathlib import Path

from verify_arkui_callers import (
    ARKTS_LANGUAGE,
    CodeIndexBackend,
    ProjectInspector,
    read_windows,
)

# target class, method, declaration, re-export, caller stem, import, call
SITES = [
    ("NetworkUtil", "isAvailable", 127, 52, "TeacherDetailPage", 4, 22),
    ("NetworkUtil", "isAvailable", 127, 52, "NewSearchViewModel", 2, 151),
    ("NetworkUtil", "isAvailable", 127, 52, "CourseListVModel", 4, 25),
    ("NetworkUtil", "isAvailable", 127, 52, "TeacherDetailVModel", 14, 120),
    ("AppUtil", "getNavigationIndicatorHeight", 239, 32, "SCMaskLayer", 2, 100),
    (
        "AppUtil",
        "getNavigationIndicatorHeight",
        239,
        32,
        "TeacherDetailVModel",
        14,
        118,
    ),
    ("ImageUtil", "savePixelMap", 118, 62, "AITakePictureScientificCutting", 4, 441),
    ("ImageUtil", "savePixelMap", 118, 62, "AITakePictureScientificCutting", 4, 522),
    ("ImageUtil", "savePixelMap", 118, 62, "cutPage", 6, 897),
    ("ImageUtil", "savePixelMap", 118, 62, "cutPage", 6, 970),
    ("ProtocolUtil", "getChildPrivacyUrl", 20, 1, "LoginPage", 1, 678),
    ("ProtocolUtil", "getChildPrivacyUrl", 20, 1, "LoginPage", 1, 760),
]
NEGATIVES = [
    ("XesPlayerView", 256),
    ("XesPlayerView", 259),
    ("CameraAndAlbumPage", 225),
]


async def measure(root):
    inspector = ProjectInspector(root)
    backend = CodeIndexBackend(inspector)
    digest, contents = await backend._snapshot()
    source = hashlib.sha256()
    for path, data in contents.items():
        if not path.endswith("oh-package.json5"):
            source.update(path.encode() + b"\0" + hashlib.sha256(data).digest())
    out = {
        "snapshot": digest,
        "code_sha256": source.hexdigest(),
        "sites": [],
        "excluded": [],
    }

    def file(name):
        (path,) = [
            p
            for p in contents
            if p.endswith("/" + name + ".ets")
            and (name != "LoginPage" or p.startswith("XesBusiness/XesLogin/"))
        ]
        return path

    def line(path, n):
        return inspector.read_project_file(path, n, n).content.split(": ", 1)[1]

    traces = {}
    try:
        for cls, method, decl, export, caller, start, call in SITES:
            business = cls == "ProtocolUtil"
            package = "@xes/business-comm" if business else "@xes/util-tool"
            directory = "XesBusiness/XesBusinessComm" if business else "XesUtilTool"
            override = 37 if business else 40
            main = directory + "/Index.ets"
            manifest = directory + "/oh-package.json5"
            target = directory + "/src/main/ets/utils/" + cls + ".ets"
            if cls not in traces:
                outline = (await backend.file_outline(target))["navigation"]
                (qn,) = [
                    r[3]
                    for r in outline["rows"]
                    if r[3].endswith(f".{cls}.{method}") and r[2].startswith(f"{decl}-")
                ]
                assert method in line(target, decl)
                trace = await backend.trace(qn, depth=1, limit=6)
                assert not trace["adapter_truncated"]
                pages, lines = read_windows(inspector, trace, target)
                nav = trace["navigation"]
                traces[cls] = (
                    nav.get("import_navigation", {}).get("locations", []),
                    pages,
                    lines,
                    nav["scan"],
                    trace,
                )
            rows, pages, lines, scan, trace = traces[cls]
            path = file(caller)
            end = 14 if business else start
            assert package in line(path, end) and f"{cls}.{method}(" in line(path, call)
            assert cls in line(main, export) and package in line(
                "oh-package.json5", override
            )
            assert package in line(manifest, 2) and "Index.ets" in line(manifest, 5)
            expected = [(path, n) for n in [*range(start, end + 1), call]] + [
                ("oh-package.json5", 30),
                ("oh-package.json5", override),
                (manifest, 2),
                (manifest, 5),
                (main, export),
            ]
            matched = [
                r
                for r in rows
                if r["path"] == path
                and r["call_line"] == call
                and r["target_path"] == target
                and r["import_line"] == start
                and r["import_end_line"] == end
                and r["method"] == method
                and r["imported"] == cls
                and r["local"] == cls
                and r.get("package_route", {}).get("package") == package
            ]
            missing = [n for p, n in expected if lines.get((p, n)) != line(p, n)]
            # Separate requests, naming only the caller and (for two methods
            # in the same file) its method. No target line is passed to Runtime.
            focus = caller
            if cls == "ImageUtil":
                focus += ".cutImage" if call in {441, 897} else ".generateCroppedImage"
            focused_pages, focused = read_windows(
                inspector, trace, target, "核对 " + focus + " 的调用链"
            )
            gaps = [
                {"file": p, "line": n}
                for p, n in expected
                if focused.get((p, n)) != line(p, n)
            ]
            out["sites"].append(
                {
                    "symbol": cls + "." + method,
                    "caller": caller,
                    "call": call,
                    "matched": len(matched) == 1,
                    "missing_lines": missing,
                    "complete": len(matched) == 1 and not missing and len(pages) <= 6,
                    "windows": len(pages),
                    "focus": focus,
                    "focused_windows": len(focused_pages),
                    "focused_gaps": gaps,
                    "focused_complete": len(matched) == 1
                    and not gaps
                    and len(focused_pages) <= 6,
                    "scan": scan,
                }
            )
        for name, n in NEGATIVES:
            path = file(name)
            assert "@pura/harmony-utils" in line(path, 8)
            assert "AppUtil.getNavigationIndicatorHeight(" in line(path, n)
            out["excluded"].append(
                {
                    "caller": name,
                    "call": n,
                    "excluded": not any(
                        r["path"] == path and r["call_line"] == n
                        for r in traces["AppUtil"][0]
                    ),
                }
            )
        out["unchanged"] = digest == (await backend._snapshot())[0]
        return out
    finally:
        await backend.aclose()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not ARKTS_LANGUAGE or args.output.exists():
        parser.error("Install the ArkTS grammar and choose a new output file")
    os.environ["HARMONY_AGENT_CODE_INDEX_MODE"] = "builtin"
    result = asyncio.run(measure(args.root))
    with args.output.open("x") as output:
        output.write(json.dumps(result, indent=2) + "\n")
    print(
        "matched",
        sum(r["matched"] for r in result["sites"]),
        "complete",
        sum(r["complete"] for r in result["sites"]),
        "focused",
        sum(r["focused_complete"] for r in result["sites"]),
        "/",
        len(SITES),
    )
    if not result["unchanged"] or not all(r["excluded"] for r in result["excluded"]):
        raise SystemExit("Snapshot changed or unrelated import matched")
    if not all(
        r["focused_complete"] and not r["scan"]["limited"] for r in result["sites"]
    ):
        raise SystemExit("Incomplete package route. Inspect the report.")
