"""Offline audit selection, aggregation, and isolated MCP replay contracts."""

import json
import runpy
from pathlib import Path

import pytest
from fastmcp.exceptions import ToolError

from harmony_knowledge_mcp import server

SCRIPT = Path(__file__).resolve().parents[2] / "experiments/knowledge_audit/replay_navigation.py"


def record(**updates):
    return {
        "ts": "2026-12-02T01:00:00Z",
        "tool": "lookup_issue",
        "arguments": {"query": "private-original-query"},
        "conversation_id": "private-conversation",
        "status": "ok",
        **updates,
    }


def test_selection_obeys_dates_success_association_and_explicit_deduplication():
    select = runpy.run_path(str(SCRIPT))["select_calls"]
    records = [
        record(),
        record(),
        record(status="error"),
        record(conversation_id=None),
        record(tool="get_knowledge_entry"),
        record(ts="2026-12-15T00:00:00Z"),
        record(ts="2026-11-30T23:59:59Z"),
        record(tool="search_knowledge"),
    ]
    raw = b"\n".join(json.dumps(row).encode() for row in records)
    calls = select(raw, "2026-12-01", "2026-12-15", False)
    assert len(calls) == 3
    assert len(select(raw, "2026-12-01", "2026-12-15", True)) == 2
    assert all(set(call) == {"tool", "arguments"} for call in calls)


def test_comparison_counts_lost_hits_and_rejects_unpaired_calls():
    compare = runpy.run_path(str(SCRIPT))["compare"]
    before = [{"top1": name} for name in [None, "old", "kept", "changed"]]
    after = [{"top1": name} for name in ["new", None, "kept", "replacement"]]
    assert compare(before, after) == {
        "top1_changed": 3,
        "new_nonempty": 1,
        "lost_nonempty": 1,
        "changed_existing_nonempty": 1,
    }
    with pytest.raises(ValueError):
        compare(before, after[:-1])


def write_entry(root, name, *, symptom=False):
    directory = root / ("symptoms" if symptom else "facts/account")
    directory.mkdir(parents=True, exist_ok=True)
    label = "symptom" if symptom else "description"
    (directory / f"{name}.md").write_text(
        f"---\nname: {name}\nkind: {'symptom' if symptom else 'mapping'}\n"
        f"{label}: {name}\napplies_to: [ios]\nauthority: auto\nupdated_at: 2026-12-15\n"
        "---\n\nCheck observed evidence.\n",
        encoding="utf-8",
    )


@pytest.mark.asyncio
async def test_audit_replays_actual_mcp_and_emits_only_aggregate_data(tmp_path, monkeypatch):
    script = runpy.run_path(str(SCRIPT))
    root = tmp_path / "knowledge"
    for name in script["ADDED_IDS"]:
        write_entry(root, name, symptom=name in script["ADDED_SYMPTOMS"])
    write_entry(root, "existing-entry")
    private_query = "private-original-query attendance-qr"
    calls = [
        {"tool": "lookup_issue", "arguments": {"query": private_query}},
        {"tool": "search_knowledge", "arguments": {"query": private_query, "scope": "all"}},
    ]
    telemetry = tmp_path / "queries.jsonl"
    telemetry.write_bytes(b"unchanged")
    monkeypatch.setenv("HARMONY_AGENT_KNOWLEDGE_QUERY_LOG", str(telemetry))
    original_search = server.search
    original_ranking = server.LEGACY_RANKING_VERSION
    report = await script["audit"](
        root, b"private-conversation", "from .retriever import search\n", {"fixture": calls}
    )
    group = report["groups"]["fixture"]
    assert report["entry_counts"] == {"baseline": 1, "current": 13}
    assert group["baseline"]["nonempty"] == 0
    assert group["current"]["nonempty"] == 2
    assert group["baseline_to_current"]["new_nonempty"] == 2
    assert group["content_only_to_current"]["top1_changed"] == 0
    assert group["current"]["lookup_body_chars_total"] > 0
    assert group["current"]["structured_json_chars_total"] > 0
    assert "private-original-query" not in json.dumps(report)
    assert "private-conversation" not in json.dumps(report)
    assert telemetry.read_bytes() == b"unchanged"
    assert server.search is original_search
    assert original_ranking == server.LEGACY_RANKING_VERSION


@pytest.mark.asyncio
async def test_failed_replay_restores_server_globals(tmp_path):
    script = runpy.run_path(str(SCRIPT))
    write_entry(tmp_path, "fixture", symptom=True)
    write_entry(tmp_path, "fixture-fact")
    original_search = server.search
    original_ranking = server.LEGACY_RANKING_VERSION
    with pytest.raises(ToolError):
        await script["run_variant"](
            tmp_path,
            [{"tool": "search_knowledge", "arguments": {"query": "fixture", "scope": "invalid"}}],
            lambda *_args, **_kwargs: [],
            "temporary-ranking",
        )
    assert server.search is original_search
    assert original_ranking == server.LEGACY_RANKING_VERSION
