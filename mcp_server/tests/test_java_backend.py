import pytest

from harmony_repo_mcp import ProjectInspector
from harmony_repo_mcp.code_index import CodeIndexBackend
from harmony_repo_mcp.java_index import java_calls, java_definitions, java_parser


def index(source):
    root = java_parser().parse(source.encode()).root_node
    definitions = java_definitions(root, "src/Example.java", "demo")
    return root, definitions


def test_indexes_top_level_methods_and_constructor():
    root, definitions = index(
        "class Example { Example() {} void run() {} class Nested { void skip() {} } }"
    )
    assert not root.has_error
    assert [symbol["name"] for symbol, _ in definitions] == ["Example", "run"]


def test_constructor_is_a_callable_caller():
    root, definitions = index(
        "final class Example { Example() { this.target(); } static void target() {} }"
    )
    edges = java_calls(root, definitions)
    assert [(edge[0]["name"], edge[1]["name"], edge[3]["binding"]) for edge in edges] == [
        ("Example", "target", "java_this")
    ]


def test_static_callers_reject_this_and_instance_targets():
    root, definitions = index(
        "final class Example { static void target() {} void instanceTarget() {} "
        "static void wrongThis() { this.target(); } "
        "static void wrongInstance() { instanceTarget(); } }"
    )
    assert java_calls(root, definitions) == []


def test_indexes_and_traces_interface_default_methods():
    root, definitions = index(
        "interface Listener { default void caller() { this.target(); } "
        "default void target() {} static void staticCaller() { staticTarget(); } "
        "static void staticTarget() {} }"
    )
    assert not root.has_error
    assert [(symbol["owner"], symbol["name"]) for symbol, _ in definitions] == [
        ("Listener", "caller"),
        ("Listener", "target"),
        ("Listener", "staticCaller"),
        ("Listener", "staticTarget"),
    ]
    edges = java_calls(root, definitions)
    assert [(edge[0]["name"], edge[1]["name"], edge[3]["binding"]) for edge in edges] == [
        ("caller", "target", "java_this"),
        ("staticCaller", "staticTarget", "java_unqualified"),
    ]
    assert edges[0][3]["resolution"] == "lexical_candidate"
    assert edges[0][3]["dispatch"] == "virtual_candidate"
    assert "dispatch" not in edges[1][3]


def test_indexes_and_traces_enum_methods():
    root, definitions = index(
        "enum Mode { ACTIVE { @Override void target() {} }; void caller() { target(); } "
        "void target() {} }"
    )
    assert not root.has_error
    assert [(symbol["owner"], symbol["name"]) for symbol, _ in definitions] == [
        ("Mode", "caller"),
        ("Mode", "target"),
    ]
    edges = java_calls(root, definitions)
    assert [(edge[0]["name"], edge[1]["name"]) for edge in edges] == [("caller", "target")]
    assert edges[0][3]["dispatch"] == "virtual_candidate"


def test_enum_without_constant_class_bodies_has_direct_calls():
    root, definitions = index(
        "enum Mode { ACTIVE; void caller() { target(); } void target() {} }"
    )
    edges = java_calls(root, definitions)
    assert [(edge[0]["name"], edge[1]["name"]) for edge in edges] == [("caller", "target")]
    assert "dispatch" not in edges[0][3]


def test_interface_with_parent_keeps_outline_but_skips_calls():
    root, definitions = index(
        "interface Base { default void target(int value) {} } "
        "interface Listener extends Base { default void caller() { target(); } "
        "default void target() {} }"
    )
    assert not root.has_error
    assert [(symbol["owner"], symbol["name"]) for symbol, _ in definitions] == [
        ("Base", "target"),
        ("Listener", "caller"),
        ("Listener", "target"),
    ]
    assert java_calls(root, definitions) == []


def test_overloads_in_added_owner_types_remain_ambiguous():
    root, definitions = index(
        "interface Listener { default void caller() { target(); } "
        "default void target() {} default void target(int value) {} } "
        "record Point(int x) { void caller() { target(); } "
        "void target() {} void target(int value) {} }"
    )
    assert not root.has_error
    assert java_calls(root, definitions) == []


def test_indexes_and_traces_record_methods_without_virtual_dispatch():
    root, definitions = index(
        "record Point(int x) { void caller() { target(); } "
        "void target() {} }"
    )
    assert not root.has_error
    assert [(symbol["owner"], symbol["name"]) for symbol, _ in definitions] == [
        ("Point", "caller"),
        ("Point", "target"),
    ]
    edges = java_calls(root, definitions)
    assert [(edge[0]["name"], edge[1]["name"]) for edge in edges] == [("caller", "target")]
    assert "dispatch" not in edges[0][3]


def test_resolves_this_and_unqualified_same_class_calls():
    root, definitions = index(
        "final class Example { void caller() { this.target(); target(); } void target() {} }"
    )
    edges = java_calls(root, definitions)
    assert [edge[3]["binding"] for edge in edges] == ["java_this", "java_unqualified"]


def test_skips_overloads_inheritance_and_lambda_calls():
    source = """class Example extends Base {
      void caller() { target(); Runnable r = () -> target(); }
      void target() {} void target(int value) {}
    }"""
    root, definitions = index(source)
    assert java_calls(root, definitions) == []


def test_skips_other_receivers_and_parameterized_call_shadows():
    source = "class Example { void caller(Example other) { other.target(); } void target() {} }"
    root, definitions = index(source)
    assert java_calls(root, definitions) == []


def test_corrupt_parse_has_error_and_no_resolved_calls():
    root = java_parser().parse(b"final class Example { void caller() { this.target( } }").root_node
    assert root.has_error
    assert java_calls(root, java_definitions(root, "Example.java", "demo")) == []


def test_lambda_calls_are_skipped_and_anonymous_methods_are_indexed():
    source = """final class Example {
      void caller() {
        Runnable r = () -> target();
        Object o = new Object() { void nested() { target(); } };
      }
      void target() {}
    }"""
    root, definitions = index(source)
    anonymous = [symbol for symbol, _ in definitions if "$Anonymous" in symbol["owner"]]
    assert [(symbol["owner"], symbol["name"]) for symbol in anonymous] == [
        ("Example$Anonymous1", "nested")
    ]
    edges = java_calls(root, definitions)
    assert [(edge[0]["name"], edge[1]["name"], edge[3]["binding"]) for edge in edges] == [
        ("nested", "target", "java_anonymous_enclosing")
    ]
    assert edges[0][3]["resolution"] == "lexical_candidate"


def test_anonymous_owner_order_and_nested_types_do_not_leak():
    root, definitions = index("""class Example {
      Runnable first = new Runnable() { public void run() {} };
      void caller() {
        Object one = new Object() { void outer() {
          Object two = new Object() { void hidden() {} };
        } };
        class Named { void hiddenToo() {} }
      }
      Runnable second = new Runnable() { public void run() {} };
    }""")
    assert not root.has_error
    assert [symbol["owner"] for symbol, _ in definitions if "$Anonymous" in symbol["owner"]] == [
        "Example$Anonymous1",
        "Example$Anonymous2",
        "Example$Anonymous3",
    ]
    assert [symbol["name"] for symbol, _ in definitions] == [
        "caller",
        "run",
        "outer",
        "run",
    ]


def test_anonymous_this_stays_local_and_outer_this_does_not_resolve():
    root, definitions = index("""class Example {
      void target() {}
      Object value = new Object() {
        void target() {}
        void callback() { this.target(); Example.this.target(); }
      };
    }""")
    assert not root.has_error
    edges = java_calls(root, definitions)
    assert [(edge[1]["owner"], edge[3]["binding"]) for edge in edges] == [
        ("Example$Anonymous1", "java_anonymous_this")
    ]


def test_anonymous_enclosing_resolution_checks_static_context_and_arity():
    root, definitions = index("""class Example {
      private void instanceTarget(int value) {}
      private static void staticTarget() {}
      private void overloaded() {}
      private void overloaded(int value) {}
      static Object value = new Object() {
        void callback() {
          instanceTarget(1);
          staticTarget();
          overloaded();
          staticTarget(1);
        }
      };
    }""")
    assert not root.has_error
    edges = java_calls(root, definitions)
    assert [(edge[1]["name"], edge[3]["resolution"]) for edge in edges] == [
        ("staticTarget", "lexical_candidate")
    ]


def test_anonymous_local_overload_blocks_outer_fallback():
    root, definitions = index("""final class Example {
      private void target() {}
      Object value = new Object() {
        void target() {}
        void target(int value) {}
        void callback() { target(); }
      };
    }""")
    assert java_calls(root, definitions) == []


def test_anonymous_known_interface_method_blocks_outer_fallback():
    root, definitions = index("""interface Parent { void target(int value); }
    interface Listener extends Parent {}
    class Example {
      private void target() {}
      Object value = new Listener() {
        public void target(int value) {}
        void callback() { target(); }
      };
    }""")
    assert not root.has_error
    assert java_calls(root, definitions) == []


def test_anonymous_external_supertype_keeps_lexical_candidate():
    root, definitions = index("""class Example {
      private void target() {}
      Object value = new ExternalListener() {
        void callback() { target(); }
      };
    }""")
    edges = java_calls(root, definitions)
    assert len(edges) == 1
    assert edges[0][1]["name"] == "target"
    assert edges[0][3]["binding"] == "java_anonymous_enclosing"
    assert edges[0][3]["resolution"] == "lexical_candidate"
    assert edges[0][3]["supertype_resolution"] == "unknown"


def test_anonymous_supertype_with_external_ancestor_is_marked_unknown():
    root, definitions = index("""interface LocalListener extends ExternalListener {}
    class Example {
      private void target() {}
      Object value = new LocalListener() {
        void callback() { target(); }
      };
    }""")
    edges = java_calls(root, definitions)
    assert len(edges) == 1
    assert edges[0][3]["supertype_resolution"] == "unknown"


def test_anonymous_call_to_virtual_enclosing_method_marks_dispatch_candidate():
    root, definitions = index("""class Example {
      void target() {}
      Object value = new ExternalListener() {
        void callback() { target(); }
      };
    }""")
    edges = java_calls(root, definitions)
    assert len(edges) == 1
    assert edges[0][1]["name"] == "target"
    assert edges[0][3]["resolution"] == "lexical_candidate"
    assert edges[0][3]["dispatch"] == "virtual_candidate"


def test_virtual_override_target_is_exposed_as_candidate():
    root, definitions = index("class Example { void caller() { this.target(); } void target() {} }")
    edges = java_calls(root, definitions)
    assert len(edges) == 1
    assert edges[0][1]["name"] == "target"
    assert edges[0][3]["resolution"] == "lexical_candidate"
    assert edges[0][3]["dispatch"] == "virtual_candidate"


def test_private_static_and_final_targets_remain_direct():
    root, definitions = index("""class Example {
      void caller() { privateTarget(); staticTarget(); finalTarget(); }
      private void privateTarget() {}
      static void staticTarget() {}
      final void finalTarget() {}
    }""")
    edges = java_calls(root, definitions)
    assert [edge[1]["name"] for edge in edges] == [
        "privateTarget",
        "staticTarget",
        "finalTarget",
    ]
    assert all("dispatch" not in edge[3] for edge in edges)


def test_private_method_resolves_and_overloads_do_not():
    root, definitions = index("""class Example {
      void caller() { target(); overloaded(); }
      private void target() {}
      private void overloaded() {} private void overloaded(int x) {}
    }""")
    assert [edge[1]["name"] for edge in java_calls(root, definitions)] == ["target"]


def test_inheritance_rejects_even_final_target():
    root, definitions = index("""class Example extends Base {
      void caller() { target(); } final void target() {}
    }""")
    assert java_calls(root, definitions) == []


async def _symbols(backend, path):
    rows = (await backend.file_outline(path))["navigation"]["rows"]
    return {row[0]: row[3] for row in rows}


async def _navigation(backend, qn, **kwargs):
    return (await backend.trace(qn, **kwargs))["navigation"]


@pytest.mark.parametrize("package, import_line, invocation, binding", [
    ("api", "", "Sink.write()", "java_type"),
    ("app", "import api.Sink;", "Sink.write()", "java_type"),
    ("app", "import static api.Sink.write;", "write()", "java_static_import"),
    ("app", "import static api.Sink.*;", "write()", "java_static_import"),
])
async def test_java_cross_file_calls_are_bidirectional(
    tmp_path, monkeypatch, package, import_line, invocation, binding
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "api").mkdir()
    (tmp_path / "api/Sink.java").write_text(
        "package api; public final class Sink { public static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        f"package {package}; {import_line} public final class Page "
        f"{{ public void submit() {{ {invocation}; }} }}"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "api/Sink.java"))["write"]
        caller = (await _symbols(backend, "Page.java"))["submit"]
        inbound = await _navigation(backend, target, direction="inbound")
        assert [(row["path"], row["name"], row["binding"]) for row in inbound["locations"]] == [
            ("Page.java", "submit", binding)
        ]
        assert "dispatch" not in inbound["locations"][0]
        outbound = await _navigation(backend, caller, direction="outbound")
        assert [row["qualified_name"] for row in outbound["callees"]] == [target]
        assert outbound["callees"][0]["binding"] == binding
    finally:
        await backend.aclose()


@pytest.mark.parametrize("declaration", [
    "void submit(Sink sink) { sink.write(); }",
    "void submit() { Sink sink = new Sink(); sink.write(); }",
    "void submit() { new Sink().write(); }",
])
async def test_java_explicit_receiver_type_is_bidirectional(
    tmp_path, monkeypatch, declaration
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; public final class Sink { public void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        f"package app; import api.Sink; public final class Page {{ {declaration} }}"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "Sink.java"))["write"]
        caller = (await _symbols(backend, "Page.java"))["submit"]
        inbound = await _navigation(backend, target, direction="inbound")
        assert [(row["path"], row["binding"]) for row in inbound["locations"]] == [
            ("Page.java", "java_typed_receiver")
        ]
        assert "dispatch" not in inbound["locations"][0]
        outbound = await _navigation(backend, caller, direction="outbound")
        assert [row["qualified_name"] for row in outbound["callees"]] == [target]
    finally:
        await backend.aclose()


async def test_java_catch_and_enhanced_for_receivers_are_not_type_names(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "api").mkdir()
    (tmp_path / "app").mkdir()
    (tmp_path / "api/Helper.java").write_text(
        "package api; public class Helper extends RuntimeException { public void write() {} }"
    )
    (tmp_path / "app/helper.java").write_text(
        "package app; public final class helper { public static void write() {} }"
    )
    (tmp_path / "app/Page.java").write_text("""package app;
import api.Helper;
public final class Page {
  void submit(Helper[] helpers) {
    try { throw new Helper(); } catch (Helper helper) { helper.write(); }
    for (Helper item : helpers) {
      item.write();
    }
  }
}
""")
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "api/Helper.java"))["write"]
        shadow = (await _symbols(backend, "app/helper.java"))["write"]
        caller = (await _symbols(backend, "app/Page.java"))["submit"]
        outbound = await _navigation(backend, caller, direction="outbound")
        assert [
            (row["qualified_name"], row["call_line"], row.get("dispatch"))
            for row in outbound["callees"]
        ] == [(target, 5, "virtual_candidate"), (target, 7, "virtual_candidate")]
        inbound = await _navigation(backend, target, direction="inbound")
        assert [row["call_line"] for row in inbound["locations"]] == [5, 7]
        shadow_inbound = await _navigation(backend, shadow, direction="inbound")
        assert shadow_inbound["locations"] == []
    finally:
        await backend.aclose()


@pytest.mark.parametrize("declaration", [
    "static class Helper { static void write() {} } void submit() { Helper.write(); }",
    "void submit() { class Helper { static void write() {} } Helper.write(); }",
    (
        "static class Helper { static void write() {} } "
        "void submit(Helper helper) { helper.write(); }"
    ),
    (
        "static class Helper { static void write() {} } "
        "void submit() { new Helper().write(); }"
    ),
    (
        "static class Helper { static Helper getInstance() { return null; } "
        "static void write() {} } void submit() { Helper.getInstance().write(); }"
    ),
])
async def test_java_nested_or_local_type_shadows_import(tmp_path, monkeypatch, declaration):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Helper.java").write_text(
        "package api; public final class Helper { public static Helper getInstance() "
        "{ return null; } public static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        f"package app; import api.Helper; public final class Page {{ {declaration} }}"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "Helper.java"))["write"]
        caller = (await _symbols(backend, "Page.java"))["submit"]
        outbound = await _navigation(backend, caller, direction="outbound")
        assert outbound["callees"] == []
        inbound = await _navigation(backend, target, direction="inbound")
        assert inbound["locations"] == []
    finally:
        await backend.aclose()


async def test_java_singleton_return_type_supports_virtual_candidate(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; public class Sink { private static final Sink INSTANCE = new Sink(); "
        "public static Sink getInstance() { return INSTANCE; } public void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        "package app; import api.Sink; public final class Page { "
        "void submit() { Sink.getInstance().write(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        symbols = await _symbols(backend, "Sink.java")
        inbound = await _navigation(backend, symbols["write"], direction="inbound")
        assert [(row["path"], row["binding"], row["dispatch"]) for row in inbound["locations"]] == [
            ("Page.java", "java_return_receiver", "virtual_candidate")
        ]
        factory = await _navigation(backend, symbols["getInstance"], direction="inbound")
        assert [(row["path"], row["binding"]) for row in factory["locations"]] == [
            ("Page.java", "java_type")
        ]
    finally:
        await backend.aclose()


async def test_java_cross_file_edges_share_bidirectional_two_hop_graph(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    for path, source in {
        "First.java": "package api; public final class First { public static void send() {} }",
        "Second.java": (
            "package app; import api.First; public final class Second { "
            "public static void submit() { First.send(); } }"
        ),
        "Third.java": (
            "package app; public final class Third { "
            "public static void run() { Second.submit(); } }"
        ),
    }.items():
        (tmp_path / path).write_text(source)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        first = (await _symbols(backend, "First.java"))["send"]
        second = (await _symbols(backend, "Second.java"))["submit"]
        third = (await _symbols(backend, "Third.java"))["run"]
        inbound = await _navigation(backend, first, direction="inbound", depth=2)
        assert [(row["name"], row["path"], row["hop"]) for row in inbound["locations"]] == [
            ("submit", "Second.java", 1),
            ("run", "Third.java", 2),
        ]
        outbound = await _navigation(backend, third, direction="outbound", depth=2)
        assert [(row["name"], row["caller_path"], row["hop"]) for row in outbound["callees"]] == [
            ("submit", "Third.java", 1),
            ("send", "Second.java", 2),
        ]
        direct = await _navigation(backend, second, direction="both", depth=1)
        assert len(direct["locations"]) == len(direct["callees"]) == 1
    finally:
        await backend.aclose()


@pytest.mark.parametrize("caller_source, target_source", [
    ("class Page { void submit(Object Sink) { Sink.write(); } }", None),
    ("class Page { void submit() { Object Sink = null; Sink.write(); } }", None),
    ("class Page { Object Sink; void submit() { Sink.write(); } }", None),
    ("class Page extends Base { void submit() { Sink.write(); } }", None),
    ("class Page { void submit() { Sink.write(); } }", "private static void write() {}"),
    ("class Page { void submit() { Sink.write(); } }", "static void write(int value) {}"),
    ("class Page { void submit() { Sink.write(); } }", "static void write(String... values) {}"),
    ("class Page { void submit() { Sink.write(); } }", "void write() {}"),
])
async def test_java_cross_file_rejects_shadowing_inheritance_visibility_and_arity(
    tmp_path, monkeypatch, caller_source, target_source
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; public class Sink { "
        + (target_source or "public static void write() {}")
        + " }"
    )
    (tmp_path / "Page.java").write_text("package api; import api.Sink; " + caller_source)
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        caller = (await _symbols(backend, "Page.java"))["submit"]
        nav = await _navigation(backend, caller, direction="outbound")
        assert nav["callees"] == []
    finally:
        await backend.aclose()


async def test_java_cross_file_rejects_duplicate_type_and_overloads(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "one").mkdir()
    (tmp_path / "two").mkdir()
    for directory in ("one", "two"):
        (tmp_path / directory / "Sink.java").write_text(
            "package api; public class Sink { public static void write() {} }"
        )
    (tmp_path / "Page.java").write_text(
        "package app; import api.Sink; class Page { void submit() { Sink.write(); } }"
    )
    (tmp_path / "Overloaded.java").write_text(
        "package api; public class Overloaded { public static void send() {} "
        "public static void send(int value) {} }"
    )
    (tmp_path / "Other.java").write_text(
        "package app; import api.Overloaded; class Other { "
        "void submit() { Overloaded.send(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        for path in ("Page.java", "Other.java"):
            caller = (await _symbols(backend, path))["submit"]
            assert (await _navigation(backend, caller, direction="outbound"))["callees"] == []
    finally:
        await backend.aclose()


async def test_java_cross_file_visibility_requires_accessible_owner_and_member(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; class Sink { protected static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        "package app; import api.Sink; class Page { void submit() { Sink.write(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        caller = (await _symbols(backend, "Page.java"))["submit"]
        assert (await _navigation(backend, caller, direction="outbound"))["callees"] == []
    finally:
        await backend.aclose()


async def test_java_parse_failure_and_budget_exhaustion_are_incomplete(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; public class Sink { public static void write() {} }"
    )
    for path in ("A.java", "B.java", "C.java"):
        (tmp_path / path).write_text(
            "package app; import api.Sink; class " + path[:-5] + " { "
            "void submit() { Sink.write(); } }"
        )
    (tmp_path / "Broken.java").write_text(
        "package app; import api.Sink; class Broken { void submit() { Sink.write( } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "Sink.java"))["write"]
        failed = await _navigation(backend, target, direction="inbound")
        assert failed["scan"]["parse_errors"] == 1
        assert not any(row["path"] == "Broken.java" for row in failed["locations"])
        import harmony_repo_mcp.import_callers as callers
        monkeypatch.setattr(callers, "MAX_FILES", 3)
        await backend.aclose()
        backend = CodeIndexBackend(ProjectInspector(tmp_path))
        target = (await _symbols(backend, "Sink.java"))["write"]
        limited = await _navigation(backend, target, direction="inbound")
        assert limited["scan"]["limited"]
        assert len(limited["locations"]) < 3
    finally:
        await backend.aclose()


async def test_java_unrelated_files_do_not_exhaust_candidate_budget(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    for number in range(90):
        (tmp_path / f"Noise{number:02}.java").write_text(
            f"class Noise{number:02} {{ void helper() {{}} }}"
        )
    (tmp_path / "Sink.java").write_text(
        "package api; public class Sink { public static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        "package app; import api.Sink; class Page { void submit() { Sink.write(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "Sink.java"))["write"]
        nav = await _navigation(backend, target, direction="inbound")
        assert [(row["path"], row["name"]) for row in nav["locations"]] == [
            ("Page.java", "submit")
        ]
        assert not nav["scan"]["limited"]
        assert nav["scan"]["parsed_files"] < 10
    finally:
        await backend.aclose()


async def test_java_interface_static_member_is_implicitly_public(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; public interface Sink { static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        "package app; import static api.Sink.write; class Page { void submit() { write(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        target = (await _symbols(backend, "Sink.java"))["write"]
        nav = await _navigation(backend, target, direction="inbound")
        assert [(row["path"], row["name"]) for row in nav["locations"]] == [
            ("Page.java", "submit")
        ]
    finally:
        await backend.aclose()


async def test_java_static_import_keeps_unknown_supertype_barrier(tmp_path, monkeypatch):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "Sink.java").write_text(
        "package api; public class Sink { public static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        "package app; import static api.Sink.write; class Page extends Base { "
        "void submit() { write(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        caller = (await _symbols(backend, "Page.java"))["submit"]
        assert (await _navigation(backend, caller, direction="outbound"))["callees"] == []
    finally:
        await backend.aclose()


async def test_java_static_star_does_not_ignore_unresolved_competing_owner(
    tmp_path, monkeypatch
):
    monkeypatch.setenv("HARMONY_AGENT_CODE_INDEX_MODE", "builtin")
    (tmp_path / "one").mkdir()
    (tmp_path / "two").mkdir()
    for directory in ("one", "two"):
        (tmp_path / directory / "Sink.java").write_text(
            "package api; public class Sink { public static void write() {} }"
        )
    (tmp_path / "Other.java").write_text(
        "package other; public class Other { public static void write() {} }"
    )
    (tmp_path / "Page.java").write_text(
        "package app; import static api.Sink.*; import static other.Other.*; "
        "class Page { void submit() { write(); } }"
    )
    backend = CodeIndexBackend(ProjectInspector(tmp_path))
    try:
        caller = (await _symbols(backend, "Page.java"))["submit"]
        assert (await _navigation(backend, caller, direction="outbound"))["callees"] == []
    finally:
        await backend.aclose()
