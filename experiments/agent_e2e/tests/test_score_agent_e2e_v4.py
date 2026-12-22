import copy
import json
import sys
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

import score_agent_e2e_v4 as v4  # noqa: E402
import score_agent_e2e_v2 as v2  # noqa: E402

DATASET = BASE / "dataset/tasks.json"
PROTOCOL_V4 = BASE / "protocol-v4"
PROTOCOL_V2 = BASE / "protocol-v2"
TEXT = BASE / "raw/2026-12-18-rerun-v2/text"
INDEX = BASE / "raw/2026-12-18-rerun-v2/index"
REVIEWS = PROTOCOL_V4 / "reviews-rerun-v2-v4-2026-12-18.json"
OLD_REVIEWS = PROTOCOL_V4 / "reviews-old-answers-v4-2026-12-18.json"
RUNNER_V2 = BASE / "run_agent_e2e_v2.ts"
SCORER_V2 = BASE / "score_agent_e2e_v2.py"


def _score(reviews_path: Path):
    return v4.score_runs_v4(
        TEXT, INDEX, reviews_path, DATASET, PROTOCOL_V4,
        RUNNER_V2, SCORER_V2, PROTOCOL_V2,
    )


def _write(tmp_path: Path, data: dict) -> Path:
    path = tmp_path / "reviews.json"
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return path


def _new() -> dict:
    return json.loads(REVIEWS.read_text(encoding="utf-8"))


def _old() -> dict:
    return json.loads(OLD_REVIEWS.read_text(encoding="utf-8"))


def _review(data: dict, group: str, task_id: str) -> dict:
    return next(r for r in data["reviews"] if r["group"] == group and r["task_id"] == task_id)


def _validate_old(group: str, task_id: str, data: dict):
    dataset, dataset_sha, protocol, provenance = v4.load_protocol_v4(DATASET, PROTOCOL_V4)
    req = next(t for t in protocol["tasks"] if t["task_id"] == task_id)
    run = json.loads((BASE / f"raw/2026-12-18/{group}/{task_id}.json").read_text(encoding="utf-8"))
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL_V4 / "requirements.json"),
    }
    return v4.validate_review_v4(_review(data, group, task_id), run, req, protocol_view, provenance)


def test_v4_reproduces_saved_score_and_accepts_global_claims():
    result = _score(REVIEWS)
    saved = json.loads((BASE / "scores-v4-2026-12-18.json").read_text(encoding="utf-8"))
    assert result["summary"] == saved["summary"]
    assert result["paired"] == saved["paired"]
    assert result["summary"]["text"]["semantic_answer_correct"] == 10
    assert result["summary"]["index"]["semantic_answer_correct"] == 9
    assert result["summary"]["text"]["source_provenance_correct"] == 10
    assert result["summary"]["index"]["source_provenance_correct"] == 10
    # 全局来源句显式列出多文件 applies_to_files。
    review = _review(_new(), "text", "kotlin-photo-filechain")
    claim = next(c for c in review["source_provenance"]["claims"] if c["claimed_commits"])
    assert len(claim["applies_to_files"]) == 2
    assert set(claim["applies_to_files"]) == {
        "login/src/main/java/com/xes/cloudlearning/login/photo/activity/TakePictureActivity.kt",
        "login/src/main/java/com/xes/cloudlearning/login/photo/manager/FileManager.kt",
    }


def test_v4_rejects_new_commit_omission_audit_counterexample(tmp_path):
    data = _new()
    review = _review(data, "text", "kotlin-photo-filechain")
    claim = next(c for c in review["source_provenance"]["claims"] if c["claimed_commits"])
    removed = claim["claimed_commits"]
    claim["claimed_commits"] = []
    claim["commit_mentioned"] = False
    claim["commit_quote"] = ""
    claim["comment"] = "答案未提及 commit"
    with pytest.raises(ValueError, match="漏记答案中出现的 commit 主张"):
        _score(_write(tmp_path, data))
    assert removed


def test_v4_rejects_legacy_wrong_commit_omission_and_keeps_error(tmp_path):
    data = _old()
    review = _review(data, "text", "objcxx-crash-paths")
    claim = next(c for c in review["source_provenance"]["claims"] if c["claimed_commits"])
    before = _validate_old("text", "objcxx-crash-paths", data)
    assert before["reviewed_source_provenance_correct"] is False
    claim["claimed_commits"] = []
    claim["commit_mentioned"] = False
    claim["commit_quote"] = ""
    claim["comment"] = "答案未提及 commit"
    review["source_provenance"]["correct"] = True
    with pytest.raises(ValueError, match="漏记答案中出现的 commit 主张"):
        _validate_old("text", "objcxx-crash-paths", data)


def test_v4_rejects_repository_claim_omission(tmp_path):
    data = _new()
    review = _review(data, "text", "objc-orientation-callers")
    claim = next(c for c in review["source_provenance"]["claims"] if c["claimed_repositories"])
    claim["claimed_repositories"] = []
    claim["repository_quote"] = ""
    claim["comment"] = "答案未提及仓库"
    with pytest.raises(ValueError, match="漏记答案中出现的仓库主张"):
        _score(_write(tmp_path, data))


def test_v4_rejects_uncovered_file_and_unknown_file(tmp_path):
    data = _new()
    review = _review(data, "text", "kotlin-photo-filechain")
    for claim in review["source_provenance"]["claims"]:
        claim["applies_to_files"] = [claim["applies_to_files"][0]]
    with pytest.raises(ValueError, match="未覆盖要求文件|漏记答案中出现的 commit 主张"):
        _score(_write(tmp_path, data))

    data = _new()
    review = _review(data, "text", "kotlin-photo-filechain")
    review["source_provenance"]["claims"][0]["applies_to_files"].append("not/a/frozen/file.kt")
    with pytest.raises(ValueError, match="未知文件"):
        _score(_write(tmp_path, data))


def test_v4_requires_quotes_and_commits_still_valid(tmp_path):
    data = _new()
    review = _review(data, "text", "arkts-portrait-chain")
    first = next(iter(review["relations"]))
    review["relations"][first]["quote"] = "不存在的伪造引文"
    with pytest.raises(ValueError, match="引文不在绑定答案原文"):
        _score(_write(tmp_path, data))

    data = _new()
    review = _review(data, "text", "arkts-portrait-chain")
    first = next(iter(review["relations"]))
    review["relations"][first]["quote"] = "判定：信息查询"
    with pytest.raises(ValueError, match="引文与条目无关"):
        _score(_write(tmp_path, data))


def test_v4_requires_complete_source_claim_consistency_when_wrong_claim_recorded(tmp_path):
    data = _old()
    review = _review(data, "text", "objcxx-crash-paths")
    # 保留错误 commit 但谎报来源正确，必须拒绝。
    review["source_provenance"]["correct"] = True
    with pytest.raises(ValueError, match="逐文件来源核验结果矛盾"):
        _validate_old("text", "objcxx-crash-paths", data)
