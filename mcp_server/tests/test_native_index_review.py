"""Regression cases found during native-language index review."""

import importlib.util
from pathlib import Path

import pytest

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend

_audit_script_path = Path(__file__).resolve().parents[2] / "scripts/verify_native_navigation.py"
_audit_script_spec = importlib.util.spec_from_file_location(
    "verify_native_navigation", _audit_script_path
)
assert _audit_script_spec and _audit_script_spec.loader
_audit_script = importlib.util.module_from_spec(_audit_script_spec)
_audit_script_spec.loader.exec_module(_audit_script)
source_candidates = _audit_script.source_candidates


def test_java_audit_selector_recognizes_interface_default_methods(tmp_path):
    (tmp_path / "Listener.java").write_text(
        "interface Listener {\n"
        "  default void caller() {\n"
        "    this.target();\n"
        "  }\n"
        "  default void target() {}\n"
        "}\n"
    )
    assert source_candidates(tmp_path, ["Listener.java"]) == [
        {
            "path": "Listener.java",
            "line": 3,
            "caller_hint": "caller",
            "callee": "target",
        }
    ]


@pytest.mark.parametrize("suffix", ["m", "mm"])
async def test_objc_self_reassignment_prevents_direct_owner_binding(tmp_path, monkeypatch, suffix):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    path = f"Screen.{suffix}"
    (tmp_path / path).write_text(
        "@implementation Screen\n"
        "- (instancetype)initWithOther:(id)other { self = other; [self send]; return self; }\n"
        "- (void)send {}\n@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline(path))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"-initWithOther:", "-send"}
        submit = next(row[3] for row in rows if row[0] == "-initWithOther:")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_objc_unnamed_selector_component_is_preserved(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.m").write_text(
        "@implementation Screen\n"
        "- (void)submit { [self send:1 :2]; }\n"
        "- (void)send:(int)first :(int)second {}\n@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.m"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"-submit", "-send::"}
        submit = next(row[3] for row in rows if row[0] == "-submit")
        send = next(row[3] for row in rows if row[0] == "-send::")
        callees = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in callees] == [send]
    finally:
        await backend.aclose()


async def test_swift_callable_property_does_not_bind_overloaded_method(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.swift").write_text(
        "struct Screen {\n"
        " var send: () -> Void = {}\n"
        " func send(_ value: Int) {}\n"
        " func submit() { self.send() }\n}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.swift"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"submit", "send"}
        submit = next(row[3] for row in rows if row[0] == "submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_objcxx_implementation_survives_cpp_syntax(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.mm").write_text(
        "#include <vector>\n"
        "std::vector<int> values;\n"
        "@implementation Screen\n"
        "- (void)submit { [self send]; }\n"
        "- (void)send {}\n@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.mm"))["navigation"]["rows"]
        assert {row[0] for row in rows} == {"-submit", "-send"}
        submit = next(row[3] for row in rows if row[0] == "-submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()


async def test_java_backend_outline_and_trace_are_wired(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Example.java").write_text(
        "final class Example {\n"
        "  void caller() { target(); }\n"
        "  private void target() {}\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        result = await backend.file_outline("Example.java")
        rows = [
            dict(zip(result["navigation"]["cols"], row, strict=True))
            for row in result["navigation"]["rows"]
        ]
        assert {row["name"] for row in rows} == {"caller", "target"}
        caller = next(row["qn"] for row in rows if row["name"] == "caller")
        target = next(row["qn"] for row in rows if row["name"] == "target")
        callees = (await backend.trace(caller, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"] for row in callees] == [target]
    finally:
        await backend.aclose()


async def test_java_anonymous_callback_outline_and_bidirectional_trace(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Example.java").write_text(
        "final class Example {\n"
        "  private void target() {}\n"
        "  Object callback = new Runnable() {\n"
        "    @Override public void run() { target(); }\n"
        "  };\n"
        "}\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        result = await backend.file_outline("Example.java")
        rows = [
            dict(zip(result["navigation"]["cols"], row, strict=True))
            for row in result["navigation"]["rows"]
        ]
        callback = next(row["qn"] for row in rows if row["name"] == "run")
        target = next(row["qn"] for row in rows if row["name"] == "target")
        assert "$Anonymous1" in callback
        outbound = (await backend.trace(callback, direction="outbound"))["navigation"]["callees"]
        inbound = (await backend.trace(target, direction="inbound"))["navigation"]["locations"]
        assert [row["qualified_name"] for row in outbound] == [target]
        assert [row["qualified_name"] for row in inbound] == [callback]
        assert outbound[0]["resolution"] == "lexical_candidate"
    finally:
        await backend.aclose()
