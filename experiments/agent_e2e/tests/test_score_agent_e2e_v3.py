import copy
import json
import sys
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

import score_agent_e2e_v3 as v3  # noqa: E402
import score_agent_e2e_v2 as v2  # noqa: E402

DATASET = BASE / "dataset/tasks.json"
PROTOCOL_V3 = BASE / "protocol-v3"
PROTOCOL_V2 = BASE / "protocol-v2"
TEXT = BASE / "raw/2026-12-18-rerun-v2/text"
INDEX = BASE / "raw/2026-12-18-rerun-v2/index"
REVIEWS = PROTOCOL_V3 / "reviews-rerun-v2-v3-2026-12-18.json"
OLD_REVIEWS = PROTOCOL_V3 / "reviews-old-answers-v3-2026-12-18.json"
RUNNER_V2 = BASE / "run_agent_e2e_v2.ts"
SCORER_V2 = BASE / "score_agent_e2e_v2.py"


def _score(reviews_path: Path):
    return v3.score_runs_v3(
        TEXT, INDEX, reviews_path, DATASET, PROTOCOL_V3,
        RUNNER_V2, SCORER_V2, PROTOCOL_V2,
    )


def _write_reviews(tmp_path: Path, data: dict) -> Path:
    path = tmp_path / "reviews.json"
    path.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
    return path


def _new_reviews() -> dict:
    return json.loads(REVIEWS.read_text(encoding="utf-8"))


def _review(data: dict, group: str, task_id: str) -> dict:
    return next(r for r in data["reviews"] if r["group"] == group and r["task_id"] == task_id)


def test_v3_reproduces_saved_semantics_and_accepts_real_reviews():
    result = _score(REVIEWS)
    saved = json.loads((BASE / "scores-v3-2026-12-18.json").read_text(encoding="utf-8"))
    assert result["summary"] == saved["summary"]
    assert result["paired"] == saved["paired"]
    assert result["summary"]["text"]["semantic_answer_correct"] == 10
    assert result["summary"]["index"]["semantic_answer_correct"] == 9
    assert result["summary"]["text"]["source_provenance_correct"] == 10
    assert result["summary"]["index"]["source_provenance_correct"] == 10
    # 所有引文、来源 claim 通过 v3 校验；保留的三项已知轻微问题和一项语义失败仍在。
    row = next(r for r in result["rows"] if r["group"] == "index" and r["task_id"] == "swift-setmode-callers")
    assert row["semantic"]["semantic_answer_correct"] is False
    assert row["semantic"]["material_issues"][0]["code"] == "wrong_call_count"
    assert row["semantic"]["quote_validation"]["all_quotes_bound_to_answer"] is True


def test_v3_all_delivered_reviews_use_real_quotes_not_placeholders():
    for path in (REVIEWS, OLD_REVIEWS):
        data = json.loads(path.read_text(encoding="utf-8"))
        for review in data["reviews"]:
            for field in ("relations", "call_sites", "branches"):
                for item in review[field].values():
                    assert item["quote"] != "见答案正文"
                    assert item["quote"].strip()
            assert review["source_provenance"]["claims"]
            for claim in review["source_provenance"]["claims"]:
                assert claim["file"]
                if claim["claimed_commits"]:
                    assert claim["commit_mentioned"] is True
                    assert all(len(c) == 40 for c in claim["claimed_commits"])


def test_v3_rejects_audit_counterexample_all_quotes_and_commits_mutated(tmp_path):
    data = _new_reviews()
    for review in data["reviews"]:
        for field in ("relations", "call_sites", "branches"):
            for item in review[field].values():
                item["quote"] = "fabricated quotation absent from the answer"
        for claim in review["source_provenance"]["claims"]:
            claim["claimed_commits"] = ["deadbeef" * 5]
            claim["commit_mentioned"] = True
            claim["commit_quote"] = "fabricated quotation absent from the answer"
    with pytest.raises(ValueError, match="引文不在绑定答案原文"):
        _score(_write_reviews(tmp_path, data))


def test_v3_rejects_fabricated_quote(tmp_path):
    data = _new_reviews()
    review = _review(data, "text", "arkts-portrait-chain")
    first = next(iter(review["relations"]))
    review["relations"][first]["quote"] = "这段话不存在于答案中的伪造引文"
    with pytest.raises(ValueError, match="引文不在绑定答案原文"):
        _score(_write_reviews(tmp_path, data))


def test_v3_rejects_unrelated_quote(tmp_path):
    data = _new_reviews()
    review = _review(data, "text", "arkts-portrait-chain")
    first = next(iter(review["relations"]))
    # 这是答案原文中的真实句子，但与本条 relation 无关。
    review["relations"][first]["quote"] = "判定：信息查询"
    with pytest.raises(ValueError, match="引文与条目无关"):
        _score(_write_reviews(tmp_path, data))


def test_v3_rejects_unknown_commit_and_commit_not_supported_by_quote(tmp_path):
    data = _new_reviews()
    review = _review(data, "text", "objcxx-crash-paths")
    claim = review["source_provenance"]["claims"][0]
    claim["claimed_commits"] = ["deadbeef" * 5]
    claim["commit_mentioned"] = True
    claim["commit_quote"] = "以下为答案原文中的 commit 句子"
    # 先把引文改成答案中的真实片段，确保失败原因是无效 commit 而非引文。
    answer = json.loads((TEXT / "objcxx-crash-paths.json").read_text(encoding="utf-8"))["text"]
    line = next(line.strip() for line in answer.splitlines() if "d55d6e0c" in line)
    claim["commit_quote"] = line
    with pytest.raises(ValueError, match="不属于该语言组 provenance"):
        _score(_write_reviews(tmp_path, data))

    data = _new_reviews()
    review = _review(data, "text", "objcxx-crash-paths")
    claim = review["source_provenance"]["claims"][0]
    # 换成该语言组已知但与该文件不匹配的 commit，且引文中不含该 commit。
    claim["claimed_commits"] = ["bf792161f46ad05b189f2f7588614be1d6080fe0"]
    claim["commit_mentioned"] = True
    claim["commit_quote"] = line
    with pytest.raises(ValueError, match="commit_quote 不支持 commit 声称"):
        _score(_write_reviews(tmp_path, data))


def test_v3_rejects_unknown_repository_and_source_contradiction(tmp_path):
    data = _new_reviews()
    review = _review(data, "text", "objc-orientation-callers")
    claim = review["source_provenance"]["claims"][0]
    claim["claimed_repositories"] = ["registry-not-exist"]
    claim["repository_quote"] = claim["repository_quote"] or "判定：信息查询"
    with pytest.raises(ValueError, match="声称未知仓库"):
        _score(_write_reviews(tmp_path, data))

    # 旧基线 ObjC++ 的真实错误来源保留：v3 复核接受记录但判来源错误；若谎报 correct 则拒绝。
    old = json.loads(OLD_REVIEWS.read_text(encoding="utf-8"))
    old_review = _review(old, "text", "objcxx-crash-paths")
    old_runs = json.loads((BASE / "raw/2026-12-18/text/objcxx-crash-paths.json").read_text(encoding="utf-8"))
    dataset, dataset_sha, protocol, provenance = v3.load_protocol_v3(DATASET, PROTOCOL_V3)
    req = next(t for t in protocol["tasks"] if t["task_id"] == "objcxx-crash-paths")
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL_V3 / "requirements.json"),
    }
    validated = v3.validate_review_v3(old_review, old_runs, req, protocol_view, provenance)
    assert validated["reviewed_source_provenance_correct"] is False
    old_review["source_provenance"]["correct"] = True
    with pytest.raises(ValueError, match="逐文件来源核验结果矛盾"):
        v3.validate_review_v3(old_review, old_runs, req, protocol_view, provenance)
