"""Replay archived empty searches on verified local snapshots. Prints counts only."""

import json
import sqlite3
from collections import Counter
from pathlib import Path

from harmony_repo_mcp import ProjectInspector


def identity(repos):
    return sorted(
        (r["repository_id"], r["resolved_commit"], r.get("mount_path") or "") for r in repos
    )


def snapshot(workspaces, conversation, bound, target):
    if target in ("incident", conversation.get("platform")):
        source = conversation
    else:
        comparisons = conversation.get("compare_sources") or {}
        legacy = conversation.get("compare_source")
        if not comparisons and legacy:
            comparisons = {legacy["platform"]: legacy}
        if target == "compare":
            if len(comparisons) != 1:
                return None
            source = next(iter(comparisons.values()))
        else:
            source = comparisons.get(target)
    if not source or not source.get("workspace_path"):
        return None
    repos = identity(source.get("source_repositories", []))
    if not repos or bound.get(source.get("platform")) != repos:
        return None
    root = Path(source["workspace_path"]).resolve()
    marker = root / ".harmony-agent-multi-snapshot.json"
    if not root.is_relative_to(workspaces) or not marker.is_file():
        return None
    if identity(json.loads(marker.read_text())["repositories"]) != repos:
        return None
    return root


def candidates(data, stats):
    db = sqlite3.connect((data / "mastra/runtime.db").as_uri() + "?mode=ro", uri=True)
    try:
        records = {
            key: json.loads(row)
            for key, row in db.execute("SELECT id, data FROM product_conversations")
        }
    finally:
        db.close()
    for path in (data / "mastra/observability/conversations").glob("*/traces/*.json"):
        trace = json.loads(path.read_text())
        conversation = records.get(trace.get("conversation_id"))
        linked = conversation and any(
            m["role"] == "assistant" and m["id"] == trace.get("message_id")
            for m in conversation["messages"]
        )
        bound = {}
        for step in trace.get("steps", []):
            for tool in step.get("tools", []):
                if tool["name"] == "prepare_source":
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
                    for side in (result, result.get("compare"), result.get("incident")):
                        if isinstance(side, dict) and side.get("repositories"):
                            bound[side.get("platform")] = identity(side["repositories"])
                if tool["name"] != "search_project_text" or not tool.get("success"):
                    continue
                try:
                    args = json.loads(tool["input_preview"])
                    output = json.loads(tool["output_preview"])
                except (KeyError, TypeError, ValueError):
                    continue
                if not isinstance(output, dict) or not isinstance(args, dict):
                    continue
                page = output.get("result", output)
                if (
                    not isinstance(page, dict)
                    or page.get("matches") != []
                    or not page.get("scan_limit_reached")
                ):
                    continue
                stats["archived_empty_limited"] += 1
                if not linked:
                    continue
                stats["linked_calls"] += 1
                if (
                    page.get("scanned_files") != 5000
                    or page.get("unreadable_files")
                    or page.get("truncated")
                    or not isinstance(args.get("query"), str)
                    or not args["query"].strip()
                ):
                    continue
                root = snapshot(
                    (data / "workspaces").resolve(),
                    conversation,
                    bound,
                    args.get("target") or "incident",
                )
                pattern = args.get("file_glob") or "**/*"
                if not root or args.get("cursor") or pattern.startswith("/") or ".." in pattern:
                    continue
                stats["verified_calls"] += 1
                yield root, args["query"], pattern


def audit(data):
    stats = Counter()
    queries = set(candidates(data, stats))
    stats["distinct_queries"] = len(queries)
    for root, query, pattern in sorted(queries):
        inspector = ProjectInspector(root, max_search_files=5_000)
        page = inspector.search_project_text(query, pattern)
        if page.matches or not page.scan_limit_reached or page.unreadable_files:
            stats["first_page_changed"] += 1
            continue
        stats["reproduced_empty"] += 1
        for number in range(2, 7):
            if not page.next_cursor:
                raise ValueError("missing cursor")
            page = inspector.search_project_text(query, pattern, cursor=page.next_cursor)
            stats["additional_pages"] += 1
            if number <= 3:
                stats["additional_pages_to_third"] += 1
            if page.matches:
                stats[f"first_hit_page_{number}"] += 1
                break
            if page.unreadable_files:
                stats["read_errors"] += 1
                break
            if not page.scan_limit_reached:
                stats["exhausted"] += 1
                break
        else:
            stats["still_limited"] += 1
    return stats


if __name__ == "__main__":
    try:
        counts = audit(Path(__file__).resolve().parents[2] / ".data")
    except Exception:
        raise SystemExit("Unable to replay local snapshots") from None
    print(json.dumps(counts, sort_keys=True))
    if not counts["reproduced_empty"]:
        raise SystemExit(1)
