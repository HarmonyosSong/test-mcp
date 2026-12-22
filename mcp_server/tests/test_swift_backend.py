"""Exercise conservative Swift syntax navigation through the backend."""

import pytest

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend


async def test_swift_tree_sitter_indexes_top_level_functions_and_traces_self_calls(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "func send(value: String) { }\n"
        "struct Screen {\n"
        "  func submit() { self.forward() }\n"
        '  func forward() { send(value: "x") }\n}\n'
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outline = await backend.file_outline("Api.swift")
        assert outline["index_coverage"]["swift_grammar"] == "tree-sitter-swift"
        rows = outline["navigation"]["rows"]
        assert {row[0] for row in rows} == {"send", "submit", "forward"}
        submit = next(row[3] for row in rows if row[0] == "submit")
        forward = next(row[3] for row in rows if row[0] == "forward")
        outbound = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in outbound] == [forward]
        inbound = (await backend.trace(forward, direction="inbound"))["navigation"]["locations"]
        assert [(row["name"], row["call_line"], row["binding"]) for row in inbound] == [
            ("submit", 3, "swift_self_candidate")
        ]
    finally:
        await backend.aclose()


@pytest.mark.parametrize("declaration", ["actor Worker", "enum Worker"])
async def test_swift_actor_and_enum_self_calls_are_bidirectional(
    tmp_path, monkeypatch, declaration
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Worker.swift").write_text(
        declaration
        + " {\n"
        "  func submit() { self.send() }\n"
        "  func send() {}\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Worker.swift"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"submit", "send"}
        submit = next(row[3] for row in rows if row[0] == "submit")
        send = next(row[3] for row in rows if row[0] == "send")
        outbound = (await backend.trace(submit, direction="outbound"))["navigation"][
            "callees"
        ]
        inbound = (await backend.trace(send, direction="inbound"))["navigation"][
            "locations"
        ]
        assert [(row["call_line"], row["qualified_name"]) for row in outbound] == [(2, send)]
        assert [(row["call_line"], row["qualified_name"]) for row in inbound] == [(2, submit)]
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "caller",
    [
        "func submit(send: () -> Void) { send() }",
        "func submit() { let send = action; send() }",
        "func submit() { values.forEach { send() } }",
    ],
)
async def test_swift_direct_calls_do_not_cross_shadowed_or_closure_scopes(
    tmp_path, monkeypatch, caller
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text("func send() {}\n" + caller + "\n")
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "source",
    [
        """func send() {}
class Screen {
  func send() {}
  func submit() { send() }
}""",
        """class Base { func send() {} }
class Screen: Base {
  func submit() { self.send() }
}""",
    ],
)
async def test_swift_skips_bare_and_inherited_lookups(tmp_path, monkeypatch, source):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(source)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next((row[3] for row in rows if row[0] == "submit"), None)
        if submit:
            assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        else:
            assert not any(row[0] == "submit" for row in rows)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "source, extra",
    [
        (
            "struct Screen { func send() {}\n func send(_ value: Int) {}\n"
            "func submit() { self.send() } }",
            "",
        ),
        ("struct Screen { static func send() {}\n func submit() { self.send() } }", ""),
        (
            "struct Screen { func send() {}\n func submit() { self.send() } }",
            "extension Screen { func send(_ value: Int) {} }",
        ),
        (
            "struct Screen { func send() {}\n func submit() { self.send() } }",
            "struct Screen { func other() {} }",
        ),
        (
            "struct Screen { func send() {}\n func submit() { self.send() } }\n"
            "#if DEBUG\nfunc debug() {}\n#endif",
            "",
        ),
    ],
)
async def test_swift_self_calls_reject_ambiguous_syntax(tmp_path, monkeypatch, source, extra):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(source)
    if extra:
        (tmp_path / "Extra.swift").write_text(extra)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_swift_explicit_self_calls_inside_closures_are_indexed_as_candidates(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "struct Screen {\n  func submit() { values.forEach { self.send() } }\n  func send() {}\n}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        callees = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [(row["name"], row["binding"]) for row in callees] == [
            ("send", "swift_self_candidate")
        ]
    finally:
        await backend.aclose()


async def test_swift_static_self_calls_and_concrete_outline(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "struct Screen { static func send() {}\n"
        "static func submit() { self.send() } }\n"
        "extension Screen { static func extensionMethod() { self.send() } }\n"
        "protocol Printable { func print() }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"send", "submit", "extensionMethod"}
        submit = next(row[3] for row in rows if row[0] == "submit")
        extension_method = next(row[3] for row in rows if row[0] == "extensionMethod")
        send = next(row[3] for row in rows if row[0] == "send")
        for caller in (submit, extension_method):
            callees = (await backend.trace(caller, direction="outbound"))["navigation"]["callees"]
            assert [row["qualified_name"] for row in callees] == [send]
            assert callees[0]["binding"] == "swift_self_candidate"
    finally:
        await backend.aclose()


async def test_swift_multiple_extensions_and_overloads_skip_ambiguous_self_calls(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "struct Screen { func submit() { self.send() } }\n"
        "extension Screen { func send() {} }\n"
        "extension Screen { func send(_ value: Int) {} }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_swift_qualified_nested_extension_does_not_shadow_root_type(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    source = (
        "struct Screen {\n"
        "  func send() {}\n"
        "  func submit() { self.send() }\n"
        "}\n"
        "enum Other { struct Screen { func send(_ value: Int) {} } }\n"
        "extension Other.Screen { func extra() {} }\n"
    )
    (tmp_path / "Api.swift").write_text(source)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        send = next(row[3] for row in rows if row[0] == "send")
        callees = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in callees] == [send]
    finally:
        await backend.aclose()


async def test_swift_cross_file_extension_self_call_resolves_to_concrete_method(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.swift").write_text("struct Screen { func send() {} }\n")
    (tmp_path / "ScreenExtension.swift").write_text(
        "extension Screen { func submit() { self.send() } }\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("ScreenExtension.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        concrete_rows = (await backend.file_outline("Screen.swift"))["navigation"]["rows"]
        send = next(row[3] for row in concrete_rows if row[0] == "send")
        callees = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in callees] == [send]
        assert callees[0]["binding"] == "swift_self_candidate"
    finally:
        await backend.aclose()


async def test_swift_inherited_owner_returns_same_class_declaration_candidate(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "class Base {}\n"
        "class Screen: Base {\n"
        "  func submit() { self.send() }\n"
        "  func send() {}\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        callees = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [row["name"] for row in callees] == ["send"]
        assert callees[0]["binding"] == "swift_self_candidate"
    finally:
        await backend.aclose()


async def test_swift_incomplete_parse_has_no_navigation_symbols(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "struct Screen { func send() {}\n func submit() { self.send() } }\nfunc broken("
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outline = await backend.file_outline("Api.swift")
        assert outline["navigation"]["rows"] == []
    finally:
        await backend.aclose()


async def test_swift_extension_edges_are_bidirectional_across_files_and_hops(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    for path, source in {
        "Screen.swift": "struct Screen { func send() {} }",
        "Submit.swift": "extension Screen { func submit() { self.send() } }",
        "Run.swift": "extension Screen { func run() { self.submit() } }",
    }.items():
        (tmp_path / path).write_text(source)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        symbols = {}
        for path in ("Screen.swift", "Submit.swift", "Run.swift"):
            rows = (await backend.file_outline(path))["navigation"]["rows"]
            symbols.update({row[0]: row[3] for row in rows})
        inbound = (await backend.trace(symbols["send"], direction="inbound", depth=2))[
            "navigation"
        ]["locations"]
        assert [(row["name"], row["path"], row["hop"]) for row in inbound] == [
            ("submit", "Submit.swift", 1),
            ("run", "Run.swift", 2),
        ]
        outbound = (await backend.trace(symbols["run"], direction="outbound", depth=2))[
            "navigation"
        ]["callees"]
        assert [(row["name"], row["caller_path"], row["hop"]) for row in outbound] == [
            ("submit", "Run.swift", 1),
            ("send", "Submit.swift", 2),
        ]
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "extra",
    [
        "extension Screen { func send(_ value: Int) {} }",
        "extension Screen { var send: () -> Void { { } } }",
        "#if DEBUG\nextension Screen { func send() {} }\n#endif",
        "extension Screen where T: Equatable { func send() {} }",
        "extension Other.Screen { func send() {} }",
        "struct Screen {}",
    ],
)
async def test_swift_extension_competition_in_other_file_blocks_candidate(
    tmp_path, monkeypatch, extra
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Api.swift").write_text(
        "struct Screen { func send() {}\n func submit() { self.send() } }"
    )
    (tmp_path / "Other.swift").write_text(extra)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Api.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_swift_unrelated_files_do_not_exhaust_extension_parse_budget(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    for index in range(90):
        (tmp_path / f"A{index:03}.swift").write_text(
            f"struct Other{index} {{ func helper() {{}} }}"
        )
    (tmp_path / "Screen.swift").write_text(
        "struct Screen { func send() {}\n func submit() { self.send() } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.swift"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "submit")
        nav = (await backend.trace(submit, direction="outbound"))["navigation"]
        assert [r["name"] for r in nav["callees"]] == ["send"]
        assert nav["scan"]["parsed_files"] == 1
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "method, extension",
    [
        ("private func send() {}", "extension Screen"),
        ("func send() {}", "private extension Screen"),
        ("fileprivate func send() {}", "extension Screen"),
    ],
)
async def test_swift_extension_respects_file_private_target(
    tmp_path, monkeypatch, method, extension
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.swift").write_text("struct Screen { func submit() { self.send() } }")
    (tmp_path / "Extra.swift").write_text(f"{extension} {{ {method} }}")
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.swift"))["navigation"]["rows"]
        assert not (await backend.trace(rows[0][3], direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()
