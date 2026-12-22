"""Exercise Kotlin navigation across the real MCP and snapshot cache boundaries."""

import pytest
from fastmcp import Client

from harmony_repo_mcp import ProjectInspector, create_mcp_server
from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable


@pytest.mark.parametrize("import_line, receiver", [
    ("import api.Sink", "Sink"),
    ("import api.Sink as Destination", "Destination"),
    ("", "Sink"),
])
async def test_kotlin_singleton_object_calls_in_both_directions(
    tmp_path, monkeypatch, import_line, receiver
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.kt").write_text(
        "package api\nobject Sink {\n fun write(value: String) = value\n}\n"
    )
    (tmp_path / "Page.kt").write_text(
        f"package {'app' if import_line else 'api'}\n{import_line}\n"
        f'fun submit() {{ {receiver}.write("ids") }}\n'
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await backend.file_outline("Sink.kt"))["navigation"]["rows"][0][3]
        caller = (await backend.file_outline("Page.kt"))["navigation"]["rows"][0][3]
        inbound = (await backend.trace(target))["navigation"]["locations"]
        assert [(row["path"], row["call_line"], row["binding"]) for row in inbound] == [
            ("Page.kt", 3, "kotlin_direct")
        ]
        assert inbound[0]["call_byte_column"] == len("fun submit() { ") + 1
        if import_line:
            assert inbound[0]["import_line"] == 2
            assert inbound[0]["imported"] == "api.Sink"
        outgoing = (await backend.trace(caller, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in outgoing] == [target]
    finally:
        await backend.aclose()


async def test_kotlin_star_import_resolves_unique_top_level_call_in_both_directions(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "ViewApi.kt").write_text(
        "package api.ext.view\nfun render() {}\n"
    )
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.ext.view.*\nfun show() { render() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await backend.file_outline("ViewApi.kt"))["navigation"]["rows"][0][3]
        caller = (await backend.file_outline("Page.kt"))["navigation"]["rows"][0][3]
        inbound = (await backend.trace(target))["navigation"]["locations"]
        assert [(row["path"], row["call_line"], row["imported"], row["import_line"])
                for row in inbound] == [
            ("Page.kt", 3, "api.ext.view.*", 2)
        ]
        outbound = (await backend.trace(caller, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in outbound] == [target]
    finally:
        await backend.aclose()


async def test_kotlin_star_import_resolves_unique_object_member(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "ViewApi.kt").write_text(
        "package api.ext.view\nobject Sink {\n fun render() {}\n}\n"
    )
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.ext.view.*\nfun show() { Sink.render() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outline = await backend.file_outline("ViewApi.kt")
        target = next(row[3] for row in outline["navigation"]["rows"] if row[0] == "render")
        inbound = (await backend.trace(target))["navigation"]["locations"]
        assert [(row["path"], row["name"], row["imported"])
                for row in inbound] == [("Page.kt", "show", "api.ext.view.*")]
    finally:
        await backend.aclose()


async def test_kotlin_star_import_rejects_competing_objects(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    for package in ("first.view", "second.view"):
        directory = tmp_path / package.replace(".", "_")
        directory.mkdir()
        (directory / "Sink.kt").write_text(
            f"package {package}\nobject Sink {{\n fun render() {{}}\n}}\n"
        )
    (tmp_path / "Page.kt").write_text(
        "package app\nimport first.view.*\nimport second.view.*\n"
        "fun show() { Sink.render() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = next(
            row[3]
            for row in (await backend.file_outline("first_view/Sink.kt"))["navigation"]["rows"]
            if row[0] == "render"
        )
        assert not (await backend.trace(target))["navigation"]["locations"]
    finally:
        await backend.aclose()


@pytest.mark.parametrize("imports, competing_source", [
    (
        "import first.view.*\nimport second.view.*\n",
        "package second.view\nfun render() {}\n",
    ),
    (
        "import first.view.*\n",
        "package first.view\nfun render(value: Int) {}\n",
    ),
])
async def test_kotlin_star_import_rejects_competing_package_declarations(
    tmp_path, monkeypatch, imports, competing_source
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "First.kt").write_text("package first.view\nfun render() {}\n")
    (tmp_path / "Competitor.kt").write_text(competing_source)
    (tmp_path / "Page.kt").write_text(
        "package app\n" + imports + "fun show() { render() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Page.kt"))["navigation"]["rows"]
        show = next(row[3] for row in rows if row[0] == "show")
        assert not (await backend.trace(show, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_kotlin_star_import_preserves_same_package_precedence(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Imported.kt").write_text("package api.view\nfun render() {}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.view.*\nfun render() {}\nfun show() { render() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await backend.file_outline("Imported.kt"))["navigation"]["rows"][0][3]
        assert not (await backend.trace(target))["navigation"]["locations"]
    finally:
        await backend.aclose()


async def test_kotlin_star_import_candidate_precedes_unrelated_files_within_budget(
    tmp_path, monkeypatch
):
    from harmony_repo_mcp.builtin_index import BuiltinIndex

    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    contents = {
        f"noise/N{number:04}.kt": f"package noise{number}\nfun noise{number}() {{}}\n".encode()
        for number in range(1180)
    }
    contents["z/Api.kt"] = b"package api.ext.view\nfun render() {}\n"
    contents["z/Page.kt"] = (
        b"package app\nimport api.ext.view.*\nfun show() { render() }\n"
    )
    index = BuiltinIndex("project")
    outline = await index.discover(contents, {"file_path": "z/Api.kt", "limit": 6}, 10000)
    target = next(row[3] for row in outline["rows"] if row[0] == "render")
    result = await index.trace(contents, {
        "function_name": target, "direction": "inbound", "depth": 1, "limit": 6,
    })
    assert [(row["path"], row["name"]) for row in result["locations"]] == [("z/Page.kt", "show")]
    assert result["scan"]["parsed_files"] == 64
    assert result["scan"]["limited"]
    page_outline = await index.discover(
        contents, {"file_path": "z/Page.kt", "limit": 6}, 10000
    )
    show = next(row[3] for row in page_outline["rows"] if row[0] == "show")
    outbound = await index.trace(contents, {
        "function_name": show, "direction": "outbound", "depth": 1, "limit": 6,
    })
    assert [(row["path"], row["name"]) for row in outbound["callees"]] == [
        ("z/Api.kt", "render")
    ]
    assert outbound["scan"]["parsed_files"] == 64
    assert outbound["scan"]["limited"]


@pytest.mark.parametrize("declaration, caller", [
    ("object Sink {\n private fun write() {}\n}\n", "fun submit() { Sink.write() }"),
    ("private object Sink {\n fun write() {}\n}\n", "fun submit() { Sink.write() }"),
    ("class Sink {\n fun write() {}\n}\n", "fun submit() { Sink.write() }"),
    ("object Sink {\n fun write() {}\n fun write(v: Int) {}\n}\n", "fun submit() { Sink.write() }"),
    ("object Sink {\n fun write() {}\n}\n", "fun submit(Sink: Any) { Sink.write() }"),
    ("object Sink {\n fun write() {}\n}\n", "fun submit() { val Sink = other; Sink.write() }"),
    ("object Sink {\n fun write() {}\n}\n",
     "class Page(val Sink: Any) {\n fun submit() { Sink.write() }\n}"),
    ("object Sink {\n fun write() {}\n}\n",
     "class Page : Base() {\n fun submit() { Sink.write() }\n}"),
    ("object Sink {\n fun write() {}\n}\n",
     "class Page {\n object Sink {}\n fun submit() { Sink.write() }\n}"),
    ("object Sink {\n fun write() {}\n}\n", "fun submit() { with(other) { Sink.write() } }"),
])
async def test_kotlin_singleton_object_rejects_uncertain_receivers(
    tmp_path, monkeypatch, declaration, caller
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.kt").write_text("package api\n" + declaration)
    (tmp_path / "Page.kt").write_text("package app\nimport api.Sink\n" + caller + "\n")
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Page.kt"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


@pytest.mark.parametrize("shadow", [
    ("typealias Sink = Other\n", "api/Alias.kt"),
    ("val Sink = Any()\n", "app/Shadow.kt"),
])
async def test_kotlin_singleton_object_respects_package_classifier_and_property_shadows(
    tmp_path, monkeypatch, shadow
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    source, path = shadow
    (tmp_path / "api").mkdir()
    (tmp_path / "app").mkdir()
    (tmp_path / "api/Sink.kt").write_text(
        "package api\nobject Sink { fun write() {} }\n"
    )
    package = "api" if path.startswith("api/") else "app"
    (tmp_path / path).write_text("package " + package + "\n" + source)
    (tmp_path / "app/Page.kt").write_text(
        "package app\nimport api.Sink\nfun submit() { Sink.write() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("app/Page.kt"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_same_package_caller_precedes_unrelated_lexical_matches(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.kt").write_text("package service\nfun send() {}\n")
    for number in range(70):
        (tmp_path / f"Noise{number:02}.kt").write_text(
            f"package noise{number}\nfun run() {{ send() }}\n"
        )
    (tmp_path / "ZCaller.kt").write_text(
        "package service\nfun submit() { send() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await backend.file_outline("Api.kt"))["navigation"]["rows"][0][3]
        navigation = (await backend.trace(target))["navigation"]
        assert [row["path"] for row in navigation["locations"]] == ["ZCaller.kt"]
        assert navigation["scan"]["parsed_files"] <= 64
    finally:
        await backend.aclose()


@pytest.fixture
def kotlin_backend(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.kt").write_text("package service\nfun send(value: String) {}\n")
    for number in range(8):
        (tmp_path / f"Page{number}.kt").write_text(
            f'import service.send\nfun submit{number}() {{ send("page{number}") }}\n'
        )
    return CodeIndexBackend(ProjectInspector(tmp_path))


async def test_kotlin_preferred_caller_pagination_and_snapshot_invalidation(
    kotlin_backend, tmp_path
):
    backend = kotlin_backend
    try:
        outline = await backend.file_outline("Api.kt")
        assert outline["index_coverage"]["eligible_files"] == 9
        assert outline["index_coverage"]["kotlin_grammar"] == "tree-sitter-kotlin"
        target = outline["navigation"]["rows"][0][3]
        options = {"limit": 2, "preferred_caller": "Page7.kt"}
        page = await backend.trace(target, **options)
        first = page
        seen = []
        while True:
            nav = page["navigation"]
            seen.extend(row["path"] for row in nav["locations"])
            cursor = nav["caller_page"].get("next_cursor")
            if not cursor:
                break
            page = await backend.trace(target, caller_cursor=cursor, **options)
            assert page["snapshot_id"] == outline["snapshot_id"]
        assert seen[0] == "Page7.kt"
        assert len(seen) == len(set(seen)) == 8
        assert await backend.trace(target, **options) == first
        (tmp_path / "Page7.kt").write_text("fun changed() {}\n")
        with pytest.raises(CodeIndexUnavailable, match="stale"):
            await backend.trace(target, **options)
    finally:
        await backend.aclose()


async def test_real_mcp_kotlin_navigation_requires_separate_source_read(kotlin_backend, tmp_path):
    async with Client(create_mcp_server(tmp_path)) as client:
        outline = (await client.call_tool(
            "get_code_outline", {"relative_path": "Api.kt"}
        )).structured_content
        assert "not observed evidence" in outline["evidence_boundary"]
        target = outline["navigation"]["rows"][0][3]
        trace = (await client.call_tool("trace_code_path", {
            "function_name": target, "preferred_caller": "Page7.kt", "limit": 2,
        })).structured_content
        site = trace["navigation"]["locations"][0]
        assert site["path"] == "Page7.kt"
        source = (await client.call_tool("read_project_file", {
            "relative_path": site["path"], "start_line": site["call_line"],
            "end_line": site["call_line"],
        })).structured_content
        assert 'send("page7")' in source["content"]
        assert source["path"] == site["path"]


async def test_kotlin_outline_includes_companion_object_functions(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Symbols.kt").write_text(
        "package demo\n"
        "class Symbols {\n"
        " companion object {\n"
        "  fun label(): String = \"$\"\n"
        "  fun render(\n"
        "   value: String\n"
        "  ): String = value\n"
        " }\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Symbols.kt"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"label", "render"}
    finally:
        await backend.aclose()


async def test_kotlin_outbound_trace_resolves_bare_companion_sibling_calls(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Symbols.kt").write_text(
        "package demo\n"
        "class Symbols {\n"
        " companion object {\n"
        "  fun label() {}\n"
        "  fun render() {\n"
        "   val first = label()\n"
        "   val second = label()\n"
        "  }\n"
        " }\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Symbols.kt"))["navigation"]["rows"]
        assert "render" in {row[0] for row in rows}
        render = next(row[3] for row in rows if row[0] == "render")
        label = next(row[3] for row in rows if row[0] == "label")
        outgoing = (await backend.trace(render, direction="outbound"))["navigation"]["callees"]
        assert [(row["call_line"], row["qualified_name"]) for row in outgoing] == [
            (6, label),
            (7, label),
        ]
    finally:
        await backend.aclose()


async def test_kotlin_outbound_trace_resolves_typed_companion_instance_chain(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Location.kt").write_text(
        "package api\n"
        "class Other\n"
        "class Location {\n"
        " companion object {\n"
        "  val instance: Location by lazy { Location() }\n"
        "  val other: Other by lazy { Other() }\n"
        "  private val hidden: Location by lazy { Location() }\n"
        " }\n"
        " fun get() {}\n"
        " fun refreshOwn() {\n"
        "  Location.hidden.get()\n"
        " }\n"
        "}\n"
    )
    (tmp_path / "Page.kt").write_text(
        "package app\n"
        "import api.Location\n"
        "fun refresh() {\n"
        " Location.instance.get()\n"
        " Location.other.get()\n"
        " Location.hidden.get()\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        location_rows = (await backend.file_outline("Location.kt"))["navigation"]["rows"]
        get = next(row[3] for row in location_rows if row[0] == "get")
        page_rows = (await backend.file_outline("Page.kt"))["navigation"]["rows"]
        refresh = next(row[3] for row in page_rows if row[0] == "refresh")
        outgoing = (await backend.trace(refresh, direction="outbound"))["navigation"]["callees"]
        assert [(row["call_line"], row["qualified_name"]) for row in outgoing] == [(4, get)]
        own = next(row[3] for row in location_rows if row[0] == "refreshOwn")
        own_outgoing = (await backend.trace(own, direction="outbound"))["navigation"]["callees"]
        assert [(row["call_line"], row["qualified_name"]) for row in own_outgoing] == [(11, get)]
    finally:
        await backend.aclose()


async def test_kotlin_script_cross_file_calls_and_shadowed_negative(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.kts").write_text("fun write() {}\n")
    (tmp_path / "Page.kts").write_text(
        "fun refresh() { write() }\n"
        "fun shadowed(write: () -> Unit) { write() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        api_rows = (await backend.file_outline("Api.kts"))["navigation"]["rows"]
        write = next(row[3] for row in api_rows if row[0] == "write")
        page_rows = (await backend.file_outline("Page.kts"))["navigation"]["rows"]
        refresh = next(row[3] for row in page_rows if row[0] == "refresh")
        shadowed = next(row[3] for row in page_rows if row[0] == "shadowed")
        outbound = (await backend.trace(refresh, direction="outbound"))["navigation"][
            "callees"
        ]
        inbound = (await backend.trace(write, direction="inbound"))["navigation"][
            "locations"
        ]
        assert [(row["call_line"], row["qualified_name"]) for row in outbound] == [(1, write)]
        assert [(row["call_line"], row["qualified_name"]) for row in inbound] == [(1, refresh)]
        assert not (await backend.trace(shadowed, direction="outbound"))["navigation"][
            "callees"
        ]
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "source,call_line",
    [
        ("interface Worker {\n fun submit() { target() }\n fun target() {}\n}\n", 2),
        ("enum class Worker {\n A;\n fun submit() { target() }\n fun target() {}\n}\n", 3),
    ],
)
async def test_kotlin_interface_and_enum_sibling_calls(
    tmp_path, monkeypatch, source, call_line
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Worker.kt").write_text(source)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Worker.kt"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"submit", "target"}
        submit = next(row[3] for row in rows if row[0] == "submit")
        target = next(row[3] for row in rows if row[0] == "target")
        outbound = (await backend.trace(submit, direction="outbound"))["navigation"][
            "callees"
        ]
        assert [(row["call_line"], row["qualified_name"]) for row in outbound] == [
            (call_line, target)
        ]
    finally:
        await backend.aclose()
