import json
import runpy
import sqlite3
from pathlib import Path

import pytest

from harmony_repo_mcp import ProjectInspector


def test_replay_requires_same_trace_binding_and_matching_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    audit = runpy.run_path(str(Path(__file__).parents[1] / "scripts/audit_search_windows.py"))[
        "audit"
    ]
    root = tmp_path / "workspaces" / "fixture"
    root.mkdir(parents=True)
    repos = [{"repository_id": "app", "resolved_commit": "r1", "mount_path": ""}]
    marker = root / ".harmony-agent-multi-snapshot.json"
    marker.write_text(json.dumps({"repositories": repos}))
    traces = tmp_path / "mastra/observability/conversations/c/traces"
    traces.mkdir(parents=True)
    conversation = {
        "platform": "android",
        "workspace_path": str(root),
        "source_repositories": repos,
        "messages": [{"id": "m", "role": "assistant"}],
    }
    db = sqlite3.connect(tmp_path / "mastra/runtime.db")
    try:
        db.execute("CREATE TABLE product_conversations (id TEXT, data TEXT)")
        db.execute("INSERT INTO product_conversations VALUES ('c', ?)", (json.dumps(conversation),))
        db.commit()
    finally:
        db.close()
    bind = {
        "name": "prepare_source",
        "success": True,
        "output_preview": json.dumps({"platform": "android", "repositories": repos}),
    }
    search = {
        "name": "search_project_text",
        "success": True,
        "input_preview": json.dumps({"query": "rare", "file_glob": "*.ts"}),
        "output_preview": json.dumps(
            {
                "result": {
                    "matches": [],
                    "scanned_files": 5000,
                    "scan_limit_reached": True,
                }
            }
        ),
    }
    trace = {
        "conversation_id": "c",
        "message_id": "m",
        "steps": [{"tools": [search, bind, search, search]}],
    }
    (traces / "t.json").write_text(json.dumps(trace))
    (traces / "unlinked.json").write_text(json.dumps({**trace, "message_id": "missing"}))
    a, b = root / "a.ts", root / "b.ts"
    a.write_text("other")
    b.write_text("rare")
    monkeypatch.setattr(ProjectInspector, "_iter_project_files", lambda *_: iter([a] * 5000 + [b]))
    counts = audit(tmp_path)
    assert counts["archived_empty_limited"] == 6
    assert counts["linked_calls"] == 3
    assert counts["verified_calls"] == 2
    assert counts["distinct_queries"] == counts["first_hit_page_2"] == 1
    assert counts["additional_pages_to_third"] == counts["additional_pages"] == 1
    marker.write_text(json.dumps({"repositories": [{**repos[0], "resolved_commit": "r2"}]}))
    assert audit(tmp_path)["verified_calls"] == 0
