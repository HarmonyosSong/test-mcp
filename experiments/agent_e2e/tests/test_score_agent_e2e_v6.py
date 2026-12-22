import copy
import hashlib
import json
import sys
from pathlib import Path

import pytest

BASE = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(BASE))

import score_agent_e2e_v6 as v6  # noqa: E402
import score_agent_e2e_v2 as v2  # noqa: E402

DATASET = BASE / "dataset/tasks.json"
PROTOCOL_V5 = BASE / "protocol-v6"
PROTOCOL_V2 = BASE / "protocol-v2"
TEXT = BASE / "raw/2026-12-18-rerun-v2/text"
INDEX = BASE / "raw/2026-12-18-rerun-v2/index"
REVIEWS = PROTOCOL_V5 / "reviews-rerun-v2-v6-2026-12-18.json"
OLD_REVIEWS = PROTOCOL_V5 / "reviews-old-answers-v6-2026-12-18.json"
RUNNER_V2 = BASE / "run_agent_e2e_v2.ts"
SCORER_V2 = BASE / "score_agent_e2e_v2.py"


def _score(reviews_path: Path):
    return v6.score_runs_v6(
        TEXT, INDEX, reviews_path, DATASET, PROTOCOL_V5,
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


def _validate_mutated_answer(review_data: dict, group: str, task_id: str, suffix: str):
    dataset, dataset_sha, protocol, provenance = v6.load_protocol_v6(DATASET, PROTOCOL_V5)
    req = next(t for t in protocol["tasks"] if t["task_id"] == task_id)
    run = json.loads((BASE / f"raw/2026-12-18-rerun-v2/{group}/{task_id}.json").read_text(encoding="utf-8"))
    run["text"] = str(run.get("text") or "") + suffix
    review = copy.deepcopy(_review(review_data, group, task_id))
    review["answer_sha256"] = hashlib.sha256(run["text"].encode("utf-8")).hexdigest()
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL_V5 / "requirements.json"),
    }
    return v6.validate_review_v6(review, run, req, protocol_view, provenance)


def test_v6_reproduces_saved_score_and_known_sources():
    result = _score(REVIEWS)
    saved = json.loads((BASE / "scores-v6-2026-12-18.json").read_text(encoding="utf-8"))
    assert result["summary"] == saved["summary"]
    assert result["paired"] == saved["paired"]
    assert result["summary"]["text"]["semantic_answer_correct"] == 10
    assert result["summary"]["index"]["semantic_answer_correct"] == 9
    assert result["summary"]["text"]["source_provenance_correct"] == 10
    assert result["summary"]["index"]["source_provenance_correct"] == 10
    row = next(r for r in result["rows"] if r["group"] == "text" and r["task_id"] == "kotlin-photo-filechain")
    assert row["semantic"]["source_claim_completeness"]["unknown_source_scan"] == {
        "repositories": [], "commits": [],
    }


def test_v6_rejects_audit_unknown_repo_and_zero_commit_mutation():
    review_data = _new()
    mutation = "\n错误引用的仓库 registry-unknown，commit 0000000000000000000000000000000000000000。"
    with pytest.raises(ValueError, match="未映射的仓库标识"):
        _validate_mutated_answer(review_data, "text", "kotlin-photo-filechain", mutation)


def test_v6_rejects_unknown_full_commit_without_unknown_repo():
    review_data = _new()
    mutation = "\n错误引用的 commit 0000000000000000000000000000000000000000。"
    with pytest.raises(ValueError, match="未映射的 commit 声称"):
        _validate_mutated_answer(review_data, "text", "kotlin-photo-filechain", mutation)


def test_v6_rejects_unknown_short_commit_prefix_in_commit_context():
    review_data = _new()
    mutation = "\n当前快照 commit deadbeef123。"
    with pytest.raises(ValueError, match="未映射的 commit 声称"):
        _validate_mutated_answer(review_data, "text", "arkts-portrait-chain", mutation)


def test_v6_rejects_unknown_repo_name_in_repo_context():
    review_data = _new()
    mutation = "\n本回答基于仓库 UnknownSourceRepo 的实现。"
    with pytest.raises(ValueError, match="未映射的仓库标识"):
        _validate_mutated_answer(review_data, "text", "arkts-portrait-chain", mutation)


def test_v6_keeps_known_omission_and_old_wrong_source_rejections(tmp_path):
    # 已知 commit 漏记仍被完整性校验拒绝。
    data = _new()
    review = _review(data, "text", "kotlin-photo-filechain")
    claim = next(c for c in review["source_provenance"]["claims"] if c["claimed_commits"])
    claim["claimed_commits"] = []
    claim["commit_mentioned"] = False
    claim["commit_quote"] = ""
    claim["comment"] = "答案未提及 commit"
    with pytest.raises(ValueError, match="漏记答案中出现的 commit 主张"):
        _score(_write(tmp_path, data))

    # 旧基线错误 commit 保留为来源失败，谎报正确被拒绝。
    old = _old()
    old_review = _review(old, "text", "objcxx-crash-paths")
    old_review["source_provenance"]["correct"] = True
    dataset, dataset_sha, protocol, provenance = v6.load_protocol_v6(DATASET, PROTOCOL_V5)
    req = next(t for t in protocol["tasks"] if t["task_id"] == "objcxx-crash-paths")
    run = json.loads((BASE / "raw/2026-12-18/text/objcxx-crash-paths.json").read_text(encoding="utf-8"))
    protocol_view = {
        "dataset_sha256": dataset_sha,
        "requirements_sha256": v2.sha256_file(PROTOCOL_V5 / "requirements.json"),
    }
    with pytest.raises(ValueError, match="逐文件来源核验结果矛盾"):
        v6.validate_review_v6(old_review, run, req, protocol_view, provenance)


def test_v6_rejects_fabricated_and_unrelated_quotes(tmp_path):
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


def test_v6_rejects_audit_spoofed_repo_name_suffix():
    review_data = _new()
    mutation = "\n本题错误来源仓库 XesAppMainCodeFake。"
    with pytest.raises(ValueError, match="未映射的仓库标识"):
        _validate_mutated_answer(review_data, "text", "swift-setmode-callers", mutation)


@pytest.mark.parametrize("name", ["PrefixXesAppMainCode", "XesAppMainCode-extra", "XesAppMainCode2"])
def test_v6_rejects_spoofed_repo_name_variants(name):
    review_data = _new()
    mutation = f"\n错误来源仓库 {name}。"
    with pytest.raises(ValueError, match="未映射的仓库标识"):
        _validate_mutated_answer(review_data, "text", "swift-setmode-callers", mutation)


def test_v6_accepts_normalized_full_repo_name_and_basename():
    review_data = _new()
    mutation = "\n已知来源仓库 peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode。"
    validated = _validate_mutated_answer(review_data, "text", "swift-setmode-callers", mutation)
    assert validated["reviewed_source_provenance_correct"] is True


@pytest.mark.parametrize("name", [
    "XesAppMainCode.git",
    "peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode.git",
    "XesAppMainCode",
])
def test_v6_accepts_normalized_known_repo_names(name):
    review_data = _new()
    mutation = f"\n已知来源仓库 {name}。"
    validated = _validate_mutated_answer(review_data, "text", "swift-setmode-callers", mutation)
    assert validated["reviewed_source_provenance_correct"] is True


@pytest.mark.parametrize("name", [
    "XesAppMainCode/extra",
    "prefix/XesAppMainCode",
    "peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCodeFake",
    "peiyou_xueersiapp_XesAppModuleiOS/XesAppMainCode/extra",
    "peiyou_xueersiapp_XesAppModuleiOS/Fake/XesAppMainCode",
])
def test_v6_rejects_path_fragment_spoofed_repo_names(name):
    review_data = _new()
    mutation = f"\n错误来源仓库 {name}。"
    with pytest.raises(ValueError, match="未映射的仓库标识"):
        _validate_mutated_answer(review_data, "text", "swift-setmode-callers", mutation)


def test_v6_rejects_registry_id_with_known_prefix_suffix():
    review_data = _new()
    mutation = "\n错误仓库 registry-0aa37cc40023de720ee6fake。"
    with pytest.raises(ValueError, match="未映射的仓库标识"):
        _validate_mutated_answer(review_data, "text", "kotlin-photo-filechain", mutation)
