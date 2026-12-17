"""Replay unread search locations on matching snapshots, printing counts only."""

from __future__ import annotations

import argparse
import json
from collections import Counter
from pathlib import Path

from audit_search_excerpts import bound_snapshot, identity, load_conversations

from harmony_repo_mcp import ProjectInspector


def audit(data: Path) -> Counter:
    data = data.resolve()
    conversations = load_conversations(data / "mastra/runtime.db")
    stats = Counter()
    for path in (data / "mastra/observability/conversations").glob("*/traces/*.json"):
        trace = json.loads(path.read_text())
        conversation = conversations.get(trace.get("conversation_id"))
        linked = conversation and any(
            message.get("role") == "assistant" and message.get("id") == trace.get("message_id")
            for message in conversation.get("messages", [])
        )
        bound: dict = {}
        hits: dict[tuple, list[tuple]] = {}
        for step in trace.get("steps", []):
            for tool in step.get("tools", []):
                if tool.get("name") == "prepare_source":
                    # Discard navigation from older bindings, including failures.
                    hits.clear()
                    if not tool.get("success"):
                        bound.clear()
                        continue
                    try:
                        result = json.loads(tool["output_preview"])
                    except (KeyError, TypeError, ValueError):
                        bound.clear()
                        continue
                    if not isinstance(result, dict):
                        bound.clear()
                        continue
                    for side in (result, result.get("incident"), result.get("compare")):
                        if isinstance(side, dict) and side.get("repositories"):
                            bound[side.get("platform")] = identity(side["repositories"])
                    continue
                if not tool.get("success"):
                    continue
                try:
                    args = json.loads(tool["input_preview"])
                    result = json.loads(tool["output_preview"])
                except (KeyError, TypeError, ValueError):
                    continue
                if not isinstance(args, dict) or not isinstance(result, dict):
                    continue
                page = result.get("result", result)
                if not isinstance(page, dict):
                    continue
                target = args.get("target") or "incident"
                if tool.get("name") == "search_project_text":
                    for hit in page.get("matches", []):
                        if isinstance(hit, dict) and type(hit.get("line")) is int:
                            hits.setdefault((target, hit.get("path")), []).append(
                                (hit["line"], hit.get("excerpt"), args.get("query"))
                            )
                if tool.get("name") != "read_project_file":
                    continue
                stats["parsed_reads"] += 1
                if page.get("truncated") is not True:
                    continue
                stats["truncated_reads"] += 1
                start, end = page.get("start_line"), page.get("end_line")
                requested = page.get("requested_end_line", args.get("end_line", 200))
                if any(type(value) is not int for value in (start, end, requested)):
                    continue
                candidates = [
                    hit
                    for hit in hits.get((target, args.get("relative_path")), [])
                    if start <= hit[0] <= requested
                ]
                if not candidates or any(hit[0] <= end for hit in candidates):
                    continue
                stats["no_prior_hit_delivered"] += 1
                if not linked:
                    continue
                stats["linked_candidates"] += 1
                root = bound_snapshot((data / "workspaces").resolve(), conversation, bound, target)
                if root is None:
                    continue
                stats["snapshot_verified"] += 1
                try:
                    inspector = ProjectInspector(root)
                    relative = args["relative_path"]
                    current = inspector.read_project_file(
                        relative,
                        args.get("start_line", 1),
                        args.get("end_line", 200),
                        args.get("max_chars", 6000),
                    )
                    if current.content != page.get("content") or current.end_line != end:
                        continue
                    stats["read_reproduced"] += 1
                    anchor, excerpt, query = min(candidates, key=lambda hit: hit[0])
                    line = (
                        inspector._resolve_inside(root / relative)
                        .read_text(encoding="utf-8", errors="replace")
                        .splitlines()[anchor - 1]
                    )
                    if (
                        not isinstance(query, str)
                        or not query
                        or query.casefold() not in line.casefold()
                    ):
                        continue
                    if not isinstance(excerpt, str) or not excerpt or excerpt not in line:
                        continue
                    stats["search_line_verified"] += 1
                    for number in range(1, 3):
                        if (
                            not current.truncated
                            or current.skipped_lines
                            or current.truncation_reason
                            not in ("character_budget", "line_range_limit")
                            or current.next_line != current.end_line + 1
                            or not current.start_line <= current.end_line < anchor <= requested
                        ):
                            break
                        current = inspector.read_project_file(
                            relative, current.next_line, requested, args.get("max_chars", 6000)
                        )
                        if current.start_line <= anchor <= current.end_line:
                            stats["anchor_delivered_within_two_continuations"] += 1
                            stats["continuation_calls"] += number
                            break
                except (KeyError, OSError, ValueError, IndexError):
                    continue
    return stats


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--data", type=Path, default=Path(__file__).resolve().parents[2] / ".data")
    args = parser.parse_args()
    try:
        stats = audit(args.data)
    except Exception:
        raise SystemExit("Unable to audit local source reads") from None
    print(json.dumps(stats, sort_keys=True))
    if not stats["search_line_verified"]:
        raise SystemExit(1)
