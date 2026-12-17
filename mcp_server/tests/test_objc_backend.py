"""Exercise conservative Objective-C navigation through the builtin backend."""

import pytest

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend


@pytest.mark.asyncio
async def test_objc_full_selector_and_method_kind_are_resolved(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.m").write_text(
        "@implementation Screen\n"
        '- (void)submit { [self send:1 foo:@"x"]; }\n'
        "- (void)send:(int)value foo:(id)name {}\n"
        "- (void)send:(int)value {}\n"
        "+ (void)refresh { [self staticSend]; }\n"
        "+ (void)staticSend {}\n"
        "- (void)staticSend {}\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outline = await backend.file_outline("Screen.m")
        assert outline["index_coverage"]["objc_grammar"] == "tree-sitter-objc"
        rows = outline["navigation"]["rows"]
        assert {row[0] for row in rows} == {
            "-submit",
            "-send:foo:",
            "-send:",
            "+refresh",
            "+staticSend",
            "-staticSend",
        }
        submit = next(row[3] for row in rows if row[0] == "-submit")
        refresh = next(row[3] for row in rows if row[0] == "+refresh")
        outbound = (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
        assert [row["qualified_name"].rsplit(".", 1)[-1] for row in outbound] == ["-send:foo:"]
        class_outbound = (await backend.trace(refresh, direction="outbound"))["navigation"][
            "callees"
        ]
        assert [row["qualified_name"].rsplit(".", 1)[-1] for row in class_outbound] == [
            "+staticSend"
        ]
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_calls_survive_normal_preprocessor_directives(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.m").write_text(
        '#import "Screen.h"\n'
        "#define SCREEN_TRACE 1\n"
        "@implementation Screen\n"
        "- (void)submit { [self send]; }\n"
        "- (void)send {}\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.m"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "-submit")
        send = next(row[3] for row in rows if row[0] == "-send")
        outbound = (await backend.trace(submit, direction="outbound"))["navigation"][
            "callees"
        ]
        inbound = (await backend.trace(send, direction="inbound"))["navigation"][
            "locations"
        ]
        assert [(row["call_line"], row["qualified_name"].rsplit(".", 1)[-1])
                for row in outbound] == [(4, "-send")]
        assert [(row["call_line"], row["name"]) for row in inbound] == [(4, "-submit")]
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_duplicate_implementation_suppresses_edges(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Screen.m").write_text(
        "@implementation Screen\n- (void)submit { [self send]; }\n- (void)send {}\n@end\n"
        "@implementation Screen (Extras)\n- (void)other {}\n@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Screen.m"))["navigation"]["rows"]
        submit = next(row[3] for row in rows if row[0] == "-submit")
        assert not (await backend.trace(submit, direction="outbound"))["navigation"]["callees"]
    finally:
        await backend.aclose()
