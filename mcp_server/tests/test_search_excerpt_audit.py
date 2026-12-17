import json
import runpy
import sqlite3
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/audit_search_excerpts.py"


def test_replay_counts_only_linked_calls_bound_to_the_matching_snapshot(tmp_path: Path) -> None:
    audit = runpy.run_path(str(SCRIPT))["audit"]
    data = tmp_path / "data"
    root = data / "workspaces/repository/commit"
    root.mkdir(parents=True)
    repositories = [{"repository_id": "repo", "resolved_commit": "commit", "mount_path": ""}]
    (root / ".harmony-agent-multi-snapshot.json").write_text(
        json.dumps({"repositories": repositories})
    )
    source_line = "prefix " + "x" * 700 + " needleValue() " + "y" * 700
    (root / "Long.ts").write_text(source_line + "\n")
    conversation = {
        "platform": "ios",
        "workspace_path": str(root),
        "source_repositories": repositories,
        "messages": [{"id": "assistant", "role": "assistant"}],
    }
    database = data / "mastra/runtime.db"
    database.parent.mkdir(parents=True)
    connection = sqlite3.connect(database)
    connection.execute("CREATE TABLE product_conversations (id TEXT, data TEXT)")
    connection.execute(
        "INSERT INTO product_conversations VALUES (?, ?)",
        ("conversation", json.dumps(conversation)),
    )
    connection.commit()
    connection.close()

    traces = data / "mastra/observability/conversations/conversation/traces"
    traces.mkdir(parents=True)
    bind = {
        "name": "prepare_source",
        "success": True,
        "output_preview": json.dumps({"platform": "ios", "repositories": repositories}),
    }
    search = {
        "name": "search_project_text",
        "success": True,
        "input_preview": json.dumps({"query": "needleValue()", "target": "incident"}),
        "output_preview": json.dumps(
            {
                "result": {
                    "matches": [
                        {"path": "Long.ts", "line": 1, "excerpt": source_line.strip()[:500]}
                    ]
                }
            }
        ),
    }
    trace = {
        "conversation_id": "conversation",
        "message_id": "assistant",
        "steps": [{"tools": [bind, search]}],
    }
    (traces / "linked.json").write_text(json.dumps(trace))
    (traces / "unlinked.json").write_text(json.dumps({**trace, "message_id": "missing"}))

    stats = audit(data)
    assert stats["parsed_successful_searches"] == 2
    assert stats["unlinked_searches_excluded"] == 1
    assert stats["all_matches_missing_literal_in_excerpt"] == 2
    assert stats["linked_matches_missing_literal_in_excerpt"] == 1
    assert stats["snapshot_verified_matches"] == 1
    assert stats["stale_head_excerpt_reproduced"] == 1
    assert stats["repaired_verbatim_excerpt_contains_literal"] == 1

    # A successful bind after the search cannot establish its earlier scope.
    trace["steps"] = [{"tools": [search, bind]}]
    (traces / "linked.json").write_text(json.dumps(trace))
    assert audit(data)["snapshot_verified_matches"] == 0
    trace["steps"] = [{"tools": [bind, search]}]
    (traces / "linked.json").write_text(json.dumps(trace))

    # Same path with changed content does not reproduce the archived line.
    (root / "Long.ts").write_text("different content needleValue()\n")
    assert audit(data)["stale_head_excerpt_reproduced"] == 0
    (root / "Long.ts").write_text(source_line + "\n")

    # An updated snapshot marker invalidates the archived binding.
    (root / ".harmony-agent-multi-snapshot.json").write_text(
        json.dumps({"repositories": [{**repositories[0], "resolved_commit": "other"}]})
    )
    assert audit(data)["snapshot_verified_matches"] == 0
