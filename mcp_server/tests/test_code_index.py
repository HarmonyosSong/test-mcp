from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path

import pytest
from fastmcp import Client

from harmony_repo_mcp import ProjectInspector, create_mcp_server
from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable


def _setup(tmp_path: Path, monkeypatch: pytest.MonkeyPatch):
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    (workspace / "Entry.ets").write_text("struct Entry { build() {} }\n", encoding="utf-8")
    calls = tmp_path / "calls.jsonl"
    control = tmp_path / "control.json"
    control.write_text("{}")
    executable = tmp_path / "fake-code-index"
    executable.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, pathlib, sys, time\n"
        f"control = json.loads(pathlib.Path({str(control)!r}).read_text())\n"
        "if sys.argv[1:] == ['--version']:\n"
        "  print(control.get('version', 'codebase-memory-mcp 0.12.1')); sys.exit()\n"
        "tool, args = sys.argv[-2], json.loads(sys.argv[-1])\n"
        "entry = {'tool': tool, 'args': args, 'pid': os.getpid(), "
        "'secret_seen': 'DEEPSEEK_API_KEY' in os.environ, "
        "'engine_cache': os.environ['CBM_CACHE_DIR']}\n"
        "if tool == 'index_repository':\n"
        "  root = pathlib.Path(args['repo_path'])\n"
        "  entry['copied_files'] = sorted(str(p.relative_to(root)) for p in root.rglob('*') "
        "if p.is_file())\n"
        f"with pathlib.Path({str(calls)!r}).open('a') as stream:\n"
        "  stream.write(json.dumps(entry) + '\\n')\n"
        "if control.get('delay_tool') == tool: time.sleep(30)\n"
        "if control.get('flood_tool') == tool:\n"
        "  print('x' * 600000, flush=True); time.sleep(30)\n"
        "if control.get('error_tool') == tool:\n"
        "  print(json.dumps({'isError': True, 'content': []})); sys.exit(1)\n"
        "if control.get('missing_tool') == tool:\n"
        "  print(json.dumps({'isError': True, 'structuredContent': "
        "{'error': 'function not found'}})); sys.exit(1)\n"
        "if tool == 'index_repository': result = {'status': 'indexed', 'nodes': 2}\n"
        "elif tool == 'search_graph': result = {\n"
        "  'cols': ['qn', 'label', 'file', 'lines'],\n"
        "  'rows': [['demo.Entry', 'Struct', 'Entry.ets', '1-1']], 'total': 1}\n"
        "elif tool == 'get_file_outline': result = {\n"
        "  'file_path': 'Entry.ets', 'cols': ['name', 'label', 'lines'],\n"
        "  'rows': [['Entry', 'Struct', '1-1']]}\n"
        "elif tool == 'trace_path': result = {\n"
        "  'function': 'build', 'callers_total': 0, 'callers': {'groups': []}}\n"
        "else: sys.exit(4)\n"
        "print(json.dumps({'structuredContent': result, 'isError': False}))\n",
        encoding="utf-8",
    )
    executable.chmod(0o755)
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_COMMAND", str(executable))
    # Intentionally inside the workspace: the cache must not index itself.
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_CACHE", str(workspace / "cache"))
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "fast")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_TRANSPORT", "cli")
    monkeypatch.setenv("DEEPSEEK_API_KEY", "test-only-private-key")
    return workspace, calls, control


def _calls(path: Path) -> list[dict]:
    return [json.loads(line) for line in path.read_text().splitlines()] if path.exists() else []


@pytest.mark.asyncio
async def test_code_navigation_is_hidden_until_backend_is_configured(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("HARMONY_AGENT_CODE_INDEX_COMMAND", raising=False)
    async with Client(create_mcp_server(tmp_path)) as client:
        names = {tool.name for tool in await client.list_tools()}
    assert names == {
        "list_project_files",
        "search_project_text",
        "read_project_file",
        "get_symbol_menu",
        "snapshot_file_index",
        "parse_hilog",
        "load_business_context",
    }


@pytest.mark.asyncio
async def test_mcp_navigation_is_private_read_only_and_reuses_one_scoped_index(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    workspace, calls, _ = _setup(tmp_path, monkeypatch)
    (workspace / "image.png").write_bytes(b"image")
    (workspace / "node_modules").mkdir()
    (workspace / "node_modules" / "Private.ts").write_text("class Private {}")
    outside = tmp_path / "Outside.ets"
    outside.write_text("struct Outside {}")
    (workspace / "Link.ets").symlink_to(outside)
    (workspace / "Huge.ts").write_bytes(b"x" * 512001)
    original = (workspace / "Entry.ets").read_bytes()
    async with Client(create_mcp_server(workspace)) as client:
        tools = {tool.name: tool for tool in await client.list_tools()}
        symbols = await client.call_tool("search_code_symbols", {"query": "Entry", "limit": 5})
        outline = await client.call_tool("get_code_outline", {"relative_path": "Entry.ets"})
        trace = await client.call_tool("trace_code_path", {"function_name": "build"})
        source = await client.call_tool("read_project_file", {"relative_path": "Entry.ets"})
        escape = await client.call_tool(
            "get_code_outline", {"relative_path": "../Outside.ets"}, raise_on_error=False
        )
    names = {"search_code_symbols", "get_code_outline", "trace_code_path"}
    assert set(tools) == names | {
        "list_project_files",
        "search_project_text",
        "read_project_file",
        "get_symbol_menu",
        "snapshot_file_index",
        "parse_hilog",
        "load_business_context",
    }
    assert all(tools[name].annotations.readOnlyHint for name in names)
    assert not any(result.is_error for result in (symbols, outline, trace, source))
    assert "not observed evidence" in symbols.structured_content["evidence_boundary"]
    assert trace.structured_content["navigation"]["callers_total"] == 0
    assert escape.is_error
    records = _calls(calls)
    assert [entry["tool"] for entry in records] == [
        "index_repository",
        "search_graph",
        "get_file_outline",
        "trace_path",
    ]
    assert records[0]["copied_files"] == ["Entry.ets"]
    assert records[0]["args"]["persistence"] is False
    assert records[0]["args"]["mode"] == "fast"
    assert not Path(records[0]["args"]["repo_path"]).is_relative_to(
        Path(records[0]["engine_cache"])
    )
    assert not any(entry["secret_seen"] for entry in records)
    assert (workspace / "Entry.ets").read_bytes() == original
    assert not (workspace / ".codebase-memory").exists()


@pytest.mark.asyncio
@pytest.mark.parametrize("command", ["missing", '"unterminated'])
async def test_missing_backend_reports_error_instead_of_no_matches(tmp_path, monkeypatch, command):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_COMMAND", command)
    async with Client(create_mcp_server(tmp_path)) as client:
        names = {tool.name for tool in await client.list_tools()}
        result = await client.call_tool(
            "search_code_symbols", {"query": "Entry"}, raise_on_error=False
        )
    assert "search_code_symbols" in names
    assert result.is_error and "not executable" in str(result.content)


@pytest.mark.asyncio
async def test_changed_source_is_rejected_and_next_backend_uses_new_identity(tmp_path, monkeypatch):
    workspace, calls, _ = _setup(tmp_path, monkeypatch)
    backend = CodeIndexBackend(ProjectInspector(workspace))
    first = await backend.search_symbols("Entry")
    (workspace / "Entry.ets").write_text("struct Changed {}\n")
    with pytest.raises(CodeIndexUnavailable, match="code_index_stale"):
        await backend.search_symbols("Changed")
    second = await CodeIndexBackend(ProjectInspector(workspace)).search_symbols("Changed")
    assert first["snapshot_id"] != second["snapshot_id"]
    assert len([r for r in _calls(calls) if r["tool"] == "index_repository"]) == 2


@pytest.mark.asyncio
async def test_corrupted_cached_copy_is_not_reused(tmp_path, monkeypatch):
    workspace, _, _ = _setup(tmp_path, monkeypatch)
    backend = CodeIndexBackend(ProjectInspector(workspace))
    await backend.search_symbols("Entry")
    assert backend._source_dir
    (backend._source_dir / "Entry.ets").write_text("struct Wrong {}")
    with pytest.raises(CodeIndexUnavailable, match="code_index_cache_invalid"):
        await CodeIndexBackend(ProjectInspector(workspace)).search_symbols("Entry")


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "failure", ["unsupported_version", "backend_error", "output_limit", "symbol_missing"]
)
async def test_backend_failures_are_distinct_from_empty_results(tmp_path, monkeypatch, failure):
    workspace, _, control = _setup(tmp_path, monkeypatch)
    behavior, message = {
        "unsupported_version": ({"version": "codebase-memory-mcp 0.13.0"}, "unsupported"),
        "backend_error": ({"error_tool": "search_graph"}, "code_index_failed"),
        "output_limit": ({"flood_tool": "search_graph"}, "code_index_output_limit"),
        "symbol_missing": ({"missing_tool": "search_graph"}, "code_index_symbol_not_found"),
    }[failure]
    control.write_text(json.dumps(behavior))
    backend = CodeIndexBackend(ProjectInspector(workspace))
    with pytest.raises(CodeIndexUnavailable, match=message):
        await asyncio.wait_for(backend.search_symbols("Entry"), timeout=8)


@pytest.mark.asyncio
async def test_timeout_and_cancellation_stop_cli_process(tmp_path, monkeypatch):
    workspace, calls, control = _setup(tmp_path, monkeypatch)
    backend = CodeIndexBackend(ProjectInspector(workspace))
    await backend.search_symbols("Entry")
    control.write_text(json.dumps({"delay_tool": "search_graph"}))
    backend.timeout_seconds = 0.15
    with pytest.raises(CodeIndexUnavailable, match="code_index_timeout"):
        await asyncio.wait_for(backend.search_symbols("Entry"), timeout=5)
    with pytest.raises(ProcessLookupError):
        os.kill(_calls(calls)[-1]["pid"], 0)
    backend.timeout_seconds = 30
    count = len(_calls(calls))
    task = asyncio.create_task(backend.search_symbols("Entry"))
    async with asyncio.timeout(5):
        while len(_calls(calls)) == count:
            await asyncio.sleep(0.01)
    task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(task, timeout=5)
    with pytest.raises(ProcessLookupError):
        os.kill(_calls(calls)[-1]["pid"], 0)


@pytest.mark.asyncio
async def test_query_is_one_json_argument_and_large_navigation_is_explicitly_bounded(
    tmp_path, monkeypatch
):
    workspace, calls, _ = _setup(tmp_path, monkeypatch)
    backend = CodeIndexBackend(ProjectInspector(workspace))
    query = "--project other $(touch /tmp/should-not-run)"
    await backend.search_symbols(query, limit=999)
    args = _calls(calls)[-1]["args"]
    assert args["query"] == query and args["limit"] == 50
    result = backend._bound_result({"rows": [["x" * 2000] for _ in range(100)]})
    assert result["adapter_truncated"]
    assert result["navigation"]["reason"] == "output_budget"
    assert len(json.dumps(result)) < 16000


def test_source_inspector_supports_three_client_platforms(tmp_path: Path) -> None:
    paths = {
        "Screen.swift": "struct Screen {}\n",
        "Bridge.mm": "void bridge() {}\n",
        "MainActivity.kt": "class MainActivity\n",
        "MainActivity.java": "class MainActivity {}\n",
        "Entry.ets": "struct Entry {}\n",
    }
    for relative, content in paths.items():
        (tmp_path / relative).write_text(content, encoding="utf-8")
    inspector = ProjectInspector(tmp_path)
    assert set(inspector.list_project_files()) == set(paths)
    for relative in paths:
        assert inspector.read_project_file(relative).content


@pytest.mark.asyncio
async def test_trace_locations_require_exact_qualified_names_and_allowed_files(tmp_path: Path):
    (tmp_path / 'Caller.ets').write_text('function caller() {}')
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    backend.project_name = 'snap'
    queried = []

    async def search(tool, arguments):
        queried.append((tool, arguments))
        return {'cols': ['qn', 'file', 'lines'], 'rows': [
            ['snap.other', 'Caller.ets', '1-1'],
            [arguments['query'], 'Caller.ets', '1-1'],
        ]}

    backend._run_tool = search
    trace = {'callers': {'cols': ['name', 'hop', 'strategy', 'confidence'], 'groups': [
        {'qn_prefix': 'snap.ui', 'rows': [['caller', 1, 'heuristic', 0.75]]},
        {'qn_prefix': 'another', 'rows': [['caller', 1, 'heuristic', 0.75]]},
    ]}}
    result = await backend._locate_callers(trace)
    assert len(queried) == 1
    assert result['locations'] == [{
        'qualified_name': 'snap.ui.caller', 'path': 'Caller.ets',
        'start_line': 1, 'end_line': 1, 'name': 'caller', 'hop': 1,
        'strategy': 'heuristic', 'confidence': 0.75,
    }]
    assert result['location_lookups'] == 1
    assert result['locations_unresolved'] is False


@pytest.mark.asyncio
async def test_trace_locations_fail_explicitly_and_bound_engine_work(tmp_path: Path):
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    backend.project_name = 'snap'
    trace = {'callers': {'cols': ['name', 'hop'], 'groups': [
        {'qn_prefix': 'snap.ui', 'rows': [[f'caller{i}', 1] for i in range(12)]},
    ]}}
    calls = []

    async def failure(tool, arguments):
        calls.append(arguments)
        raise CodeIndexUnavailable('missing')

    backend._run_tool = failure
    result = await backend._locate_callers(trace)
    assert len(calls) == 6
    assert result['locations'] == []
    assert result['locations_unresolved'] is True
    assert result['locations_limited'] is True
    assert result['callers'] == trace['callers']


@pytest.mark.asyncio
@pytest.mark.parametrize('path,lines', [('../escape.ets', '1-1'), ('Caller.ets', '4-2'),
                                       ('Caller.ets', '0-1'), ('Caller.ets', 'bad')])
async def test_invalid_graph_locations_never_become_read_hints(tmp_path: Path, path, lines):
    (tmp_path / 'Caller.ets').write_text('function caller() {}')
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    backend.project_name = 'snap'

    async def search(tool, arguments):
        return {'cols': ['qn', 'file', 'lines'],
                'rows': [[arguments['query'], path, lines]]}

    backend._run_tool = search
    result = await backend._locate_callers({'callers': {'cols': ['name'], 'groups': [
        {'qn_prefix': 'snap', 'rows': [['caller']]},
    ]}})
    assert result['locations'] == []
    assert result['locations_unresolved'] is True


@pytest.mark.asyncio
async def test_import_supplement_requires_exact_outline_preserves_native_and_rejects_stale(
    tmp_path, monkeypatch,
):
    workspace, _, _ = _setup(tmp_path, monkeypatch)
    (workspace / 'Queue.ts').write_text('export function enqueue(key: string) { return key; }')
    (workspace / 'Call.ts').write_text("import {enqueue as sendJob} from './Queue';\n"
                                     'export function confirm() { return sendJob("x"); }')
    backend = CodeIndexBackend(ProjectInspector(workspace))
    mutate = False

    async def run_tool(tool, args):
        if tool == 'index_repository':
            return {'status': 'indexed'}
        if tool == 'get_file_outline':
            return {'file_path': args['file_path'], 'cols': ['name', 'label', 'lines', 'qn'],
                    'rows': [['enqueue', 'Function', '1-1',
                              backend.project_name + '.Queue.enqueue']]}
        assert tool == 'trace_path'
        if mutate:
            (workspace / 'Call.ts').write_text('export function changed() {}')
        return {'callers_total': 0, 'callers': {'groups': []}}

    monkeypatch.setattr(backend, '_run_tool', run_tool)
    try:
        first = await backend.trace('enqueue')
        assert 'import_navigation' not in first['navigation']
        await backend.file_outline('Queue.ts')
        exact = backend.project_name + '.Queue.enqueue'
        simple = await backend.trace('enqueue')
        assert 'import_navigation' not in simple['navigation']
        outbound = await backend.trace(exact, direction='outbound')
        assert 'import_navigation' not in outbound['navigation']
        result = await backend.trace(exact, depth=2)
        native = result['navigation']
        assert native['callers_total'] == 0 and native['locations'] == []
        supplement = native['import_navigation']
        assert supplement['target'] == exact
        assert [r['path'] for r in supplement['locations']] == ['Call.ts']
        assert 'not observed evidence' in result['evidence_boundary']
        # A qualified name seen in multiple outlines has no unambiguous origin.
        await backend.file_outline('Call.ts')
        ambiguous = await backend.trace(exact)
        assert 'import_navigation' not in ambiguous['navigation']
        backend._outline_files.pop('Call.ts')
        mutate = True
        with pytest.raises(CodeIndexUnavailable, match='code_index_stale'):
            await backend.trace(exact)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_supplement_timeout_preserves_resolved_native_locations(tmp_path, monkeypatch):
    workspace, _, _ = _setup(tmp_path, monkeypatch)
    backend = CodeIndexBackend(ProjectInspector(workspace))
    location = {"path": "Caller.ts", "start_line": 2, "end_line": 4}

    async def native(result):
        return {**result, "locations": [location]}

    async def timeout(*args):
        raise TimeoutError

    monkeypatch.setattr(backend, "_locate_callers", native)
    monkeypatch.setattr(backend, "_import_navigation", timeout)
    try:
        result = (await backend.trace("enqueue"))["navigation"]
        assert result["locations"] == [location]
        assert result["import_navigation_error"] == "code_index_import_timeout"
        monkeypatch.setattr(backend, "_locate_callers", timeout)
        result = (await backend.trace("enqueue"))["navigation"]
        assert result["locations"] == []
        assert result["location_error"] == "code_index_location_timeout"
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_large_outline_keeps_callables_and_exact_method_scope(tmp_path, monkeypatch):
    pytest.importorskip("tree_sitter_arkts")
    workspace, _, _ = _setup(tmp_path, monkeypatch)
    (workspace / "Entry.ets").write_text(
        "@Component\nstruct Entry {\n  save() {}\n"
        "  build() { Button('Go').onClick(() => this.save()) }\n}"
    )
    backend = CodeIndexBackend(ProjectInspector(workspace))
    duplicate = False

    async def run_tool(tool, args):
        if tool == "index_repository":
            return {"status": "indexed"}
        if tool == "get_file_outline":
            method = ["save", "Method", "3-3", backend.project_name + ".Entry.Entry.save"]
            fields = [["x", "Field", "1-1", "a" * 900] for _ in range(20)]
            return {"file_path": "Entry.ets", "cols": ["name", "label", "lines", "qn"],
                    "rows": fields + [method] * (2 if duplicate else 1)}
        assert tool == "trace_path"
        return {"callers_total": 0, "callers": {"groups": []}}

    monkeypatch.setattr(backend, "_run_tool", run_tool)
    try:
        nav = (await backend.file_outline("Entry.ets"))["navigation"]
        assert nav["projection"] == "callables_only" and nav["omitted_on_page"] == 20
        exact = nav["rows"][0][-1]
        result = (await backend.trace(exact))["navigation"]
        assert result["callers_total"] == 0 and result["locations"] == []
        assert result["method_navigation"]["locations"][0]["call_line"] == 4
        assert "method_navigation" not in (await backend.trace("save"))["navigation"]
        assert "method_navigation" not in (
            await backend.trace(exact, direction="outbound")
        )["navigation"]
        duplicate = True
        await backend.file_outline("Entry.ets")
        assert "method_navigation" not in (await backend.trace(exact))["navigation"]
    finally:
        await backend.aclose()


async def test_external_static_supplement_matches_exact_outline_only(tmp_path, monkeypatch):
    workspace, _, _ = _setup(tmp_path, monkeypatch)
    (workspace / "Api.ts").write_text("export class Api { static post() {} }")
    (workspace / "Caller.ts").write_text("import {Api} from './Api'; function run(){ Api.post() }")
    backend = CodeIndexBackend(ProjectInspector(workspace))
    lines = "1-1"

    async def run_tool(tool, args):
        if tool == "index_repository":
            return {"status": "indexed"}
        if tool == "get_file_outline":
            return {
                "file_path": "Api.ts", "cols": ["name", "label", "lines", "qn"],
                "rows": [["post", "Method", lines, backend.project_name + ".mod.Api.post"]],
            }
        assert tool == "trace_path"
        return {"callers_total": 0, "callers": {"groups": []}}

    monkeypatch.setattr(backend, "_run_tool", run_tool)
    try:
        qn = (await backend.file_outline("Api.ts"))["navigation"]["rows"][0][-1]
        result = (await backend.trace(qn))["navigation"]
        assert result["callers_total"] == 0 and result["locations"] == []
        (site,) = result["import_navigation"]["locations"]
        assert site["binding"] == "static_method" and site["path"] == "Caller.ts"
        lines = "1-2"
        await backend.file_outline("Api.ts")
        assert "import_navigation" not in (await backend.trace(qn))["navigation"]
    finally:
        await backend.aclose()
