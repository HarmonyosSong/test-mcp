"""Audit archived literal-search excerpts against their bound local snapshots.

Reads the local Mastra database read-only and prints aggregate counts only.
No query text, conversation identifiers, excerpts, paths, or code are emitted.
"""

from __future__ import annotations

import argparse
import json
import sqlite3
from collections import Counter
from pathlib import Path

from harmony_repo_mcp import ProjectInspector


def identity(repositories: list[dict]) -> list[tuple[str, str, str]]:
    return sorted(
        (r["repository_id"], r["resolved_commit"], r.get("mount_path") or "")
        for r in repositories
    )


def bound_snapshot(workspaces: Path, conversation: dict, bound: dict, target: str) -> Path | None:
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
    repositories = identity(source.get("source_repositories", []))
    if not repositories or bound.get(source.get("platform")) != repositories:
        return None
    root = Path(source["workspace_path"]).resolve()
    marker = root / ".harmony-agent-multi-snapshot.json"
    if not root.is_relative_to(workspaces) or not marker.is_file():
        return None
    if identity(json.loads(marker.read_text())["repositories"]) != repositories:
        return None
    return root


def load_conversations(database: Path) -> dict[str, dict]:
    connection = sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True)
    try:
        return {
            key: json.loads(value)
            for key, value in connection.execute("SELECT id, data FROM product_conversations")
        }
    finally:
        connection.close()


def audit(data: Path) -> Counter:
    data = data.resolve()
    conversations = load_conversations(data / "mastra/runtime.db")
    workspaces = (data / "workspaces").resolve()
    stats = Counter()
    for path in (data / "mastra/observability/conversations").glob("*/traces/*.json"):
        trace = json.loads(path.read_text())
        conversation = conversations.get(trace.get("conversation_id"))
        linked = conversation and any(
            message.get("role") == "assistant" and message.get("id") == trace.get("message_id")
            for message in conversation.get("messages", [])
        )
        bound: dict[str, list[tuple[str, str, str]]] = {}
        for step in trace.get("steps", []):
            for tool in step.get("tools", []):
                if tool.get("name") == "prepare_source":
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
                    continue
                if tool.get("name") != "search_project_text" or not tool.get("success"):
                    continue
                try:
                    arguments = json.loads(tool["input_preview"])
                    output = json.loads(tool["output_preview"])
                except (KeyError, TypeError, ValueError):
                    continue
                if not isinstance(arguments, dict) or not isinstance(output, dict):
                    continue
                page = output.get("result", output)
                matches = page.get("matches") if isinstance(page, dict) else None
                if not isinstance(matches, list):
                    continue
                stats["parsed_successful_searches"] += 1
                query = arguments.get("query")
                if not isinstance(query, str) or not query:
                    continue
                needle = query.casefold()
                missing = [
                    match for match in matches
                    if isinstance(match, dict) and isinstance(match.get("excerpt"), str)
                    and needle not in match["excerpt"].casefold()
                ]
                stats["all_matches_missing_literal_in_excerpt"] += len(missing)
                if not linked:
                    stats["unlinked_searches_excluded"] += 1
                    continue
                for match in missing:
                    excerpt = match["excerpt"]
                    stats["linked_matches_missing_literal_in_excerpt"] += 1
                    root = bound_snapshot(
                        workspaces,
                        conversation,
                        bound,
                        arguments.get("target") or "incident",
                    )
                    if root is None:
                        continue
                    stats["snapshot_verified_matches"] += 1
                    try:
                        inspector = ProjectInspector(root)
                        source = inspector._resolve_inside(root / match["path"])
                        line_number = match["line"]
                        if type(line_number) is not int or line_number < 1:
                            continue
                        lines = source.read_text(encoding="utf-8", errors="replace").splitlines()
                        line = lines[line_number - 1]
                    except (KeyError, OSError, ValueError, IndexError):
                        continue
                    if needle not in line.casefold() or excerpt != line.strip()[:500]:
                        continue
                    stats["stale_head_excerpt_reproduced"] += 1
                    repaired = inspector._search_excerpt(line, needle)
                    if needle in repaired.casefold() and len(repaired) <= 500 and repaired in line:
                        stats["repaired_verbatim_excerpt_contains_literal"] += 1
    return stats


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--data",
        type=Path,
        default=Path(__file__).resolve().parents[2] / ".data",
        help="local data directory, default .data",
    )
    args = parser.parse_args()
    print(json.dumps(audit(args.data), sort_keys=True))


if __name__ == "__main__":
    try:
        main()
    except Exception:  # noqa: BLE001 — avoid exposing private local telemetry
        raise SystemExit("Unable to audit local source-search excerpts") from None
