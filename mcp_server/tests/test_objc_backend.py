"""Exercise conservative Objective-C navigation through the builtin backend."""

import pytest

from harmony_repo_mcp import ProjectInspector, import_callers
from harmony_repo_mcp.code_index import CodeIndexBackend


async def _class_message_edges(backend, caller_name="+refresh"):
    """同时取得类消息双向边，防止负例只验证单一方向。"""
    sink_rows = (await backend.file_outline("Sink.m"))["navigation"]["rows"]
    write = next(row[3] for row in sink_rows if row[0] == "+write")
    page_rows = (await backend.file_outline("Page.m"))["navigation"]["rows"]
    refresh = next(row[3] for row in page_rows if row[0] == caller_name)
    outbound = (await backend.trace(refresh, direction="outbound"))["navigation"][
        "callees"
    ]
    inbound = (await backend.trace(write, direction="inbound"))["navigation"]["locations"]
    return outbound, inbound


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


@pytest.mark.asyncio
async def test_objcpp_cross_file_class_message_resolves_class_selector(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.mm").write_text(
        "@implementation Sink\n"
        "+ (void)write {}\n"
        "- (void)write {}\n"
        "@end\n"
    )
    (tmp_path / "Page.mm").write_text(
        "@implementation Page\n"
        "+ (void)refresh { [Sink write]; }\n"
        "+ (void)shadowed { id Sink = self; [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        sink_rows = (await backend.file_outline("Sink.mm"))["navigation"]["rows"]
        write = next(row[3] for row in sink_rows if row[0] == "+write")
        page_rows = (await backend.file_outline("Page.mm"))["navigation"]["rows"]
        refresh = next(row[3] for row in page_rows if row[0] == "+refresh")
        outbound = (await backend.trace(refresh, direction="outbound"))["navigation"][
            "callees"
        ]
        inbound = (await backend.trace(write, direction="inbound"))["navigation"][
            "locations"
        ]
        assert [(row["call_line"], row["qualified_name"]) for row in outbound] == [(2, write)]
        assert [(row["call_line"], row["qualified_name"]) for row in inbound] == [(2, refresh)]
        shadowed = next(row[3] for row in page_rows if row[0] == "+shadowed")
        assert not (await backend.trace(shadowed, direction="outbound"))["navigation"][
            "callees"
        ]
    finally:
        await backend.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("location", ["same_file", "cross_file"])
@pytest.mark.parametrize("competed_owner", ["caller", "callee"])
@pytest.mark.parametrize("competition", ["category", "duplicate"])
async def test_objc_class_message_rejects_competing_ast_implementations(
    tmp_path, monkeypatch, location, competed_owner, competition
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    owner = "Page" if competed_owner == "caller" else "Sink"
    category = " (Extras)" if competition == "category" else ""
    competing = f"@implementation {owner}{category}\n+ (void)extra {{}}\n@end\n"
    sink = "@implementation Sink\n+ (void)write {}\n@end\n"
    page = "@implementation Page\n+ (void)refresh { [Sink write]; }\n@end\n"
    if location == "same_file":
        if competed_owner == "caller":
            page += competing
        else:
            sink += competing
    else:
        (tmp_path / "Duplicate.m").write_text(competing)
    (tmp_path / "Sink.m").write_text(sink)
    (tmp_path / "Page.m").write_text(page)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend)
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_file_scope_receiver_shadow(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.m").write_text(
        "id Sink;\n"
        "@implementation Page\n"
        "+ (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        rows = (await backend.file_outline("Page.m"))["navigation"]["rows"]
        refresh = next(row[3] for row in rows if row[0] == "+refresh")
        assert not (await backend.trace(refresh, direction="outbound"))["navigation"][
            "callees"
        ]
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_parameter_receiver_shadow(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.m").write_text(
        "@implementation Page\n"
        "+ (void)refresh:(id)Sink { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="+refresh:")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_instance_variable_receiver_shadow(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.m").write_text(
        "@interface Page : NSObject {\n"
        "    id Sink;\n"
        "}\n"
        "@end\n"
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_superclass_instance_variable_receiver_shadow(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.m").write_text(
        "@interface Base : NSObject {\n"
        "@protected\n"
        "    id Sink;\n"
        "}\n"
        "@end\n"
        "@interface Page : Base\n"
        "@end\n"
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_imported_header_instance_variable_receiver_shadow(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.h").write_text(
        "@interface Page : NSObject {\n"
        "    id Sink;\n"
        "}\n"
        "@end\n"
    )
    (tmp_path / "Page.m").write_text(
        '#import "Page.h"\n'
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "header",
    [
        pytest.param(
            "#ifndef PAGE_H\n"
            "#define PAGE_H\n"
            "@interface Page { id Sink; }\n"
            "@end\n"
            "#endif\n",
            id="include_guard",
        ),
        pytest.param(
            "#if 1\n"
            "@interface Page { id Sink; }\n"
            "@end\n"
            "#else\n"
            "@interface Page\n"
            "@end\n"
            "#endif\n",
            id="conditional_compilation",
        ),
        pytest.param(
            "@interface /* declaration */ Page { id Sink; }\n@end\n",
            id="declaration_comment",
        ),
    ],
)
async def test_objc_class_message_rejects_header_declaration_forms(
    tmp_path, monkeypatch, header
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.h").write_text(header)
    (tmp_path / "Page.m").write_text(
        '#import "Page.h"\n'
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_header_parse_failure(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.h").write_text("@interface Page { id Sink;\n@end\n")
    (tmp_path / "Page.m").write_text(
        '#import "Page.h"\n'
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        sink_rows = (await backend.file_outline("Sink.m"))["navigation"]["rows"]
        write = next(row[3] for row in sink_rows if row[0] == "+write")
        page_rows = (await backend.file_outline("Page.m"))["navigation"]["rows"]
        refresh = next(row[3] for row in page_rows if row[0] == "-refresh")
        outbound = await backend.trace(refresh, direction="outbound")
        inbound = await backend.trace(write, direction="inbound")
        assert (
            len(outbound["navigation"]["callees"]),
            len(inbound["navigation"]["locations"]),
        ) == (0, 0)
        assert outbound["navigation"]["scan"]["parse_errors"] == 1
        assert inbound["navigation"]["scan"]["parse_errors"] == 1
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_header_parse_budget_exhaustion(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.h").write_text("@interface Page { id Sink; }\n@end\n")
    (tmp_path / "Page.m").write_text(
        '#import "Page.h"\n'
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        sink_rows = (await backend.file_outline("Sink.m"))["navigation"]["rows"]
        write = next(row[3] for row in sink_rows if row[0] == "+write")
        page_rows = (await backend.file_outline("Page.m"))["navigation"]["rows"]
        refresh = next(row[3] for row in page_rows if row[0] == "-refresh")

        # outbound 已解析 Page.m，入站已解析 Sink.m 和 Page.m；下一个预算均给头文件。
        monkeypatch.setattr(import_callers, "MAX_FILES", 1)
        outbound = await backend.trace(refresh, direction="outbound")
        monkeypatch.setattr(import_callers, "MAX_FILES", 2)
        inbound = await backend.trace(write, direction="inbound")
        assert (
            len(outbound["navigation"]["callees"]),
            len(inbound["navigation"]["locations"]),
        ) == (0, 0)
        assert outbound["navigation"]["scan"]["parsed_files"] == 1
        assert inbound["navigation"]["scan"]["parsed_files"] == 2
        assert outbound["navigation"]["scan"]["limited"]
        assert inbound["navigation"]["scan"]["limited"]
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_unresolved_superclass_declaration(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.h").write_text("@interface Page : ExternalBase\n@end\n")
    (tmp_path / "Page.m").write_text(
        '#import "Page.h"\n'
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_conditional_global_receiver_shadow(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Page.m").write_text(
        "#if 1\n"
        "id Sink;\n"
        "#endif\n"
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
async def test_objc_class_message_rejects_imported_header_extern_receiver_shadow(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.m").write_text("@implementation Sink\n+ (void)write {}\n@end\n")
    (tmp_path / "Globals.h").write_text("extern id Sink;\n")
    (tmp_path / "Page.m").write_text(
        '#import "Globals.h"\n'
        "@implementation Page\n"
        "- (void)refresh { [Sink write]; }\n"
        "@end\n"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()


@pytest.mark.asyncio
@pytest.mark.parametrize("competed_owner", ["caller", "callee"])
async def test_objc_class_message_rejects_conditional_competing_implementation(
    tmp_path, monkeypatch, competed_owner
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    owner = "Page" if competed_owner == "caller" else "Sink"
    competing = (
        "#if 1\n"
        f"@implementation {owner} (Extras)\n"
        "+ (void)extra {}\n"
        "@end\n"
        "#endif\n"
    )
    sink = "@implementation Sink\n+ (void)write {}\n@end\n"
    page = "@implementation Page\n- (void)refresh { [Sink write]; }\n@end\n"
    if competed_owner == "caller":
        page += competing
    else:
        sink += competing
    (tmp_path / "Sink.m").write_text(sink)
    (tmp_path / "Page.m").write_text(page)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        outbound, inbound = await _class_message_edges(backend, caller_name="-refresh")
        assert (len(outbound), len(inbound)) == (0, 0)
    finally:
        await backend.aclose()
