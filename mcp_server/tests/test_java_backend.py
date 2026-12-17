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
