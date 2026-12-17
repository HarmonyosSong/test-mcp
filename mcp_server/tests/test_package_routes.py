"""Local OHPM module boundaries, explicit exports, navigation and invalidation."""

import pytest

from harmony_repo_mcp import ProjectInspector, import_callers
from harmony_repo_mcp.code_index import CodeIndexBackend, CodeIndexUnavailable


@pytest.fixture
def project(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    files = {
        "oh-package.json5": "{\n// local\noverrides:{\n '@lib/cards':'file:./libs/cards',\n},\n}",
        "libs/cards/oh-package.json5": "{\n name: '@lib/cards',\n main: './Index.ts',\n}",
        "libs/cards/Index.ts": "export {Engine as Checkout, submit as order} from './src/Engine';",
        "libs/cards/src/Engine.ts": (
            "export class Engine {\n  static pack() {}\n  preview() {}\n}\n"
            "export function submit() {}\n"
        ),
        "ui/Page.ts": (
            "import {Checkout as Local, order as pay} from '@lib/cards'\n"
            "class Page {\n  private vm = new Local()\n"
            "  tap(){ Local.pack(); this.vm.preview(); pay() }\n}"
        ),
    }

    def put(name, data):
        path = tmp_path / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(data)
        return path

    for name, data in files.items():
        put(name, data)
    return CodeIndexBackend(ProjectInspector(tmp_path)), put, files


async def symbols(b, file):
    page = await b.file_outline(file)
    return {r[0]: r[3] for r in page["navigation"]["rows"]}


@pytest.mark.parametrize("suffix", ["", "/Index", "/Index.ts"])
async def test_both_directions_keep_public_local_and_original_names(project, suffix):
    b, put, files = project
    put("ui/Page.ts", files["ui/Page.ts"].replace("@lib/cards", "@lib/cards" + suffix))
    definitions = await symbols(b, "libs/cards/src/Engine.ts")
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    down = (await b.trace(caller, direction="outbound"))["navigation"]
    assert down["scan"]["parsed_files"] == 5
    assert len(down["callees"]) == 3
    for name, binding, public, alias in [
        ("pack", "Engine", "Checkout", "Local"),
        ("preview", "Engine", "Checkout", "Local"),
        ("submit", "submit", "order", "pay"),
    ]:
        nav = (await b.trace(definitions[name]))["navigation"]
        key = "receiver_navigation" if name == "preview" else "import_navigation"
        (up,) = nav[key]["locations"]
        (edge,) = [r for r in down["callees"] if r["name"] == name]
        assert edge["qualified_name"] == definitions[name]
        assert edge["caller_path"] == up["path"] == "ui/Page.ts"
        assert up["target_path"] == edge["path"] == "libs/cards/src/Engine.ts"
        assert edge["local"] == up["local"] == alias
        assert up["imported"] == binding
        assert (
            edge["package_route"]
            == up["package_route"]
            == {
                "package": "@lib/cards",
                "public_name": public,
                "override_line": 4,
                "overrides_line": 3,
                "manifest": "libs/cards/oh-package.json5",
                "name_line": 2,
                "main_line": 3,
                "entry": "libs/cards/Index.ts",
                "reexport_line": 1,
                "reexport_end_line": 1,
            }
        )
        assert up["call_line"] == edge["call_line"] == 4
        assert nav["scan"]["parsed_files"] == 5


@pytest.mark.parametrize(
    "path,body",
    [
        ("oh-package.json5", "{overrides:{'@lib/cards':'file:../other'}}"),
        ("oh-package.json5", "{overrides:{'@lib/cards':'file:./libs/cards','@lib/cards':'1'}}"),
        ("oh-package.json5", "{overrides:{'@lib/cards':'file:./libs/cards'}, overrides:{}}"),
        ("oh-package.json5", "{overrides:{'@lib/cards':'file:./libs/cards', ...other}}"),
        ("oh-package.json5", "{overrides:{'@lib/cards':'file:./libs/cards'}}; loadOther()"),
        ("oh-package.json5", "{overrides:{'@lib/cards':getLocation()}}"),
        ("oh-package.json5", "{dependencies:{'@lib/cards':'file:./libs/cards'}}"),
        ("libs/cards/oh-package.json5", "{name:'@lib/cards',main:'../Index.ts'}"),
        ("libs/cards/oh-package.json5", "{name:'@lib/other',main:'Index.ts'}"),
        ("libs/cards/oh-package.json5", "{name:'@lib/cards',main:'Index.ts',main:'Other.ts'}"),
        ("libs/cards/Index.ts", "export * from './src/Engine'"),
        ("libs/cards/Index.ts", "export {Engine as Checkout} from './src/Engine.js'"),
        ("libs/cards/Index.ts", "export {default as Checkout} from './src/Engine'"),
        ("libs/cards/Index.ts", "export type {Engine as Checkout} from './src/Engine'"),
        ("libs/cards/Index.ts", "export {type Engine as Checkout} from './src/Engine'"),
        (
            "libs/cards/Index.ts",
            "export {Engine as Checkout} from './src/Engine';export class Checkout{}",
        ),
        (
            "libs/cards/Index.ts",
            "export {Engine as Checkout, submit as Checkout} from './src/Engine'",
        ),
        (
            "libs/cards/Index.ts",
            "export {Engine as Checkout} from './src/Engine';export * as Checkout from './other'",
        ),
        ("libs/cards/src/Engine.ets", "export class Engine {static pack() {} preview() {}}"),
        ("ui/Page.ts", "import {Checkout} from '@else/cards'; function tap(){ Checkout.pack() }"),
        (
            "ui/Page.ts",
            "import {Checkout} from '@lib/cards/Other'; function tap(){ Checkout.pack() }",
        ),
        ("ui/Page.ts", "import {Engine} from '@lib/cards'; function tap(){ Engine.pack() }"),
        (
            "ui/Page.ts",
            "import {Checkout} from '@lib/cards'; function tap(Checkout){ Checkout.pack() }",
        ),
        (
            "ui/Page.ts",
            "import type {Checkout} from '@lib/cards'; function tap(){ Checkout.pack() }",
        ),
    ],
)
async def test_unsupported_or_ambiguous_package_does_not_bind(project, path, body):
    b, put, _ = project
    put(path, body)
    definitions = await symbols(b, "libs/cards/src/Engine.ts")
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    down = (await b.trace(caller, direction="outbound"))["navigation"]["callees"]
    assert not any(row["qualified_name"] == definitions["pack"] for row in down)
    assert not (await b.trace(definitions["pack"]))["navigation"]["import_navigation"]["locations"]


@pytest.mark.parametrize(
    "file", ["oh-package.json5", "libs/cards/oh-package.json5", "libs/cards/Index.ts"]
)
async def test_cached_results_invalidated_by_mapping_or_entry_change(project, file):
    b, put, files = project
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    first = await b.trace(target)
    assert first["index_coverage"]["package_manifests"] == 2
    assert "oh-package.json5" in first["scope"]
    assert first["index_coverage"]["source_files"] == 3
    assert await b.trace(target) == first
    put(file, files[file].replace("cards", "other").replace("Engine", "Helper"))
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await b.trace(target)


async def test_package_routes_only_use_builtin_snapshot_and_same_parse_budget(project, monkeypatch):
    b, put, _ = project
    put("private.json5", "{}")
    put("build/oh-package.json5", "{}")
    put("other/ignored.ts", "")
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "fast")
    external = CodeIndexBackend(b.inspector)
    for backend, count in [(b, 2), (external, 0)]:
        digest, files = await backend._snapshot()
        assert len([f for f in files if f.endswith(".json5")]) == count
        assert await backend._snapshot(fingerprint_only=True) == (digest, {})
    monkeypatch.setattr(import_callers, "MAX_FILES", 4)
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    nav = (await b.trace(target))["navigation"]
    assert nav["scan"]["limited"] and nav["scan"]["parsed_files"] == 4
    assert not nav["import_navigation"]["locations"]


async def test_mixed_two_hop_relative_then_package(project):
    b, put, _ = project
    put(
        "libs/cards/src/Engine.ts",
        "import {encode} from './wire'\nexport class Engine {static pack(){ encode() }}",
    )
    put("libs/cards/src/wire.ts", "export function encode() {}")
    put("ui/Page.ts", "import {Checkout} from '@lib/cards'\nfunction tap(){ Checkout.pack() }")
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    target = (await symbols(b, "libs/cards/src/wire.ts"))["encode"]
    down = (await b.trace(caller, direction="outbound", depth=2))["navigation"]["callees"]
    up = (await b.trace(target, depth=2))["navigation"]["import_navigation"]["locations"]
    assert [(e["name"], e["hop"]) for e in down] == [("pack", 1), ("encode", 2)]
    assert [(e["name"], e["hop"]) for e in up] == [("pack", 1), ("tap", 2)]
    assert up[1]["package_route"] == down[0]["package_route"]


async def test_manifest_comments_preserve_line_numbers(project):
    b, put, files = project
    for path in ("oh-package.json5", "libs/cards/oh-package.json5"):
        put(path, "/* project */\n// header\n" + files[path] + "\n// end")
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    nav = (await b.trace(target))["navigation"]
    route = nav["import_navigation"]["locations"][0]["package_route"]
    assert (route["overrides_line"], route["override_line"]) == (5, 6)
    assert (route["name_line"], route["main_line"]) == (4, 5)


async def test_relative_outbound_does_not_parse_unrelated_config(project, monkeypatch):
    b, put, _ = project
    put("ui/Page.ts", "import {submit} from '../libs/cards/src/Engine'\nfunction tap(){ submit() }")
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    monkeypatch.setattr(import_callers, "MAX_FILES", 2)
    nav = (await b.trace(caller, direction="outbound"))["navigation"]
    assert nav["scan"]["parsed_files"] == 2 and not nav["scan"]["limited"]
    assert [edge["name"] for edge in nav["callees"]] == ["submit"]


async def test_factory_return_across_explicit_package_route(project):
    b, put, files = project
    path = "libs/cards/src/Engine.ts"
    factory = "static create(): Engine { return new Engine() }"
    put(path, files[path].replace("static pack() {}", factory))
    put("ui/Page.ts", files["ui/Page.ts"].replace("Local.pack(); this.vm", "Local.create()"))
    target = (await symbols(b, path))["preview"]
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    up = (await b.trace(target))["navigation"]["receiver_navigation"]["locations"]
    down = (await b.trace(caller, direction="outbound"))["navigation"]["callees"]
    (site,) = up
    (edge,) = [r for r in down if r["qualified_name"] == target]
    for row in (site, edge):
        assert row["package_route"]["public_name"] == "Checkout"
        assert row["local"] == "Local" and row["imported"] == "Engine"
        assert row["factory"] == "create" and row["factory_line"] == 2
        assert row["binding"] == "factory_return" and row["call_line"] == 4


def star_entry(project, extra="", suffix=""):
    b, put, files = project
    put("libs/cards/Index.ts", "export * from './src/Engine'\n" + extra)
    put(
        "ui/Page.ts",
        files["ui/Page.ts"]
        .replace("Checkout", "Engine")
        .replace("order as pay", "submit as pay")
        .replace("@lib/cards", "@lib/cards" + suffix),
    )
    return b, put


@pytest.mark.parametrize("suffix", ["", "/Index", "/Index.ts"])
async def test_star_resolves_direct_named_values_in_both_directions(project, suffix):
    b, put = star_entry(project, "export * from './Other'", suffix)
    put("libs/cards/Other.ts", "export default class Engine {}")
    targets = await symbols(b, "libs/cards/src/Engine.ts")
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    down = (await b.trace(caller, direction="outbound"))["navigation"]["callees"]
    assert len(down) == 3
    for name in ("pack", "preview", "submit"):
        group = "receiver_navigation" if name == "preview" else "import_navigation"
        (up,) = (await b.trace(targets[name]))["navigation"][group]["locations"]
        (edge,) = [e for e in down if e["qualified_name"] == targets[name]]
        route = up["package_route"]
        assert route == edge["package_route"]
        assert route["public_name"] == ("submit" if name == "submit" else "Engine")
        assert route["reexport_kind"] == "star" and route["unresolved_stars"] == 0
        assert route["reexport_line"] == route["reexport_end_line"] == 1


@pytest.mark.parametrize(
    "sibling",
    [
        "export class Engine {}",
        "export const Engine = 1",
        "export type Engine = number",
        "export {Other as Engine} from './unknown'",
        "export * as Engine from './unknown'",
        "export * as 'Engine' from './unknown'",
        "export {Other as 'Engine'} from './unknown'",
        "export {Other as 'Eng\\u0069ne'} from './unknown'",
        "export * from './nested'",
        "export * from './Index'",
        "export const {Engine} = value",
        "export class Broken {",
    ],
)
async def test_star_competing_names_or_unreadable_surface_block_both_directions(project, sibling):
    b, put = star_entry(project, "export * from './Other'")
    put("libs/cards/Other.ts", sibling)
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    assert not (await b.trace(target))["navigation"]["import_navigation"]["locations"]
    down = (await b.trace(caller, direction="outbound"))["navigation"]["callees"]
    assert not any(e["qualified_name"] == target for e in down)


@pytest.mark.parametrize(
    "extra",
    [
        "export * from '../Outside'",
        "export * from 'external'",
        "export * from './Index'",
        "export * from './src/Engine'",
        "export * from './src/Engine.js'",
        "export {Engine} from './Missing'",
        "export type {Engine} from './Missing'",
        "export * as Engine from './Missing'",
        "export class Engine {}",
        "export * from './Missing'\n" * 12,
    ],
)
async def test_star_rejects_invalid_or_shadowed_names(project, extra):
    b, _ = star_entry(project, extra)
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    assert not (await b.trace(target))["navigation"]["import_navigation"]["locations"]


async def test_missing_star_marks_conditional_then_new_file_invalidates_cache(project):
    b, put = star_entry(project, "export * from './Generated'")
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    (site,) = (await b.trace(target))["navigation"]["import_navigation"]["locations"]
    assert site["package_route"]["unresolved_stars"] == 1
    put("libs/cards/Generated.ts", "export class Engine {static pack(){}}")
    with pytest.raises(CodeIndexUnavailable, match="stale"):
        await b.trace(target)


async def test_named_export_wins_without_spending_budget_on_stars(project, monkeypatch):
    b, put = star_entry(project, "export {Engine} from './Explicit'")
    put("libs/cards/Explicit.ts", "export class Engine {static pack(){}}")
    target = (await symbols(b, "libs/cards/Explicit.ts"))["pack"]
    monkeypatch.setattr(import_callers, "MAX_FILES", 5)
    nav = (await b.trace(target))["navigation"]
    (site,) = nav["import_navigation"]["locations"]
    assert site["package_route"]["reexport_line"] == 2
    assert "reexport_kind" not in site["package_route"]
    assert not nav["scan"]["limited"]


async def test_ambiguous_sibling_is_not_a_missing_module(project):
    b, put = star_entry(project, "export * from './Other'")
    put("libs/cards/Other.ets", "export class Engine {}")
    put("libs/cards/Other.ts", "export class Different {}")
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    assert not (await b.trace(target))["navigation"]["import_navigation"]["locations"]


async def test_star_parse_exhaustion_cannot_create_conditional_edge(project, monkeypatch):
    b, put = star_entry(project, "export * from './Other'")
    put("libs/cards/Other.ts", "export class Engine {}")
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    monkeypatch.setattr(import_callers, "MAX_FILES", 5)
    nav = (await b.trace(target))["navigation"]
    assert not nav["import_navigation"]["locations"]
    assert nav["scan"]["limited"]


async def test_star_does_not_reexport_default_class_as_named(project):
    b, put = star_entry(project)
    put("libs/cards/src/Engine.ts", "export default class Engine {static pack(){}}")
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["pack"]
    assert not (await b.trace(target))["navigation"]["import_navigation"]["locations"]


@pytest.mark.parametrize("suffix", ["src/Engine", "src/Engine.ts"])
async def test_package_subpath_bypasses_barrel_aliases(project, suffix):
    b, put, files = project
    put(
        "ui/Page.ts",
        files["ui/Page.ts"]
        .replace("@lib/cards", "@lib/cards/" + suffix)
        .replace("Checkout", "Engine")
        .replace("order", "submit"),
    )
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    target = await symbols(b, "libs/cards/src/Engine.ts")
    down = (await b.trace(caller, direction="outbound"))["navigation"]["callees"]
    assert len(down) == 3
    for name, imported in [("pack", "Engine"), ("preview", "Engine"), ("submit", "submit")]:
        key = "receiver_navigation" if name == "preview" else "import_navigation"
        (up,) = (await b.trace(target[name], direction="inbound"))["navigation"][key]["locations"]
        (edge,) = [site for site in down if site["qualified_name"] == target[name]]
        assert up["call_line"] == edge["call_line"] == 4
        route = up["package_route"]
        assert route == edge["package_route"]
        assert route["subpath"] == suffix and route["public_name"] == imported
        assert "reexport_line" not in route and "reexport_kind" not in route


@pytest.mark.parametrize(
    "spec,extra",
    [
        ("@lib/cards/../cards/src/Engine", None),
        ("@lib/cards//src/Engine", None),
        ("@lib/other/src/Engine", None),
        ("@lib/cards/src/Engine.js", None),
        ("@lib/cards/src/Engine", ("libs/cards/src/Engine.ets", "export function submit(){}")),
        ("@lib/cards/src/Engine", ("libs/cards/src/Engine/index.ts", "")),
        ("@lib/cards/src/Engine", ("libs/cards/src/Engine.d.ts", "")),
        ("@lib/cards/src/Engine", ("libs/cards/src/Engine.js", "")),
        ("@lib/cards/src/Engine", ("libs/cards/src/Engine.ts", "export {other as submit}")),
        (
            "@lib/cards/src/Engine",
            ("libs/cards/oh-package.json5", "{name:'@lib/cards',main:'Index.ts',exports:{}}"),
        ),
    ],
)
async def test_package_subpath_rejects_ambiguous_or_restricted_modules(project, spec, extra):
    b, put, files = project
    put("ui/Page.ts", "import {submit} from '" + spec + "'; function tap(){ submit() }")
    if extra:
        path, source = extra
        if path == "libs/cards/src/Engine.ts":
            source = files[path] + source
        put(path, source)
    caller = (await symbols(b, "ui/Page.ts"))["tap"]
    target = (await symbols(b, "libs/cards/src/Engine.ts"))["submit"]
    assert not (await b.trace(caller, direction="outbound"))["navigation"]["callees"]
    up = (await b.trace(target, direction="inbound"))["navigation"]
    assert not up["import_navigation"]["locations"]
