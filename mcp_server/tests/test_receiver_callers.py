import pytest

from harmony_repo_mcp import import_callers
from harmony_repo_mcp.receiver_callers import receiver_callees, receiver_callers

ORIGIN = b"export class Store {\n  reserve(id: string) { return id }\n}"
CALLER = """import { Store as Model } from '../net/Store'
export class Editor {
  private store: Model = new Model()
  submit() {
    return this.store.reserve(this.key)
  }
}
"""


async def trace(
    caller=CALLER,
    origin=ORIGIN,
    name="snap.net.Store.reserve",
    lines="2-2",
    depth=2,
    limit=6,
    extra=None,
    ext="ts",
):
    path = "net/Store." + ext
    return await receiver_callers(
        {
            path: origin,
            "ui/Editor." + ext: caller.encode(),
            **(extra or {}),
        },
        path,
        name,
        lines,
        depth,
        limit,
    )


@pytest.mark.asyncio
async def test_readback_identifies_relative_class_import_and_receiver():
    report = await trace()
    assert report["target_path"] == "net/Store.ts"
    assert report["locations"] == [
        {
            "hop": 1,
            "path": "ui/Editor.ts",
            "class_name": "Editor",
            "name": "submit",
            "binding": "constructor",
            "local": "Model",
            "receiver": "store",
            "import_line": 1,
            "import_end_line": 1,
            "field_line": 3,
            "field_end_line": 3,
            "call_line": 5,
            "start_line": 4,
            "end_line": 6,
        }
    ]
    inferred = await trace(CALLER.replace(": Model =", " ="))
    assert inferred["locations"][0]["binding"] == "constructor"
    prop = await trace(CALLER.replace(" = new Model()", ""))
    assert prop["locations"][0]["binding"] == "declared_type"
    nullable = await trace(CALLER.replace(": Model =", ": Model | null ="))
    assert nullable["locations"][0]["binding"] == "constructor"
    setter = CALLER.replace("  submit()", "  replace(s: Model) { this.store = s }\n  submit()")
    row = (await trace(setter))["locations"][0]
    assert row["binding"] == "reassigned_type" and row["assignment_lines"] == [4]
    assert not (await trace(setter.replace(": Model =", " =")))["locations"]


def test_outbound_resolves_only_direct_calls_through_a_bound_field():
    files = {
        "net/Store.ts": b"export class Store { reserve(id: string) { return id } }",
        "ui/Editor.ts": CALLER.encode(),
    }
    result = receiver_callees(files, "ui/Editor.ts", "snap.Editor.submit", "4-6", "snap")
    assert len(result) == 1
    assert {
        key: result[0][key]
        for key in (
            "path",
            "owner",
            "name",
            "call_line",
            "caller_path",
            "receiver",
            "binding",
            "import_line",
            "field_line",
        )
    } == {
        "path": "net/Store.ts",
        "owner": "Store",
        "name": "reserve",
        "call_line": 5,
        "caller_path": "ui/Editor.ts",
        "receiver": "store",
        "binding": "constructor",
        "import_line": 1,
        "field_line": 3,
    }
    for old, new in [
        ("this.store.reserve", "this?.store.reserve"),
        ("this.store.reserve", "other.store.reserve"),
    ]:
        changed = dict(files)
        changed["ui/Editor.ts"] = CALLER.replace(old, new).encode()
        assert not receiver_callees(changed, "ui/Editor.ts", "snap.Editor.submit", "4-6", "snap")

    typed_factory = CALLER.replace("new Model()", "factory()")
    result = receiver_callees(
        {**files, "ui/Editor.ts": typed_factory.encode()},
        "ui/Editor.ts",
        "snap.Editor.submit",
        "4-6",
        "snap",
    )
    assert len(result) == 1 and result[0]["binding"] == "declared_type"


def test_outbound_follows_lexical_this_inside_arrow_callbacks():
    page = CALLER.replace(
        "    return this.store.reserve(this.key)",
        "    return runLater(() => this.store.reserve(this.key))",
    )
    files = {
        "net/Store.ts": ORIGIN,
        "ui/Editor.ts": page.encode(),
    }
    result = receiver_callees(files, "ui/Editor.ts", "snap.Editor.submit", "4-6", "snap")
    assert len(result) == 1
    assert result[0]["call_line"] == 5
    assert result[0]["lexical_arrow"] is True

    # A regular function has its own `this`, so its receiver cannot be bound
    # to the outer Editor instance by this static analysis.
    regular = page.replace("() => this.store", "function () { return this.store").replace(
        "reserve(this.key))",
        "reserve(this.key) })",
    )
    assert not receiver_callees(
        {**files, "ui/Editor.ts": regular.encode()},
        "ui/Editor.ts",
        "snap.Editor.submit",
        "4-6",
        "snap",
    )


def test_outbound_follows_lexical_this_in_arkts_component_callback():
    pytest.importorskip("tree_sitter_arkts")
    page = """import { Store as Model } from '../net/Store'
@Component
struct Editor {
  @Require @Param store: Model
  submit() {
    return runLater(() => this.store.reserve(this.key))
  }
}
"""
    files = {
        "net/Store.ets": ORIGIN,
        "ui/Editor.ets": page.encode(),
    }
    result = receiver_callees(files, "ui/Editor.ets", "snap.Editor.submit", "5-7", "snap")
    assert len(result) == 1
    assert result[0]["lexical_arrow"] is True
    assert result[0]["owner"] == "Store"


@pytest.mark.asyncio
@pytest.mark.parametrize(
    "old,new",
    [
        ("../net/Store", "../wrong/Store"),
        ("import {", "import type {"),
        ("export class", "import {Store as Model} from '../other'; export class"),
        ("export class", "class Model {}\nexport class"),
        ("private store", "static store"),
        ("private store", "store: Model; private store"),
        ("new Model()", "new Other()"),
        ("this.store.reserve", "other.store.reserve"),
        ("this.store.reserve", "this.store.other.reserve"),
        ("this.store.reserve", "this['store'].reserve"),
        ("this.store.reserve", "this.store['reserve']"),
        ("this.store.reserve", "this.store.reserve.bind"),
        ("this.store.reserve", "this?.store.reserve"),
        ("this.store.reserve", "this.store.reserve?."),
        ("return this.store", "// return this.store"),
        ("return this.store", "return () => this.store"),
    ],
)
async def test_ambiguous_or_unsupported_paths_are_skipped(old, new):
    assert not (await trace(CALLER.replace(old, new)))["locations"]


@pytest.mark.asyncio
async def test_untyped_factory_field_does_not_gain_receiver_type():
    caller = CALLER.replace(": Model = new Model()", " = factory()")
    assert not (await trace(caller))["locations"]


@pytest.mark.asyncio
async def test_union_of_multiple_receiver_classes_is_ambiguous():
    caller = CALLER.replace(": Model =", ": Model | Other =")
    assert not (await trace(caller))["locations"]


@pytest.mark.asyncio
async def test_requires_exact_class_origin_and_unambiguous_module():
    assert await trace(lines="1-2") is None
    assert await trace(name="snap.net.Other.reserve") is None
    assert await trace(origin=ORIGIN.replace(b"export class Store", b"class Store")) is None
    # A valid default class cannot be reached through the named Store import.
    default = await trace(origin=ORIGIN.replace(b"export class", b"export default class"))
    assert default["locations"] == []
    assert await trace(origin=ORIGIN.replace(b"reserve(", b"static reserve(")) is None
    assert not (await trace(extra={"net/Store.ets": ORIGIN}))["locations"]
    wrong = CALLER.replace("../net/Store", "../other/Store").encode()
    result = await trace(extra={"other/Store.ts": ORIGIN, "ui/Wrong.ts": wrong})
    assert [r["path"] for r in result["locations"]] == ["ui/Editor.ts"]


@pytest.mark.asyncio
async def test_receiver_scan_has_byte_file_and_output_limits(monkeypatch):
    assert (await trace(CALLER + " " * 200000))["locations"]
    assert (await trace(CALLER + " " * 256000))["limited"]
    extra = {f"ui/More{i}.ts": CALLER.encode() for i in range(7)}
    bounded = await trace(extra=extra)
    assert bounded["limited"] and len(bounded["locations"]) == 6
    monkeypatch.setattr(import_callers, "MAX_BYTES", 200)
    assert (await trace())["limited"]
    monkeypatch.setattr(import_callers, "MAX_FILES", 1)
    assert (await trace())["parsed_files"] == 1


@pytest.mark.asyncio
async def test_component_event_bridge_keeps_identity_and_two_hop_budget():
    pytest.importorskip("tree_sitter_arkts")
    page = """import { Store as Model } from '../net/Store'
@Component
struct Editor {
  @Require @Param store: Model
  submit() {
    if (!this.ready) return
    this.store.reserve(this.key)
  }
  build() {
    Button('Save').onClick(() => this.submit())
  }
}
"""
    report = await trace(page, ext="ets")
    assert report["locations"][0]["guard_spans"] == [{"start_line": 6, "end_line": 6}]
    assert report["method_locations"][0]["event_line"] == 10
    assert "method_locations" not in await trace(page, ext="ets", depth=1)
    assert "method_locations" not in await trace(page, ext="ets", limit=1)
    direct = page.replace("this.submit()", "this.store.reserve(this.key)")
    assert (await trace(direct, ext="ets"))["locations"][1]["event"] == "onClick"


@pytest.mark.parametrize("ext", ["ts", "ets"])
async def test_two_receiver_hops_keep_the_intermediate_class_and_conditional_call(ext):
    if ext == "ets":
        pytest.importorskip("tree_sitter_arkts")
    page = b"""import {Editor as VM} from './Editor'
class Page {
  vm?: VM
  click() { this.vm?.submit() }
}"""
    extra = {
        "ui/Page." + ext: page,
        "ui/Other." + ext: page.replace(b"./Editor", b"./Wrong"),
        "ui/Wrong." + ext: b"export class Editor { submit() {} }",
    }
    result = await trace(ext=ext, extra=extra)
    first, second = result["locations"]
    assert second["hop"] == 2 and second["path"] == "ui/Page." + ext
    assert second["target_path"] == first["path"]
    assert second["callee_line"] == first["start_line"]
    assert (second["imported"], second["method"], second["local"]) == ("Editor", "submit", "VM")
    assert second["optional_receiver"] is True and second["call_line"] == 4
    assert result["parsed_files"] == 4 and not result["limited"]
    assert (await trace(ext=ext, extra=extra, depth=1))["locations"] == [first]
    narrow = await trace(ext=ext, extra=extra, limit=1)
    assert narrow["limited"] and narrow["locations"] == [first]
    private = await trace(CALLER.replace("export class", "class"), ext=ext, extra=extra)
    assert len(private["locations"]) == 1


async def test_receiver_callback_is_terminal_and_requires_a_direct_call():
    page = b"import {Editor} from './Editor'; class Page { vm: Editor; run(){this.vm.submit()} }"
    callback = CALLER.replace(
        "this.store.reserve(this.key)", "later(() => this.store.reserve(this.key))"
    )
    result = await trace(callback, extra={"ui/Page.ts": page})
    (row,) = result["locations"]
    assert row["callback_line"] == 5
    for expression in [
        "this.store.reserve",
        "this.store.reserve.bind(this)",
        "this.store.reserve?.()",
    ]:
        reference = callback.replace("this.store.reserve(this.key)", expression)
        assert not (await trace(reference))["locations"]
        assert not receiver_callees(
            {"net/Store.ts": ORIGIN, "ui/Editor.ts": reference.encode()},
            "ui/Editor.ts",
            "snap.Editor.submit",
            "4-6",
            "snap",
        )


def test_outbound_uses_the_same_alias_assignment_and_named_export_rules():
    def outgoing(body, origin=ORIGIN):
        return receiver_callees(
            {"net/Store.ts": origin, "ui/Editor.ts": body.encode()},
            "ui/Editor.ts",
            "snap.Editor.submit",
            "4-6",
            "snap",
        )

    assert not outgoing(CALLER.replace("export class", "import Model from 'pkg'; export class"))
    assert not outgoing(CALLER, ORIGIN.replace(b"export class", b"export default class"))
    changed = CALLER.replace("return this.store", "this.store = injected; return this.store")
    (edge,) = outgoing(changed)
    assert edge["binding"] == "reassigned_type" and edge["assignment_lines"] == [5]
    assert not outgoing(changed.replace(": Model =", " ="))
    (conditional,) = outgoing(CALLER.replace("store.reserve", "store?.reserve"))
    assert conditional["optional_receiver"] is True


FACTORY = b"""export class Store {
  public static shared(): Store { return new Store() }
  reserve(id: string) { return id }
}"""
DIRECT = """import { Store as Model } from '../net/Store'
export class Editor {
  submit() {
    return Model.shared()
      .reserve('a')
  }
}"""


@pytest.mark.asyncio
@pytest.mark.parametrize("ext", ["ts", "ets"])
async def test_typed_factory_return_is_an_instance_candidate_in_both_directions(ext):
    result = await trace(DIRECT, FACTORY, lines="3-3", ext=ext)
    (row,) = result["locations"]
    assert row["binding"] == "factory_return"
    assert row["factory"] == "shared"
    assert row["factory_line"] == row["factory_end_line"] == 2
    assert row["receiver_line"] == 4 and row["call_line"] == 5
    assert row["target_path"] == "net/Store." + ext
    assert row["local"] == "Model" and row["imported"] == "Store"
    assert "field_line" not in row
    (down,) = receiver_callees(
        {"net/Store." + ext: FACTORY, "ui/Editor." + ext: DIRECT.encode()},
        "ui/Editor." + ext, "snap.ui.Editor.submit", "3-6", "snap",
    )
    assert down["binding"] == "factory_return" and down["name"] == "reserve"
    assert down["path"] == row["target_path"]
    assert down["factory_line"] == 2 and down["call_line"] == 5


@pytest.mark.asyncio
@pytest.mark.parametrize("replacement", [
    "public static shared()",
    "public static shared(): Other",
    "public static shared(): Store | undefined",
    "private static shared(): Store",
    "@replace /* wrapped */ public static shared(): Store",
    "public static async shared(): Store",
    "public static shared(x: string): Store",
    "public static shared<Store>(): Store",
    "public static shared(): Promise<Store>",
    "public shared(): Store",
    "public static shared(): Store {return x} static shared(): Store",
])
async def test_factory_requires_unique_synchronous_same_class_annotation(replacement):
    origin = FACTORY.replace(b"public static shared(): Store", replacement.encode())
    assert not (await trace(DIRECT, origin, lines="3-3"))["locations"]


@pytest.mark.asyncio
@pytest.mark.parametrize("before,after", [
    ("Model.shared()", "Model.other()"),
    ("Model.shared()", "Model.shared(1)"),
    ("Model.shared()", "Model?.shared()"),
    ("Model.shared()", "Model.shared?.()"),
    ("Model.shared()", "Model['shared']()"),
    ("Model.shared()", "Model.shared<Store>()"),
    (".reserve(", "?.reserve("),
    (".reserve(", ".reserve?.("),
    (".reserve('a')", ".reserve"),
    ("submit()", "submit(Model: any)"),
    ("submit()", "submit<Model>()"),
    ("return Model", "const Model = x; return Model"),
    ("import {", "import type {"),
    ("import {", "import { Other as Model } from 'external'; import {"),
])
async def test_invalid_or_shadowed_factory_call_does_not_link(before, after):
    caller = DIRECT.replace(before, after)
    assert not (await trace(caller, FACTORY, lines="3-3"))["locations"]
    assert not receiver_callees(
        {"net/Store.ts": FACTORY, "ui/Editor.ts": caller.encode()},
        "ui/Editor.ts", "snap.ui.Editor.submit", "3-6", "snap",
    )


@pytest.mark.asyncio
async def test_factory_in_parameter_initializer_is_not_a_function_body_call():
    caller = """import { Store as Model } from '../net/Store'
export function open(value = Model.shared().reserve('a')) { return value }"""
    assert not (await trace(caller, FACTORY, lines="3-3"))["locations"]


@pytest.mark.asyncio
async def test_factory_keeps_multiline_export_separate_from_its_return_type():
    origin = FACTORY.replace(b"export class Store", b"export class\nStore")
    (site,) = (await trace(DIRECT, origin, lines="4-4"))["locations"]
    assert (site["export_line"], site["export_end_line"], site["factory_line"]) == (1, 2, 3)
    assert "import_kind" not in site
