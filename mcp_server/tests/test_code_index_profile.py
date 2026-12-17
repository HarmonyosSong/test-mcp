"""The local profiler keeps failed runs, unknown RSS, and lifecycle accounting honest."""

from __future__ import annotations

import runpy
from pathlib import Path
from types import SimpleNamespace

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts/profile_code_index.py"
MODULE = runpy.run_path(str(SCRIPT))


@pytest.mark.parametrize("raw", [b"bad", b"0 1 2", b"12\n13", b"1 -1 4", b"1 2 3.5"])
def test_process_table_rejects_malformed_rows(raw):
    with pytest.raises(ValueError):
        MODULE["parse_process_table"](raw)


def test_memory_includes_separate_groups_and_reparented_observed_children():
    parse, select = MODULE["parse_process_table"], MODULE["descendant_rss"]
    table = parse(b" 10 1 1024\n11 10 2048\n12 11 0\n20 1 4096\n")
    assert select(table, {10}) == {10: 1024, 11: 2048, 12: 0}
    assert select(parse(b"11 1 2048\n20 1 4096\n"), {10, 11, 12}) == {11: 2048}
    assert select(parse(b""), {10}) == {}


class FakeBackend:
    def __init__(self, *, failure=False, truncated=False, changed=False, exits=True):
        self.failure, self.truncated, self.changed, self.exits = failure, truncated, changed, exits
        self.operations = []
        self.snapshots = []
        self.snapshot_calls = 0
        self.process = SimpleNamespace(pid=12345, returncode=None)
        self._worker = SimpleNamespace(_process=None)
        self.closed = False

    async def _snapshot(self):
        self.snapshot_calls += 1
        self.snapshots.append(1)
        return ("changed" if self.changed and self.snapshot_calls > 1 else "original",
                {"index.ts": b"function target() {}"})

    async def query(self, operation):
        self._worker._process = self.process
        self.operations.append({"tool": operation, "elapsed_ms": 1})
        if self.failure:
            raise MODULE["CodeIndexUnavailable"]("private details must not be written")
        return {"adapter_truncated": self.truncated, "navigation": {"rows": []}}

    async def file_outline(self, path):
        assert path == "index.ts"
        return await self.query("outline")

    async def search_symbols(self, symbol, *, limit):
        assert symbol == "target" and limit == 20
        return await self.query("symbols")

    async def trace(self, symbol, *, depth):
        assert symbol == "target" and depth == 2
        return await self.query("callers")

    async def aclose(self):
        self.closed = True
        if self.exits:
            self.process.returncode = 0
            self._worker._process = None


@pytest.mark.asyncio
@pytest.mark.parametrize("options", [
    {}, {"failure": True}, {"truncated": True}, {"changed": True}, {"exits": False},
])
async def test_profile_keeps_failure_cost_and_always_closes(options, monkeypatch):
    function = MODULE["profile"]

    async def no_rss(*args):
        return

    async def empty_process_table():
        return {}

    monkeypatch.setitem(function.__globals__, "sample_rss", no_rss)
    monkeypatch.setitem(function.__globals__, "process_table", empty_process_table)
    backend = FakeBackend(**options)
    report = await function(backend, "index.ts", "target", repeats=3)
    assert backend.closed
    assert report["source"]["files"] == 1
    assert report["source"]["extensions"] == {".ts": 1}
    assert report["rss"]["sampled_peak"] is None
    assert report["rss"]["last_running_sample"] is None
    assert report["lifecycle"]["worker_starts"] == 1
    assert report["lifecycle"]["descendants"]["remaining"] == 0
    assert report["lifecycle"]["all_exited"] == (options.get("exits") is not False)
    assert report["source_unchanged"] == (not options.get("changed", False))
    assert bool(report["errors"]) == bool(options)
    if options.get("failure"):
        assert report["errors"] == ["CodeIndexUnavailable"]
        assert report["engine_operations"] and report["queries"] == []
    else:
        assert len(report["queries"]) == 9
        assert report["warm_queries"]["count"] == 8
    assert report["snapshot_checks"]["count"] == 1


@pytest.mark.asyncio
@pytest.mark.parametrize("outcome", ["exited", "remaining", "unknown"])
async def test_descendant_shutdown_distinguishes_unknown_and_bounded_wait(outcome, monkeypatch):
    function = MODULE["wait_descendants"]
    calls = 0

    async def table():
        nonlocal calls
        calls += 1
        if outcome == "unknown":
            return None
        return {123: (1, 100)} if calls == 1 or outcome == "remaining" else {}

    monkeypatch.setitem(function.__globals__, "process_table", table)
    result = await function({123}, timeout=0 if outcome == "remaining" else 1)
    assert result["remaining"] == {"exited": 0, "remaining": 1, "unknown": None}[outcome]
    assert calls == (2 if outcome == "exited" else 1)


@pytest.mark.asyncio
@pytest.mark.parametrize('ambiguous', [False, True])
async def test_profile_uses_exact_outline_symbol_for_supplement(ambiguous, monkeypatch):
    function = MODULE['profile']

    async def no_rss(*args):
        return

    async def empty_process_table():
        return {}

    class OutlinedBackend(FakeBackend):
        import_navigation_ms = [2.5]

        async def file_outline(self, path):
            result = await super().file_outline(path)
            rows = [['target', 'Function', 'snapshot.index.target']]
            if ambiguous:
                rows.append(['target', 'Function', 'snapshot.other.target'])
            return {**result, 'navigation': {'cols': ['name', 'label', 'qn'], 'rows': rows}}

        async def trace(self, symbol, *, depth):
            assert symbol == ('target' if ambiguous else 'snapshot.index.target')
            return await self.query('callers')

    monkeypatch.setitem(function.__globals__, 'sample_rss', no_rss)
    monkeypatch.setitem(function.__globals__, 'process_table', empty_process_table)
    report = await function(OutlinedBackend(), 'index.ts', 'target', repeats=1)
    assert report['errors'] == []
    assert report['import_navigation_ms'] == [2.5]
