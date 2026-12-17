"""Read-only legacy MCP replay with aggregate output and a content/ranking ablation.

Run from the repository root with uv run --project mcp_server python <this file>.
The baseline replaces only retriever.py and removes twelve explicitly named entries.
All other MCP code and knowledge remain current. No model or network calls are made.
"""

from __future__ import annotations

import argparse
import asyncio
import hashlib
import json
import subprocess
import tempfile
import types
from collections import Counter
from pathlib import Path
from unittest.mock import patch

from fastmcp import Client
from harmony_knowledge_mcp import server
from harmony_knowledge_mcp.loader import KnowledgeBase

ROOT = Path(__file__).resolve().parents[2]
BASELINE_REF = "7e5b4c1f6360ff30cfc0222f05e325b95f1c8115"
RETRIEVER_PATH = "mcp_server/src/harmony_knowledge_mcp/retriever.py"
ADDED_SYMPTOMS = frozenset(
    {
        "attendance-qr",
        "cross-report-settlement",
        "ios-course-calendar",
        "renewal-cart-routing",
        "study-room-entry",
        "transfer-course-list",
    }
)
ADDED_IDS = ADDED_SYMPTOMS | {f"{name}-sources" for name in ADDED_SYMPTOMS}
TOOLS = {"lookup_issue", "search_knowledge"}


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def select_calls(raw: bytes, start: str, end: str, deduplicate: bool) -> list[dict]:
    calls = []
    seen = set()
    for line in raw.splitlines():
        record = json.loads(line)
        if (
            not record.get("conversation_id")
            or record.get("tool") not in TOOLS
            or record.get("status") != "ok"
            or not start <= record["ts"][:10] < end
        ):
            continue
        # Historical telemetry may truncate query strings to 500 characters.
        call = {"tool": record["tool"], "arguments": record["arguments"]}
        key = json.dumps(call, sort_keys=True, ensure_ascii=False)
        if deduplicate and key in seen:
            continue
        seen.add(key)
        calls.append(call)
    return calls


def baseline_search(source: str):
    module = types.ModuleType("harmony_knowledge_mcp._navigation_replay_baseline")
    module.__package__ = "harmony_knowledge_mcp"
    # Execute only the caller-selected local Git retriever, as in earlier audits.
    exec(compile(source, "<baseline-retriever>", "exec"), module.__dict__)  # noqa: S102
    return module.search


async def run_variant(root: Path, calls: list[dict], search, ranking: str) -> list[dict]:
    rows = []
    # Sequential isolated in-process MCP clients. Restore globals on every exit.
    with (
        patch.object(server, "search", search),
        patch.object(server, "LEGACY_RANKING_VERSION", ranking),
    ):
        app = server.create_knowledge_server(
            root, query_log_path="off", retrieval_mode="legacy", preview_strategy="legacy"
        )
        async with Client(app) as client:
            for call in calls:
                result = await client.call_tool(call["tool"], call["arguments"])
                data = result.data
                if call["tool"] == "lookup_issue":
                    hits, documents = data.hits, data.documents
                else:
                    hits, documents = data, []
                # Only stable entry IDs and counts leave the transient result.
                rows.append(
                    {
                        "top1": hits[0].name if hits else None,
                        "body_chars": sum(len(doc.body) for doc in documents),
                        "max_body_chars": max((len(doc.body) for doc in documents), default=0),
                        "documents": len(documents),
                        "truncated_documents": sum(doc.truncated for doc in documents),
                        "payload_chars": len(
                            json.dumps(
                                result.structured_content, ensure_ascii=False, sort_keys=True
                            )
                        ),
                    }
                )
    return rows


def aggregate(rows: list[dict]) -> dict:
    return {
        "calls": len(rows),
        "nonempty": sum(row["top1"] is not None for row in rows),
        "top1_counts": dict(sorted(Counter(r["top1"] for r in rows if r["top1"]).items())),
        "lookup_body_chars_total": sum(row["body_chars"] for row in rows),
        "lookup_body_chars_max_per_call": max((r["body_chars"] for r in rows), default=0),
        "lookup_body_chars_max_per_document": max(
            (r["max_body_chars"] for r in rows), default=0
        ),
        "lookup_documents_max_per_call": max((r["documents"] for r in rows), default=0),
        "truncated_documents": sum(row["truncated_documents"] for row in rows),
        "structured_json_chars_total": sum(row["payload_chars"] for row in rows),
    }


def compare(before: list[dict], after: list[dict]) -> dict:
    pairs = list(zip(before, after, strict=True))
    return {
        "top1_changed": sum(a["top1"] != b["top1"] for a, b in pairs),
        "new_nonempty": sum(a["top1"] is None and b["top1"] is not None for a, b in pairs),
        "lost_nonempty": sum(a["top1"] is not None and b["top1"] is None for a, b in pairs),
        "changed_existing_nonempty": sum(
            a["top1"] is not None and b["top1"] is not None and a["top1"] != b["top1"]
            for a, b in pairs
        ),
    }


async def audit(
    knowledge: Path, raw: bytes, source: str, groups: dict[str, list[dict]]
) -> dict:
    entries = KnowledgeBase(knowledge).load()
    present = {entry.name for entry in entries}
    if not present >= ADDED_IDS:
        raise ValueError("Expected navigation entries are missing")
    old_search = baseline_search(source)
    result = {
        "scope": "selected navigation replay, no diagnosis labels or model execution",
        "mode": "legacy",
        "preview_strategy": "legacy",
        "query_log_sha256": sha256(raw),
        "replay_script_sha256": sha256(Path(__file__).read_bytes()),
        "baseline_retriever_sha256": sha256(source.encode()),
        "excluded_baseline_ids": sorted(ADDED_IDS),
        "knowledge_sha256": {
            e.source_path: sha256((knowledge / e.source_path).read_bytes()) for e in entries
        },
        "mcp_source_sha256": {
            p.relative_to(ROOT).as_posix(): sha256(p.read_bytes())
            for p in sorted((ROOT / "mcp_server/src/harmony_knowledge_mcp").glob("*.py"))
        },
        "entry_counts": {"baseline": len(entries) - len(ADDED_IDS), "current": len(entries)},
        "groups": {},
    }
    with tempfile.TemporaryDirectory(prefix="navigation-replay-") as directory:
        baseline_root = Path(directory)
        (baseline_root / "symptoms").mkdir()
        (baseline_root / "facts").mkdir()
        for entry in entries:
            if entry.name not in ADDED_IDS:
                target = baseline_root / entry.source_path
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_bytes((knowledge / entry.source_path).read_bytes())
        # Validate copied references before running the baseline server.
        KnowledgeBase(baseline_root).load()
        for name, calls in groups.items():
            baseline = await run_variant(
                baseline_root, calls, old_search, "replay-" + sha256(source.encode())
            )
            content = await run_variant(
                knowledge, calls, old_search, "replay-" + sha256(source.encode())
            )
            current = await run_variant(
                knowledge, calls, server.search, server.LEGACY_RANKING_VERSION
            )
            result["groups"][name] = {
                "tools": dict(sorted(Counter(c["tool"] for c in calls).items())),
                "baseline": aggregate(baseline),
                "content_only": aggregate(content),
                "current": aggregate(current),
                "baseline_to_current": compare(baseline, current),
                "content_only_to_current": compare(content, current),
            }
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--log", type=Path, default=ROOT / ".data/knowledge-queries.jsonl")
    parser.add_argument("--baseline-ref", default=BASELINE_REF)
    args = parser.parse_args()
    # Resolve a commit before git show so a ref cannot become a command option.
    commit = subprocess.check_output(
        ["git", "rev-parse", "--verify", "--end-of-options", args.baseline_ref + "^{commit}"],
        cwd=ROOT,
        text=True,
    ).strip()
    source = subprocess.check_output(
        ["git", "show", f"{commit}:{RETRIEVER_PATH}"], cwd=ROOT, text=True
    )
    raw = args.log.read_bytes()
    groups = {
        "december_1_to_14_calls": select_calls(raw, "2026-12-01", "2026-12-15", False),
        "before_december_unique_calls": select_calls(raw, "0000-01-01", "2026-12-01", True),
    }
    if not all(groups.values()):
        raise ValueError("Replay requires both selected query groups")
    result = asyncio.run(audit(ROOT / "knowledge", raw, source, groups))
    result["baseline_ref"] = commit
    print(json.dumps(result, ensure_ascii=False, sort_keys=True, indent=2))


if __name__ == "__main__":
    # Raw MCP exceptions may contain user query text. Keep CLI failures private.
    try:
        main()
    except Exception:  # noqa: BLE001 — do not print potentially private tool arguments
        raise SystemExit(
            "Navigation replay failed. Check local inputs and baseline compatibility."
        ) from None
