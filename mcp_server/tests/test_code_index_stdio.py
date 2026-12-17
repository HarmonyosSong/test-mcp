from __future__ import annotations

import asyncio
import json
import os
import shlex
import sys
from pathlib import Path

import pytest
from fastmcp import Client

from harmony_repo_mcp import ProjectInspector, create_mcp_server
from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable

WORKER = r'''
import json, os, sys, pathlib, time
root = pathlib.Path(__file__).parent
if sys.argv[1:] == ['--version']:
    print('codebase-memory-mcp 0.12.1')
    sys.exit()
for line in sys.stdin:
    body = json.loads(line)
    if body['method'] == 'notifications/initialized':
        continue
    params = body['params']
    name = params.get('name', body['method'])
    args = params.get('arguments', {})
    with (root/'calls').open('a') as log:
        print(json.dumps([name,os.getpid(),args, 'DEEPSEEK_API_KEY' in os.environ]), file=log)
    seq = body['id']
    mode = (root/'mode').read_text()
    if name == 'initialize':
        result = {'serverInfo':{'name':'codebase-memory-mcp', 'version':
            'broken' if mode=='bad-version' else '0.12.1'},'protocolVersion':'2025-03-26'}
    elif name == 'index_repository':
        result = {'structuredContent': {'status': 'error' if mode=='bad-index' else 'indexed'}}
    else:
        if mode == 'timeout': time.sleep(30)
        if mode == 'eof': sys.exit()
        if mode == 'wrong-id': seq += 1
        if mode == 'flood': print('x'*600000,flush=True)
        if mode == 'invalid': print('invalid',flush=True)
        if mode == 'notice':
            print(json.dumps({'jsonrpc':'2.0','method':'notifications/progress','params':{}}))
        value = {'query':args.get('query'),'tool':name,'project':args['project']}
        result = {'content':[{'type':'text','text':json.dumps(value)}]}
    print(json.dumps({'jsonrpc':'2.0','id':seq,'result':result}),flush=True)
'''


@pytest.fixture
def workspace(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    script = tmp_path / "engine.py"
    script.write_text(WORKER)
    (tmp_path / "mode").write_text("notice")
    path = tmp_path / "repo"
    path.mkdir()
    (path / "Entry.ets").write_text("function upload() {}")
    command = shlex.join([sys.executable, str(script)])
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_COMMAND", command)
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_CACHE", str(tmp_path / "cache"))
    monkeypatch.delenv("HARMONY_AGENT_CODE_INDEX_TRANSPORT", raising=False)
    monkeypatch.setenv("DEEPSEEK_API_KEY", "fake-value")
    return path


def calls(path: Path) -> list:
    return list(map(json.loads, (path.parent / "calls").read_text().splitlines()))


def assert_stopped(pid: int) -> None:
    with pytest.raises(ProcessLookupError):
        os.kill(pid, 0)


@pytest.mark.asyncio
async def test_real_mcp_lifetime_reuses_worker_and_shuts_it_down(workspace: Path):
    async with Client(create_mcp_server(workspace)) as client:
        result = await client.call_tool("search_code_symbols", {"query": "Entry"})
        assert result.structured_content["navigation"]["query"] == "Entry"
        await client.call_tool("trace_code_path", {"function_name": "upload"})
        await client.call_tool("get_code_outline", {"relative_path": "Entry.ets"})
        records = calls(workspace)
        assert [r[0] for r in records] == [
            "initialize", "index_repository", "search_graph", "trace_path", "get_file_outline",
        ]
        assert len({r[1] for r in records}) == 1
        assert not any(r[3] for r in records)
        assert records[1][2]["persistence"] is False
        assert Path(records[1][2]["repo_path"]) != workspace
        os.kill(records[0][1], 0)
    assert_stopped(records[0][1])


@pytest.mark.asyncio
@pytest.mark.parametrize(("mode", "reason"), [
    ("bad-version", "unsupported"), ("wrong-id", "protocol_error"),
    ("invalid", "protocol_error"), ("flood", "output_limit"),
    ("bad-index", "failed"), ("eof", "protocol_error"), ("timeout", "timeout"),
])
async def test_failed_exchange_disposes_worker_before_rebuilding(workspace, mode, reason):
    backend = CodeIndexBackend(ProjectInspector(workspace))
    control = workspace.parent / "mode"
    control.write_text(mode)
    if mode == "timeout":
        backend.timeout_seconds = 0.5
    try:
        with pytest.raises(CodeIndexUnavailable, match=reason):
            await asyncio.wait_for(backend.search_symbols("Entry"), timeout=6)
        pid = calls(workspace)[-1][1]
        assert_stopped(pid)
        control.write_text("notice")
        backend.timeout_seconds = 5
        recovered = await backend.search_symbols("other")
        assert recovered["navigation"]["query"] == "other"
        assert calls(workspace)[-1][1] != pid
        assert calls(workspace)[-2][0] == "index_repository"
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_cancelled_query_never_relabels_new_source_as_existing_snapshot(workspace):
    backend = CodeIndexBackend(ProjectInspector(workspace))
    try:
        first = await backend.search_symbols("Entry")
        (workspace.parent / "mode").write_text("timeout")
        task = asyncio.create_task(backend.search_symbols("upload"))
        async with asyncio.timeout(4):
            while len(calls(workspace)) < 4:
                await asyncio.sleep(0.01)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert_stopped(calls(workspace)[-1][1])
        (workspace.parent / "mode").write_text("notice")
        (workspace / "Entry.ets").write_text("function changed() {}")
        with pytest.raises(CodeIndexUnavailable, match="stale"):
            await backend.search_symbols("changed")
        assert backend.project_name == first["snapshot_id"]
        assert len(calls(workspace)) == 4
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_concurrent_queries_are_paired_and_snapshots_are_isolated(workspace):
    other = workspace.parent / "second"
    other.mkdir()
    (other / "Entry.ets").write_text("function upload() {}")
    left = CodeIndexBackend(ProjectInspector(workspace))
    right = CodeIndexBackend(ProjectInspector(other))
    try:
        names = ["one", 'x"\n中', "three"]
        results = await asyncio.gather(
            *(left.search_symbols(name) for name in names), right.search_symbols("other")
        )
        assert [item["navigation"]["query"] for item in results] == [*names, "other"]
        assert all(item["snapshot_id"] == item["navigation"]["project"] for item in results)
        assert results[0]["snapshot_id"] != results[-1]["snapshot_id"]
        assert len({r[1] for r in calls(workspace)}) == 2
    finally:
        await asyncio.gather(left.aclose(), right.aclose())
