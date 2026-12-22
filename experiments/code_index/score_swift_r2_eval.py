"""在 Swift 原始配对结果落盘后独立评分；不执行检索。"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import sys
import tempfile
from pathlib import Path

_SCRIPT_DIR = str(Path(__file__).resolve().parent)
if _SCRIPT_DIR not in sys.path:
    sys.path.insert(0, _SCRIPT_DIR)

from swift_r2_eval_lib import load_regression_labels, render_report, score_records


def _atomic_write(path, content):
    descriptor, temporary = tempfile.mkstemp(prefix=path.name + ".", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as output:
            output.write(content)
        os.replace(temporary, path)
    except BaseException:
        with contextlib.suppress(FileNotFoundError):
            os.unlink(temporary)
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    subparsers = parser.add_subparsers(dest="command", required=True)
    score_parser = subparsers.add_parser("score")
    score_parser.add_argument("--labels", type=Path, required=True)
    score_parser.add_argument("--run-dir", type=Path, required=True)
    args = parser.parse_args()
    if args.command == "score":
        load_regression_labels(args.labels)
        labels = json.loads(args.labels.read_text(encoding="utf-8"))
        questions = json.loads((args.run_dir / "questions.json").read_text(encoding="utf-8"))
        config = json.loads((args.run_dir / "run-config.json").read_text(encoding="utf-8"))
        raw = {
            method: json.loads((args.run_dir / f"raw-{method}.json").read_text(encoding="utf-8"))
            for method in ("text", "builtin")
        }
        scores = score_records(labels, questions, raw, config)
        _atomic_write(
            args.run_dir / "scores.json", json.dumps(scores, ensure_ascii=False, indent=2) + "\n"
        )
        _atomic_write(args.run_dir / "REPORT.md", render_report(scores))


if __name__ == "__main__":
    main()
