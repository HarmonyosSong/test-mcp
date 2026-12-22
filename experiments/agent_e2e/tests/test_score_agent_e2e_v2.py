import copy
import hashlib
import json
import subprocess
import sys
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

import score_agent_e2e_v2 as v2  # noqa: E402

ROOT = BASE.parents[1]
DATASET = BASE / "dataset/tasks.json"
PROTOCOL = BASE / "protocol-v2"
RUNNER = BASE / "run_agent_e2e_v2.ts"
SCORER = BASE / "score_agent_e2e_v2.py"


def _sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _load():
    dataset, dataset_sha, requirements, provenance = v2.load_protocol(DATASET, PROTOCOL)
    fingerprints = v2.collect_current_fingerprints(ROOT, DATASET, PROTOCOL, RUNNER, SCORER)
    return dataset, dataset_sha, requirements, provenance, fingerprints


def _make_run(task, dataset, dataset_sha, provenance, fingerprints, group):
    req_by_id = {t["task_id"]: t for t in v2.load_protocol(DATASET, PROTOCOL)[2]["tasks"]}
    req = req_by_id[task["task_id"]]
    entries = []
    cited = []
    for idx, evidence in enumerate(req["reference_evidence"]):
        expected = v2.source_provenance_index(provenance, task["language"])[0][evidence["path"]]
        ev_id = f"ev-{idx:016x}"
        entries.append({
            "id": ev_id, "kind": "source", "source": "mcp:read_project_file",
            "location": f"{expected['workspace_path']}:{min(evidence['lines'])}",
            "source_context": {
                "repository_id": expected["repository_id"],
                "resolved_commit": expected["resolved_commit"],
                "path": expected["path"],
            },
            "observation_context": {"delivered_end_line": max(evidence["lines"])},
        })
        cited.append(ev_id)
    text = "判定：信息查询\n已核对调用关系。" + " ".join(cited)
    call_id = f"call-{task['task_id']}"
    steps = [{"id": call_id, "tool": "read_project_file", "status": "completed"}]
    tool_traces = [
        {"phase": "request", "call_id": call_id, "tool": "read_project_file",
         "arguments": {"relative_path": "x"}, "created_at": "2026-12-18T00:00:00Z"},
        {"phase": "response", "call_id": call_id, "tool": "read_project_file", "status": "completed",
         "result": {"content": "完整结果" * 200}, "duration_ms": 1, "created_at": "2026-12-18T00:00:00Z"},
    ]
    return {
        "schema_version": 2,
        "group": group,
        "task_id": task["task_id"],
        "language": task["language"],
        "dimension": task["dimension"],
        "prompt": task["prompt"],
        "dataset_sha256": dataset_sha,
        "source_manifest_sha256": dataset["groups"][task["group"]]["source_manifest_sha256"],
        "fingerprints": fingerprints,
        "frozen_sources_verified_before": True,
        "frozen_sources_verified_after": True,
        "model": {"provider": "openai", "provider_name": "OpenAI", "model_name": "test-model", "compatibility_mode": "standard"},
        "config": {
            "protocol_version": 2,
            "code_index_mode": "builtin" if group == "index" else "fast",
            "code_navigation_enabled": group == "index",
            "code_catalog_enabled": False,
            "budget_seconds": 180,
            "max_remote_calls": 0,
            "history_budget_chars": 24000,
            "context_eviction_enabled": True,
            "context_eviction_budget_tokens": 70000,
        },
        "text": text,
        "evidence_state": {"entries": entries},
        "steps": steps,
        "tool_traces": tool_traces,
        "terminal": "completed",
        "verdict": "info_lookup",
        "budget_exceeded": False,
        "failure_category": None,
        "elapsed_ms": 1000,
        "tokens": {"input_tokens": 100, "output_tokens": 20, "context_tokens": 50, "context_cache_read_tokens": 10},
        "error": None,
    }


def _make_review(task, req, run, group):
    expected_repos = req["expected_repositories"]
    return {
        "protocol_id": "agent-e2e-semantic-review-v2",
        "dataset_sha256": v2.read_json(DATASET).get("dataset_sha256", None) or v2.load_protocol(DATASET, PROTOCOL)[1],
        "requirements_sha256": v2.sha256_file(PROTOCOL / "requirements.json"),
        "task_id": task["task_id"],
        "group": group,
        "language": task["language"],
        "answer_sha256": _sha(run["text"]),
        "relations": {item["id"]: {"status": "correct", "quote": "已核对调用关系。"} for item in req["relations"]},
        "call_sites": {item["id"]: {"status": "correct", "quote": "已核对调用关系。"} for item in req["call_sites"]},
        "branches": {item["id"]: {"status": "correct", "quote": "已核对调用关系。"} for item in req["branches"]},
        "uncertainty": {
            "required": req["uncertainty_required"],
            "present": bool(req["uncertainty_required"]),
            "accurate": True if req["uncertainty_required"] else None,
            "quote": "静态源码存在边界。",
            "comment": "已按要求说明不确定性",
        },
        "source_provenance": {
            "correct": True,
            "expected_repositories": expected_repos,
            "observed_repositories": expected_repos,
            "observed_commits": ["fixture"],
            "comment": "来源正确",
        },
        "issues": [{"severity": "none", "code": "ok", "description": "无问题"}],
        "semantic_summary": "fixture 正确回答",
        "declared_answer_correct": True,
    }


def _fixture(tmp_path):
    dataset, dataset_sha, requirements, provenance, fingerprints = _load()
    req_by_id = {t["task_id"]: t for t in requirements["tasks"]}
    text_dir, index_dir = tmp_path / "text", tmp_path / "index"
    text_dir.mkdir(parents=True)
    index_dir.mkdir(parents=True)
    reviews = []
    for task in dataset["tasks"]:
        for group, directory in (("text", text_dir), ("index", index_dir)):
            run = _make_run(task, dataset, dataset_sha, provenance, fingerprints, group)
            if group == "index":
                run["tokens"]["input_tokens"] = 80
            (directory / f"{task['task_id']}.json").write_text(json.dumps(run, ensure_ascii=False), encoding="utf-8")
            reviews.append(_make_review(task, req_by_id[task["task_id"]], run, group))
    reviews_path = tmp_path / "reviews.json"
    reviews_path.write_text(json.dumps({
        "schema_version": 2,
        "protocol_id": "agent-e2e-semantic-review-v2",
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL / "requirements.json"),
        "reviews": reviews,
    }, ensure_ascii=False), encoding="utf-8")
    return dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path


def test_v2_scores_full_valid_runs_and_separates_keyword_screen(tmp_path):
    dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path = _fixture(tmp_path)
    result = v2.score_runs(text_dir, index_dir, reviews_path, DATASET, PROTOCOL, RUNNER, SCORER)
    assert result["summary"]["text"]["semantic_answer_correct"] == 10
    assert result["summary"]["index"]["semantic_answer_correct"] == 10
    assert result["summary"]["text"]["source_provenance_correct"] == 10
    assert result["summary"]["index"]["required_evidence_all_cited_and_read"] == 10
    assert result["summary"]["index"]["full_tool_trace_valid"] == 10
    assert result["summary"]["text"]["total_billing_tokens"] == 1200
    assert result["summary"]["index"]["total_billing_tokens"] == 1000
    assert len(result["paired"]["index_lower_tokens"]) == 10
    row = next(r for r in result["rows"] if r["group"] == "text" and r["task_id"] == "arkts-portrait-chain")
    assert row["semantic"]["semantic_answer_correct"] is True
    assert row["keyword_screen"]["informational_only"] is True


def test_v2_keyword_stuffing_is_not_semantic_correct(tmp_path):
    dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path = _fixture(tmp_path)
    reviews = json.loads(reviews_path.read_text(encoding="utf-8"))
    path = text_dir / "arkts-portrait-chain.json"
    run = json.loads(path.read_text(encoding="utf-8"))
    run["text"] = (
        "判定：信息查询\nDIRECTION_VERTICAL DIRECTION_HORIZONTAL direction "
        "DeviceUtil.getDirection getConfigurationSync resourceManager\n"
        "这些名称只是关键词，无法确认任何调用链。 " + " ".join(r["id"] for r in run["evidence_state"]["entries"])
    )
    path.write_text(json.dumps(run, ensure_ascii=False), encoding="utf-8")
    review = next(r for r in reviews["reviews"] if r["group"] == "text" and r["task_id"] == "arkts-portrait-chain")
    review["answer_sha256"] = _sha(run["text"])
    review["relations"] = {key: {"status": "unsupported", "quote": "无法确认任何调用链"} for key in review["relations"]}
    review["declared_answer_correct"] = False
    reviews_path.write_text(json.dumps(reviews, ensure_ascii=False), encoding="utf-8")
    result = v2.score_runs(text_dir, index_dir, reviews_path, DATASET, PROTOCOL, RUNNER, SCORER)
    row = next(r for r in result["rows"] if r["group"] == "text" and r["task_id"] == "arkts-portrait-chain")
    assert row["keyword_screen"]["all_answer_terms_present"] is True
    assert row["keyword_screen"]["all_edge_terms_present"] is True
    assert row["semantic"]["semantic_answer_correct"] is False
    assert row["semantic"]["wrong_edges"]


@pytest.mark.parametrize("mutation", ["reversed", "negated", "wrong_branch", "missing_site"])
def test_v2_semantic_review_negative_relations_branches_and_call_sites(tmp_path, mutation):
    dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path = _fixture(tmp_path)
    reviews = json.loads(reviews_path.read_text(encoding="utf-8"))
    task_id = "objcxx-crash-paths" if mutation == "wrong_branch" else "arkts-portrait-chain"
    review = next(r for r in reviews["reviews"] if r["group"] == "text" and r["task_id"] == task_id)
    if mutation == "reversed":
        key = next(iter(review["relations"]))
        review["relations"][key]["status"] = "wrong_direction"
    elif mutation == "negated":
        key = next(iter(review["relations"]))
        review["relations"][key]["status"] = "unsupported"
    elif mutation == "wrong_branch":
        key = next(iter(review["branches"]))
        review["branches"][key]["status"] = "wrong_branch"
    else:
        key = next(iter(review["call_sites"]))
        review["call_sites"][key]["status"] = "missing"
    review["declared_answer_correct"] = False
    reviews_path.write_text(json.dumps(reviews, ensure_ascii=False), encoding="utf-8")
    result = v2.score_runs(text_dir, index_dir, reviews_path, DATASET, PROTOCOL, RUNNER, SCORER)
    row = next(r for r in result["rows"] if r["group"] == "text" and r["task_id"] == task_id)
    assert row["semantic"]["semantic_answer_correct"] is False
    if mutation == "wrong_branch":
        assert row["semantic"]["wrong_branches"]
    elif mutation == "missing_site":
        assert row["semantic"]["missing_call_sites"]
    else:
        assert row["semantic"]["wrong_edges"]


def test_v2_review_binding_and_completeness_are_enforced(tmp_path):
    dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path = _fixture(tmp_path)
    reviews = json.loads(reviews_path.read_text(encoding="utf-8"))
    review = next(r for r in reviews["reviews"] if r["group"] == "text" and r["task_id"] == "arkts-portrait-chain")
    review["answer_sha256"] = "0" * 64
    reviews_path.write_text(json.dumps(reviews, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match="答案哈希"):
        v2.score_runs(text_dir, index_dir, reviews_path, DATASET, PROTOCOL, RUNNER, SCORER)
    # 缺少必需 relation 覆盖
    good = _fixture(tmp_path / "second")
    reviews_path2 = good[7]
    reviews2 = json.loads(reviews_path2.read_text(encoding="utf-8"))
    first = next(r for r in reviews2["reviews"] if r["group"] == "text" and r["task_id"] == "arkts-portrait-chain")
    first["relations"].pop(next(iter(first["relations"])))
    reviews_path2.write_text(json.dumps(reviews2, ensure_ascii=False), encoding="utf-8")
    with pytest.raises(ValueError, match="覆盖不完整"):
        v2.score_runs(good[5], good[6], reviews_path2, DATASET, PROTOCOL, RUNNER, SCORER)


def test_v2_rejects_incompatible_model_budget_surface_and_traces(tmp_path):
    dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path = _fixture(tmp_path)
    original = json.loads((index_dir / "arkts-portrait-chain.json").read_text(encoding="utf-8"))
    for mutation, pattern in [
        ("model", "模型不一致"),
        ("budget", "预算不一致"),
        ("surface", "文本组"),
        ("trace", "call_id 不配对"),
    ]:
        run = copy.deepcopy(original)
        if mutation == "model":
            run["model"]["model_name"] = "different-model"
        elif mutation == "budget":
            run["config"]["budget_seconds"] = 900
        elif mutation == "surface":
            run["group"] = "text"
            run["config"]["code_index_mode"] = "fast"
            run["config"]["code_navigation_enabled"] = False
            run["tool_traces"][0]["tool"] = "trace_code_path"
            run["steps"][0]["tool"] = "trace_code_path"
        elif mutation == "trace":
            run["tool_traces"] = run["tool_traces"][:1]
        target = (text_dir if mutation == "surface" else index_dir) / "arkts-portrait-chain.json"
        target.write_text(json.dumps(run, ensure_ascii=False), encoding="utf-8")
        with pytest.raises(ValueError, match=pattern):
            v2.score_runs(text_dir, index_dir, reviews_path, DATASET, PROTOCOL, RUNNER, SCORER)
        target.write_text(json.dumps(original, ensure_ascii=False), encoding="utf-8")
        if mutation == "surface":
            # 文本组原文件需保持有效，恢复来自 index 的原始 run 到 index 路径
            (index_dir / "arkts-portrait-chain.json").write_text(json.dumps(original, ensure_ascii=False), encoding="utf-8")
            # surface 测试覆盖了 text 文件，需要重建 fixture 的更完整策略：直接重写文本文件为有效文本组 run
            valid_text = _make_run(
                next(t for t in dataset["tasks"] if t["task_id"] == "arkts-portrait-chain"),
                dataset, dataset_sha, provenance, fingerprints, "text",
            )
            (text_dir / "arkts-portrait-chain.json").write_text(json.dumps(valid_text, ensure_ascii=False), encoding="utf-8")


def test_v2_rejects_wrong_repository_commit_and_missing_evidence_source(tmp_path):
    dataset, dataset_sha, requirements, provenance, fingerprints, text_dir, index_dir, reviews_path = _fixture(tmp_path)
    path = text_dir / "objcxx-crash-paths.json"
    run = json.loads(path.read_text(encoding="utf-8"))
    for entry in run["evidence_state"]["entries"]:
        if "source_context" in entry:
            entry["source_context"]["repository_id"] = "registry-bf8b8caa96d0fb18775a"
            entry["source_context"]["resolved_commit"] = "0" * 40
    path.write_text(json.dumps(run, ensure_ascii=False), encoding="utf-8")
    result = v2.score_runs(text_dir, index_dir, reviews_path, DATASET, PROTOCOL, RUNNER, SCORER)
    row = next(r for r in result["rows"] if r["group"] == "text" and r["task_id"] == "objcxx-crash-paths")
    assert row["sources"]["evidence_all_cited_and_read"] is False
    assert row["sources"]["cited_source_provenance_errors"]
    assert row["source_provenance_correct"] is False


def test_v2_runner_refuses_nonempty_output_directory(tmp_path):
    (tmp_path / "existing.json").write_text("{}", encoding="utf-8")
    runner = ROOT / "runtime/node_modules/.bin/tsx"
    if not runner.exists():
        pytest.skip("tsx runner not installed")
    proc = subprocess.run(
        [str(runner), str(RUNNER), "--group", "text", "--output", str(tmp_path), "--task", "arkts-portrait-chain"],
        cwd=ROOT, capture_output=True, text=True, timeout=30,
    )
    assert proc.returncode != 0
    assert "拒绝覆盖" in (proc.stdout + proc.stderr)
