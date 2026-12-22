import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from score_agent_e2e import load_dataset, score_dirs, score_run  # noqa: E402


def dataset():
    path = Path(__file__).resolve().parents[1] / "dataset/tasks.json"
    return path, *load_dataset(path)


def fake_run(task, data, dataset_sha, group="text", text=None):
    if text is None:
        terms = []
        for check in task["answer_checks"]:
            terms.append(check["any_of"][0])
        for edge in task["edges"]:
            terms.append(edge["any_of"][0])
        text = "判定：已定位\n" + "；".join(terms) + " ev-aaaaaaaaaaaaaaaa"
    entries = []
    for req in task["reference_evidence"]:
        first = req["lines"][0]
        last = max(req["lines"])
        entries.append({
            "id": f"ev-{len(entries):016x}",
            "kind": "source",
            "source": "mcp:read_project_file",
            "location": f"{req['path']}:{first}",
            "observation_context": {"delivered_end_line": last},
        })
        text += f" ev-{len(entries)-1:016x}"
    return {
        "task_id": task["task_id"],
        "group": group,
        "dataset_sha256": dataset_sha,
        "source_manifest_sha256": data["groups"][task["group"]]["source_manifest_sha256"],
        "terminal": "completed",
        "verdict": "located",
        "text": text,
        "evidence_state": {"entries": entries},
        "steps": [{"tool": "read_project_file", "status": "completed"}, {"tool": "trace_code_path", "status": "completed"}],
        "tokens": {"input_tokens": 100, "output_tokens": 20, "context_tokens": 50, "context_cache_read_tokens": 10},
        "elapsed_ms": 1000,
        "budget_exceeded": False,
        "failure_category": None,
        "error": None,
    }


def test_scoring_checks_terms_edges_and_cited_read_pages_cover_lines():
    path, data, sha = dataset()
    task = next(t for t in data["tasks"] if t["task_id"] == "arkts-portrait-chain")
    run = fake_run(task, data, sha)
    score = score_run(run, task, sha, "text", data)
    assert score["answer_correct"] is True
    assert score["edges_all_hit"] is True
    assert score["evidence_all_cited_and_read"] is True
    assert score["read_project_file_calls"] == 1
    assert score["navigation_calls"] == 1
    assert score["tokens"]["billing_tokens"] == 120


def test_scoring_reports_missing_terms_wrong_claim_and_unread_evidence():
    path, data, sha = dataset()
    task = next(t for t in data["tasks"] if t["task_id"] == "arkts-keyboard-ambiguity")
    run = fake_run(task, data, sha, group="index", text="判定：已定位\n一定命中 RESIZE。ev-ffffffffffffffff")
    # 只引用不存在的 ID 或错误文件页：证据要求不能通过。
    run["evidence_state"] = {"entries": [{
        "id": "ev-ffffffffffffffff", "kind": "source", "source": "mcp:read_project_file",
        "location": "XesUtilTool/src/main/ets/utils/AppUtil.ets:1",
        "observation_context": {"delivered_end_line": 5},
    }]}
    score = score_run(run, task, sha, "index", data)
    assert score["answer_correct"] is False
    assert score["forbidden_hits"]
    assert score["missing_edges"]
    assert score["evidence_all_cited_and_read"] is False
    assert score["evidence_missing"][0]["missing_lines"]
    assert score["uncertainty_passed"] is False


def test_score_dirs_requires_all_tasks_and_rejects_hash_mismatch(tmp_path):
    dataset_path, data, sha = dataset()
    text_dir = tmp_path / "text"
    index_dir = tmp_path / "index"
    text_dir.mkdir()
    index_dir.mkdir()
    for task in data["tasks"]:
        for group, directory in (("text", text_dir), ("index", index_dir)):
            run = fake_run(task, data, sha, group=group)
            if group == "index":
                run["tokens"]["input_tokens"] = 80
            (directory / f"{task['task_id']}.json").write_text(json.dumps(run, ensure_ascii=False), encoding="utf-8")
    result = score_dirs(text_dir, index_dir, dataset_path)
    assert result["summary"]["text"]["answer_correct"] == 10
    assert result["summary"]["index"]["answer_correct"] == 10
    assert result["summary"]["text"]["total_billing_tokens"] == 1200
    assert result["summary"]["index"]["total_billing_tokens"] == 1000
    assert result["paired"]["index_lower_tokens"]
    assert len(result["paired"]["pairs"]) == 10

    # 数据集哈希被改动的产物必须拒绝。
    bad = json.loads((index_dir / "arkts-portrait-chain.json").read_text(encoding="utf-8"))
    bad["dataset_sha256"] = "0" * 64
    (index_dir / "arkts-portrait-chain.json").write_text(json.dumps(bad, ensure_ascii=False), encoding="utf-8")
    try:
        score_dirs(text_dir, index_dir, dataset_path)
    except ValueError as error:
        assert "dataset hash mismatch" in str(error)
    else:
        raise AssertionError("hash mismatch should fail")

    (text_dir / "arkts-portrait-chain.json").unlink()
    try:
        score_dirs(text_dir, index_dir, dataset_path)
    except FileNotFoundError as error:
        assert "arkts-portrait-chain.json" in str(error)
    else:
        raise AssertionError("missing raw run should fail")
