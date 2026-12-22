"""Swift 同源集模块边界与显式实例 receiver 的后端行为测试。"""

import pytest

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend


async def _symbols(backend, path):
    rows = (await backend.file_outline(path))["navigation"]["rows"]
    return {row[0]: row[3] for row in rows}


async def _trace(backend, qn, direction="outbound", depth=1):
    nav = (await backend.trace(qn, direction=direction, depth=depth))["navigation"]
    return nav


def _files(tmp_path, mapping):
    for path, source in mapping.items():
        target = tmp_path / path
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(source)


async def _backend(tmp_path, monkeypatch, mapping):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    _files(tmp_path, mapping)
    return CodeIndexBackend(ProjectInspector(tmp_path))


def _unresolved_reasons(nav):
    return {item["reason"] for item in nav.get("unresolved", [])}


# --- 模块与 import 边界 -------------------------------------------------


async def test_swift_same_source_set_cross_file_receiver_is_bidirectional(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Api/Cell.swift": "public struct Cell { public func write() {} }\n",
            "Use/Page.swift": (
                "import Foundation\n"
                "public struct Page {\n"
                "  public func run(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Api/Cell.swift")
        page = await _symbols(backend, "Use/Page.swift")
        inbound = await _trace(backend, cell["write"], "inbound")
        outbound = await _trace(backend, page["run"], "outbound")
        assert [(r["path"], r["name"], r["binding"]) for r in inbound["locations"]] == [
            ("Use/Page.swift", "run", "swift_instance_receiver")
        ]
        assert inbound["locations"][0]["module_scope"] == "same_source_set_assumption"
        assert inbound["locations"][0]["call_line"] == 3
        assert [r["qualified_name"] for r in outbound["callees"]] == [cell["write"]]
        assert outbound["callees"][0]["binding"] == "swift_instance_receiver"
        assert "dispatch" not in outbound["callees"][0]
    finally:
        await backend.aclose()


async def test_swift_import_does_not_map_external_module_and_unknown_type_unresolved(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "import UIKit\n"
                "struct Page {\n"
                "  func run(_ view: UIView) { view.addSubview(Cell()) }\n"
                "}\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "unknown_receiver_type" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "source, expected_reason",
    [
        (
            "struct Page { func run() { let cell: Foo.Cell = make(); cell.write() } }",
            "module_qualified_type_unresolved",
        ),
        (
            "struct Page { func run() { let cell = make() as! Foo.Cell; cell.write() } }",
            "module_qualified_type_unresolved",
        ),
        (
            "struct Page { func run() { let cell: Missing = make(); cell.write() } }",
            "unknown_receiver_type",
        ),
        (
            "typealias Cell = Other\n"
            "struct Page { func run(_ cell: Cell) { cell.write() } }",
            "unsupported_type_syntax",
        ),
    ],
)
async def test_swift_module_qualified_and_unknown_types_are_unresolved(
    tmp_path, monkeypatch, source, expected_reason
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Page.swift": source,
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert expected_reason in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_explicit_import_conflict_with_local_type_is_module_conflict(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }",
            "Page.swift": (
                "import struct Foo.Cell\n"
                "struct Page { func run(_ cell: Cell) { cell.write() } }"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "module_conflict" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_imported_type_without_local_declaration_is_unresolved(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Page.swift": (
                "import struct Foo.Cell\n"
                "struct Page { func run(_ cell: Cell) { cell.write() } }"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "imported_type_unresolved" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_duplicate_top_level_type_is_module_conflict_and_blocks_both_ways(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "A/Cell.swift": "struct Cell { func write() {} }",
            "B/Cell.swift": "struct Cell { func write() {} }",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "module_conflict" in _unresolved_reasons(outbound)
        for path in ("A/Cell.swift", "B/Cell.swift"):
            symbols = await _symbols(backend, path)
            inbound = await _trace(backend, symbols["write"], "inbound")
            assert inbound["locations"] == []
    finally:
        await backend.aclose()


async def test_swift_duplicate_concrete_and_protocol_or_typealias_same_file_blocks(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\nprotocol Cell {}\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert _unresolved_reasons(outbound) & {
            "module_conflict",
            "unsupported_type_syntax",
        }
    finally:
        await backend.aclose()


async def test_swift_qualified_extension_does_not_create_root_type_candidates(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "struct Cell {\n"
                "  func submit(_ cell: Cell) { cell.write() }\n"
                "  func write() {}\n"
                "}\n"
            ),
            "Other.swift": "extension Other.Cell { func extra() {} }\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, cell["submit"], "outbound")
        assert outbound["callees"] == []
        assert "module_qualified_type_unresolved" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_local_nested_qualified_extension_does_not_block_root_type(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "struct Cell {\n"
                "  func submit(_ cell: Cell) { cell.write() }\n"
                "  func write() {}\n"
                "}\n"
                "enum Other { struct Cell { func write(_ value: Int) {} } }\n"
                "extension Other.Cell { func extra() {} }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, cell["submit"], "outbound")
        assert [r["name"] for r in outbound["callees"]] == ["write"]
    finally:
        await backend.aclose()


# --- receiver 类型证据与作用域 ------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        "let cell: Cell = make(); cell.write()",
        "var cell: Cell = make(); cell.write()",
        "let cell = make() as! Cell; cell.write()",
        "let cell: Cell? = make(); cell?.write()",
        "let cell: Cell! = make(); cell!.write()",
        "let block = { cell.write() }; block()",
    ],
)
async def test_swift_explicit_receiver_evidence_forms_resolve_in_both_directions(
    tmp_path, monkeypatch, body
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": f"struct Page {{ func run(_ cell: Cell) {{ {body} }} }}\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert any(r["name"] == "write" for r in outbound["callees"])
        assert any(r["path"] == "Page.swift" for r in inbound["locations"])
        assert all(
            r["binding"] == "swift_instance_receiver" for r in outbound["callees"]
        )
    finally:
        await backend.aclose()


async def test_swift_property_explicit_type_receiver_resolves(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  var cell: Cell\n"
                "  func run() { cell.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert [r["name"] for r in outbound["callees"]] == ["write"]
        assert any(r["path"] == "Page.swift" for r in inbound["locations"])
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "body, reason",
    [
        (
            "let cell = make(); cell.write()",
            "missing_type_evidence",
        ),
        (
            "let cell = make() as? Cell; cell?.write()",
            "unsupported_type_evidence",
        ),
        (
            "if let cell = value as? Cell { cell.write() }",
            "unsupported_type_evidence",
        ),
        (
            "guard let cell = value as? Cell else { return }; cell.write()",
            "unsupported_type_evidence",
        ),
        (
            "let block = { cell in cell.write() }; block(make())",
            "missing_type_evidence",
        ),
        (
            "if true { let cell = make(); cell.write() }",
            "missing_type_evidence",
        ),
    ],
)
async def test_swift_unsupported_or_shadowed_receiver_evidence_blocks_without_fallback(
    tmp_path, monkeypatch, body, reason
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  func run(cell: Cell, value: Any) {\n"
                f"    {body}\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert reason in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "annotation",
    ["Box<Cell>", "[Cell]", "(Cell, Int)", "() -> Void", "some Writer", "any Writer"],
)
async def test_swift_unsupported_type_syntax_is_rejected(
    tmp_path, monkeypatch, annotation
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Writer.swift": "protocol Writer { func write() }\n",
            "Page.swift": (
                "struct Page { func run(_ cell: " + annotation + ") { cell.write() } }"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "unsupported_type_syntax" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_protocol_receiver_is_unsupported(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Writer.swift": "protocol Writer { func write() }\n",
            "Page.swift": (
                "struct Page { func run(_ writer: Writer) { writer.write() } }"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "protocol_receiver_unsupported" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "body",
    [
        "self.cell.write()",
        "factory().write()",
        "items[0].write()",
        "(value as! Cell).write()",
    ],
)
async def test_swift_unsupported_receiver_shapes_do_not_emit_edges(
    tmp_path, monkeypatch, body
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  var cell: Cell\n"
                "  func run() {\n"
                f"    {body}\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "unsupported_receiver_shape" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_type_name_static_call_does_not_create_instance_edge(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { static func write() {} }\n",
            "Page.swift": "struct Page { func run() { Cell.write() } }\n",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
    finally:
        await backend.aclose()


async def test_swift_local_type_shadows_top_level_type_name(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  func run() {\n"
                "    class Cell {}\n"
                "    let cell: Cell = make()\n"
                "    cell.write()\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert _unresolved_reasons(outbound) & {
            "module_conflict",
            "unsupported_type_syntax",
        }
    finally:
        await backend.aclose()


async def test_swift_unknown_receiver_identifier_is_unresolved(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Page.swift": "struct Page { func run() { unknown.write() } }\n",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "unknown_receiver" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


# --- 成员、可见性、重载与派发 -------------------------------------------


async def test_swift_unknown_or_inherited_member_is_unresolved(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "class Base { func write() {} }\nclass Cell: Base {}\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "unknown_or_inherited_member" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_overloaded_callee_is_ambiguous_but_caller_is_still_scanned(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "struct Cell {\n"
                "  func write() {}\n"
                "  func write(_ value: Int) {}\n"
                "  func other() {}\n"
                "}\n"
            ),
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write(); cell.other() } }"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert [r["name"] for r in outbound["callees"]] == ["other"]
        assert "ambiguous_member" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_callable_property_conflict_is_unresolved(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { var write: () -> Void = {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "property_conflict" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_static_instance_mismatch_is_unresolved(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { static func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "static_instance_mismatch" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "declaration, method, caller, expected_reason",
    [
        (
            "private func write() {}",
            "same",
            "same-owner",
            None,
        ),
        (
            "private func write() {}",
            "same",
            "cross-owner",
            "inaccessible_member",
        ),
        (
            "fileprivate func write() {}",
            "same",
            "cross-file",
            "inaccessible_member",
        ),
    ],
)
async def test_swift_method_effective_visibility_blocks_cross_file_and_scope(
    tmp_path, monkeypatch, declaration, method, caller, expected_reason
):
    mapping = {
        "Cell.swift": f"struct Cell {{ {declaration} }}\n",
    }
    if caller == "same-owner":
        mapping["Cell.swift"] += (
            "extension Cell { func run(_ cell: Cell) { cell.write() } }\n"
        )
        caller_path = "Cell.swift"
    elif caller == "cross-owner":
        mapping["Page.swift"] = (
            "struct Page { func run(_ cell: Cell) { cell.write() } }"
        )
        caller_path = "Page.swift"
    else:
        mapping["Page.swift"] = (
            "struct Page { func run(_ cell: Cell) { cell.write() } }"
        )
        caller_path = "Page.swift"
    backend = await _backend(tmp_path, monkeypatch, mapping)
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, caller_path)
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        if expected_reason is None:
            assert [r["path"] for r in outbound["callees"]] == ["Cell.swift"]
            assert any(r["path"] == caller_path for r in inbound["locations"])
        else:
            assert outbound["callees"] == []
            assert inbound["locations"] == []
            assert expected_reason in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_public_internal_methods_resolve_cross_file(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "struct Cell { internal func internalWrite() {}; public func write() {} }\n"
            ),
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.internalWrite(); cell.write() } }"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert sorted(r["name"] for r in outbound["callees"]) == [
            "internalWrite",
            "write",
        ]
    finally:
        await backend.aclose()


async def test_swift_conditional_compilation_candidate_file_is_blocked(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "#if DEBUG\n"
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
                "#endif\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert inbound["locations"] == []
        assert "conditional_compilation_unsupported" in _unresolved_reasons(
            inbound
        ) or inbound["scan"].get("parse_errors", 0) > 0
    finally:
        await backend.aclose()


@pytest.mark.parametrize("declaration", ["struct Cell", "enum Cell", "actor Cell"])
async def test_swift_value_and_actor_methods_are_deterministic(
    tmp_path, monkeypatch, declaration
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": f"{declaration} {{ func write() {{}} }}\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["name"] == "write"
        assert "dispatch" not in outbound["callees"][0]
        assert "dispatch" not in inbound["locations"][0]
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "declaration, method",
    [
        ("final class Cell", "func write() {}"),
        ("class Cell", "final func write() {}"),
    ],
)
async def test_swift_non_overridable_class_methods_are_deterministic(
    tmp_path, monkeypatch, declaration, method
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": f"{declaration} {{ {method} }}\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["name"] == "write"
        assert "dispatch" not in outbound["callees"][0]
        assert any(row["path"] == "Page.swift" for row in inbound["locations"])
        assert "dispatch" not in inbound["locations"][0]
    finally:
        await backend.aclose()


async def test_swift_private_class_method_same_owner_receiver_is_deterministic(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "class Cell {\n"
                "  private func write() {}\n"
                "  func run(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, cell["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["name"] == "write"
        assert "dispatch" not in outbound["callees"][0]
        assert inbound["locations"][0]["name"] == "run"
    finally:
        await backend.aclose()


async def test_swift_non_final_class_receiver_is_virtual_candidate_both_ways(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "class Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["dispatch"] == "virtual_candidate"
        assert outbound["callees"][0]["resolution"] == "lexical_candidate"
        assert inbound["locations"][0]["dispatch"] == "virtual_candidate"
        assert inbound["locations"][0]["resolution"] == "lexical_candidate"
    finally:
        await backend.aclose()


async def test_swift_overloaded_caller_method_is_still_scanned(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "class Cell { func setMode() {} }\n",
            "Page.swift": (
                "class Page {\n"
                "  func load(_ value: Int) { let cell: Cell = make(); cell.setMode() }\n"
                "  func load(_ name: String) {}\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        inbound = await _trace(backend, cell["setMode"], "inbound")
        assert any(
            row["path"] == "Page.swift" and row["call_line"] == 2
            for row in inbound["locations"]
        )
    finally:
        await backend.aclose()


async def test_swift_existing_self_edges_receive_dispatch_classification(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Struct.swift": (
                "struct Val { func run() { self.write() }; func write() {} }\n"
            ),
            "Class.swift": "class Ref { func run() { self.write() }; func write() {} }\n",
        },
    )
    try:
        val = await _symbols(backend, "Struct.swift")
        ref = await _symbols(backend, "Class.swift")
        struct_out = await _trace(backend, val["run"], "outbound")
        class_out = await _trace(backend, ref["run"], "outbound")
        assert struct_out["callees"][0]["binding"] == "swift_self_candidate"
        assert "dispatch" not in struct_out["callees"][0]
        assert class_out["callees"][0]["binding"] == "swift_self_candidate"
        assert class_out["callees"][0]["dispatch"] == "virtual_candidate"
    finally:
        await backend.aclose()


# --- 共享图、预算与诊断 ---------------------------------------------------


async def test_swift_receiver_and_self_edges_share_two_hop_bidirectional_graph(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "B.swift": (
                "struct B {\n"
                "  func submit() { self.send() }\n"
                "  func send() {}\n"
                "}\n"
            ),
            "A.swift": (
                "struct A {\n"
                "  func run(_ b: B) { b.submit() }\n"
                "}\n"
            ),
        },
    )
    try:
        a = await _symbols(backend, "A.swift")
        b = await _symbols(backend, "B.swift")
        inbound = await _trace(backend, b["send"], "inbound", depth=2)
        outbound = await _trace(backend, a["run"], "outbound", depth=2)
        assert [(r["name"], r["hop"]) for r in inbound["locations"]] == [
            ("submit", 1),
            ("run", 2),
        ]
        assert [(r["name"], r["hop"]) for r in outbound["callees"]] == [
            ("submit", 1),
            ("send", 2),
        ]
    finally:
        await backend.aclose()


async def test_swift_both_direction_matches_separate_directions(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        both_caller = await _trace(backend, page["run"], "both")
        both_callee = await _trace(backend, cell["write"], "both")
        assert both_caller["callees"] == outbound["callees"]
        assert both_caller["locations"] == []
        assert both_callee["locations"] == inbound["locations"]
        assert both_callee["callees"] == []
    finally:
        await backend.aclose()


async def test_swift_unresolved_diagnostics_are_sorted_bounded_and_separate(
    tmp_path, monkeypatch
):
    body = "; ".join(f"x{number}.write()" for number in range(25))
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Page.swift": f"struct Page {{ func run() {{ {body} }} }}\n",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert len(outbound["unresolved"]) == 20
        assert outbound["unresolved_limited"] is True
        lines = [item["call_line"] for item in outbound["unresolved"]]
        assert lines == sorted(lines)
        assert all(item["reason"] == "unknown_receiver" for item in outbound["unresolved"])
    finally:
        await backend.aclose()


async def test_swift_parse_failure_marks_scan_and_emits_no_edge(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write( } }\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert inbound["scan"]["parse_errors"] >= 1
        assert inbound["locations"] == []
    finally:
        await backend.aclose()


async def test_swift_budget_exhaustion_blocks_unparsed_candidate(
    tmp_path, monkeypatch
):
    import harmony_repo_mcp.import_callers as callers

    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "OtherCell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        monkeypatch.setattr(callers, "MAX_FILES", 1)
        await backend.aclose()
        backend = CodeIndexBackend(ProjectInspector(tmp_path))
        cell = await _symbols(backend, "Cell.swift")
        limited = await _trace(backend, cell["write"], "inbound")
        assert limited["scan"]["limited"] is True
        assert limited["locations"] == []
    finally:
        await backend.aclose()


async def test_swift_unrelated_files_do_not_consume_receiver_parse_budget(
    tmp_path, monkeypatch
):
    mapping = {
        f"Noise{number:02}.swift": f"struct Noise{number:02} {{ func helper() {{}} }}\n"
        for number in range(90)
    }
    mapping.update(
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        }
    )
    backend = await _backend(tmp_path, monkeypatch, mapping)
    try:
        cell = await _symbols(backend, "Cell.swift")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert inbound["locations"]
        assert inbound["scan"]["parsed_files"] <= 2
    finally:
        await backend.aclose()


# --- Task 2：词法遮蔽与有效可见性 ---------------------------------------------


def _allowed_line(source):
    return next(
        index
        for index, line in enumerate(source.splitlines(), 1)
        if "// allowed" in line
    )


@pytest.mark.parametrize(
    "source, expected_reason",
    [
        (
            "struct Page {\n"
            "  func run(cell: Cell, others: [Cell]) {\n"
            "    for cell in others {\n"
            "      cell.write() // blocked\n"
            "    }\n"
            "    cell.write() // allowed\n"
            "  }\n"
            "}\n",
            "missing_type_evidence",
        ),
        (
            "struct Page {\n"
            "  func run(cell: Cell) {\n"
            "    do { try f() } catch let cell {\n"
            "      cell.write() // blocked\n"
            "    }\n"
            "    cell.write() // allowed\n"
            "  }\n"
            "}\n",
            "missing_type_evidence",
        ),
    ],
)
async def test_swift_for_and_catch_shadow_bindings_block_without_fallback(
    tmp_path, monkeypatch, source, expected_reason
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": source,
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        allowed = _allowed_line(source)
        assert [r["call_line"] for r in outbound["callees"]] == [allowed]
        assert [r["call_line"] for r in inbound["locations"]] == [allowed]
        assert expected_reason in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "source, expected_reason",
    [
        (
            "struct Page {\n"
            "  func run(cell: Cell, value: Any) {\n"
            "    switch value {\n"
            "    case let cell:\n"
            "      cell.write() // blocked\n"
            "    default:\n"
            "      break\n"
            "    }\n"
            "    cell.write() // allowed\n"
            "  }\n"
            "}\n",
            "missing_type_evidence",
        ),
        (
            "struct Page {\n"
            "  func run(cell: Cell) {\n"
            "    do { try f() } catch let cell as Cell {\n"
            "      cell.write() // blocked\n"
            "    }\n"
            "    cell.write() // allowed\n"
            "  }\n"
            "}\n",
            "unsupported_type_evidence",
        ),
        (
            "struct Page {\n"
            "  func run(cell: Cell, value: Any) {\n"
            "    switch value {\n"
            "    case let cell as Cell:\n"
            "      cell.write() // blocked\n"
            "    default:\n"
            "      break\n"
            "    }\n"
            "    cell.write() // allowed\n"
            "  }\n"
            "}\n",
            "unsupported_type_evidence",
        ),
    ],
)
async def test_swift_catch_and_switch_patterns_block_without_fallback(
    tmp_path, monkeypatch, source, expected_reason
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": source,
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        allowed = _allowed_line(source)
        assert [r["call_line"] for r in outbound["callees"]] == [allowed]
        assert [r["call_line"] for r in inbound["locations"]] == [allowed]
        assert expected_reason in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "capture",
    [
        "[cell = other]",
        "[cell]",
        "[weak cell]",
        "[unowned cell]",
        "[cell = other as! Cell]",
    ],
)
async def test_swift_closure_capture_list_shadows_outer_typed_binding(
    tmp_path, monkeypatch, capture
):
    source = (
        "struct Page {\n"
        "  func run(cell: Cell) {\n"
        f"    let work = {{ {capture} in\n"
        "      cell.write() // blocked\n"
        "    }\n"
        "    work()\n"
        "    cell.write() // allowed\n"
        "  }\n"
        "}\n"
    )
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": source,
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        allowed = _allowed_line(source)
        assert [r["call_line"] for r in outbound["callees"]] == [allowed]
        assert [r["call_line"] for r in inbound["locations"]] == [allowed]
        assert "missing_type_evidence" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_private_type_blocks_cross_file_and_allows_same_file_control(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "private struct Cell {\n"
                "  func write() {}\n"
                "}\n"
                "private func runSame(cell: Cell) {\n"
                "  cell.write()\n"
                "}\n"
            ),
            "Page.swift": (
                "func run(_ cell: Cell) {\n"
                "  cell.write()\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        same = await _symbols(backend, "Cell.swift")
        outbound_same = await _trace(backend, same["runSame"], "outbound")
        outbound_cross = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert [r["name"] for r in outbound_same["callees"]] == ["write"]
        assert [r["path"] for r in inbound["locations"]] == ["Cell.swift"]
        assert outbound_cross["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(outbound_cross)
    finally:
        await backend.aclose()


async def test_swift_fileprivate_type_blocks_cross_file_and_allows_same_file_control(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "fileprivate class Cell {\n"
                "  func write() {}\n"
                "}\n"
                "fileprivate func runSame(cell: Cell) {\n"
                "  cell.write()\n"
                "}\n"
            ),
            "Page.swift": (
                "func run(_ cell: Cell) {\n"
                "  cell.write()\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        same = await _symbols(backend, "Cell.swift")
        outbound_same = await _trace(backend, same["runSame"], "outbound")
        outbound_cross = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound_same["callees"][0]["dispatch"] == "virtual_candidate"
        assert [r["path"] for r in inbound["locations"]] == ["Cell.swift"]
        assert outbound_cross["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(outbound_cross)
    finally:
        await backend.aclose()


async def test_swift_private_extension_members_are_fileprivated_not_typeprivate(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "class Cell {\n"
                "  func runSameOwner(_ cell: Cell) { cell.write() }\n"
                "}\n"
                "private extension Cell {\n"
                "  func write() {}\n"
                "}\n"
                "struct Other {\n"
                "  func runOtherOwner(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound_same_owner = await _trace(backend, cell["runSameOwner"], "outbound")
        outbound_other_owner = await _trace(backend, cell["runOtherOwner"], "outbound")
        outbound_cross = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        for outbound in (outbound_same_owner, outbound_other_owner):
            assert outbound["callees"][0]["name"] == "write"
            assert outbound["callees"][0]["dispatch"] == "virtual_candidate"
        assert {r["path"] for r in inbound["locations"]} == {"Cell.swift"}
        assert outbound_cross["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(outbound_cross)
    finally:
        await backend.aclose()


async def test_swift_fileprivate_extension_blocks_cross_file_allows_same_file_other_owner(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "class Cell {}\n"
                "fileprivate extension Cell {\n"
                "  func write() {}\n"
                "}\n"
                "struct Other {\n"
                "  func run(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound_same = await _trace(backend, cell["run"], "outbound")
        outbound_cross = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound_same["callees"][0]["name"] == "write"
        assert [r["path"] for r in inbound["locations"]] == ["Cell.swift"]
        assert outbound_cross["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(outbound_cross)
    finally:
        await backend.aclose()


async def test_swift_explicit_private_member_in_fileprivate_extension_stays_private(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "struct Cell {\n"
                "  func runSameOwner(_ cell: Cell) { cell.write() }\n"
                "}\n"
                "fileprivate extension Cell {\n"
                "  private func write() {}\n"
                "}\n"
                "struct Other {\n"
                "  func runOtherOwner(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound_same_owner = await _trace(backend, cell["runSameOwner"], "outbound")
        outbound_other_owner = await _trace(backend, cell["runOtherOwner"], "outbound")
        outbound_cross = await _trace(backend, page["run"], "outbound")
        assert outbound_same_owner["callees"][0]["name"] == "write"
        assert outbound_other_owner["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(outbound_other_owner)
        assert outbound_cross["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(outbound_cross)
    finally:
        await backend.aclose()


async def test_swift_explicit_internal_member_overrides_private_extension_default(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "class Cell {}\n"
                "private extension Cell {\n"
                "  internal func write() {}\n"
                "}\n"
            ),
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["name"] == "write"
        assert outbound["callees"][0]["dispatch"] == "virtual_candidate"
        assert any(r["path"] == "Page.swift" for r in inbound["locations"])
    finally:
        await backend.aclose()


async def test_swift_private_property_receiver_respects_effective_visibility(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "struct Cell {\n"
                "  private var helper: Helper\n"
                "  func runSameOwner() { helper.write() }\n"
                "}\n"
            ),
            "Helper.swift": "struct Helper { func write() {} }\n",
            "Ext.swift": (
                "extension Cell {\n"
                "  func runCrossFile() { helper.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        helper = await _symbols(backend, "Helper.swift")
        cell = await _symbols(backend, "Cell.swift")
        ext = await _symbols(backend, "Ext.swift")
        inbound = await _trace(backend, helper["write"], "inbound")
        same = await _trace(backend, cell["runSameOwner"], "outbound")
        cross = await _trace(backend, ext["runCrossFile"], "outbound")
        assert [r["path"] for r in inbound["locations"]] == ["Cell.swift"]
        assert [r["name"] for r in same["callees"]] == ["write"]
        assert cross["callees"] == []
        assert "inaccessible_member" in _unresolved_reasons(cross)
    finally:
        await backend.aclose()


# --- 独立审查发现项回归 ---------------------------------------------------


@pytest.mark.parametrize(
    "body",
    [
        "for (a, cell) in others { cell.write() }",
        "let (a, cell) = pair; cell.write()",
        "let a = 1, cell = 2; cell.write()",
        "do { try f() } catch let (a, cell) { cell.write() }",
        "switch value { case let (a, cell): cell.write(); default: break }",
    ],
)
async def test_swift_composite_pattern_bindings_shadow_without_fallback(
    tmp_path, monkeypatch, body
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  func run(cell: Cell, others: [(Int, Cell)], pair: (Int, Int), value: Any) {\n"
                f"    {body}\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "missing_type_evidence" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "body",
    [
        "while let cell = next() { cell.write() }",
        "while case let cell = value { cell.write() }",
    ],
)
async def test_swift_while_let_shadow_blocks_without_fallback(tmp_path, monkeypatch, body):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  func run(cell: Cell, value: Any, next: () -> Cell?) {\n"
                f"    {body}\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "unsupported_type_evidence" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_enclosing_nested_type_shadows_top_level_type(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Outer {\n"
                "  class Cell { func write() {} }\n"
                "  func run(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert _unresolved_reasons(outbound) & {
            "unsupported_type_syntax",
            "module_conflict",
        }
    finally:
        await backend.aclose()


async def test_swift_local_type_declared_after_call_does_not_shadow(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  func run(cell: Cell) {\n"
                "    cell.write()\n"
                "    struct Cell {}\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert [r["name"] for r in outbound["callees"]] == ["write"]
        assert any(r["path"] == "Page.swift" for r in inbound["locations"])
    finally:
        await backend.aclose()


async def test_swift_cross_file_explicit_import_conflict_is_module_conflict(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Import.swift": "import struct Foo.Cell\n",
            "Use.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Use.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "module_conflict" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_multiple_optional_layers_are_not_supported(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page { func run(_ cell: Cell??) { cell?.write() } }\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "unsupported_type_syntax" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_inner_lambda_parameter_does_not_shadow_outer_closure_call(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "struct Page {\n"
                "  func run(cell: Cell) {\n"
                "    let f = { cell.write(); let g = { cell in cell } }\n"
                "  }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert [r["name"] for r in outbound["callees"]] == ["write"]
        assert any(r["path"] == "Page.swift" for r in inbound["locations"])
        assert "missing_type_evidence" not in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


# --- 审核复核回归：泛型遮蔽、注释候选、class func 派发 -------------------


@pytest.mark.parametrize(
    "page_source",
    [
        "struct Page { func run<Cell: Writer>(_ cell: Cell) { cell.write() } }",
        "struct Page<Cell: Writer> { func run(_ cell: Cell) { cell.write() } }",
    ],
)
async def test_swift_generic_parameter_shadows_top_level_concrete_type(
    tmp_path, monkeypatch, page_source
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "protocol Writer { func write() }\n"
                "struct Cell: Writer { func write() {} }\n"
            ),
            "Page.swift": page_source + "\n",
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "unsupported_type_syntax" in _unresolved_reasons(outbound)
        assert "unsupported_type_syntax" in _unresolved_reasons(inbound)
    finally:
        await backend.aclose()


async def test_swift_generic_shadow_blocks_two_hop_outbound(tmp_path, monkeypatch):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "protocol Writer { func write() }\n"
                "struct Cell: Writer { func write() {} }\n"
            ),
            "Page.swift": (
                "struct Page {\n"
                "  func start() { self.run(make()) }\n"
                "  func run<Cell: Writer>(_ cell: Cell) { cell.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["start"], "outbound", depth=2)
        inbound = await _trace(backend, cell["write"], "inbound", depth=2)
        assert [row["name"] for row in outbound["callees"]] == ["run"]
        assert "write" not in [row["name"] for row in outbound["callees"]]
        assert "unsupported_type_syntax" in _unresolved_reasons(outbound)
        assert inbound["locations"] == []
        assert "unsupported_type_syntax" in _unresolved_reasons(inbound)
    finally:
        await backend.aclose()


async def test_swift_generic_parameter_does_not_block_unrelated_concrete_receiver(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Page.swift": (
                "protocol Writer { func send() }\n"
                "struct Page {\n"
                "  func run<T: Writer>(_ cell: Cell, _ other: T) { cell.write() }\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert [row["qualified_name"] for row in outbound["callees"]] == [cell["write"]]
        assert [(row["path"], row["name"]) for row in inbound["locations"]] == [
            ("Page.swift", "run")
        ]
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "extension_head",
    [
        "extension /* comment */ Cell",
        "extension // comment\nCell",
        "extension Cell",
    ],
)
async def test_swift_commented_extension_competes_bidirectionally(
    tmp_path, monkeypatch, extension_head
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": f"{extension_head} {{ func write() {{}} }}\n",
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "ambiguous_member" in _unresolved_reasons(outbound)
        assert "ambiguous_member" in _unresolved_reasons(inbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "head",
    ["struct /* comment */ Cell", "struct // comment\nCell"],
)
async def test_swift_commented_concrete_declaration_is_scheduled(
    tmp_path, monkeypatch, head
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": f"{head} {{ func write() {{}} }}\n",
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert [row["qualified_name"] for row in outbound["callees"]] == [cell["write"]]
        assert any(row["path"] == "Page.swift" for row in inbound["locations"])
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "head",
    ["protocol /* comment */ Writer", "protocol // comment\nWriter"],
)
async def test_swift_commented_protocol_declaration_is_scheduled(
    tmp_path, monkeypatch, head
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": f"{head} {{ func write() }}\n",
            "Page.swift": (
                "struct Page { func run(_ writer: Writer) { writer.write() } }\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "protocol_receiver_unsupported" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "head",
    ["typealias /* comment */ Cell = Int", "typealias // comment\nCell = Int"],
)
async def test_swift_commented_typealias_declaration_is_scheduled(
    tmp_path, monkeypatch, head
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": f"{head}\n",
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "unsupported_type_syntax" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "import_line, expected_reason",
    [
        ("import /* comment */ struct Foo.Cell", "imported_type_unresolved"),
        ("import // comment\nstruct Foo.Cell", "imported_type_unresolved"),
    ],
)
async def test_swift_commented_explicit_import_is_scheduled(
    tmp_path, monkeypatch, import_line, expected_reason
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Import.swift": import_line + "\n",
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert expected_reason in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_commented_explicit_import_conflicts_with_local_type(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write() {} }\n",
            "Import.swift": "import /* comment */ struct Foo.Cell\n",
            "Use.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Use.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "module_conflict" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


async def test_swift_overridable_class_func_self_call_is_virtual_candidate(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": (
                "class Cell {\n"
                "  class func write() {}\n"
                "  class func run() { self.write() }\n"
                "}\n"
            ),
            "Child.swift": (
                "class Child: Cell {\n"
                "  override class func write() {}\n"
                "}\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, cell["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["name"] == "write"
        assert outbound["callees"][0]["resolution"] == "lexical_candidate"
        assert outbound["callees"][0]["dispatch"] == "virtual_candidate"
        assert inbound["locations"][0]["name"] == "run"
        assert inbound["locations"][0]["resolution"] == "lexical_candidate"
        assert inbound["locations"][0]["dispatch"] == "virtual_candidate"
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "source",
    [
        "class Cell { static func write() {}\n static func run() { self.write() } }",
        "class Cell { final class func write() {}\n class func run() { self.write() } }",
        "final class Cell { class func write() {}\n class func run() { self.write() } }",
    ],
)
async def test_swift_non_overridable_class_func_self_call_is_deterministic(
    tmp_path, monkeypatch, source
):
    backend = await _backend(tmp_path, monkeypatch, {"Cell.swift": source + "\n"})
    try:
        cell = await _symbols(backend, "Cell.swift")
        outbound = await _trace(backend, cell["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"][0]["name"] == "write"
        assert "dispatch" not in outbound["callees"][0]
        assert "resolution" not in outbound["callees"][0]
        assert inbound["locations"][0]["name"] == "run"
        assert "dispatch" not in inbound["locations"][0]
    finally:
        await backend.aclose()


async def test_swift_class_func_instance_receiver_remains_mismatch(
    tmp_path, monkeypatch
):
    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "class Cell { class func write() {} }\n",
            "Page.swift": "struct Page { func run(_ cell: Cell) { cell.write() } }\n",
        },
    )
    try:
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        assert outbound["callees"] == []
        assert "static_instance_mismatch" in _unresolved_reasons(outbound)
    finally:
        await backend.aclose()


# --- 第二轮审核回归：字符串字面量里的注释标记不得吞掉后续 extension -------


@pytest.mark.parametrize(
    "prefix",
    [
        'let text = #" " /* "#\n',
        'let text = ##" " /* "##\n',
        'let text = #" // /* "#\n',
        'let text = #"""\n" /* // "\n"""#\n',
        'let text = ##"""\n" /* "\n"""##\n',
        'let text = #"""\n""" /*\n"""#\n',
        'let text = "\\" /*"\n',
        '// " /*\n',
        "/* outer /* inner */ comment */\n",
    ],
)
async def test_swift_string_and_comment_boundaries_preserve_extension_candidate(
    tmp_path, monkeypatch, prefix
):
    from harmony_repo_mcp.swift_index import _strip_swift_comments

    extension_source = prefix + "extension Cell { func write() {} }\n"
    masked = _strip_swift_comments(extension_source.encode()).decode()
    assert "extension Cell { func write() {} }" in masked

    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": extension_source,
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "ambiguous_member" in _unresolved_reasons(outbound)
        assert "ambiguous_member" in _unresolved_reasons(inbound)
        assert outbound["scan"]["limited"] is False
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "prefix",
    [
        'let text = "\\(String(" /*"))"\n',
        'let text = "\\(String("hello"))"\n',
        'let text = #"\\#(String(" /*"))"#\n',
        'let text = """\n\\(String(" /*"))\n"""\n',
        'let text = #"""\n\\#(String(" /*"))\n"""#\n',
        'let text = "\\(String("\\(String(" /*"))"))"\n',
    ],
)
async def test_swift_interpolation_nested_string_boundaries_preserve_extension_candidate(
    tmp_path, monkeypatch, prefix
):
    from harmony_repo_mcp.swift_index import _strip_swift_comments

    extension_source = prefix + "extension Cell { func write() {} }\n"
    masked = _strip_swift_comments(extension_source.encode()).decode()
    assert "extension Cell { func write() {} }" in masked

    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": extension_source,
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "ambiguous_member" in _unresolved_reasons(outbound)
        assert "ambiguous_member" in _unresolved_reasons(inbound)
        assert outbound["scan"]["limited"] is False
    finally:
        await backend.aclose()


@pytest.mark.parametrize(
    "prefix",
    [
        "let pattern = #/ /* /#\n",
        "let pattern = #/ // /#\n",
        'let pattern = #/ " /* /#\n',
        "let pattern = #/ \\/# /* /#\n",
        "let pattern = #/\n /*\n/#\n",
    ],
)
async def test_swift_regex_literal_comment_markers_preserve_extension_candidate(
    tmp_path, monkeypatch, prefix
):
    from harmony_repo_mcp.swift_index import _strip_swift_comments

    extension_source = prefix + "extension Cell { func write() {} }\n"
    masked = _strip_swift_comments(extension_source.encode()).decode()
    assert "extension Cell { func write() {} }" in masked

    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": extension_source,
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "ambiguous_member" in _unresolved_reasons(outbound)
        assert "ambiguous_member" in _unresolved_reasons(inbound)
        assert outbound["scan"]["limited"] is False
    finally:
        await backend.aclose()


async def test_swift_double_hash_regex_candidate_is_preserved_and_ast_error_rejects(
    tmp_path, monkeypatch
):
    from harmony_repo_mcp.swift_index import _strip_swift_comments

    extension_source = (
        "let pattern = ##/ /* /##\n"
        "extension Cell { func write() {} }\n"
    )
    masked = _strip_swift_comments(extension_source.encode()).decode()
    assert "extension Cell { func write() {} }" in masked

    backend = await _backend(
        tmp_path,
        monkeypatch,
        {
            "Cell.swift": "struct Cell { func write(_ value: Int) {} }\n",
            "Ext.swift": extension_source,
            "Page.swift": (
                "struct Page { func run(_ cell: Cell) { cell.write() } }\n"
            ),
        },
    )
    try:
        cell = await _symbols(backend, "Cell.swift")
        page = await _symbols(backend, "Page.swift")
        outbound = await _trace(backend, page["run"], "outbound")
        inbound = await _trace(backend, cell["write"], "inbound")
        assert outbound["callees"] == []
        assert inbound["locations"] == []
        assert "unknown_receiver_type" in _unresolved_reasons(outbound)
        assert outbound["scan"]["parse_errors"] >= 1
    finally:
        await backend.aclose()
