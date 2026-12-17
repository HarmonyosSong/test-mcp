"""Snapshot identity, source boundaries and recovery for both navigation backends."""

import asyncio
import hashlib
import os
from pathlib import Path

import pytest

from harmony_repo_mcp import ProjectInspector, code_index
from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable


@pytest.fixture
def backend(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    root = tmp_path / "workspace"
    root.mkdir()
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_CACHE", str(root / "private"))
    return CodeIndexBackend(ProjectInspector(root))


@pytest.mark.parametrize("portable", [True, False])
async def test_order_filtering_and_fingerprint_only(tmp_path, backend, monkeypatch, portable):
    if portable:
        monkeypatch.setattr(code_index, "USE_DIRECTORY_FDS", False)
    root = backend.workspace
    backend.inspector.max_file_bytes = 3
    backend.inspector.TEXT_EXTENSIONS = {".ts", ".ets", ".md"}
    files = {"Z.ts": b"", "a/B.ets": b"abc", "a/C.ts": b"d", "b/A.TS": b"ef"}
    for name, data in reversed(list(files.items())):
        path = root / name
        path.parent.mkdir(exist_ok=True)
        path.write_bytes(data)
    for name in ("build", "node_modules", "vendor", "Pods", "private"):
        (root / name).mkdir()
        (root / name / "skip.ts").write_bytes(b"x")
    for name in ("large.ts", "skip.md", "skip.kt"):
        (root / name).write_bytes(b"abcd" if name == "large.ts" else b"x")
    (tmp_path / "outside.ts").write_bytes(b"x")
    (root / "linked.ts").symlink_to(tmp_path / "outside.ts")
    (root / "internal.ts").symlink_to(root / "a/B.ets")
    (root / "linked").symlink_to(root / "a", target_is_directory=True)
    if hasattr(os, "mkfifo"):
        os.mkfifo(root / "pipe.ts")
    expected = hashlib.sha256()
    for name, data in files.items():
        expected.update(str(Path(name)).encode() + b"\0" + hashlib.sha256(data).digest())
    fingerprint, contents = await backend._snapshot()
    assert fingerprint == expected.hexdigest()
    assert list(contents.items()) == [(str(Path(p)), b) for p, b in files.items()]
    assert await backend._snapshot(fingerprint_only=True) == (fingerprint, {})


@pytest.mark.parametrize("fingerprint_only", [True, False])
@pytest.mark.parametrize("budget", ["MAX_INDEX_FILES", "MAX_INDEX_BYTES"])
async def test_scan_always_applies_budgets(backend, monkeypatch, budget, fingerprint_only):
    monkeypatch.setattr(code_index, budget, 1)
    (backend.workspace / "A.ts").write_bytes(b"x")
    await backend._snapshot(fingerprint_only=fingerprint_only)
    (backend.workspace / "B.ts").write_bytes(b"" if budget == "MAX_INDEX_FILES" else b"x")
    with pytest.raises(CodeIndexUnavailable, match="scope_limit"):
        await backend._snapshot(fingerprint_only=fingerprint_only)


async def test_cached_trace_still_hashes_same_size_same_mtime_edits(backend, monkeypatch):
    path = backend.workspace / "A.ts"
    path.write_text("function save() {}\nfunction run(){save()}")
    scans = []
    original = backend._snapshot

    async def observe(**kwargs):
        digest, contents = await original(**kwargs)
        scans.append(len(contents))
        return digest, contents

    monkeypatch.setattr(backend, "_snapshot", observe)
    target = (await backend.file_outline("A.ts"))["navigation"]["rows"][0][3]
    first = await backend.trace(target)
    assert await backend.trace(target) == first
    assert scans == [1, 0, 1, 0, 0]
    before = path.stat()
    path.write_bytes(path.read_bytes().replace(b"run", b"new"))
    os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
    assert path.stat().st_size == before.st_size and path.stat().st_mtime_ns == before.st_mtime_ns
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await backend.trace(target)
    assert scans[-1] == 0


async def test_cancel_scan_of_non_code_files_closes_walk_and_allows_retry(backend, monkeypatch):
    for i in range(110):
        (backend.workspace / f"data{i}.txt").touch()
    (backend.workspace / "A.ts").write_text("function save() {}")
    closed = False
    walk = backend._source_directories

    def observe():
        nonlocal closed
        try:
            yield from walk()
        finally:
            closed = True

    async def cancel():
        raise asyncio.CancelledError

    with monkeypatch.context() as patch:
        patch.setattr(backend, "_source_directories", observe)
        patch.setattr(code_index.anyio.lowlevel, "checkpoint", cancel)
        with pytest.raises(asyncio.CancelledError):
            await backend.search_symbols("save")
    assert closed and backend._fingerprint is None and not backend._traces
    assert (await backend.search_symbols("save"))["navigation"]["returned"] == 1


async def test_scan_read_error_cannot_publish_trace(backend, monkeypatch):
    (backend.workspace / "A.ts").write_text("function save() {}")
    target = (await backend.file_outline("A.ts"))["navigation"]["rows"][0][3]
    original = backend._read_source
    calls = 0

    def fail_on_recheck(*args):
        nonlocal calls
        calls += 1
        if calls == 2:
            raise OSError("read failed")
        return original(*args)

    monkeypatch.setattr(backend, "_read_source", fail_on_recheck)
    with pytest.raises(CodeIndexUnavailable, match="cannot read snapshot"):
        await backend.trace(target)
    assert not backend._traces
    assert (await backend.trace(target))["navigation"]["function"] == target
