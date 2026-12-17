import json
import runpy
import sqlite3
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts/audit_source_read_gaps.py"


def test_read_audit_requires_link_binding_content_and_search_line(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(SCRIPT.parent))
    audit = runpy.run_path(str(SCRIPT))["audit"]
    data = tmp_path / "data"
    root = data / "workspaces/repository/commit"
    root.mkdir(parents=True)
    repositories = [{"repository_id": "repo", "resolved_commit": "commit", "mount_path": ""}]
    marker = root / ".harmony-agent-multi-snapshot.json"
    marker.write_text(json.dumps({"repositories": repositories}))
    lines = ["prefix" * 20] * 29 + ["return needleValue;"] + ["tail"] * 10
    (root / "Call.ts").write_text("\n".join(lines))
    from harmony_repo_mcp import ProjectInspector

    page = ProjectInspector(root).read_project_file("Call.ts", 10, 40, 2000)
    assert page.end_line < 30 and page.truncated
    database = data / "mastra/runtime.db"
    database.parent.mkdir(parents=True)
    connection = sqlite3.connect(database)
    connection.execute("CREATE TABLE product_conversations (id TEXT, data TEXT)")
    conversation = {
        "platform": "ios",
        "workspace_path": str(root),
        "source_repositories": repositories,
        "messages": [{"id": "assistant", "role": "assistant"}],
    }
    connection.execute(
        "INSERT INTO product_conversations VALUES (?, ?)",
        ("conversation", json.dumps(conversation)),
    )
    connection.commit()
    connection.close()
    bind = {
        "name": "prepare_source",
        "success": True,
        "output_preview": json.dumps({"platform": "ios", "repositories": repositories}),
    }
    search = {
        "name": "search_project_text",
        "success": True,
        "input_preview": json.dumps({"query": "needleValue"}),
        "output_preview": json.dumps(
            {
                "result": {
                    "matches": [
                        {"path": "Call.ts", "line": 30, "excerpt": lines[29]},
                    ]
                }
            }
        ),
    }
    read = {
        "name": "read_project_file",
        "success": True,
        "input_preview": json.dumps(
            {"relative_path": "Call.ts", "start_line": 10, "end_line": 40, "max_chars": 2000}
        ),
        "output_preview": json.dumps({"result": page.model_dump()}),
    }
    trace = {
        "conversation_id": "conversation",
        "message_id": "assistant",
        "steps": [{"tools": [bind, search, read]}],
    }
    traces = data / "mastra/observability/conversations/conversation/traces"
    traces.mkdir(parents=True)
    path = traces / "linked.json"
    path.write_text(json.dumps(trace))
    (traces / "unlinked.json").write_text(json.dumps({**trace, "message_id": "missing"}))
    counts = audit(data)
    assert counts["no_prior_hit_delivered"] == 2
    assert counts["linked_candidates"] == 1
    assert counts["snapshot_verified"] == 1
    assert counts["read_reproduced"] == 1
    assert counts["search_line_verified"] == 1
    assert counts["anchor_delivered_within_two_continuations"] == 1
    assert counts["continuation_calls"] == 1

    (root / "Call.ts").write_text("\n".join(["changed"] + lines[1:]))
    # Changes outside this read do not invalidate the delivered page.
    assert audit(data)["read_reproduced"] == 1
    lines[10] = "changed"
    (root / "Call.ts").write_text("\n".join(lines))
    assert audit(data)["read_reproduced"] == 0
    lines[10] = "prefix" * 20
    lines[29] = "different needleValue"
    (root / "Call.ts").write_text("\n".join(lines))
    assert audit(data)["read_reproduced"] == 1
    assert audit(data)["search_line_verified"] == 0

    trace["steps"] = [{"tools": [bind, search, {**bind, "success": False}, read]}]
    path.write_text(json.dumps(trace))
    assert audit(data)["linked_candidates"] == 0
    trace["steps"] = [{"tools": [bind, search, read]}]
    path.write_text(json.dumps(trace))
    marker.write_text(json.dumps({"repositories": [{**repositories[0], "resolved_commit": "new"}]}))
    assert audit(data)["snapshot_verified"] == 0
