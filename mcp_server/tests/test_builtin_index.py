import asyncio
import json

import pytest
from fastmcp import Client

from harmony_repo_mcp import ProjectInspector, create_mcp_server, import_callers
from harmony_repo_mcp.code_index import (
    MAX_INDEX_OUTPUT_CHARS,
    CodeIndexBackend,
    CodeIndexUnavailable,
)


@pytest.fixture
def backend(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    monkeypatch.delenv("HARMONY_AGENT_CODE_INDEX_COMMAND", raising=False)
    return CodeIndexBackend(ProjectInspector(tmp_path))


def symbols(page):
    result = page["navigation"]
    assert not page["adapter_truncated"]
    return {r[0]: r[3] for r in result["rows"]}


async def test_mcp_builtin_ignores_external_command(tmp_path, monkeypatch, backend):
    assert backend.configured and not backend.command
    (tmp_path / "A.ts").write_text("function leaf() {}\nfunction caller(){ leaf() }")
    marker = tmp_path / "started"
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_COMMAND", f"touch {marker}")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_CACHE", str(tmp_path / "cache"))
    async with Client(create_mcp_server(tmp_path)) as client:
        outline = await client.call_tool("get_code_outline", {"relative_path": "A.ts"})
        qn = symbols(outline.data)["leaf"]
        result = (await client.call_tool("trace_code_path", {"function_name": qn})).data
        assert result["index_coverage"]["engine"] == "builtin"
        assert result["navigation"]["locations"][0]["call_line"] == 2
        assert "read_project_file" in result["evidence_boundary"]
    assert not marker.exists() and not (tmp_path / "cache").exists()


async def test_inbound_outbound_two_hops_and_owner(tmp_path, backend):
    (tmp_path / "A.ts").write_text(
        "function leaf() {}\nclass A {\n run() { this.mid() }\n mid() { leaf() }\n}\n"
        "class B { run() { this.mid() } mid() {} }"
    )
    rows = (await backend.file_outline("A.ts"))["navigation"]["rows"]
    leaf, run, mid = (r[3] for r in rows[:3])
    inbound = (await backend.trace(leaf, depth=2))["navigation"]
    assert [(r["qualified_name"], r["hop"], r["call_line"]) for r in inbound["locations"]] == [
        (mid, 1, 4),
        (run, 2, 3),
    ]
    assert inbound["callees"] == []
    both = (await backend.trace(mid, direction="both"))["navigation"]
    assert [r["qualified_name"] for r in both["locations"]] == [run]
    assert [r["qualified_name"] for r in both["callees"]] == [leaf]
    outgoing = (await backend.trace(run, direction="outbound", depth=5))["navigation"]
    assert [r["qualified_name"] for r in outgoing["callees"]] == [mid, leaf]
    assert outgoing["locations"] == [] and outgoing["scan"]["limited"]


async def test_kotlin_ast_indexes_local_and_imported_top_level_calls(tmp_path, backend):
    (tmp_path / "Api.kt").write_text(
        "package app.service\n"
        "fun send(value: String) {}\n"
    )
    (tmp_path / "Page.kt").write_text(
        "package app.screen\n"
        "import app.service.send as transmit\n"
        "fun submit() {\n"
        "  normalize(\" x \")\n"
        "}\n"
        "fun normalize(value: String) {\n"
        "  transmit(value)\n"
        "}\n"
    )
    send = symbols(await backend.file_outline("Api.kt"))["send"]
    page_rows = (await backend.file_outline("Page.kt"))["navigation"]["rows"]
    page_symbols = {row[0]: row[3] for row in page_rows}

    inbound = (await backend.trace(send, direction="inbound", depth=2))["navigation"]
    assert [(row["name"], row["hop"], row["call_line"], row.get("imported"))
        for row in inbound["locations"]] == [
            ("normalize", 1, 7, "app.service.send"),
            ("submit", 2, 4, None),
        ]

    outbound = (await backend.trace(
        page_symbols["submit"], direction="outbound", depth=2
    ))["navigation"]
    assert [(row["name"], row["hop"], row["call_line"]) for row in outbound["callees"]] == [
        ("normalize", 1, 4),
        ("send", 2, 7),
    ]


async def test_kotlin_ast_skips_shadowed_and_ambiguous_calls(tmp_path, backend):
    (tmp_path / "A.kt").write_text(
        "package app\n"
        "fun clean(value: String) {}\n"
        "fun caller() {\n"
        "  val clean = 1\n"
        "  clean()\n"
        "}\n"
    )
    target = symbols(await backend.file_outline("A.kt"))["clean"]
    inbound = (await backend.trace(target))["navigation"]
    assert inbound["locations"] == []


async def test_kotlin_ast_skips_duplicate_import_aliases(tmp_path, backend):
    for package in ("one", "two"):
        (tmp_path / f"{package}.kt").write_text(f"package {package}\nfun send() {{}}\n")
    (tmp_path / "Caller.kt").write_text(
        "import one.send as dispatch\n"
        "import two.send as dispatch\n"
        "fun run() { dispatch() }\n"
    )
    run = symbols(await backend.file_outline("Caller.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_kotlin_ast_traces_same_class_methods(tmp_path, backend):
    (tmp_path / "Page.kt").write_text(
        "package app.screen\n"
        "class Page {\n"
        "  fun render() {\n"
        "    this.paint()\n"
        "  }\n"
        "  fun paint() {}\n"
        "}\n"
    )
    page = await backend.file_outline("Page.kt")
    names = symbols(page)
    inbound = (await backend.trace(names["paint"]))["navigation"]
    assert [(row["name"], row["call_line"]) for row in inbound["locations"]] == [("render", 4)]
    outbound = (await backend.trace(names["render"], direction="outbound"))["navigation"]
    assert [(row["name"], row["call_line"]) for row in outbound["callees"]] == [("paint", 4)]


@pytest.mark.parametrize("declaration, body", [
    ("val leaf: () -> Unit = {}", "leaf()"),
    ("", "val leaf = {}; leaf()"),
    ("", "fun leaf() {}; leaf()"),
    ("", "try {} catch (leaf: Exception) { leaf() }"),
    ("", "for (leaf in things) { leaf() }"),
    ("", "with(other) { this.leaf(); leaf() }"),
    ("", "this@Other.leaf()"),
    ("fun leaf(value: Int) {}\n fun leaf(value: String) {}", "leaf(1)"),
])
async def test_kotlin_ast_blocks_uncertain_member_bindings(tmp_path, backend, declaration, body):
    (tmp_path / "A.kt").write_text(
        f"fun leaf() {{}}\nclass Page {{\n {declaration}\n fun run() {{ {body} }}\n}}\n"
    )
    run = symbols(await backend.file_outline("A.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


@pytest.mark.parametrize("declaration", [
    "private fun leaf() {}",
    "fun String.leaf() {}",
    "fun leaf(value: Int) {}\nfun leaf(value: String) {}",
])
async def test_kotlin_ast_blocks_ineligible_imports(tmp_path, backend, declaration):
    (tmp_path / "Api.kt").write_text(f"package api\n{declaration}\n")
    (tmp_path / "Page.kt").write_text("import api.leaf\nfun run() { leaf() }\n")
    run = symbols(await backend.file_outline("Page.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_kotlin_ast_indexes_single_line_class_body(tmp_path, backend):
    (tmp_path / "A.kt").write_text("class Page { fun run() { leaf() }; fun leaf() {}; }")
    run = symbols(await backend.file_outline("A.kt"))["run"]
    calls = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    assert [row["name"] for row in calls] == ["leaf"]


async def test_kotlin_ast_same_package_and_alias_target_are_distinct(tmp_path, backend):
    (tmp_path / "Api.kt").write_text("package api\nfun leaf() {}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.leaf as dispatch\n"
        "fun dispatch() {}\nfun local() {}\n"
        "fun run() { dispatch(); local(); shared() }\n"
    )
    (tmp_path / "Shared.kt").write_text("package app\nfun shared() {}\n")
    run = symbols(await backend.file_outline("Page.kt"))["run"]
    calls = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    assert {row["name"] for row in calls} == {"leaf", "local", "shared"}


async def test_kotlin_ast_constructor_parameter_shadows_top_level(tmp_path, backend):
    (tmp_path / "A.kt").write_text(
        "fun leaf() {}\nclass Page(val leaf: () -> Unit) {\n"
        "fun run() { leaf() }\n}\n"
    )
    run = symbols(await backend.file_outline("A.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_kotlin_ast_inherited_member_blocks_top_level_fallback(tmp_path, backend):
    (tmp_path / "A.kt").write_text(
        "fun leaf() {}\nclass Page : Base() {\n fun run() { leaf() }\n}\n"
    )
    run = symbols(await backend.file_outline("A.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_kotlin_ast_explicit_import_survives_unknown_inheritance(tmp_path, backend):
    (tmp_path / "Api.kt").write_text("package api\nfun send() {}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.send\n"
        "class Page : ExternalBase() {\n fun run() { send() }\n}\n"
    )
    target = symbols(await backend.file_outline("Api.kt"))["send"]
    run = symbols(await backend.file_outline("Page.kt"))["run"]

    outbound = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    inbound = (await backend.trace(target))["navigation"]["locations"]
    assert [
        (
            row["name"],
            row.get("imported"),
            row.get("resolution"),
            row.get("supertype_resolution"),
        )
        for row in outbound
    ] == [("send", "api.send", "lexical_candidate", "unknown")]
    assert [(row["path"], row["name"]) for row in inbound] == [("Page.kt", "run")]


async def test_kotlin_ast_unique_star_import_survives_unknown_inheritance(tmp_path, backend):
    (tmp_path / "Api.kt").write_text("package api\nfun send() {}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.*\n"
        "class Page : ExternalBase() {\n fun run() { send() }\n}\n"
    )
    target = symbols(await backend.file_outline("Api.kt"))["send"]
    run = symbols(await backend.file_outline("Page.kt"))["run"]

    outbound = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    inbound = (await backend.trace(target))["navigation"]["locations"]
    assert [
        (row["name"], row.get("imported"), row.get("resolution"), row.get("supertype_resolution"))
        for row in outbound
    ] == [("send", "api.*", "lexical_candidate", "unknown")]
    assert [(row["path"], row["name"]) for row in inbound] == [("Page.kt", "run")]


async def test_kotlin_ast_indexes_calls_inside_overloaded_methods(tmp_path, backend):
    (tmp_path / "Api.kt").write_text("package api\nfun send() {}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.*\nclass Page {\n"
        " fun submit(value: Int) { send() }\n"
        " fun submit(value: String) { send() }\n}\n"
    )
    target = symbols(await backend.file_outline("Api.kt"))["send"]
    inbound = (await backend.trace(target))["navigation"]["locations"]
    assert [(row["name"], row["call_line"], row["qualified_name"].rsplit(".", 1)[-1])
            for row in inbound] == [
        ("submit", 4, "submit@line4"),
        ("submit", 5, "submit@line5"),
    ]


async def test_kotlin_ast_known_inherited_member_blocks_imported_top_level_fallback(
    tmp_path, backend
):
    (tmp_path / "Api.kt").write_text("package api\nfun send() {}\n")
    (tmp_path / "Base.kt").write_text(
        "package platform\nopen class Base {\n open fun send() {}\n}\n"
    )
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.send\nimport platform.Base\n"
        "class Page : Base() {\n fun run() { send() }\n}\n"
    )
    run = symbols(await backend.file_outline("Page.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_kotlin_ast_inherited_class_keeps_imported_function_shadowing(tmp_path, backend):
    (tmp_path / "Api.kt").write_text("package api\nfun send() {}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport api.send\n"
        "class Page : ExternalBase() {\n fun run(send: () -> Unit) { send() }\n}\n"
    )
    run = symbols(await backend.file_outline("Page.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_kotlin_ast_inherited_class_skips_ambiguous_function_imports(tmp_path, backend):
    for package in ("one", "two"):
        (tmp_path / f"{package}.kt").write_text(f"package {package}\nfun send() {{}}\n")
    (tmp_path / "Page.kt").write_text(
        "package app\nimport one.send\nimport two.send\n"
        "class Page : ExternalBase() {\n fun run() { send() }\n}\n"
    )
    run = symbols(await backend.file_outline("Page.kt"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_outbound_receiver_call_finds_page_side_view_model_method(tmp_path, backend):
    (tmp_path / "RouteModel.ts").write_text(
        "export class RouteModel {\n  plan(value: string) { return value }\n}"
    )
    (tmp_path / "RouteEditor.ts").write_text(
        "import {RouteModel as Model} from './RouteModel'\n"
        "export class RouteEditor {\n  private vm: Model = new Model()\n"
        "  submit() { return this.vm.plan(this.display) }\n}"
    )
    target = symbols(await backend.file_outline("RouteModel.ts"))["plan"]
    submit = symbols(await backend.file_outline("RouteEditor.ts"))["submit"]
    outgoing = (await backend.trace(submit, direction="outbound"))["navigation"]
    (edge,) = outgoing["callees"]
    assert (edge["caller_path"], edge["call_line"], edge["receiver"]) == ("RouteEditor.ts", 4, "vm")
    assert (edge["path"], edge["qualified_name"], edge["start_line"]) == (
        "RouteModel.ts",
        target,
        2,
    )
    assert (edge["binding"], edge["import_line"], edge["field_line"]) == ("constructor", 1, 3)
    both = (await backend.trace(target, direction="both"))["navigation"]
    assert both["callees"] == []
    assert both["receiver_navigation"]["locations"][0]["path"] == "RouteEditor.ts"


@pytest.mark.asyncio
@pytest.mark.parametrize("ext", ["ts", "ets"])
async def test_arrow_field_is_indexed_and_traced_across_receiver_import(tmp_path, backend, ext):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
        editor = (
            "import { Api as Model } from './Api'\n"
            "@Component\nstruct Editor {\n"
            "  @Require @Param api: Model\n"
            "  invoke = () => this.api.send()\n"
            "}"
        )
    else:
        editor = (
            "import { Api as Model } from './Api'\n"
            "export class Editor {\n"
            "  api: Model = new Model()\n"
            "  invoke = () => this.api.send()\n"
            "}"
        )
    (tmp_path / f"Api.{ext}").write_text("export class Api { send() {} }")
    (tmp_path / f"Editor.{ext}").write_text(editor)

    invoke = symbols(await backend.file_outline(f"Editor.{ext}"))["invoke"]
    send = symbols(await backend.file_outline(f"Api.{ext}"))["send"]
    outbound = (await backend.trace(invoke, direction="outbound"))["navigation"]
    assert [(edge["name"], edge["call_line"]) for edge in outbound["callees"]] == [
        ("send", 5 if ext == "ets" else 4)
    ]
    inbound = (await backend.trace(send))["navigation"]
    assert [
        (edge["name"], edge["path"]) for edge in inbound["receiver_navigation"]["locations"]
    ] == [("invoke", f"Editor.{ext}")]


@pytest.mark.asyncio
async def test_arrow_field_nested_regular_function_does_not_capture_lexical_this(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export class Api { send() {} }")
    (tmp_path / "Editor.ts").write_text(
        "import { Api as Model } from './Api'\n"
        "export class Editor {\n"
        "  api: Model = new Model()\n"
        "  invoke = () => { function nested() { this.api.send() } }\n"
        "}"
    )
    invoke = symbols(await backend.file_outline("Editor.ts"))["invoke"]
    outbound = (await backend.trace(invoke, direction="outbound"))["navigation"]
    assert outbound["callees"] == []


@pytest.mark.asyncio
async def test_arkts_class_arrow_field_is_indexed(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Api.ets").write_text("export class Api { send() {} }")
    (tmp_path / "Editor.ets").write_text(
        "import { Api as Model } from './Api'\n"
        "export class Editor {\n"
        "  private api: Model = new Model()\n"
        "  invoke = () => this.api.send()\n"
        "}"
    )
    invoke = symbols(await backend.file_outline("Editor.ets"))["invoke"]
    outbound = (await backend.trace(invoke, direction="outbound"))["navigation"]
    assert [(edge["path"], edge["name"]) for edge in outbound["callees"]] == [("Api.ets", "send")]


@pytest.mark.asyncio
@pytest.mark.parametrize("ext", ["ts", "ets"])
async def test_receiver_navigation_uses_explicit_type_for_factory_initialized_field(
    tmp_path, backend, ext
):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    (tmp_path / f"Api.{ext}").write_text(
        "export class Api { send() {} }\nexport function createApi(): Api { return new Api() }"
    )
    (tmp_path / f"Editor.{ext}").write_text(
        "import { Api as Model, createApi } from './Api'\n"
        "export class Editor {\n"
        f"  private api: Model{' | null' if ext == 'ets' else ''} = createApi()\n"
        "  invoke() { return this.api.send() }\n"
        "}"
    )
    invoke = symbols(await backend.file_outline(f"Editor.{ext}"))["invoke"]
    send = symbols(await backend.file_outline(f"Api.{ext}"))["send"]
    outbound = (await backend.trace(invoke, direction="outbound"))["navigation"]
    assert [(edge["name"], edge["binding"]) for edge in outbound["callees"]] == [
        ("send", "declared_type")
    ]
    inbound = (await backend.trace(send))["navigation"]
    assert [
        (edge["name"], edge["path"]) for edge in inbound["receiver_navigation"]["locations"]
    ] == [("invoke", f"Editor.{ext}")]


async def test_outbound_follows_two_cross_file_receiver_hops(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export class Api { send(value: string) { return value } }")
    (tmp_path / "Store.ts").write_text(
        "import { Api as Service } from './Api'\n"
        "export class Store {\n"
        "  private api: Service = new Service()\n"
        "  reserve() { return this.api.send('x') }\n"
        "}"
    )
    (tmp_path / "Editor.ts").write_text(
        "import { Store as Model } from './Store'\n"
        "export class Editor {\n"
        "  private store: Model = new Model()\n"
        "  submit() { return this.store.reserve() }\n"
        "}"
    )
    submit = symbols(await backend.file_outline("Editor.ts"))["submit"]
    trace = (await backend.trace(submit, direction="outbound", depth=2))["navigation"]

    assert [
        (edge["path"], edge["name"], edge["hop"], edge["call_line"], edge["binding"])
        for edge in trace["callees"]
    ] == [
        ("Store.ts", "reserve", 1, 4, "constructor"),
        ("Api.ts", "send", 2, 4, "constructor"),
    ]
    assert [edge["caller_path"] for edge in trace["callees"]] == ["Editor.ts", "Store.ts"]


async def test_arkts_outbound_follows_two_cross_file_receiver_hops(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Api.ets").write_text("export class Api { send(value: string) { return value } }")
    (tmp_path / "Store.ets").write_text(
        "import { Api as Service } from './Api'\n"
        "export class Store {\n"
        "  private api: Service = new Service()\n"
        "  reserve() { return this.api.send('x') }\n"
        "}"
    )
    (tmp_path / "Editor.ets").write_text(
        "import { Store as Model } from './Store'\n"
        "@Component\n"
        "struct Editor {\n"
        "  @Require @Param store: Model\n"
        "  submit() { return this.store.reserve() }\n"
        "}"
    )
    submit = symbols(await backend.file_outline("Editor.ets"))["submit"]
    trace = (await backend.trace(submit, direction="outbound", depth=2))["navigation"]

    assert [
        (edge["path"], edge["name"], edge["hop"], edge["call_line"], edge["binding"])
        for edge in trace["callees"]
    ] == [
        ("Store.ets", "reserve", 1, 5, "declared_type"),
        ("Api.ets", "send", 2, 4, "constructor"),
    ]


async def test_alias_and_module_identity(tmp_path, backend):
    for path in ["api.ts", "api.ets"]:
        (tmp_path / path).write_text("export function save() {}")
    (tmp_path / "use.ts").write_text(
        "import {save as send} from './api.ts'\nfunction call() { send() }"
    )
    (tmp_path / "wrong.ts").write_text("import {save} from './api'\nfunction call(){save()}")
    by_file = {r[4]: r[3] for r in (await backend.search_symbols("SAVE"))["navigation"]["rows"]}
    assert set(by_file) == {"api.ts", "api.ets"} and len(set(by_file.values())) == 2
    assert symbols(await backend.search_symbols("save", file_pattern="**/*.ts")) == {
        "save": by_file["api.ts"]
    }
    for file, expected in [("api.ts", ["use.ts"]), ("api.ets", [])]:
        nav = (await backend.trace(by_file[file]))["navigation"]
        assert [r["path"] for r in nav["import_navigation"]["locations"]] == expected
    for file, expected in [("use.ts", [by_file["api.ts"]]), ("wrong.ts", [])]:
        caller = symbols(await backend.file_outline(file))["call"]
        nav = (await backend.trace(caller, direction="outbound"))["navigation"]
        assert [r["qualified_name"] for r in nav["callees"]] == expected
    with pytest.raises(CodeIndexUnavailable, match="symbol_not_found"):
        await backend.trace("save")


@pytest.mark.parametrize(
    "body",
    [
        "function call(save: Fn){ save() }",
        "function call(){ const {save}=obj; save() }",
        "function call(){ /*save()*/ obj.save() }",
        "function call(){ jobs.map(x=>save()) }",
        "function call(){ save?.() }",
        "function call(){ const fn=save; fn() }",
    ],
)
async def test_shadowed_and_indirect_calls_do_not_resolve(tmp_path, backend, body):
    (tmp_path / "A.ts").write_text("function save() {}\n" + body)
    names = symbols(await backend.file_outline("A.ts"))
    assert not (await backend.trace(names["save"]))["navigation"]["locations"]
    assert not (await backend.trace(names["call"], direction="outbound"))["navigation"]["callees"]


async def test_unsupported_parse_errors_and_typescript_fallback(tmp_path, backend, monkeypatch):
    monkeypatch.setattr(import_callers, "ARKTS_LANGUAGE", None)
    (tmp_path / "Api.ets").write_text("function save() {}")
    (tmp_path / "Broken.ts").write_text("function save() {")
    (tmp_path / "Other.kt").write_text("fun save() {}")
    result = await backend.search_symbols("save")
    assert result["index_coverage"]["ets_grammar"] == "typescript"
    assert result["navigation"]["scan"]["parse_errors"] == 1
    assert [r[4] for r in result["navigation"]["rows"]] == ["Api.ets", "Other.kt"]
    assert result["navigation"]["scan"]["kotlin_grammar"] == "tree-sitter-kotlin"
    assert symbols(await backend.file_outline("Other.kt"))["save"]


async def test_bounded_search_and_usable_outline(tmp_path, backend, monkeypatch):
    name = "x" * 70
    (tmp_path / "A.ts").write_text("".join(f"function {name}{n}() {{}}\n" for n in range(120)))
    page = await backend.file_outline("A.ts")
    nav = page["navigation"]
    assert nav["has_more"] and 0 < nav["returned"] < 100 and not page["adapter_truncated"]
    assert len(json.dumps(page)) <= MAX_INDEX_OUTPUT_CHARS
    assert name + "119" in symbols(await backend.search_symbols(name + "119"))
    monkeypatch.setattr(import_callers, "MAX_FILES", 1)
    (tmp_path / "B.ts").write_text("function xx() {}")
    search = await CodeIndexBackend(ProjectInspector(tmp_path)).search_symbols("xx")
    assert search["navigation"]["scan"]["limited"]


async def test_shared_parse_budget_and_total_edge_limit(tmp_path, backend, monkeypatch):
    (tmp_path / "A.ts").write_text("export function go() {}\nfunction local(){ go() }")
    (tmp_path / "B.ts").write_text("import {go} from './A'\nfunction call(){go()}")
    target = symbols(await backend.file_outline("A.ts"))["go"]
    result = (await backend.trace(target, limit=1))["navigation"]
    assert len(result["import_navigation"]["locations"]) == 1
    assert not result["locations"] and result["scan"]["limited"]
    monkeypatch.setattr(import_callers, "MAX_FILES", 1)
    result = (await backend.trace(target, direction="both"))["navigation"]
    assert result["scan"]["parsed_files"] == 1 and result["scan"]["limited"]
    assert not result["import_navigation"]["locations"]
    assert result["locations"][0]["name"] == "local"


async def test_snapshot_cache_and_cleanup(tmp_path, backend):
    path = tmp_path / "A.ts"
    path.write_text("function save() {}\nfunction run(){save()}")
    target = symbols(await backend.file_outline("A.ts"))["save"]
    (await backend.trace(target))["navigation"]["locations"].clear()
    assert len((await backend.trace(target))["navigation"]["locations"]) == 1
    path.write_text("function save() {}")
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await backend.trace(target)
    await backend.aclose()
    assert backend._builtin is None and not backend._traces


async def test_change_during_query_and_cancellation(tmp_path, backend, monkeypatch):
    path = tmp_path / "A.ts"
    path.write_text("function save() {}")
    target = symbols(await backend.file_outline("A.ts"))["save"]
    original = backend._builtin.trace

    async def changed(*args):
        result = await original(*args)
        path.write_text("function other() {}")
        return result

    with monkeypatch.context() as patch:
        patch.setattr(backend._builtin, "trace", changed)
        with pytest.raises(CodeIndexUnavailable, match="during query"):
            await backend.trace(target)
    path.write_text("function save() {}")
    started = asyncio.Event()

    async def slow(*args):
        started.set()
        await asyncio.sleep(60)

    with monkeypatch.context() as patch:
        patch.setattr(backend._builtin, "trace", slow)
        task = asyncio.create_task(backend.trace(target))
        await asyncio.wait_for(started.wait(), timeout=2)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    assert not backend._traces
    assert (await backend.trace(target))["navigation"]["function"] == target


@pytest.mark.parametrize("ext", ["ts", "ets"])
async def test_static_alias_two_hops_in_both_directions(tmp_path, backend, ext):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    (tmp_path / f"Api.{ext}").write_text("export class Api {\n static post() {}\n}")
    (tmp_path / f"Proxy.{ext}").write_text(
        "import {\n Api as Target\n} from './Api'\n"
        "export class Proxy {\n static async send() { await Target.post() }\n}"
    )
    (tmp_path / f"Page.{ext}").write_text(
        "import {Proxy} from './Proxy'\nclass Page { submit = () => Proxy.send() }"
    )
    post = symbols(await backend.search_symbols("post"))["post"]
    submit = symbols(await backend.file_outline(f"Page.{ext}"))["submit"]
    nav = (await backend.trace(post, depth=2))["navigation"]
    first, second = nav["import_navigation"]["locations"]
    assert (first["imported"], first["local"], first["method"]) == ("Api", "Target", "post")
    assert (first["import_line"], first["import_end_line"], first["call_line"]) == (1, 3, 5)
    assert (first["hop"], second["hop"], second["name"]) == (1, 2, "submit")
    assert second["target_path"] == first["path"] and second["method"] == first["name"]
    assert nav["scan"]["parsed_files"] == 3
    nav = (await backend.trace(submit, direction="outbound", depth=2))["navigation"]
    proxy, api = nav["callees"]
    assert (proxy["name"], proxy["hop"], proxy["call_line"]) == ("send", 1, 2)
    assert (api["qualified_name"], api["hop"], api["call_line"]) == (post, 2, 5)
    assert api["caller_path"] == proxy["path"] and api["binding"] == "static_method"
    assert api["local"] == "Target" and api["import_end_line"] == 3
    one = (await backend.trace(post, depth=2, limit=1))["navigation"]
    assert one["scan"]["limited"] and one["import_navigation"]["locations"] == [first]


async def test_static_local_class_and_this_respect_dispatch_kind(tmp_path, backend):
    (tmp_path / "A.ts").write_text(
        "class A { static post() {} save() {}\n"
        " static fromClass() { this.post(); this.save() }\n"
        " fromInstance() { this.post(); this.save() } }\n"
        "function run() { A.post(); A.save() }"
    )
    names = symbols(await backend.file_outline("A.ts"))
    inbound = (await backend.trace(names["post"]))["navigation"]
    assert {r["name"] for r in inbound["locations"]} == {"fromClass", "run"}
    for caller, callee in [("run", "post"), ("fromClass", "post"), ("fromInstance", "save")]:
        nav = (await backend.trace(names[caller], direction="outbound"))["navigation"]
        assert [r["name"] for r in nav["callees"]] == [callee]


@pytest.mark.parametrize(
    "body",
    [
        "function run(A: Other) { A.post() }",
        "function run() { let A = other; A.post() }",
        "function run() { const {A} = obj; A.post() }",
        "function run() { try {} catch(A) { A.post() } }",
        "function run() { list.map(A => A.post()) }",
        "function run() { class A {}; A.post() }",
        "function run() { A.post?.(); A?.post(); A['post']() }",
        "function run() { const f = A.post; f() }",
        "function run() { return 'A.post()' } // A.post()",
        "import A from 'other'; function run() { A.post() }",
        "import {Other as A} from '@pkg'; function run() { A.post() }",
        "function run() { return list.map(x => list.map(y => A.post())) }",
    ],
)
async def test_static_alias_does_not_bind_ambiguous_or_indirect_calls(tmp_path, backend, body):
    (tmp_path / "Api.ts").write_text("export class Api { static post() {} }")
    (tmp_path / "Caller.ts").write_text("import {Api as A} from './Api'\n" + body)
    post = symbols(await backend.file_outline("Api.ts"))["post"]
    run = symbols(await backend.file_outline("Caller.ts"))["run"]
    assert not (await backend.trace(post))["navigation"]["import_navigation"]["locations"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_reused_import_alias_is_rejected_in_both_directions(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export class Api { static post() {} }")
    (tmp_path / "Other.ts").write_text("export class Other { static post() {} }")
    (tmp_path / "Caller.ts").write_text(
        "import {Api as Target} from './Api'\n"
        "import {Other as Target} from './Other'\n"
        "export class Caller { static run() { Target.post() } }"
    )
    post = symbols(await backend.file_outline("Api.ts"))["post"]
    run = symbols(await backend.file_outline("Caller.ts"))["run"]

    inbound = (await backend.trace(post, direction="both"))["navigation"]
    outbound = (await backend.trace(run, direction="both"))["navigation"]

    assert not inbound.get("import_navigation", {}).get("locations")
    assert not [edge for edge in outbound["callees"] if edge["path"] in {"Api.ts", "Other.ts"}]


async def test_static_calls_inside_callbacks_are_terminal(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Api.ets").write_text(
        "export class Api { static post() { this.log() } static log() {} }"
    )
    (tmp_path / "Page.ets").write_text(
        "import {Api} from './Api'\n@Component\nstruct Page {\n"
        " build() { Button('test').onPageEnd(() => {\n Api.post()\n }) }\n}"
    )
    (tmp_path / "Wrap.ts").write_text(
        "import {Api} from './Api'\nexport function wrap() {\n"
        " return new Promise(resolve => {\n resolve(Api.post())\n }) }"
    )
    (tmp_path / "Other.ts").write_text("import {wrap} from './Wrap'; function other(){wrap()}")
    post = symbols(await backend.file_outline("Api.ets"))["post"]
    nav = (await backend.trace(post, depth=2))["navigation"]
    page, wrapper = nav["import_navigation"]["locations"]
    assert (page["event"], page["event_line"], page["call_line"]) == ("onPageEnd", 4, 5)
    assert (wrapper["callback_line"], wrapper["call_line"]) == (3, 4)
    for path, name in [("Page.ets", "build"), ("Wrap.ts", "wrap")]:
        qn = symbols(await backend.file_outline(path))[name]
        result = (await backend.trace(qn, depth=2, direction="outbound"))["navigation"]
        assert [r["qualified_name"] for r in result["callees"]] == [post]


async def test_second_hop_processes_all_methods_in_one_file_and_keeps_targets(tmp_path, backend):
    (tmp_path / "Service.ts").write_text("export class Service { save() {} load() {} }")
    (tmp_path / "Page.ts").write_text(
        "import {Service} from './Service'\n"
        "class Page { service = new Service()\n"
        " run() { this.write(); this.read() }\n"
        " write() { this.service.save() }\n"
        " read() { this.service.load() } }"
    )
    run = symbols(await backend.file_outline("Page.ts"))["run"]
    trace = (await backend.trace(run, direction="both", depth=2))["navigation"]
    assert [
        (r["caller_name"], r["name"], r["call_line"]) for r in trace["callees"] if r["hop"] == 2
    ] == [("read", "load", 5), ("write", "save", 4)]
    assert trace["scan"]["parsed_files"] == 2


async def test_nested_receiver_callback_in_arrow_field_is_terminal_in_both_directions(
    tmp_path, backend
):
    (tmp_path / "Api.ts").write_text("export class Api { send() { this.flush() } flush() {} }")
    (tmp_path / "VM.ts").write_text(
        "import {Api} from './Api'\nexport class VM { api = new Api()\n"
        " submit = () => later(() => this.api?.send())\n"
        " deferred = () => () => this.api.send()\n}"
    )
    (tmp_path / "Page.ts").write_text(
        "import {VM} from './VM'; class Page { vm: VM; run() { this.vm.submit() } }"
    )
    send = symbols(await backend.file_outline("Api.ts"))["send"]
    submit = symbols(await backend.file_outline("VM.ts"))["submit"]
    incoming = (await backend.trace(send, depth=2))["navigation"]
    (site,) = incoming["receiver_navigation"]["locations"]
    assert (site["name"], site["callback_line"], site["optional_receiver"]) == ("submit", 3, True)
    (edge,) = (await backend.trace(submit, direction="outbound", depth=2))["navigation"]["callees"]
    assert edge["qualified_name"] == send and edge["callback_line"] == 3


async def test_inbound_does_not_spend_parse_budget_on_unrelated_outgoing_calls(
    tmp_path, backend, monkeypatch
):
    (tmp_path / "Noise.ts").write_text("export function log() {}")
    (tmp_path / "Api.ts").write_text(
        "import {log} from './Noise'; export class Api { run(){log()} }"
    )
    run = symbols(await backend.file_outline("Api.ts"))["run"]
    monkeypatch.setattr(import_callers, "MAX_FILES", 1)
    scan = (await backend.trace(run))["navigation"]["scan"]
    assert scan["parsed_files"] == 1 and not scan["limited"]


@pytest.mark.parametrize("ext", ["ts", "ets"])
@pytest.mark.parametrize("static", [True, False])
async def test_default_import_two_hops_preserve_export_names_and_aliases(
    tmp_path, backend, ext, static
):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    # None of the local names or filenames matches the actual class name.
    (tmp_path / "data").mkdir()
    path = f"data/index.{ext}"
    modifier = "static " if static else ""
    (tmp_path / path).write_text(
        "export default\nclass Backend { " + modifier + "load() {} }\nexport class Extra {}"
    )
    field = "" if static else " store: Remote = new Remote()\n"
    call = "Remote.load()" if static else "this.store?.load()"
    (tmp_path / f"middle.{ext}").write_text(
        "import Remote, {Extra} from './data'\n"
        f"export default class Wrapper {{\n{field} {modifier}fetch() {{ {call} }}\n}}"
    )
    field = "" if static else " model: Local\n"
    call = "Local.fetch()" if static else "this.model.fetch()"
    (tmp_path / f"page.{ext}").write_text(
        "import {default as Local} from './middle'\n"
        f"class Page {{\n{field} run() {{ {call} }}\n}}"
    )
    target = symbols(await backend.file_outline(path))["load"]
    run = symbols(await backend.file_outline(f"page.{ext}"))["run"]
    incoming = (await backend.trace(target, depth=2))["navigation"]
    outgoing = (await backend.trace(run, direction="outbound", depth=2))["navigation"]
    key = "import_navigation" if static else "receiver_navigation"
    first, second = incoming[key]["locations"]
    back, forward = outgoing["callees"]
    assert forward["qualified_name"] == target
    assert back["path"] == second["target_path"] == first["path"] == f"middle.{ext}"
    for edge in (first, forward):
        assert edge["import_kind"] == "default"
        assert (edge["imported"], edge["local"]) == ("Backend", "Remote")
        assert (edge["export_line"], edge["export_end_line"]) == (1, 2)
        if not static:
            assert edge["optional_receiver"] is True
    for edge in (second, back):
        assert edge["import_kind"] == "default"
        assert (edge["imported"], edge["local"], edge["export_line"]) == ("Wrapper", "Local", 2)
    assert incoming["scan"]["parsed_files"] == outgoing["scan"]["parsed_files"] == 3
    assert not incoming["scan"]["limited"] and not outgoing["scan"]["limited"]


@pytest.mark.parametrize(
    ("origin", "imports"),
    [
        ("export class Real", "import Local from './impl'"),
        ("export default class Real", "import {Real as Local} from './impl'"),
        ("export default class Real", "import type Local from './impl'"),
        ("export default class Real", "import * as Local from './impl'"),
        ("export default class Real", "import Local from '@pkg/impl'"),
        ("export default class Real", "import Local from './impl'; import Local from 'pkg'"),
        ("export default class Real", "import Local from './impl'; class Local {}"),
        ("export default class Other {}\nexport default class Real", "import Local from './impl'"),
        (
            "export {X as default} from './x'\nexport default class Real",
            "import Local from './impl'",
        ),
        ("class Real", "import Local from './impl'"),
    ],
)
async def test_mismatched_default_class_binding_has_no_edges(tmp_path, backend, origin, imports):
    (tmp_path / "impl.ts").write_text(origin + " { static save() {} read() {} }")
    (tmp_path / "page.ts").write_text(
        imports + "\nclass Page { api = new Local(); run(){ Local.save(); this.api.read() } }"
    )
    targets = symbols(await backend.file_outline("impl.ts"))
    run = symbols(await backend.file_outline("page.ts"))["run"]
    for name, section in (("save", "import_navigation"), ("read", "receiver_navigation")):
        result = (await backend.trace(targets[name]))["navigation"]
        assert not result.get(section, {}).get("locations")
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_named_and_default_from_one_module_are_distinct(tmp_path, backend):
    (tmp_path / "store.ts").write_text(
        "export default class A { static save(){} }\nexport class B { static save(){} }"
    )
    (tmp_path / "page.ts").write_text(
        "import First, {B as Second} from './store.js'\n"
        "class Page { run(){ First.save(); Second.save() } }"
    )
    run = symbols(await backend.file_outline("page.ts"))["run"]
    first, second = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    assert first["qualified_name"].endswith(".A.save") and first["import_kind"] == "default"
    assert second["qualified_name"].endswith(".B.save") and "import_kind" not in second
    assert first["resolution"] == second["resolution"] == "js_to_ts_candidate"
    for row in (first, second):
        nav = (await backend.trace(row["qualified_name"]))["navigation"]
        (site,) = nav["import_navigation"]["locations"]
        assert (site["local"], site["imported"]) == (row["local"], row["imported"])


async def test_typed_default_factory_two_hops_and_reverse_edges(tmp_path, backend):
    (tmp_path / "Store.ts").write_text(
        "export default class Store {\n"
        " static current(): Store { return new Store() }\n"
        " send() {}\n}"
    )
    (tmp_path / "Bridge.ts").write_text(
        "import Local from './Store'\n"
        "export class Bridge {\n"
        " static active(): Bridge { return new Bridge() }\n"
        " submit(){ return Local.current().send() }\n}"
    )
    (tmp_path / "Page.ts").write_text(
        "import { Bridge as B } from './Bridge'\n"
        "export function open(){ return B.active().submit() }"
    )
    target = symbols(await backend.file_outline("Store.ts"))["send"]
    entry = symbols(await backend.file_outline("Page.ts"))["open"]
    up = (await backend.trace(target, depth=2))["navigation"]["receiver_navigation"]["locations"]
    assert [(row["name"], row["local"], row["factory"], row["hop"]) for row in up] == [
        ("submit", "Local", "current", 1),
        ("open", "B", "active", 2),
    ]
    assert up[0]["import_kind"] == "default" and up[0]["imported"] == "Store"
    assert up[1]["target_path"] == "Bridge.ts" and up[1]["callee_line"] == 4
    down = (await backend.trace(entry, direction="outbound", depth=2))["navigation"]["callees"]
    assert [(r["name"], r["hop"]) for r in down if r["binding"] == "factory_return"] == [
        ("submit", 1),
        ("send", 2),
    ]


async def test_factory_overflow_preserves_methods_and_context(tmp_path, backend):
    (tmp_path / "Store.ts").write_text(
        "export class Store { static shared(): Store { return new Store() } save() {} load() {} }"
    )
    (tmp_path / "Page.ts").write_text(
        "import { Store } from './Store'\n"
        "export function open(){\n"
        " Store.shared().save()\n Store.shared().save()\n Store.shared().load()\n"
        " setTimeout(() => Store.shared().save(), 1)\n}"
    )
    entry = symbols(await backend.file_outline("Page.ts"))["open"]
    result = (await backend.trace(entry, direction="outbound", limit=3))["navigation"]
    assert result["scan"]["limited"]
    assert [(r["name"], r["call_line"]) for r in result["callees"]] == [
        ("save", 3),
        ("load", 5),
        ("save", 6),
    ]
    first, second, callback = result["callees"]
    assert first["additional_sites"] == [{"receiver_line": 4, "call_line": 4}]
    assert "additional_sites" not in second
    assert callback["callback_line"] == 6 and "additional_sites" not in callback


async def test_many_calls_to_one_factory_method_cannot_hide_another(tmp_path, backend):
    (tmp_path / "Store.ts").write_text(
        "export class Store {\n static shared(): Store {return new Store()}\n save(){} load(){} }"
    )
    (tmp_path / "Page.ts").write_text(
        "import { Store } from './Store'\nexport function run(){\n"
        + " Store.shared().save()\n" * 20
        + " Store.shared().load()\n}"
    )
    entry = symbols(await backend.file_outline("Page.ts"))["run"]
    nav = (await backend.trace(entry, direction="outbound", limit=2))["navigation"]
    assert nav["scan"]["limited"]
    first, second = nav["callees"]
    assert (first["name"], second["name"], second["call_line"]) == ("save", "load", 23)
    assert [site["call_line"] for site in first["additional_sites"]] == list(range(4, 9))
    assert first["export_line"] == first["export_end_line"] == 1
    assert first["factory_line"] == 2


async def test_prioritize_exact_caller_without_changing_cache_or_limit(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export class Api { static post(){} }")
    for n in range(8):
        (tmp_path / f"Page{n}.ts").write_text(
            "import {Api} from './Api'\nfunction submit(){ Api.post() }"
        )
    target = symbols(await backend.file_outline("Api.ts"))["post"]

    async def paths(**options):
        nav = (await backend.trace(target, **options))["navigation"]
        assert nav["scan"]["limited"]
        return [row["path"] for row in nav["import_navigation"]["locations"]]

    first = await paths()
    assert len(first) == 6
    missing = next(f"Page{n}.ts" for n in range(8) if f"Page{n}.ts" not in first)
    ordered = await paths(preferred_caller=missing)
    assert ordered == [missing, *first[:5]]
    assert await paths() == first
    assert await paths(preferred_caller="Unseen.ts") == first
    for bad in ("../A.ts", "/A.ts", "a/./A.ets", "a//A.ts", "a\\A.ts", "a:b.ts", "x.js", ""):
        with pytest.raises(ValueError, match="preferred_caller"):
            await backend.trace(target, preferred_caller=bad)
    with pytest.raises(ValueError, match="preferred_caller"):
        await backend.trace(target, direction="outbound", preferred_caller=missing)


@pytest.mark.parametrize("depth", [2, 3, 4])
async def test_nested_callback_registrations_stop_expansion(tmp_path, backend, depth):
    (tmp_path / "Hub.ts").write_text(
        "export class Hub { static current(): Hub {return new Hub()} send() {} }"
    )
    (tmp_path / "Page.ts").write_text(
        "import {Hub} from './Hub'\nexport class Page { run(){\n"
        + " queue(() => {\n" * depth
        + " Hub.current().send()\n"
        + " })\n" * depth
        + "}}"
    )
    (tmp_path / "Outer.ts").write_text(
        "import {Page} from './Page'\nclass Outer {vm=new Page(); open(){ this.vm.run() }}"
    )
    target = symbols(await backend.file_outline("Hub.ts"))["send"]
    caller = symbols(await backend.file_outline("Page.ts"))["run"]
    up = (await backend.trace(target, depth=2))["navigation"]["receiver_navigation"]["locations"]
    down = (await backend.trace(caller, direction="outbound", depth=2))["navigation"]["callees"]
    if depth == 4:
        assert not up and not down
        return
    assert len(up) == 1 and len(down) == 2
    for row in up + down:
        assert row["hop"] == 1
        assert row["outer_callback_lines"] == list(range(3, depth + 2))
        assert row["callback_line"] == depth + 2


async def test_member_with_same_name_is_not_an_imported_function(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export function send(value:string){return value}")
    (tmp_path / "Page.ts").write_text(
        "import {send} from './Api'\nclass Page {\n send(x:string){return x}\n"
        " run(){\n this.send('member')\n return send('import')\n }\n}"
    )
    target = symbols(await backend.file_outline("Api.ts"))["send"]
    names = symbols(await backend.file_outline("Page.ts"))
    (up,) = (await backend.trace(target))["navigation"]["import_navigation"]["locations"]
    assert up["call_line"] == 6
    down = (await backend.trace(names["run"], direction="outbound"))["navigation"]["callees"]
    assert {(r["callee"], r["call_line"]) for r in down} == {(target, 6), (names["send"], 5)}


@pytest.mark.parametrize("static", [True, False])
async def test_nested_callbacks_yield_to_direct_sites_unless_named(tmp_path, backend, static):
    (tmp_path / "Hub.ts").write_text(
        "export class Hub { static current(): Hub {return new Hub()} "
        + ("static " if static else "")
        + "send() {} }"
    )
    call = " Hub.send()\n" if static else " Hub.current().send()\n"
    for name, nested in [("A", True), ("B", True), ("Z", False)]:
        body = " queue(() => {\n queue(() => {\n" + call + " })\n })\n" if nested else call
        (tmp_path / f"{name}.ts").write_text(
            "import {Hub} from './Hub'\nfunction run(){\n" + body + "}"
        )
    target = symbols(await backend.file_outline("Hub.ts"))["send"]
    group = "import_navigation" if static else "receiver_navigation"

    async def paths(limit, preferred=None):
        nav = (await backend.trace(target, limit=limit, preferred_caller=preferred))["navigation"]
        assert nav["scan"]["limited"] == (limit < 3)
        return [row["path"] for row in nav[group]["locations"]]

    assert await paths(1) == ["Z.ts"]
    assert await paths(1, "B.ts") == ["B.ts"]
    assert await paths(2, "B.ts") == ["B.ts", "Z.ts"]
    full = await paths(3)
    assert full[0] == "Z.ts" and set(full[1:]) == {"A.ts", "B.ts"}


@pytest.mark.parametrize("kind", ["function", "static", "receiver"])
async def test_direct_caller_pages_share_scan(tmp_path, backend, kind, monkeypatch):
    definitions = {
        "function": ("export function send() {}", "send", "send()"),
        "static": ("export class Hub {static send() {}}", "Hub", "Hub.send()"),
        "receiver": (
            "export class Hub {static current(): Hub {return new Hub()} send() {}}",
            "Hub",
            "Hub.current().send()",
        ),
    }
    code, name, call = definitions[kind]
    (tmp_path / "Hub.ts").write_text(code)
    for i in range(15):
        (tmp_path / f"P{i:02}.ts").write_text(
            f"import {{{name}}} from './Hub'\nexport function run(){{{call}}}"
        )
    target = symbols(await backend.file_outline("Hub.ts"))["send"]
    opts = dict(limit=6, depth=2, preferred_caller="P14.ts")
    first = await backend.trace(target, **opts)
    section = "receiver_navigation" if kind == "receiver" else "import_navigation"
    cursor = first["navigation"]["caller_page"]["next_cursor"]
    first["navigation"][section]["locations"].clear()
    with monkeypatch.context() as patch:

        async def no_rescan(*args, **kwargs):
            raise AssertionError("repeated parsing")

        patch.setattr(backend._builtin, "trace", no_rescan)
        paths = []
        token = None
        for number, length in enumerate((6, 6, 3), 1):
            page = await backend.trace(target, caller_cursor=token, **opts)
            assert not page["adapter_truncated"]
            assert len(json.dumps(page)) <= MAX_INDEX_OUTPUT_CHARS
            nav = page["navigation"]
            assert nav["scan"] == first["navigation"]["scan"] and nav["scan"]["limited"]
            meta = nav["caller_page"]
            assert meta["number"] == number and meta["direct_only"] and not meta["scan_incomplete"]
            assert len(nav[section]["locations"]) == length
            paths.extend(r["path"] for r in nav[section]["locations"] if r["hop"] == 1)
            token = meta.get("next_cursor")
        assert token is None and paths[0] == "P14.ts"
        assert sorted(paths) == [f"P{i:02}.ts" for i in range(15)]
    for change in ({"limit": 5}, {"depth": 1}, {"preferred_caller": None}):
        with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
            await backend.trace(target, caller_cursor=cursor, **{**opts, **change})
    with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
        await backend.trace(target + "2", caller_cursor=cursor, **opts)
    for direction in ("both", "outbound"):
        with pytest.raises(ValueError, match="caller_cursor"):
            await backend.trace(target, direction=direction, caller_cursor=cursor)
    with pytest.raises(ValueError, match="caller_cursor"):
        await backend.trace(target, caller_cursor="not-a-page")
    (tmp_path / "P12.ts").write_text("")
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await backend.trace(target, caller_cursor=cursor, **opts)


async def test_continuation_cap_and_expiration(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export function post() {}")
    (tmp_path / "Page.ts").write_text(
        "import {post} from './Api'\nfunction run(){\n" + " post()\n" * 30 + "}"
    )
    target = symbols(await backend.file_outline("Api.ts"))["post"]
    cursor = None
    lines = []
    for number in range(1, 5):
        nav = (await backend.trace(target, caller_cursor=cursor))["navigation"]
        meta = nav["caller_page"]
        assert meta["number"] == number and meta["scan_incomplete"]
        lines.extend(r["call_line"] for r in nav["import_navigation"]["locations"])
        cursor = meta.get("next_cursor")
        if number == 1:
            second = cursor
    assert cursor is None and lines == list(range(3, 27))
    await backend.aclose()
    with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
        await backend.trace(target, caller_cursor=second)


@pytest.mark.parametrize("preferred", [None, "Api.ts", "View.ts"])
async def test_builtin_pages_mix_local_and_imported_without_bridges(tmp_path, backend, preferred):
    (tmp_path / "Api.ts").write_text(
        "export function post(){}\n"
        "function local(){ post(); post() }\n"
        "function wrapper(){ local() }"
    )
    (tmp_path / "View.ts").write_text(
        "import {post} from './Api'\n"
        "export function show(){post()}\n"
        "export function edit(){post()}\n"
        "export function read(){post()}\n"
    )
    (tmp_path / "Other.ts").write_text("import {edit} from './View'; function nested(){edit()}")
    target = symbols(await backend.file_outline("Api.ts"))["post"]
    cursor = None
    seen = []
    for length in [2, 2, 1]:
        nav = (
            await backend.trace(
                target, preferred_caller=preferred, limit=2, depth=2, caller_cursor=cursor
            )
        )["navigation"]
        assert nav["scan"]["limited"]
        assert not nav["caller_page"]["scan_incomplete"]
        assert "method_navigation" not in nav
        rows = nav["locations"] + nav["import_navigation"]["locations"]
        assert len(rows) == length
        assert all(r["hop"] == 1 for r in rows)
        seen.extend(rows)
        cursor = nav["caller_page"].get("next_cursor")
    assert not cursor
    assert sorted(r["name"] for r in seen) == ["edit", "local", "local", "read", "show"]
    assert seen[0]["path"] == (preferred or "View.ts")
    assert len({r["call_byte_column"] for r in seen if r["name"] == "local"}) == 2
    both = (await backend.trace(target, limit=2, direction="both"))["navigation"]
    assert "caller_page" not in both


async def test_private_member_pagination_byte_columns_and_overflow(tmp_path, backend):
    (tmp_path / "Local.ts").write_text(
        "class Local { private fire() {}\n"
        " run() { '汉字'; this.fire(); this.fire() }\n"
        + "".join(f" run{i}(){{ this.fire() }}\n" for i in range(24))
        + "}"
    )
    target = symbols(await backend.file_outline("Local.ts"))["fire"]
    cursor = None
    seen = []
    for page in range(4):
        nav = (await backend.trace(target, caller_cursor=cursor, depth=2))["navigation"]
        assert nav["caller_page"]["number"] == page + 1
        assert nav["caller_page"]["scan_incomplete"]
        assert len(nav["locations"]) == 6
        seen.extend(nav["locations"])
        cursor = nav["caller_page"].get("next_cursor")
    assert not cursor
    first = len(" run() { '汉字'; ".encode()) + 1
    assert [r["call_byte_column"] for r in seen[:2]] == [first, first + len("this.fire(); ")]
    assert len({(r["call_line"], r["call_byte_column"]) for r in seen}) == 24


@pytest.mark.parametrize("builder", ["ForEach", "LazyForEach"])
async def test_component_modifiers_and_builders_stop_expansion(tmp_path, backend, builder):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Pane.ets").write_text(
        "@Component\nstruct Pane {\n"
        "  tap() {}\n"
        "  @Builder draw() {\n"
        "    Column() { Text('button') }\n"
        "    .onClick(() => { this.tap() }).margin(3)\n"
        "    Column() { Text('other') }.onCustom(() => this.tap())\n"
        f"    {builder}(items, (item: string) => {{\n"
        "      this.tap()\n"
        "    }, () => this.tap())\n"
        "    x.ForEach(items, () => this.tap())\n"
        "    rows.map(item => this.tap())\n"
        "  }\n"
        "  build() { this.draw() }\n}"
    )
    syms = symbols(await backend.file_outline("Pane.ets"))
    nav = (await backend.trace(syms["tap"], depth=2))["navigation"]
    first, second = nav["method_navigation"]["locations"]
    assert (first["event_line"], first["event"], first["call_line"]) == (6, "onClick", 6)
    assert (second["callback_line"], second["call_line"]) == (8, 9)
    assert second["callback_kind"] == builder
    page = (await backend.trace(syms["tap"], limit=1))["navigation"]
    assert page["method_navigation"]["locations"] == [first]
    cursor = page["caller_page"]["next_cursor"]
    last = (await backend.trace(syms["tap"], limit=1, caller_cursor=cursor))["navigation"]
    assert last["method_navigation"]["locations"] == [second]
    assert not last["caller_page"].get("next_cursor")
    down = (await backend.trace(syms["draw"], direction="outbound"))["navigation"]
    assert [r["call_line"] for r in down["callees"]] == [6, 9]


@pytest.mark.parametrize("extension", ["ts", "ets"])
async def test_namespace_function_import_two_hops_and_package(tmp_path, backend, extension):
    if extension == "ets":
        pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "lib").mkdir()
    (tmp_path / "oh-package.json5").write_text("{overrides:{'@app/route':'file:./lib'}}")
    (tmp_path / "lib/oh-package.json5").write_text("{name:'@app/route',main:'Index.ts'}")
    (tmp_path / "lib/Index.ts").write_text("export {Bus as Channel} from './Relay'")
    (tmp_path / "Api.ts").write_text("export class Api {static save(){} }")
    relay = "lib/Relay." + extension
    (tmp_path / relay).write_text(
        "import {Api as A} from '../Api'\nexport namespace Bus {\n"
        " export function post() { A.save() }\n function privateFn() {}\n}\n"
        "export namespace Other { export function post(){} }"
    )
    (tmp_path / "Page.ts").write_text(
        "import {Channel as C} from '@app/route'\nfunction run(){ C.post() }"
    )
    (tmp_path / "Shadow.ts").write_text(
        "import {Bus} from './lib/Relay'\nfunction run(Bus: any){ Bus.post() }"
    )
    rows = (await backend.file_outline(relay))["navigation"]["rows"]
    assert len(rows) == 2 and rows[0][1] == "Function" and rows[0][3].endswith(".Bus.post")
    target = symbols(await backend.file_outline("Api.ts"))["save"]
    run = symbols(await backend.file_outline("Page.ts"))["run"]
    up = (await backend.trace(target, depth=2))["navigation"]["import_navigation"]["locations"]
    assert [(r["path"], r["hop"]) for r in up] == [(relay, 1), ("Page.ts", 2)]
    assert (up[0]["namespace_line"], up[0]["namespace_name"]) == (2, "Bus")
    assert (up[1]["binding"], up[1]["target_namespace_line"], up[1]["target_function_line"]) == (
        "namespace_function",
        2,
        3,
    )
    assert up[1]["package_route"]["public_name"] == "Channel"
    assert [
        r["path"]
        for r in (await backend.trace(rows[0][3]))["navigation"]["import_navigation"]["locations"]
    ] == ["Page.ts"]
    down = (await backend.trace(run, direction="outbound", depth=2))["navigation"]["callees"]
    assert [r["qualified_name"] for r in down] == [rows[0][3], target]
    assert down[0]["binding"] == "namespace_function"
    assert down[1]["namespace_name"] == "Bus"


@pytest.mark.parametrize(
    "body",
    [
        "export namespace Route { function go() {} }",
        "export module Route { export function go() {} }",
        "export declare namespace Route { export function go(): void }",
        "export namespace Route { export function go() {} } declare namespace Route {}",
        "import {Other as Route} from './Data'; export namespace Route { export function go() {} }",
        "import * as Route from './Data'; export namespace Route { export function go() {} }",
        "import Route from './Data'; export namespace Route { export function go() {} }",
        "export namespace Route { export function go() {} export function go() {} }",
        "export namespace Route { export function go() {} } export namespace Route {}",
        "export namespace Route { export function go() {} } const Route = {}",
        "export namespace Route { export function go() {} } export {Data as Route} from './Data'",
        "export namespace Route { export namespace Child { export function go() {} } }",
    ],
)
async def test_namespace_ambiguous_or_nonpublic_members_not_linked(tmp_path, backend, body):
    (tmp_path / "Route.ts").write_text(body)
    (tmp_path / "Page.ts").write_text(
        "import {Route} from './Route'; function page(){ Route.go() }"
    )
    assert not symbols(await backend.file_outline("Route.ts"))
    page = symbols(await backend.file_outline("Page.ts"))["page"]
    assert not (await backend.trace(page, direction="outbound"))["navigation"]["callees"]


async def test_object_argument_arrow_registration_and_ambiguous_keys(tmp_path, backend):
    (tmp_path / "Api.ts").write_text(
        "export class Api {static load(){this.save()} static save(){}}"
    )
    (tmp_path / "Bridge.ts").write_text(
        "import {Api} from './Api'\nexport function hook(){\n"
        " wrap(() => {\n listen('tap', {\n action:\n () => { Api.load(); Api.load() }\n })\n })\n"
        " const saved = { action: () => Api.load() }\n"
        " listen({action: () => Api.load(), ...rest})\n"
        " listen({action: () => Api.load(), action: () => 0})\n"
        " listen({[key]: () => Api.load()})\n"
        " listen({nested: {action: () => Api.load()}})\n"
        " listen({action: function(){Api.load()}})\n}"
    )
    (tmp_path / "Page.ts").write_text("import {hook} from './Bridge'; function run(){ hook() }")
    target = symbols(await backend.file_outline("Api.ts"))["load"]
    hook = symbols(await backend.file_outline("Bridge.ts"))["hook"]
    rows = (await backend.trace(target, depth=2))["navigation"]["import_navigation"]["locations"]
    down = (await backend.trace(hook, direction="outbound", depth=2))["navigation"]["callees"]
    for group in [rows, down]:
        assert len(group) == 2 and len({r["call_byte_column"] for r in group}) == 2
        for row in group:
            assert row["callback_property"] == "action" and row["outer_callback_lines"] == [3]
            assert [
                row[k]
                for k in ("registration_line", "property_line", "callback_line", "call_line", "hop")
            ] == [4, 5, 6, 6, 1]


@pytest.mark.parametrize("count", [7, 24, 25])
async def test_outbound_pagination_and_snapshot_isolation(tmp_path, backend, count):
    (tmp_path / "Api.ts").write_text(
        "function leaf(){}\nfunction run(){\n" + "leaf()\n" * count + "}"
    )
    target = symbols(await backend.file_outline("Api.ts"))["run"]
    lines = []
    opts = dict(direction="outbound", limit=6, depth=2)
    cursor = None
    for number in range(1, 5):
        nav = (await backend.trace(target, callee_cursor=cursor, **opts))["navigation"]
        meta = nav["callee_page"]
        assert nav["scan"]["limited"] and meta["number"] == number and meta["direct_only"]
        assert meta["scan_incomplete"] == (count > 24)
        assert 0 < len(nav["callees"]) <= 6 and not nav["locations"]
        lines.extend(r["call_line"] for r in nav["callees"])
        cursor = meta.get("next_cursor")
        if number == 1:
            second = cursor
        if not cursor:
            break
    assert cursor is None and lines == list(range(3, 3 + min(count, 24)))
    with pytest.raises(ValueError, match="callee_cursor"):
        await backend.trace(target, callee_cursor=second)
    for change in [{"limit": 4}, {"depth": 1}]:
        with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
            await backend.trace(target, callee_cursor=second, **{**opts, **change})
    (tmp_path / "Api.ts").write_text("")
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await backend.trace(target, callee_cursor=second, **opts)


@pytest.mark.parametrize("ext", ["ts", "ets"])
async def test_static_inheritance_across_alias_and_export(tmp_path, backend, ext):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "oh-package.json5").write_text("{overrides:{'@app/kit':'file:./kit'}}")
    folder = tmp_path / "kit"
    folder.mkdir()
    (folder / "oh-package.json5").write_text("{name:'@app/kit',main:'Index.ts'}")
    (folder / "Index.ts").write_text("export {Child as Public} from './Child'")
    (folder / f"Base.{ext}").write_text("export class Base {\n static build(){ return 4 }\n}")
    (folder / f"Child.{ext}").write_text(
        "import {Base as B} from './Base';\nexport class Child\nextends B {\n static other(){}\n}"
    )
    (tmp_path / "Use.ts").write_text(
        "import {Public as Client} from '@app/kit'\nexport function run(){ return Client.build() }"
    )
    (tmp_path / "Shadow.ts").write_text(
        "import {Child} from './kit/Child'; function bad(Child:any){Child.build()}"
    )
    run = symbols(await backend.file_outline("Use.ts"))["run"]
    base = symbols(await backend.file_outline(f"kit/Base.{ext}"))["build"]
    down = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    up = (await backend.trace(base))["navigation"]["import_navigation"]["locations"]
    assert len(up) == len(down) == 1 and down[0]["qualified_name"] == base
    assert up[0]["target_path"] == down[0]["path"] == f"kit/Base.{ext}"
    for row in [*up, *down]:
        assert row["derived_path"] == f"kit/Child.{ext}"
        assert row["binding"] == "inherited_static"
        assert (row["imported"], row["local"], row["base_local"], row["base_class"]) == (
            "Child",
            "Client",
            "B",
            "Base",
        )
        assert row["package_route"]["public_name"] == "Public"
        assert [
            row[k]
            for k in (
                "base_import_line",
                "derived_line",
                "extends_line",
                "derived_end_line",
                "base_line",
                "base_method_line",
            )
        ] == [1, 2, 3, 5, 1, 2]


@pytest.mark.parametrize(
    "body",
    [
        "static save() {}",
        "static get save(){return 3}",
        "static save=()=>1",
        "static [key](){}",
        "static { Object.assign(this, replacement) }",
        "save(){}",
        "static 'save'(){}",
    ],
)
async def test_inheritance_does_not_skip_own_members(tmp_path, backend, body):
    (tmp_path / "Base.ts").write_text("export class Base { static save(){} }")
    (tmp_path / "Child.ts").write_text(
        "import {Base} from './Base'; export class Child extends Base {" + body + "}"
    )
    (tmp_path / "Use.ts").write_text(
        "import {Child} from './Child'; function run(){ Child.save() }"
    )
    run = symbols(await backend.file_outline("Use.ts"))["run"]
    base = symbols(await backend.file_outline("Base.ts"))["save"]
    down = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    assert all(row["path"] != "Base.ts" for row in down)
    assert not (await backend.trace(base))["navigation"]["import_navigation"]["locations"]


@pytest.mark.parametrize(
    "base,child",
    [
        ("private static save(){}", "extends Base"),
        ("protected static save(){}", "extends Base"),
        ("static save(){}", "extends mixin(Base)"),
        ("static save(){}", "extends Other"),
        ("static save(){}", "extends Base { } export namespace Child"),
    ],
)
async def test_inheritance_rejects_unverified_class_route(tmp_path, backend, base, child):
    (tmp_path / "Base.ts").write_text("export class Base {" + base + "}")
    (tmp_path / "Child.ts").write_text(
        "import {Base} from './Base'; export class Child " + child + " {}"
    )
    (tmp_path / "Use.ts").write_text(
        "import {Child} from './Child'; function run(){ Child.save() }"
    )
    run = symbols(await backend.file_outline("Use.ts"))["run"]
    assert not (await backend.trace(run, direction="outbound"))["navigation"]["callees"]


async def test_namespace_private_siblings_are_not_exported(tmp_path, backend):
    (tmp_path / "Api.ts").write_text(
        "export namespace Shop {\nexport function run(){ inner() }\n"
        "function inner(){ final() }\nexport function final(){}\n}\n"
        "export namespace Bag { export function call(){ inner() } function inner(){} }\n"
        "export namespace Fake { export function call(inner:any){ inner() } function inner(){} }"
    )
    (tmp_path / "Other.ts").write_text("import {Shop} from './Api'; function bad(){ Shop.inner() }")
    page = (await backend.file_outline("Api.ts"))["navigation"]["rows"]
    assert all(row[0] != "inner" for row in page)

    def qn(end):
        return next(row[3] for row in page if row[3].endswith(end))

    down = (await backend.trace(qn(".Shop.run"), direction="outbound", depth=2))["navigation"][
        "callees"
    ]
    assert [(e["name"], e["hop"], e["exported"]) for e in down] == [
        ("inner", 1, False),
        ("final", 2, True),
    ]
    assert all(e["binding"] == "namespace_local" for e in down)
    reverse = (await backend.trace(down[0]["qualified_name"]))["navigation"]
    assert [e["name"] for e in reverse["locations"]] == ["run"]
    bad = symbols(await backend.file_outline("Other.ts"))["bad"]
    for symbol in (bad, qn(".Fake.call")):
        assert not (await backend.trace(symbol, direction="outbound"))["navigation"]["callees"]
    bag = (await backend.trace(qn(".Bag.call"), direction="outbound"))["navigation"]["callees"]
    assert bag[0]["qualified_name"].endswith(".Bag.inner")


@pytest.mark.parametrize("n", [24, 80, 150])
async def test_dense_direct_calls_preserve_byte_columns_and_late_targets(tmp_path, backend, n):
    (tmp_path / "Run.ts").write_text(
        "function tick(){} function tail(){}\nfunction run(){\n'中'; "
        + "tick(); " * n
        + "tail();\n}"
    )
    run = symbols(await backend.file_outline("Run.ts"))["run"]
    cursor = None
    groups = []
    for i in range(4):
        res = await backend.trace(run, direction="outbound", limit=6, callee_cursor=cursor)
        assert not res["adapter_truncated"]
        nav = res["navigation"]
        assert len(nav["callees"]) <= 6
        groups.extend(nav["callees"])
        meta = nav.get("callee_page", {})
        if i == 0:
            assert any(r["name"] == "tail" for r in groups)
        assert meta.get("scan_incomplete", False) == (n > 138)
        cursor = meta.get("next_cursor")
        if not cursor:
            break
    assert not cursor
    positions = [
        s["call_byte_column"]
        for r in groups
        if r["name"] == "tick"
        for s in [r, *r.get("additional_sites", [])]
    ]
    assert sorted(positions) == [8 + 8 * i for i in range(min(n, 138))]
    assert all(len(r.get("additional_sites", [])) <= 5 for r in groups)


async def test_dense_callback_positions_keep_each_registration_and_binding(tmp_path, backend):
    (tmp_path / "Api.ts").write_text("export class Api { static act(){} static done(){} }")
    (tmp_path / "Page.ts").write_text(
        "import {Api as A, Api as B} from './Api'\nfunction run(){\n"
        + "subscribe({\n  ready: () => A.act()\n})\n" * 25
        + "subscribe({ stop: () => A.act() })\n"
        + "subscribe({ ready: () => B.act() })\nA.act()\nA.done()\n}"
    )
    run = symbols(await backend.file_outline("Page.ts"))["run"]
    cursor = None
    actual = []
    for _ in range(4):
        nav = (await backend.trace(run, direction="outbound", limit=6, callee_cursor=cursor))[
            "navigation"
        ]
        assert not nav["callee_page"]["scan_incomplete"]
        for row in nav["callees"]:
            for site in [row, *row.get("additional_sites", [])]:
                actual.append(
                    (
                        row["local"],
                        row["name"],
                        row.get("callback_property"),
                        site.get("registration_line"),
                        site.get("property_line"),
                        site.get("callback_line"),
                        site["call_line"],
                    )
                )
        cursor = nav["callee_page"].get("next_cursor")
        if not cursor:
            break
    assert not cursor
    expected = [("A", "act", "ready", n - 1, n, n, n) for n in range(4, 78, 3)]
    expected.extend(
        [
            ("A", "act", "stop", 78, 78, 78, 78),
            ("B", "act", "ready", 79, 79, 79, 79),
            ("A", "act", None, None, None, None, 80),
            ("A", "done", None, None, None, None, 81),
        ]
    )
    assert sorted(actual, key=lambda item: item[-1]) == expected


@pytest.mark.parametrize("ext", ["ts", "ets"])
@pytest.mark.parametrize("source", ["./core", "./core/index", "./core/index.{ext}"])
async def test_derived_local_backtrace_keeps_base_binding_and_next_hop(
    tmp_path, backend, ext, source
):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "core").mkdir()
    path = f"core/index.{ext}"
    (tmp_path / path).write_text("export class Writer { static save(){} }")
    child = f"Child.{ext}"
    (tmp_path / child).write_text(
        "import { Writer as Base } from '" + source.format(ext=ext) + "'\n"
        "export class Child extends Base {\n"
        " static run(){ Child.save(); Child.save() }\n"
        "}\nexport function send(){ Child.save() }"
    )
    (tmp_path / "Entry.ts").write_text(
        "import { Child as Local } from './Child'; function start(){ Local.run() }"
    )
    parent = symbols(await backend.file_outline(path))["save"]
    run = symbols(await backend.file_outline(child))["run"]
    nav = (await backend.trace(parent, depth=2))["navigation"]
    rows = nav["import_navigation"]["locations"]
    assert [(r["name"], r["hop"]) for r in rows] == [
        ("run", 1),
        ("run", 1),
        ("send", 1),
        ("start", 2),
    ]
    assert rows[-1]["target_path"] == child and "derived_local" not in rows[-1]
    down = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    assert len(down) == 2 and all(r["qualified_name"] == parent for r in down)
    assert [r["call_byte_column"] for r in rows[:2]] == [r["call_byte_column"] for r in down]
    for r in [*rows[:3], *down]:
        assert r["binding"] == "inherited_static" and r["derived_local"]
        assert r["imported"] == r["base_class"] == "Writer"
        assert r["base_local"] == "Base" and r["local"] == r["derived_class"] == "Child"
        assert r["derived_path"] == child and r["import_line"] == r["base_import_line"] == 1
        assert "package_route" not in r


@pytest.mark.parametrize(
    "body",
    [
        "static save(){} static run(){ Child.save() }",
        "static run(Child:any){ Child.save() }",
        "static run(){ const {Child}=map; Child.save() }",
        "static run(){ Child.save?.() }",
        "static run(){ Child['save']() }",
        "static get save(){ return fn } static run(){ Child.save() }",
        "static run(){ let C = Child; C.save() }",
    ],
)
async def test_local_inherited_rejects_indirect_or_shadowed_members(tmp_path, backend, body):
    (tmp_path / "Base.ts").write_text("export class Base { static save(){} }")
    (tmp_path / "Child.ts").write_text(
        "import {Base} from './Base'; export class Child extends Base {" + body + "}"
    )
    parent = symbols(await backend.file_outline("Base.ts"))["save"]
    run = symbols(await backend.file_outline("Child.ts"))["run"]
    assert not (await backend.trace(parent))["navigation"]["import_navigation"]["locations"]
    down = (await backend.trace(run, direction="outbound"))["navigation"]["callees"]
    assert all(r["qualified_name"] != parent for r in down)


async def test_inheritance_prefilter_reserves_parse_budget_for_resolvable_import(tmp_path, backend):
    (tmp_path / "Base.ts").write_text("export class Base { static save(){} }")
    for i in range(70):
        (tmp_path / f"Noise{i}.ts").write_text(
            "import {Base} from '@different/core'; export class Noise extends Base {}"
        )
    (tmp_path / "Target.ts").write_text(
        "import {Base} from './Base'; export class Child extends Base {"
        " static run(){Child.save()} }"
    )
    parent = symbols(await backend.file_outline("Base.ts"))["save"]
    nav = (await backend.trace(parent, depth=1))["navigation"]
    assert not nav["scan"]["limited"] and nav["scan"]["parsed_files"] == 2
    assert [r["name"] for r in nav["import_navigation"]["locations"]] == ["run"]


STYLE_PAGE = """@Component
struct Page {
  build() {
    Column() {
      Button('提交').height(48)
        .stateStyles({ normal: { .backgroundColor(Color.Red) } })
        .onClick(() => this.save())
    }
  }
  save() {}
}
"""


async def test_arkui_style_recovery_preserves_source_positions_and_diagnostics(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    path = "Page.ets"
    (tmp_path / path).write_text(STYLE_PAGE)
    strict, parse = import_callers.snapshot_parser({path: STYLE_PAGE.encode()})
    assert parse(path) is None and strict["parse_errors"] == 1
    page = await backend.file_outline(path)
    names = symbols(page)
    up = (await backend.trace(names["save"], depth=2))["navigation"]
    down = (await backend.trace(names["build"], direction="outbound"))["navigation"]
    for result in (page["navigation"], up, down):
        scan = result["scan"]
        assert scan["parse_errors"] == scan["recovered_files"] == scan["parsed_files"] == 1
        assert scan["parsed_bytes"] == len(STYLE_PAGE.encode())
        assert not scan["limited"]
    (caller,) = up["method_navigation"]["locations"]
    (callee,) = down["callees"]
    assert caller["name"] == "build" and callee["qualified_name"] == names["save"]
    for site in (caller, callee):
        assert site["event"] == "onClick" and site["event_line"] == site["call_line"] == 7
        assert site["call_byte_column"] == STYLE_PAGE.splitlines()[6].index("this.save") + 1
    assert (tmp_path / path).read_text() == STYLE_PAGE


@pytest.mark.parametrize(
    "old,new",
    [
        ("save() {}", "save() { const value = ; }"),
        (".onClick", ".onChange"),
        (".onClick", "\n        .onClick"),
        (".stateStyles", ".otherStyles"),
        ("build()", "helper()"),
        ("Button('提交').height(48)", "service"),
        (".onClick(() => this.save())", ".onClick()"),
        ("struct Page", "class Page"),
    ],
)
def test_arkui_style_recovery_rejects_other_gaps_and_owners(old, new):
    pytest.importorskip("tree_sitter_arkts")
    source = STYLE_PAGE.replace(old, new).encode()
    scan, parse = import_callers.snapshot_parser({"Page.ets": source}, recover_styles=True)
    assert parse("Page.ets") is None
    assert scan["parse_errors"] == 1 and "recovered_files" not in scan


async def test_arkui_recovery_stays_partial_on_every_caller_page(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    lines = STYLE_PAGE.splitlines(keepends=True)
    source = "".join(lines[:4] + lines[4:7] * 7 + lines[7:])
    (tmp_path / "Page.ets").write_text(source)
    save = symbols(await backend.file_outline("Page.ets"))["save"]
    cursor = None
    for count in (6, 1):
        nav = (await backend.trace(save, limit=6, caller_cursor=cursor))["navigation"]
        assert nav["caller_page"]["scan_incomplete"]
        assert nav["scan"]["parse_errors"] == nav["scan"]["recovered_files"] == 1
        assert len(nav["method_navigation"]["locations"]) == count
        cursor = nav["caller_page"].get("next_cursor")
        assert bool(cursor) == (count == 6)


@pytest.mark.parametrize("owner,ext", [("class", "ts"), ("struct", "ets")])
async def test_direct_instance_initializer_is_a_site_only(tmp_path, backend, owner, ext):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Api.ts").write_text("export class Api { static getValue(){return 42} }")
    file = f"View.{ext}"
    (tmp_path / file).write_text(
        "import {Api as Store} from './Api'\n"
        f"export {owner} View {{\n"
        " private state: number =\n  Store.getValue()\n"
        " run(){ this.state() }\n}"
    )
    get = symbols(await backend.file_outline("Api.ts"))["getValue"]
    page = await backend.file_outline(file)
    state = symbols(page)["state"]
    assert [r[1] for r in page["navigation"]["rows"] if r[0] == "state"] == ["FieldInitializer"]
    with pytest.raises(CodeIndexUnavailable, match="only support outbound"):
        await backend.trace(state)
    assert not (await backend.trace(symbols(page)["run"], direction="outbound"))["navigation"][
        "callees"
    ]
    up = (await backend.trace(get, depth=2))["navigation"]
    (row,) = up["import_navigation"]["locations"]
    assert row["name"] == "state" and row["start_line"] == 3
    assert "method_navigation" not in up
    (down,) = (await backend.trace(state, direction="outbound"))["navigation"]["callees"]
    assert down["qualified_name"] == get
    for site in (row, down):
        assert site["caller_kind"] == "field_initializer" and site["owner_line"] == 2
        assert site["call_line"] == 4 and site["hop"] == 1 and site["local"] == "Store"


@pytest.mark.parametrize(
    "field",
    [
        "static state = Api.load()",
        "state = Api?.load()",
        "state = Api.load?.()",
        "state = Api['load']()",
        "state = Api.load().then(save)",
        "state = cond ? Api.load() : 2",
        "state = Api.load(); state = 1",
        "state = function(){ return Api.load() }",
    ],
)
async def test_unsupported_initializers_do_not_create_edges(tmp_path, backend, field):
    (tmp_path / "Api.ts").write_text("export class Api { static load(){} }")
    (tmp_path / "View.ts").write_text("import {Api} from './Api'; class View {" + field + "}")
    load = symbols(await backend.file_outline("Api.ts"))["load"]
    assert not (await backend.trace(load))["navigation"]["import_navigation"]["locations"]
    assert "state" not in symbols(await backend.file_outline("View.ts"))


@pytest.mark.parametrize("constructor", ["new Gesture", "listen"])
async def test_outer_options_and_constructor_registration_are_terminal(
    tmp_path, backend, constructor
):
    (tmp_path / "Api.ts").write_text("export class Api { static load(){} }")
    (tmp_path / "Page.ts").write_text(
        "import {Api} from './Api'\nexport function setup(){\n"
        + constructor
        + "({\n onClick: () => {\n Api.load()\n"
        " ready.then(x => {\n Api.load()\n })\n }\n})\n"
        "new Gesture({ onClick: () => Api.load(), ...rest })\n"
        "listen({ onClick: () => {\n listen({ other: () => Api.load() })\n } })\n}"
    )
    (tmp_path / "Start.ts").write_text("import {setup} from './Page'; function run(){setup()}")
    load = symbols(await backend.file_outline("Api.ts"))["load"]
    setup = symbols(await backend.file_outline("Page.ts"))["setup"]
    up = (await backend.trace(load, depth=2))["navigation"]["import_navigation"]["locations"]
    down = (await backend.trace(setup, direction="outbound", depth=2))["navigation"]["callees"]
    for rows in (up, down):
        a, b = sorted(rows, key=lambda r: r["call_line"])
        for row in rows:
            assert row["registration_line"] == 3 and row["property_line"] == 4
            assert row["callback_property"] == "onClick" and row["hop"] == 1
        assert a["callback_line"] == 4 and a["call_line"] == 5
        assert "outer_callback_lines" not in a and "option_callback_line" not in a
        assert b["outer_callback_lines"] == [4] and b["option_callback_line"] == 4
        assert b["callback_line"] == 6 and b["call_line"] == 7


async def test_bridge_overflow_reports_missing_second_hop_and_allows_direct_followup(
    tmp_path, backend
):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Api.ts").write_text("export class Api { static load(){} }")
    (tmp_path / "Page.ets").write_text(
        "import {Api} from './Api'\n@Component\nstruct Page {\n"
        " build(){ this.open() }\n open(){ Api.load() }\n}"
    )
    load = symbols(await backend.file_outline("Api.ts"))["load"]
    direct = (await backend.trace(load, depth=1, limit=1))["navigation"]
    assert not direct["scan"]["limited"] and "method_bridge_limited" not in direct["scan"]
    both = (await backend.trace(load, depth=2, limit=1))["navigation"]
    assert both["scan"]["limited"] and both["scan"]["method_bridge_limited"]
    assert not both["scan"]["parse_errors"] and "caller_page" not in both
    (row,) = both["import_navigation"]["locations"]
    target = symbols(await backend.file_outline(row["path"]))[row["name"]]
    followup = (await backend.trace(target, depth=1, limit=1))["navigation"]
    assert not followup["scan"]["limited"]
    assert followup["method_navigation"]["locations"][0]["call_line"] == 4


async def test_struct_method_callbacks_keep_registration_and_stop_at_callback(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text(
        "@Component\nstruct Page {\n save() {}\n build() { this.show() }\n show() {\n"
        "  result.then(x => this.save())\n"
        "  dialog({\n   action: {\n    click: () => this.save()\n   }\n  })\n"
        "  Button('OK').onClick(() => {\n   setTimeout(() => this.save(), 20)\n  })\n"
        " }\n}"
    )
    names = symbols(await backend.file_outline("Page.ets"))
    up = (await backend.trace(names["save"], depth=2))["navigation"]["method_navigation"]
    down = (await backend.trace(names["show"], direction="outbound", depth=2))["navigation"]
    for rows in [up["locations"], down["callees"]]:
        then, options, timer = sorted(rows, key=lambda r: r["call_line"])
        assert all(r["hop"] == 1 for r in rows)
        assert then["callback_kind"] == "then" and then["callback_registration_line"] == 6
        assert options["callback_kind"] == "options" and options["registration_line"] == 7
        assert options["parent_property"] == "action" and options["parent_property_line"] == 8
        assert options["callback_property"] == "click" and options["callback_line"] == 9
        assert timer["callback_kind"] == "setTimeout" and timer["outer_callback_lines"] == [12]
        assert timer["callback_registration_line"] == timer["callback_line"] == 13




async def test_option_array_distinguishes_invocation_from_stored_field(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text("""@Component
struct Page {
 save() {}
 options = [{ action: () => this.save() }]
 build() {
  dialog({ options: [{ action: () => this.save() }] })
  consume([{ action: () => this.save() }])
 }
}""")
    names = symbols(await backend.file_outline("Page.ets"))
    up = (await backend.trace(names["save"], depth=2, expand_components=True))["navigation"]
    rows = up["method_navigation"]["locations"]
    assert [(r["callback_kind"], r["call_line"]) for r in rows] == [
        ("field_options", 4), ("options", 6)
    ]
    stored = rows[0]
    assert stored["option_item_line"] == 4
    assert stored["parent_property"] == "options" and stored["parent_property_line"] == 4
    assert stored["callback_property"] == "action" and stored["property_line"] == 4
    assert "registration_line" not in stored and "outer_callback_lines" not in stored
    assert up["scan"]["limited"] is False
    down = (await backend.trace(names["build"], direction="outbound"))["navigation"]
    assert [r["call_line"] for r in down["callees"]] == [6]


@pytest.mark.parametrize("array", [
    "[{action: () => this.save()}, ...other]",
    "[, {action: () => this.save()}]",
    "[{action: () => this.save(), action: () => this.save()}]",
    "[{['action']: () => this.save()}]",
])
async def test_option_array_rejects_ambiguous_shapes(tmp_path, backend, array):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text(f"""@Component
struct Page {{
 save() {{}}
 options = {array}
}}""")
    names = symbols(await backend.file_outline("Page.ets"))
    nav = (await backend.trace(names["save"], depth=2, expand_components=True))["navigation"]
    assert nav.get("method_navigation", {}).get("locations", []) == []


async def test_authorization_continuation_and_back_press_are_separate(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text("""@Component
struct Page {
 save() {}
 build() {
  authorize.authorizeNotification(() => {
   request().then(() => this.save()).catch(() => this.save())
  })
  Button('back').onBackPressed(() => this.save())
 }
}""")
    names = symbols(await backend.file_outline("Page.ets"))
    navigation = (await backend.trace(
        names["save"], depth=2, expand_components=True
    ))["navigation"]
    up = navigation["method_navigation"]
    assert sorted(r["call_line"] for r in up["locations"]) == [6, 6, 8]
    first, second = [
        row for row in up["locations"] if row.get("callback_kind") in {"then", "catch"}
    ]
    back, = [row for row in up["locations"] if row.get("event") == "onBackPressed"]
    for row in (first, second):
        assert row["callback_kind"] in {"then", "catch"}
        assert row["callback_line"] == 6
        assert row["outer_callback_lines"] == [5]
        assert row["outer_registration_lines"] == [5]
    assert back["event"] == "onBackPressed" and back["event_line"] == 8


@pytest.mark.parametrize("statement", [
    "const saved = [{ action: () => this.save() }]",
    "getOptions([{ action: () => this.save() }])",
    "const saved = [{ action: () => this.save(), ...extra }]",
])
async def test_stored_options_are_struct_instance_fields_only(tmp_path, backend, statement):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text(f"""@Component
struct Page {{
 save() {{}}
 build() {{
  {statement}
 }}
}}""")
    names = symbols(await backend.file_outline("Page.ets"))
    nav = (await backend.trace(names["save"], depth=2, expand_components=True))["navigation"]
    assert not nav.get("method_navigation", {}).get("locations", [])


@pytest.mark.parametrize(
    "statement",
    [
        "data.map(() => this.save())",
        "data.then(ok, () => this.save())",
        "data.then(function(){ this.save() })",
        "data.then(() => this.save?.())",
        "dialog({ item: { action: () => this.save() }, ...rest })",
        "dialog({ item: { action: () => this.save(), action: () => 1 } })",
        "dialog({ item: { nested: { action: () => this.save() } } })",
        "const saved = { item: { action: () => this.save() } }",
        "timers.setTimeout(() => this.save(), 10)",
    ],
)
async def test_unverified_component_callbacks_are_excluded(tmp_path, backend, statement):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text(
        "@Component\nstruct Page {\n save() {}\n build() {\n" + statement + "\n }\n}"
    )
    names = symbols(await backend.file_outline("Page.ets"))
    nav = (await backend.trace(names["save"]))["navigation"]
    assert not nav["method_navigation"]["locations"]
    down = (await backend.trace(names["build"], direction="outbound"))["navigation"]
    assert not down["callees"]


@pytest.mark.parametrize("receiver", [False, True])
@pytest.mark.parametrize("count", [2, 7, 9])
async def test_component_continuations_share_one_scan(
    tmp_path, backend, monkeypatch, receiver, count
):
    pytest.importorskip("tree_sitter_arkts")
    definition, call = (
        ("static instance(): Api { return new Api() } load(){}", "Api.instance().load()")
        if receiver else ("static load(){}", "Api.load()")
    )
    (tmp_path / "Api.ts").write_text(f"export class Api {{ {definition} }}")
    source = (
        "import {Api} from './Api'\n@Component\nstruct Page {\n"
        f" open(){{ {call} }}\n build(){{\n" + "  this.open()\n" * count + " }\n}"
    )
    (tmp_path / "Page.ets").write_text(source)
    target = symbols(await backend.file_outline("Api.ts"))["load"]
    opts = dict(depth=2, limit=2, preferred_caller="Page.ets")
    for direction in ("both", "inbound"):
        nav = (await backend.trace(target, direction=direction, **opts))["navigation"]
        assert nav["scan"]["method_bridge_limited"] and nav["scan"]["limited"]
        assert ("method_page" in nav) == (direction == "inbound")
        assert "caller_page" not in nav
        assert len(nav["method_navigation"]["locations"]) == 1
    section = "receiver_navigation" if receiver else "import_navigation"
    assert nav[section]["locations"][0]["start_line"] == 4
    first = nav["method_page"]["next_cursor"]

    async def no_rescan(*args, **kwargs):
        raise AssertionError("repeated parsing")

    monkeypatch.setattr(backend._builtin, "trace", no_rescan)
    cursor = None
    lines = []
    for number in range(1, 5):
        result = await backend.trace(target, caller_cursor=cursor, **opts)
        assert not result["adapter_truncated"] and len(json.dumps(result)) <= MAX_INDEX_OUTPUT_CHARS
        page = result["navigation"]
        assert page["scan"] == nav["scan"] and page["function"] == target
        meta = page["method_page"]
        assert meta["number"] == number and not meta["direct_only"]
        assert meta["scan_incomplete"] == (count > 7)
        assert (section in page) == (number == 1)
        rows = page["method_navigation"]["locations"]
        assert not page["locations"] and 0 < len(rows) <= 2
        for row in rows:
            assert row["callee_line"] == 4 and row["callee"] == "open" and row["hop"] == 2
            lines.append(row["call_line"])
        cursor = meta.get("next_cursor")
        if not cursor:
            break
    assert cursor is None and lines == list(range(6, 6 + min(count, 7)))
    for change in ({"limit": 1}, {"depth": 1}, {"preferred_caller": None}):
        with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
            await backend.trace(target, caller_cursor=first, **{**opts, **change})
    (tmp_path / "Page.ets").write_text(source + "\n")
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await backend.trace(target, caller_cursor=first, **opts)


async def test_local_direct_calls_precede_component_continuations(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Hub.ts").write_text(
        "export function save() {}\nfunction local() { save() }"
    )
    (tmp_path / "Page.ets").write_text(
        "import {save} from './Hub'\n@Component\nstruct Page {\n"
        " open(){ save() }\n build(){ this.open() }\n}"
    )
    target = symbols(await backend.file_outline("Hub.ts"))["save"]
    nav = (await backend.trace(target, depth=2, limit=2))["navigation"]
    assert nav["locations"][0]["name"] == "local"
    assert nav["import_navigation"]["locations"][0]["name"] == "open"
    assert "method_navigation" not in nav
    token = nav["method_page"]["next_cursor"]
    page = (await backend.trace(target, depth=2, limit=2, caller_cursor=token))["navigation"]
    assert not page["locations"] and "import_navigation" not in page
    assert page["method_navigation"]["locations"][0]["call_line"] == 5
    assert not page["method_page"]["scan_incomplete"]
    # With only one slot the existing direct-only paging contract takes precedence.
    first = (await backend.trace(target, depth=2, limit=1))["navigation"]
    assert first["caller_page"]["direct_only"] and "method_page" not in first
    assert "method_navigation" not in first


@pytest.mark.parametrize("receiver", [False, True])
@pytest.mark.parametrize("count", [1, 3, 5, 6])
async def test_component_pages_after_direct_overflow(
    tmp_path, backend, monkeypatch, receiver, count
):
    pytest.importorskip("tree_sitter_arkts")
    definition, call = (
        ("static instance(): Api { return new Api() } load(){}", "Api.instance().load()")
        if receiver else ("static load(){}", "Api.load()")
    )
    (tmp_path / "Api.ts").write_text(f"export class Api {{ {definition} }}")
    source = (
        "import {Api} from './Api'\n@Component\nstruct Page {\n"
        f" a(){{ {call} }}\n b(){{ {call} }}\n c(){{ {call} }}\n"
        " build(){\n" + "".join(f"  this.{'abc'[i % 3]}()\n" for i in range(count)) + " }\n}"
    )
    (tmp_path / "Page.ets").write_text(source)
    target = symbols(await backend.file_outline("Api.ts"))["load"]
    opts = dict(depth=2, limit=2)
    simple = (await backend.trace(target, **opts))["navigation"]
    assert simple["caller_page"]["direct_only"] and "method_navigation" not in simple
    old = simple["caller_page"]["next_cursor"]
    opts["expand_components"] = True
    with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
        await backend.trace(target, **opts, caller_cursor=old)
    calls = []
    original = import_callers._component_edges

    def record(body):
        calls.append(body.id)
        return original(body)

    monkeypatch.setattr(import_callers, "_component_edges", record)
    section = "receiver_navigation" if receiver else "import_navigation"
    cursor = None
    collected = []
    for number in range(1, 5):
        page = (await backend.trace(target, **opts, caller_cursor=cursor))["navigation"]
        meta = page["method_page"]
        assert meta["number"] == number and meta["page_size"] == 2
        assert meta["direct_count"] == 3 and meta["total_count"] == min(8, 3 + count)
        assert meta["scan_incomplete"] == (count > 5)
        assert not meta["direct_only"] and page["scan"]["method_bridge_limited"]
        rows = page.get(section, {}).get("locations", [])
        sites = page.get("method_navigation", {}).get("locations", [])
        assert len(rows) == (2, 1, 0, 0)[number - 1]
        assert 1 <= len(rows + sites) <= 2 and not page["locations"]
        for row in rows + sites:
            line = source.splitlines()[row["call_line"] - 1]
            assert line[row["call_byte_column"] - 1:].startswith(
                ("load" if receiver else "Api") if row["hop"] == 1 else "this."
            )
        collected.extend(rows + sites)
        cursor = meta.get("next_cursor")
        if number == 1:
            first = cursor
        if not cursor:
            break
    assert len(calls) == 1 and cursor is None
    assert [r["name"] for r in collected[:3]] == ["a", "b", "c"]
    assert len(collected) == min(8, 3 + count)
    for row in collected[3:]:
        assert row["hop"] == 2 and row["callee"] == "abc"[row["callee_line"] - 4]
    assert first != old
    with pytest.raises(CodeIndexUnavailable, match="cursor_invalid"):
        await backend.trace(target, depth=2, limit=2, caller_cursor=first)
    (tmp_path / "Page.ets").write_text(source + "\n")
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await backend.trace(target, **opts, caller_cursor=first)


@pytest.mark.parametrize("receiver", [False, True])
@pytest.mark.parametrize("local", [False, True])
async def test_single_component_overflow_is_bound_to_first_direct_row(
    tmp_path, backend, receiver, local
):
    pytest.importorskip("tree_sitter_arkts")
    definition, call = (
        ("static instance(): Api { return new Api() } load(){}", "Api.instance().load()")
        if receiver else ("static load(){}", "Api.load()")
    )
    tail = (" run(){ this.load() }" if receiver else " run(){ Api.load() }") if local else ""
    (tmp_path / "Api.ts").write_text(f"export class Api {{ {definition}{tail} }}")
    (tmp_path / "Page.ets").write_text(
        "import {Api} from './Api'\n@Component\nstruct Page {\n"
        + "".join(f" {n}(){{ {call} }}\n" for n in "abcd")
        + f" e(){{ {call}; {call} }}\n"
        + " build(){ this.a(); this.b(); this.c(); this.d(); this.e() }\n}"
    )
    target = symbols(await backend.file_outline("Api.ts"))["load"]
    direct, separate = [], []
    cursor = None
    for number in range(1, 5):
        result = await backend.trace(
            target, depth=2, limit=2, caller_cursor=cursor, expand_components=True
        )
        assert not result["adapter_truncated"] and "_single" not in json.dumps(result)
        page = result["navigation"]
        meta = page["method_page"]
        assert meta["number"] == number and meta["total_count"] == 8
        assert meta["direct_count"] == 6 + local and not meta["scan_incomplete"]
        section = "receiver_navigation" if receiver else "import_navigation"
        direct.extend(page.get(section, {}).get("locations", []))
        separate.extend(page.get("method_navigation", {}).get("locations", []))
        cursor = meta.get("next_cursor")
    assert cursor is None and [r["name"] for r in direct] == list("abcdee")
    assert [r["callee"] for r in separate] == list("ab"[:2 - local])
    attached = [r for r in direct if "component_site" in r]
    assert [r["name"] for r in attached] == list("abcde"[2 - local:])
    assert "component_site" not in direct[-1]
    for row in attached:
        child = row["component_site"]
        assert not child.keys() & {"hop", "path", "callee", "callee_line", "struct_name"}
        assert child["name"] == "build" and child["call_line"] == 9
        assert child["call_byte_column"] == 11 + 10 * "abcde".index(row["name"])


async def test_oversized_component_attachment_preserves_direct_page(backend):
    data = {
        "locations": [],
        "import_navigation": {
            "locations": [{"name": "load", "component_site": {"name": "x" * 1600}}]
        },
        "method_navigation": {"locations": [{"name": "build"}]},
        "method_page": {"scan_incomplete": False, "direct_count": 1},
    }
    pages = backend._trace_pages(data, (), 1)
    first = pages[""]
    assert not first["adapter_truncated"]
    assert all(p["navigation"]["method_page"]["scan_incomplete"] for p in pages.values())
    assert first["navigation"]["import_navigation"]["locations"] == [{"name": "load"}]


async def test_local_direct_call_filling_last_slot_marks_omitted_component(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Hub.ts").write_text("export function save() {}\nfunction local() { save() }")
    (tmp_path / "Page.ets").write_text(
        "import {save} from './Hub'\n@Component\nstruct Page {\n"
        " open(){ save(); save(); save() }\n build(){ this.open() }\n}"
    )
    target = symbols(await backend.file_outline("Hub.ts"))["save"]
    page = (await backend.trace(target, depth=2, limit=1, expand_components=True))["navigation"]
    assert page["caller_page"]["scan_incomplete"] and page["scan"]["method_bridge_limited"]
    assert "method_navigation" not in page


@pytest.mark.parametrize("local_first", [True, False])
async def test_preferred_direct_pages_keep_parents_before_sites(tmp_path, backend, local_first):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Hub.ts").write_text("export function save() {}\nfunction local() { save() }")
    (tmp_path / "Page.ets").write_text(
        "import {save} from './Hub'\n@Component\nstruct Page {\n"
        " open(){ save() }\n build(){ this.open() }\n}"
    )
    target = symbols(await backend.file_outline("Hub.ts"))["save"]
    for invalid in ({"depth": 1}, {"depth": 3}, {"direction": "both"}, {"direction": "outbound"}):
        with pytest.raises(ValueError, match="expand_components"):
            await backend.trace(target, expand_components=True, **{"depth": 2, **invalid})
    preferred = "Hub.ts" if local_first else "Page.ets"
    cursor = None
    for group in (["local", "remote"] if local_first else ["remote", "local"]) + ["bridge"]:
        page = (await backend.trace(
            target, depth=2, limit=1, preferred_caller=preferred,
            caller_cursor=cursor, expand_components=True
        ))["navigation"]
        assert bool(page["locations"]) == (group == "local")
        assert ("import_navigation" in page) == (group == "remote")
        assert ("method_navigation" in page) == (group == "bridge")
        assert page["method_page"]["direct_count"] == 2
        cursor = page["method_page"].get("next_cursor")
    assert cursor is None


@pytest.mark.parametrize("statement,kind", [
    ("bus.on('done', () => this.save())", "on"),
    ("net.hasDefaultNet(() => this.save())", "hasDefaultNet"),
    ("ctx.animateTo({}, () => this.save())", "animateTo"),
    ("setInterval(() => this.save(), 200)", "setInterval"),
    ("result.catch(err => this.save())", "catch"),
    ("Button('ok').onClick(() => {\n    util.throttle(() => this.save())\n  })", "throttle"),
    ("ForEach(data, item => {\n    Text(item).onClick(() => this.save())\n  })", "ForEach"),
    ("LazyForEach(data, item => {\n    Text(item).onClick(() => this.save())\n  })", "LazyForEach"),
])
async def test_component_registration_is_a_terminal_edge(tmp_path, backend, statement, kind):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Page.ets").write_text(
        "@Component\nstruct Page {\n save() {}\n show() { this.build() }\n build() {\n"
        f"  {statement}\n }}\n}}"
    )
    names = symbols(await backend.file_outline("Page.ets"))
    up = (await backend.trace(names["save"], depth=2))["navigation"]["method_navigation"]
    down = (await backend.trace(names["build"], direction="outbound"))["navigation"]
    for rows in (up["locations"], down["callees"]):
        row, = rows
        assert row["hop"] == 1
        if "ForEach" in kind:
            assert row["event"] == "onClick" and row["event_line"] == 7
            assert row["builder"] == kind and row["builder_line"] == 6
        else:
            assert row["callback_kind"] == kind
            assert row["callback_registration_line"] == row["callback_line"] == row["call_line"]
            if kind == "throttle":
                assert row["outer_callback_lines"] == [6]


async def test_unsupported_component_callbacks_flag_only_expanded_trace(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Hub.ts").write_text("export function save() {}")
    (tmp_path / "Page.ets").write_text(
        "import {save} from './Hub'\n@Component\nstruct Page {\n"
        " open(){ save() }\n build(){\n"
        "  // this.open()\n  this.open()\n  data.map(() => this.open())\n"
        "  bus.on(() => this.open(), done)\n  net.hasDefaultNet(done, () => this.open())\n"
        "  ForEach(data, item => { Text(item) }, key => this.open())\n }\n}"
    )
    target = symbols(await backend.file_outline("Hub.ts"))["save"]
    for expand in [False, True]:
        nav = (await backend.trace(target, depth=2, expand_components=expand))["navigation"]
        assert nav["scan"].get("unresolved_component_calls", 0) == (4 if expand else 0)
        assert nav["scan"]["limited"] == expand
        assert [r["call_line"] for r in nav["method_navigation"]["locations"]] == [7]


async def test_full_external_second_hop_keeps_component_parents(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Hub.ts").write_text(
        "export function save() {}\nfunction local() { save() }"
    )
    (tmp_path / "Page.ets").write_text(
        "import {save} from './Hub'\n@Component\nstruct Page {\n"
        " open(){ save() }\n build(){ this.open() }\n}"
    )
    (tmp_path / "Wrap.ts").write_text(
        "import {save} from './Hub'\nexport function wrap() { save() }"
    )
    (tmp_path / "Entry.ts").write_text(
        "import {wrap} from './Wrap'\nfunction run() { wrap() }"
    )
    target = symbols(await backend.file_outline("Hub.ts"))["save"]
    opts = dict(depth=2, limit=2, expand_components=True)
    nav = (await backend.trace(target, **opts))["navigation"]
    meta = nav["method_page"]
    assert meta["scan_incomplete"] and meta["direct_count"] == 3
    assert meta["total_count"] == 4
    last = (await backend.trace(target, caller_cursor=meta["next_cursor"], **opts))["navigation"]
    assert last["locations"][0]["name"] == "local"
    assert last["method_navigation"]["locations"][0]["callee"] == "open"


async def test_stored_option_keeps_array_property_and_import_binding(tmp_path, backend):
    pytest.importorskip("tree_sitter_arkts")
    (tmp_path / "Api.ets").write_text("export class Api { static submit() {} }")
    (tmp_path / "Page.ets").write_text("""import {Api as Client} from './Api'
@Component
struct Page {
 settings = {
   buttons: [
     { action: () => Client.submit() }
   ]
 }
 static ignored = [{ action: () => Client.submit() }]
 duplicated = [{ action: () => Client.submit() }]
 duplicated = []
}""")
    target = symbols(await backend.file_outline("Api.ets"))["submit"]
    nav = (await backend.trace(target, depth=2))["navigation"]
    row, = nav["import_navigation"]["locations"]
    assert row["name"] == "settings" and row["start_line"] == 4
    assert row["parent_property"] == "buttons" and row["parent_property_line"] == 5
    assert row["option_item_line"] == row["property_line"] == row["call_line"] == 6
    assert row["callback_kind"] == "field_options" and "registration_line" not in row
    assert row["local"] == "Client" and row["imported"] == "Api"
    assert row["hop"] == 1 and "method_navigation" not in nav


async def test_kotlin_large_snapshot_prioritizes_target_and_related_callers():
    from harmony_repo_mcp.builtin_index import BuiltinIndex

    contents = {f"noise/N{i:04}.kt": f"package noise\nfun noise{i}() {{}}\n".encode()
        for i in range(1180)}
    contents.update({
        "z/Api.kt": b"package app\nfun leaf() {}\nfun local() { leaf() }\n",
        "z/One.kt": b"package other\nimport app.leaf\nfun first() { leaf() }\n",
        "z/Two.kt": b"package other\nimport app.leaf as send\nfun second() { send() }\n",
        "z/Three.kt": b"package app\nfun third() { leaf() }\n",
    })
    index = BuiltinIndex("project")
    outline = await index.discover(contents, {"file_path": "z/Api.kt", "limit": 6}, 10000)
    target = next(row[3] for row in outline["rows"] if row[0] == "leaf")
    result = await index.trace(contents, {
        "function_name": target, "direction": "inbound", "depth": 1, "limit": 6,
        "preferred_caller": "z/Two.kt",
    })
    assert {row["name"] for row in result["locations"]} == {"local", "first", "second", "third"}
    assert result["locations"][0]["name"] == "second"
    assert result["scan"]["parsed_files"] == 64
    assert result["scan"]["limited"]


async def test_kotlin_large_snapshot_outbound_finds_imported_definition_once(monkeypatch):
    from harmony_repo_mcp import builtin_index

    contents = {f"noise/N{i:04}.kt": f"package noise\nfun noise{i}() {{}}\n".encode()
        for i in range(1180)}
    contents.update({
        "z/Page.kt": b"package app\nimport api.send as transmit\nfun run() { transmit() }\n",
        "z/Api.kt": b"package api\nimport terminal.finish\nfun send() { finish() }\n",
        "z/Terminal.kt": b"package terminal\nfun finish() {}\n",
    })
    calls = []
    original = builtin_index._kotlin_calls

    def counted(*args):
        calls.append(1)
        return original(*args)

    monkeypatch.setattr(builtin_index, "_kotlin_calls", counted)
    index = builtin_index.BuiltinIndex("project")
    outline = await index.discover(contents, {"file_path": "z/Page.kt", "limit": 6}, 10000)
    result = await index.trace(contents, {
        "function_name": outline["rows"][0][3], "direction": "outbound", "depth": 2, "limit": 6,
    })
    assert [row["name"] for row in result["callees"]] == ["send", "finish"]
    assert calls == [1]
    assert result["scan"]["parsed_files"] == 64
    assert result["scan"]["limited"]


async def test_kotlin_large_snapshot_unparsed_overload_blocks_false_edge():
    from harmony_repo_mcp.builtin_index import BuiltinIndex

    contents = {f"noise/N{i:04}.kt": f"package noise\nfun noise{i}() {{}}\n".encode()
        for i in range(1180)}
    contents.update({
        "z/Api.kt": b"package app\nfun leaf() {}\nfun run() { leaf() }\n",
        "z/Conflict.kt": b"package app\nfun leaf(value: String) {}\n",
    })
    index = BuiltinIndex("project")
    outline = await index.discover(contents, {"file_path": "z/Api.kt", "limit": 6}, 10000)
    target = next(row[3] for row in outline["rows"] if row[0] == "leaf")
    result = await index.trace(contents, {
        "function_name": target, "direction": "inbound", "depth": 1, "limit": 6,
    })
    assert result["locations"] == []
    assert result["scan"]["limited"]


@pytest.mark.parametrize("depth", [1, 2])
async def test_kotlin_outbound_direct_alias_precedes_unrelated_second_hop(depth):
    from harmony_repo_mcp.builtin_index import BuiltinIndex

    contents = {f"noise/N{i:04}.kt": (
        f"package noise\nfun common{i}() {{}}\n".encode()
    ) for i in range(1180)}
    unrelated = "\n".join(f"fun unrelated{i}() {{ common{i}() }}" for i in range(100))
    contents.update({
        "a/Page.kt": (
            "package app\nimport api.send as transmit\n"
            "fun run() { transmit() }\n" + unrelated
        ).encode(),
        "z/Api.kt": b"package api\nimport terminal.finish as done\nfun send() { done() }\n",
        "z/Terminal.kt": b"package terminal\nfun finish() {}\n",
    })
    index = BuiltinIndex("project")
    outline = await index.discover(contents, {"file_path": "a/Page.kt", "limit": 120}, 100000)
    target = next(row[3] for row in outline["rows"] if row[0] == "run")
    result = await index.trace(contents, {
        "function_name": target, "direction": "outbound", "depth": depth, "limit": 6,
    })
    assert [row["name"] for row in result["callees"]] == (
        ["send"] if depth == 1 else ["send", "finish"]
    )
    assert result["scan"]["limited"]


def test_kotlin_candidates_respects_depth_and_direct_priority():
    from harmony_repo_mcp.builtin_index import _kotlin_candidates, _kotlin_definitions
    from harmony_repo_mcp.import_callers import snapshot_parser

    contents = {
        "Page.kt": b"import api.send as transmit\nfun run() { transmit() }\n",
        "Unrelated.kt": b"fun unrelated() {}\n",
        "Indirect.kt": b"fun finish() {}\n",
        "Direct.kt": b"import terminal.finish as done\nfun send() { done() }\n",
    }
    _report, parse = snapshot_parser(contents)
    root = parse("Page.kt")
    target = _kotlin_definitions(root, "Page.kt", "project")[0][0]
    for depth in (1, 2):
        candidates = _kotlin_candidates(
            contents, target, root, "outbound", None, "project", depth=depth
        )
        assert list(candidates) == (["Page.kt", "Direct.kt", "Unrelated.kt", "Indirect.kt"]
            if depth == 1 else ["Page.kt", "Direct.kt", "Indirect.kt", "Unrelated.kt"])


async def test_builtin_callable_search_empty_result_explains_class_fallback(tmp_path, backend):
    (tmp_path / "LocalCache.java").write_text(
        "package demo;\n"
        "public class LocalCache {\n"
        "  public static void put(String key) { helper(); }\n"
        "  static void helper() {}\n"
        "}\n"
    )
    searched = (await backend.search_symbols("LocalCache"))["navigation"]
    assert searched["rows"] == []
    assert searched["projection"] == "callables_only"
    assert "class/type declarations" in searched["search_scope"]
    assert "does not mean" in searched["empty_result_hint"]
    assert "search_project_text" in searched["empty_result_hint"]
    assert "get_code_outline" in searched["empty_result_hint"]

    outline = (await backend.file_outline("LocalCache.java"))["navigation"]
    put = next(row[3] for row in outline["rows"] if row[0] == "put")
    assert "trace_code_path.function_name" in outline["next_action"]
    # The qn returned by outline is directly accepted by trace_code_path.
    traced = (await backend.trace(put, direction="outbound"))["navigation"]
    assert [row["name"] for row in traced["callees"]] == ["helper"]

    with pytest.raises(CodeIndexUnavailable, match="bare method names"):
        await backend.trace("put")


async def test_builtin_outline_parse_error_guides_text_fallback(tmp_path, backend):
    (tmp_path / "Broken.m").write_text(
        "@implementation Broken\n"
        "- (void)go { if ( }\n"
        "@end\n"
    )
    outline = (await backend.file_outline("Broken.m"))["navigation"]
    assert outline["rows"] == []
    assert outline["scan"]["parse_errors"] >= 1
    assert "does not mean" in outline["empty_result_hint"]
    assert "search_project_text" in outline["empty_result_hint"]
    assert "read_project_file" in outline["empty_result_hint"]


async def test_search_symbols_allowed_files_limits_backend_scan(tmp_path, backend):
    (tmp_path / "alpha.ts").write_text("export function saveAlpha() {}\n")
    (tmp_path / "beta.ts").write_text("export function saveBeta() {}\n")
    result = await backend.search_symbols("save", allowed_files=["alpha.ts"])
    by_file = {r[4]: r[3] for r in result["navigation"]["rows"]}
    assert set(by_file) == {"alpha.ts"}
    both = await backend.search_symbols("save")
    assert {r[4] for r in both["navigation"]["rows"]} == {"alpha.ts", "beta.ts"}
