import json
from pathlib import Path

BASE = Path(__file__).resolve().parents[1]
ROOT = Path(__file__).resolve().parents[4]


def test_replay_identifies_exactly_four_known_evidence_failures():
    result = json.loads((BASE / "replay-results.json").read_text(encoding="utf-8"))
    expected = [
        "control/swift-setmode-callers/r6",
        "control/swift-setmode-callers/r8",
        "hint/java-localcache-write/r3",
        "hint/java-localcache-write/r10",
    ]
    assert result["total"] == 60
    assert result["expected_rejections"] == expected
    assert result["actual_rejections"] == expected
    assert result["matched_expectation"] is True
    assert len(result["rows"]) == 60
    rejected = [row for row in result["rows"] if row["validator_ok"] is False]
    assert [row["key"] for row in rejected] == expected
    for row in rejected:
        feedback = row["validator_feedback"]
        assert isinstance(feedback, str) and feedback
        assert "读取页" in feedback or "read_project_file" in feedback
    passed = [row for row in result["rows"] if row["validator_ok"] is True]
    assert len(passed) == 56


def test_replay_covers_all_expanded_raw_runs_and_design_matrix_exists():
    result = json.loads((BASE / "replay-results.json").read_text(encoding="utf-8"))
    raw = ROOT / "experiments/agent_e2e/trace-entry-card-expanded-2026-12-21/raw"
    for row in result["rows"]:
        assert row["verdict"] in {"located", "probable", "insufficient_evidence", "info_lookup"}
        path = raw / row["arm"] / f"{row['task_id']}__r{row['repeat']}.json"
        assert path.is_file(), path
    design = ROOT / "docs/superpowers/specs/2026-12-21-single-source-read-citation-design.md"
    text = design.read_text(encoding="utf-8")
    assert "测试矩阵" in text and "豁免" in text and "离线回放" in text
