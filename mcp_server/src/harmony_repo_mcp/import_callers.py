"""Bounded relative import navigation over the authorized snapshot bytes."""

from __future__ import annotations

import posixpath
import re
from collections import Counter
from collections.abc import Iterator
from itertools import chain
from typing import Any

import anyio
import tree_sitter_java
import tree_sitter_kotlin
import tree_sitter_objc
import tree_sitter_swift
import tree_sitter_typescript
from tree_sitter import Language, Node, Parser

from .argument_context import argument_context

try:
    import tree_sitter_arkts

    ARKTS_LANGUAGE = Language(tree_sitter_arkts.language())
except (ImportError, ValueError, OSError):
    # Optional native extension. Keep the existing TS-compatible subset usable.
    ARKTS_LANGUAGE = None

LANGUAGE = Language(tree_sitter_typescript.language_typescript())
KOTLIN_LANGUAGE = Language(tree_sitter_kotlin.language())
JAVA_LANGUAGE = Language(tree_sitter_java.language())
OBJC_LANGUAGE = Language(tree_sitter_objc.language())
SWIFT_LANGUAGE = Language(tree_sitter_swift.language())
MAX_FILES = 64
MAX_BYTES = 1_000_000
MAX_FILE_BYTES = 128_000
IDENTIFIER = re.compile(rb"[A-Za-z_$][A-Za-z0-9_$]{0,79}")
EXTENSIONS = (".ets", ".ts")


def _nodes(root: Node) -> Iterator[Node]:
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def _exported_function(root: Node, name: bytes) -> Node | None:
    matches = []
    for statement in root.named_children:
        declaration = statement.child_by_field_name("declaration") or statement
        declarations = (
            declaration.named_children
            if declaration.type == "lexical_declaration"
            else [declaration]
        )
        for item in declarations:
            identifier = item.child_by_field_name("name")
            if identifier and identifier.text == name:
                matches.append((statement, item))
    if len(matches) != 1:
        return None
    statement, declaration = matches[0]
    if (
        statement.type == "export_statement"
        and declaration.type == "function_declaration"
        and not any(child.type == "default" for child in statement.children)
    ):
        return declaration
    return None


def _module(path: str, source: Node, contents: dict[str, bytes]) -> str | None:
    return _relative_module(path, source.text[1:-1], contents)


def _relative_module(path: str, specifier: bytes, contents: dict[str, bytes]) -> str | None:
    if not re.fullmatch(rb"\.\.?/[A-Za-z0-9_./-]{1,240}", specifier):
        return None
    base = posixpath.normpath(posixpath.join(posixpath.dirname(path), specifier.decode()))
    if base == ".." or base.startswith("../"):
        return None
    if base.endswith(".js"):
        # TypeScript may refer to its emitted JS path (e.g. NodeNext).
        # Keep this as an explicit hint only when no competing source exists.
        if not path.endswith(".ts"):
            return None
        stem = base[:-3]
        matches = [
            stem + ext
            for ext in (".js", ".jsx", ".ts", ".tsx", ".d.ts", ".ets")
            if stem + ext in contents
        ]
        return matches[0] if matches == [stem + ".ts"] else None
    matches = _module_matches(base, contents)
    return matches[0] if len(matches) == 1 else None


def _module_matches(base: str, contents: dict[str, bytes]) -> list[str]:
    candidates = (
        [base]
        if base.endswith(EXTENSIONS)
        else [
            base + suffix
            for suffix in (
                ".ets",
                ".ts",
                ".js",
                ".tsx",
                ".jsx",
                ".d.ts",
                "/index.ets",
                "/index.ts",
                "/index.js",
                "/index.tsx",
            )
        ]
    )
    return [candidate for candidate in candidates if candidate in contents]


def _bindings(
    root: Node,
    path: str,
    contents: dict[str, bytes],
    targets: set[tuple[str, bytes]] | None,
    packages=None,
):
    for statement in root.named_children:
        if (
            statement.type != "import_statement"
            or any(child.type == "type" for child in statement.children)
            or statement.end_point.row - statement.start_point.row > 50
        ):
            continue
        source = statement.child_by_field_name("source")
        direct = _module(path, source, contents) if source else None
        routes = packages.resolve(source, targets) if packages and not direct else {}
        if not routes and (not direct or not direct.endswith(EXTENSIONS)):
            continue
        for item in _nodes(statement):
            if item.type == "identifier" and item.parent.type == "import_clause":
                local, imported = item, b"default"
            elif item.type == "import_specifier" and not any(
                c.type == "type" for c in item.children
            ):
                name = item.child_by_field_name("name")
                if not name:
                    continue
                local = item.child_by_field_name("alias") or name
                imported = name.text
            else:
                continue
            module, route = direct, None
            if routes:
                edge = routes.lookup(imported, targets)
                if not edge:
                    continue
                module, imported, route = edge
                if path == module:
                    continue
            if (targets is None or (module, imported) in targets) and IDENTIFIER.fullmatch(
                local.text
            ):
                yield (
                    local,
                    module,
                    imported,
                    statement.start_point.row + 1,
                    statement.end_point.row + 1,
                    source.text[1:-1].endswith(b".js"),
                    route,
                )


def _style_modifier(statement: Node) -> Node | None:
    """Recognize the ArkTS grammar's split stateStyles(...)/.onClick(...) pair."""
    if statement.type != "expression_statement" or statement.child_count != 2:
        return None
    call, missing = statement.children
    following = statement.next_named_sibling
    if (
        not missing.is_missing
        or missing.type != ";"
        or call.type != "call_expression"
        or call.has_error
        or not following
        or following.has_error
        or following.type != "expression_statement"
        or following.start_point.row != statement.end_point.row + 1
        or following.named_child_count != 1
    ):
        return None
    member = call.child_by_field_name("function")
    prop = member and member.child_by_field_name("property")
    args = call.child_by_field_name("arguments")
    if (
        not prop
        or prop.text != b"stateStyles"
        or not args
        or args.named_child_count != 1
        or args.named_children[0].type != "object"
    ):
        return None
    # Require a component call followed by direct modifiers. In particular,
    # do not attach an unrelated leading dot to a plain object's method.
    receiver = member.child_by_field_name("object")
    while receiver and receiver.type == "call_expression":
        fn = receiver.child_by_field_name("function")
        if fn and fn.type == "identifier" and re.fullmatch(rb"[A-Z][A-Za-z0-9_$]*", fn.text):
            break
        if not fn or fn.type != "member_expression":
            return None
        receiver = fn.child_by_field_name("object")
    else:
        return None
    dot = following.named_children[0]
    if dot.type != "leading_dot_expression":
        return None
    event = dot.child_by_field_name("expression")
    if not event or event.type != "call_expression":
        return None
    name = event.child_by_field_name("function")
    if not name or name.type != "identifier" or name.text != b"onClick":
        return None
    args = event.child_by_field_name("arguments")
    if not args or args.named_child_count != 1:
        return None
    scope = statement.parent
    while scope and scope.type in {
        "arkui_children",
        "arkui_component_expression",
        "expression_statement",
        "statement_block",
        "if_statement",
        "else_clause",
    }:
        scope = scope.parent
    if (
        scope
        and scope.type == "method_definition"
        and scope.parent.type == "struct_body"
        and (owner := scope.child_by_field_name("name"))
        and owner.text == b"build"
    ):
        return name
    return None


def _style_gaps_only(root: Node) -> bool:
    """Inspect anonymous tokens too. Reject any other diagnostic, even nested."""
    pending = [root]
    found = False
    while pending:
        node = pending.pop()
        if node.is_error:
            return False
        if node.is_missing:
            if node.type != ";" or not _style_modifier(node.parent):
                return False
            found = True
        else:
            pending.extend(c for c in node.children if c.has_error)
    return found


def _event_handler(arrow: Node, node: Node) -> Node | None:
    """Identify a registration site, without inferring that the callback ran."""
    body = arrow.child_by_field_name("body")
    args = arrow.parent
    if (
        not body
        or not body.start_byte <= node.start_byte < body.end_byte
        or not args
        or args.type != "arguments"
        or args.named_children != [arrow]
    ):
        return None
    call = args.parent
    if call and call.type == "arkui_component_expression":
        # With a children block the grammar flattens chained modifiers.
        # Only the property immediately preceding these arguments applies.
        name = args.prev_named_sibling
    elif call and call.type == "call_expression" and call.parent.type == "leading_dot_expression":
        previous = call.parent.parent.prev_named_sibling
        name = previous and _style_modifier(previous)
        return name if name and call.child_by_field_name("function") == name else None
    elif call and call.type == "call_expression":
        member = call.child_by_field_name("function")
        if not member or member.type != "member_expression":
            return None
        name = member.child_by_field_name("property")
    else:
        return None
    if (
        not name
        or name.type != "property_identifier"
        or name.text
        not in {
            b"onClick",
            b"onChange",
            b"onTouch",
            b"onAppear",
            b"onDisAppear",
            b"onSubmit",
            b"onPageBegin",
            b"onPageEnd",
            b"onBackPressed",
        }
    ):
        return None
    return name


def _callback_argument(arrow: Node, node: Node) -> bool:
    body = arrow.child_by_field_name("body")
    args = arrow.parent
    return bool(
        body
        and body.start_byte <= node.start_byte < body.end_byte
        and args
        and args.type == "arguments"
        and args.parent
        and args.parent.type in {"call_expression", "new_expression"}
    )


def _item_builder(arrow: Node, node: Node) -> Node | None:
    """Only the second argument is the item builder. A third can be a key generator."""
    if not _callback_argument(arrow, node):
        return None
    args = arrow.parent
    values = [item for item in args.named_children if item.type != "comment"]
    if len(values) not in (2, 3) or values[1] != arrow or args.parent.type != "call_expression":
        return None
    name = args.parent.child_by_field_name("function")
    if name and name.type == "identifier" and name.text in {b"ForEach", b"LazyForEach"}:
        return name
    return None


def _plain_options(obj: Node) -> bool:
    if obj.type != "object":
        return False
    keys = set()
    for field in obj.named_children:
        if field.type == "comment":
            continue
        key = field.child_by_field_name("key")
        if (
            field.type != "pair"
            or not key
            or key.type != "property_identifier"
            or not IDENTIFIER.fullmatch(key.text)
            or key.text in keys
        ):
            return False
        keys.add(key.text)
    return True


def _option_callback(arrow: Node, node: Node, *, nested=False) -> dict | None:
    """An arrow in a literal options argument is a candidate, never an invocation."""
    pair = arrow.parent
    body = arrow.child_by_field_name("body")
    if (
        not body
        or not body.start_byte <= node.start_byte < body.end_byte
        or not pair
        or pair.type != "pair"
        or pair.child_by_field_name("value") != arrow
    ):
        return None
    obj = pair.parent
    if not obj or not _plain_options(obj):
        return None
    extra = {}
    if nested and obj.parent.type == "array":
        # Only literal arrays in a named option. A spread or elision makes
        # the item position unreliable. Keep the actual item start for reads.
        array = obj.parent
        tokens = [c.type for c in array.children[1:-1] if c.type != "comment"]
        if (
            len(tokens) > 128
            or any(token != ("," if i % 2 else "object") for i, token in enumerate(tokens))
            or array.parent.type not in {"pair", "public_field_definition", "property_declaration"}
            or array.parent.child_by_field_name("value") != array
        ):
            return None
        extra["option_item_line"] = obj.start_point.row + 1
        obj = array
    if nested and obj.parent.type == "pair" and obj.parent.child_by_field_name("value") == obj:
        wrapper = obj.parent
        obj = wrapper.parent
        if not _plain_options(obj):
            return None
        extra.update(
            parent_property=wrapper.child_by_field_name("key").text.decode(),
            parent_property_line=wrapper.start_point.row + 1,
        )
    field = obj.parent
    if (
        "option_item_line" in extra
        and field.type in {"public_field_definition", "property_declaration"}
        and field.child_by_field_name("value") == obj
        and field.parent.type == "struct_body"
        and not any(c.type == "static" for c in field.children)
    ):
        # The value stores a callback. It does not register or invoke one.
        name = field.child_by_field_name("name")
        if not name or not IDENTIFIER.fullmatch(name.text):
            return None
        # A wrapper such as settings.buttons owns the array. Keep its key
        # and line separate from the enclosing field's name and start_line.
        if "parent_property" not in extra:
            extra.update(
                parent_property=name.text.decode(), parent_property_line=field.start_point.row + 1
            )
        return {
            **extra,
            "callback_kind": "field_options",
            "callback_property": pair.child_by_field_name("key").text.decode(),
            "property_line": pair.start_point.row + 1,
        }
    if not obj.parent or obj.parent.type != "arguments":
        return None
    call = obj.parent.parent
    if not call or call.type not in {"call_expression", "new_expression"}:
        return None
    return {
        **extra,
        "callback_property": pair.child_by_field_name("key").text.decode(),
        "property_line": pair.start_point.row + 1,
        "registration_line": call.start_point.row + 1,
    }


def _component_callback(arrow: Node, node: Node) -> dict | None:
    """Only direct this.method() inside selected struct callback expressions."""
    receiver = node.child_by_field_name("object")
    if node.type != "member_expression" or not receiver or receiver.type != "this":
        return None
    if option := _option_callback(arrow, node, nested=True):
        return {"callback_kind": "options", **option}
    if not _callback_argument(arrow, node):
        return None
    args = arrow.parent
    call = args.parent
    if call.type != "call_expression":
        return None
    values = [item for item in args.named_children if item.type != "comment"]
    fn = call.child_by_field_name("function")
    if not fn or any(c.type in {"optional_chain", "?."} for n in (call, fn) for c in n.children):
        return None
    prop = fn.child_by_field_name("property")
    if fn.type == "member_expression" and prop:
        # Record the registration expression, never infer when it fires.
        if (
            prop.text == b"on"
            and len(values) == 2
            and values[1] == arrow
            and values[0].type in {"string", "member_expression", "identifier"}
        ):
            return {"callback_kind": "on", "callback_registration_line": fn.start_point.row + 1}
        if (prop.text in {b"hasDefaultNet", b"authorizeNotification"} and values == [arrow]) or (
            prop.text == b"animateTo"
            and len(values) == 2
            and values[0].type == "object"
            and values[1] == arrow
        ):
            return {
                "callback_kind": prop.text.decode(),
                "callback_registration_line": fn.start_point.row + 1,
            }
    if not values or values[0] != arrow:
        return None
    if fn.type == "member_expression" and prop and prop.text in {b"then", b"catch", b"throttle"}:
        return {
            "callback_kind": prop.text.decode(),
            "callback_registration_line": prop.start_point.row + 1,
        }
    if fn.type == "identifier" and fn.text in {b"setTimeout", b"setInterval"}:
        return {
            "callback_kind": fn.text.decode(),
            "callback_registration_line": fn.start_point.row + 1,
        }
    return None


def _arrow_field_caller(node: Node, allow_callback: bool) -> tuple[Node, dict[str, Any]] | None:
    """Resolve calls whose lexical ``this`` belongs to a class-field arrow."""
    current = node
    arrows = []
    while current.parent:
        current = current.parent
        if current.type == "arrow_function":
            arrows.append(current)
            continue
        if current.type in {
            "function_declaration",
            "function_expression",
            "generator_function",
            "generator_function_declaration",
            "method_definition",
            "class_body",
            "struct_body",
        }:
            return None
        if current.type not in {"public_field_definition", "property_declaration"}:
            continue
        value = current.child_by_field_name("value")
        if not value or value.type != "arrow_function" or value not in arrows:
            return None
        body = current.parent
        owner = body.parent if body else None
        if (
            not body
            or body.type not in {"class_body", "struct_body"}
            or not owner
            or owner.type not in {"class_declaration", "struct_declaration"}
        ):
            return None
        class_name = owner.child_by_field_name("name")
        field_name = current.child_by_field_name("name")
        if (
            not class_name
            or not field_name
            or not IDENTIFIER.fullmatch(class_name.text)
            or not IDENTIFIER.fullmatch(field_name.text)
            or any(child.type == "static" for child in current.children)
        ):
            return None
        owner_key = "struct_name" if owner.type == "struct_declaration" else "class_name"
        details: dict[str, Any] = {
            owner_key: class_name.text.decode(),
            "callable_kind": "arrow_field",
        }
        # The field itself is callable. A second arrow denotes a distinct
        # callback and cannot justify expanding the field as a direct caller.
        if len(arrows) > 2:
            return None
        if len(arrows) == 2:
            callback = arrows[0]
            if event := _event_handler(callback, node):
                details.update(event=event.text.decode(), event_line=event.start_point.row + 1)
            elif allow_callback and _callback_argument(callback, node):
                details["callback_line"] = callback.start_point.row + 1
            elif owner_key == "struct_name" and (inner := _component_callback(callback, node)):
                if inner["callback_kind"] not in {"then", "catch"}:
                    return None
                details.update(inner, callback_line=callback.start_point.row + 1)
            else:
                return None
        return current, details
    return None


def _preceding_guards(node: Node, boundary: Node) -> list[dict[str, int]]:
    """Suggest nearby preceding exits, without claiming control-flow completeness."""
    spans: list[dict[str, int]] = []
    remaining = 128
    while node != boundary and remaining and len(spans) < 3:
        parent = node.parent
        if not parent:
            break
        remaining -= 1
        if parent.type == "statement_block":
            # Only siblings of the statement containing the call. A return
            # inside another callback or a different branch is unrelated.
            sibling = node.prev_named_sibling
            while sibling and remaining and len(spans) < 3:
                branch = sibling
                sibling = sibling.prev_named_sibling
                remaining -= 1
                if (
                    branch.type != "if_statement"
                    or branch.child_by_field_name("alternative")
                    or branch.end_point.row - branch.start_point.row > 40
                ):
                    continue
                exit_node = branch.child_by_field_name("consequence")
                if exit_node and exit_node.type == "statement_block":
                    exit_node = next(
                        (
                            item
                            for item in reversed(exit_node.named_children)
                            if item.type != "comment"
                        ),
                        None,
                    )
                if exit_node and exit_node.type == "return_statement":
                    spans.append(
                        {
                            "start_line": branch.start_point.row + 1,
                            "end_line": branch.end_point.row + 1,
                        }
                    )
        node = parent
    return list(reversed(spans))


def _caller(
    node: Node, *, allow_callback: bool = False, namespace_local: bool = False
) -> tuple[Node, dict[str, Any]] | None:
    parent = node.parent
    if (
        not parent
        or parent.type != "call_expression"
        or parent.child_by_field_name("function") != node
        or parent.parent.type == "leading_dot_expression"
    ):
        return None
    if field := _arrow_field_caller(node, allow_callback):
        return field
    event = None
    builder = None
    component = None
    event_builder = None
    option = None
    callback = None
    outer_callbacks = []
    outer_registrations = []
    while parent:
        if parent.type == "arrow_function":
            handler = _event_handler(parent, node)
            if callback:
                if event and not allow_callback and not event_builder:
                    item = _item_builder(parent, node)
                    obj = node.child_by_field_name("object")
                    if item and obj and obj.type == "this" and item.start_byte < event.start_byte:
                        event_builder = item
                        parent = parent.parent
                        continue
                if (
                    component
                    and handler
                    and component["callback_kind"] in {"setTimeout", "throttle"}
                ):
                    line = handler.start_point.row + 1
                    if outer_callbacks or line >= component["callback_registration_line"]:
                        return None
                    outer_callbacks.append(line)
                    parent = parent.parent
                    continue
                if component and component["callback_kind"] in {"options", "then", "catch"}:
                    # Record both the call and the arrow when a registration
                    # spans lines. The order is outermost first on the wire.
                    kind = component["callback_kind"]
                    boundary = (
                        outer_registrations[-1]
                        if outer_registrations
                        else (
                            component["registration_line"]
                            if kind == "options"
                            else component["callback_registration_line"]
                        )
                    )
                    if kind == "options":
                        if len(outer_callbacks) >= 2 or not (item := _item_builder(parent, node)):
                            return None
                        registration = item.start_point.row + 1
                    else:
                        outer = _component_callback(parent, node)
                        if (
                            outer_callbacks
                            or not outer
                            or outer["callback_kind"] != "authorizeNotification"
                        ):
                            return None
                        registration = outer["callback_registration_line"]
                    line = parent.start_point.row + 1
                    if line >= boundary:
                        return None
                    outer_registrations.append(registration)
                    outer_callbacks.append(line)
                    parent = parent.parent
                    continue
                # Nested direct arrow arguments are conditional registration
                # sites. Keep the nearest boundary for guard extraction.
                previous = outer_callbacks[-1] if outer_callbacks else callback.start_point.row + 1
                if (
                    event
                    or handler
                    or len(outer_callbacks) >= 2
                    or parent.start_point.row + 1 >= previous
                    or not allow_callback
                    or (option and "option_callback_line" in option)
                ):
                    return None
                if not _callback_argument(parent, node):
                    # An outer object property can itself register an inner
                    # arrow (for example, a Promise continuation). Preserve
                    # both boundaries and never attribute the key to the inner one.
                    if option or not (option := _option_callback(parent, node)):
                        return None
                    option["option_callback_line"] = parent.start_point.row + 1
                outer_callbacks.append(parent.start_point.row + 1)
            else:
                event = handler
                if not event and not allow_callback:
                    builder = _item_builder(parent, node)
                    if not builder and not (component := _component_callback(parent, node)):
                        return None
                elif not event and not _callback_argument(parent, node):
                    option = _option_callback(parent, node)
                    if not option:
                        stored = _option_callback(parent, node, nested=True)
                        if not stored or stored.get("callback_kind") != "field_options":
                            return None
                        option = stored
                        component = stored
                callback = parent
        if parent.type in {"public_field_definition", "property_declaration"}:
            if not component or component["callback_kind"] != "field_options" or not callback:
                return None
            owner = parent.parent.parent
            field_name = parent.child_by_field_name("name")
            owner_name = owner.child_by_field_name("name")
            if (
                not field_name
                or not IDENTIFIER.fullmatch(field_name.text)
                or not owner_name
                or not IDENTIFIER.fullmatch(owner_name.text)
                or owner.type != "struct_declaration"
                or (
                    allow_callback
                    and any(
                        sibling != parent
                        and (other := sibling.child_by_field_name("name"))
                        and other.text == field_name.text
                        for sibling in parent.parent.named_children
                    )
                )
            ):
                return None
            return parent, {
                **component,
                "struct_name": owner_name.text.decode(),
                "callback_line": callback.start_point.row + 1,
            }
        if parent.type in {"function_declaration", "method_definition"}:
            owner = parent
            details: dict[str, Any] = {}
            if parent.type == "method_definition":
                body = parent.parent
                if not body or body.type not in {"class_body", "struct_body"}:
                    return None
                owner = body.parent
                if not owner or owner.type not in {"class_declaration", "struct_declaration"}:
                    return None
                class_name = owner.child_by_field_name("name")
                if not class_name or not IDENTIFIER.fullmatch(class_name.text):
                    return None
                # A computed key or decorator executes outside the method body.
                block = parent.child_by_field_name("body")
                if not block or not block.start_byte <= node.start_byte < block.end_byte:
                    return None
                key = "struct_name" if owner.type == "struct_declaration" else "class_name"
                details[key] = class_name.text.decode()
            if event and callback:
                if owner.type != "struct_declaration":
                    return None
                details.update(event=event.text.decode(), event_line=event.start_point.row + 1)
                if event_builder:
                    details.update(
                        builder=event_builder.text.decode(),
                        builder_line=event_builder.start_point.row + 1,
                    )
            elif builder and callback:
                if owner.type != "struct_declaration":
                    return None
                details.update(
                    callback_line=callback.start_point.row + 1, callback_kind=builder.text.decode()
                )
            elif callback:
                details["callback_line"] = callback.start_point.row + 1
                if component:
                    if owner.type != "struct_declaration":
                        return None
                    details.update(component)
                if option:
                    details.update(option)
                if outer_callbacks:
                    details["outer_callback_lines"] = list(reversed(outer_callbacks))
                if outer_registrations:
                    details["outer_registration_lines"] = list(reversed(outer_registrations))
            if owner.type == "struct_declaration":
                if guards := _preceding_guards(node, callback or parent):
                    details["guard_spans"] = guards
                context = argument_context(node, callback or parent)
                if context:
                    details.update(context)
                    # Estimate the numbered method using byte offsets. An
                    # inline trailing comment can still truncate the read.
                    lines = parent.end_point.row - parent.start_point.row + 1
                    size = parent.end_byte - parent.start_byte + parent.start_point.column
                    size += lines * (len(str(parent.end_point.row + 1)) + 2)
                    if lines <= 400 and size <= 3800:
                        details["argument_body_fits"] = True
            outer = owner.parent
            if outer and outer.type == "export_statement":
                outer = outer.parent
            if (
                owner.type == "function_declaration"
                and outer
                and outer.type == "statement_block"
                and outer.parent
                and outer.parent.type == "internal_module"
            ):
                namespace = outer.parent
                exported = namespace.parent
                if not exported or exported.type != "export_statement" or not exported.parent:
                    return None
                name = namespace.child_by_field_name("name")
                if (
                    not name
                    or (not namespace_local and parent.parent.type != "export_statement")
                    or not IDENTIFIER.fullmatch(name.text)
                ):
                    return None
                details.update(
                    namespace_name=name.text.decode(), namespace_line=namespace.start_point.row + 1
                )
                outer = exported.parent
            return (parent, details) if outer and outer.type == "program" else None
        if parent.type in {
            "function_expression",
            "generator_function",
            "generator_function_declaration",
            "class_body",
            "struct_body",
        }:
            return None
        parent = parent.parent
    return None


def _instance_method(method: Node) -> bool:
    name = method.child_by_field_name("name")
    return bool(
        method.type == "method_definition"
        and name
        and name.type == "property_identifier"
        and IDENTIFIER.fullmatch(name.text)
        and not any(child.type in {"static", "get", "set"} for child in method.children)
    )


def _arrow_field(member: Node) -> bool:
    name = member.child_by_field_name("name")
    value = member.child_by_field_name("value")
    return bool(
        member.type in {"public_field_definition", "property_declaration"}
        and name
        and name.type == "property_identifier"
        and IDENTIFIER.fullmatch(name.text)
        and value
        and value.type == "arrow_function"
        and not any(child.type in {"static", "get", "set"} for child in member.children)
    )


def _instance_callable(member: Node) -> bool:
    return _instance_method(member) or _arrow_field(member)


def _static_method(member: Node) -> bool:
    name = member.child_by_field_name("name")
    return bool(
        member.type == "method_definition"
        and name
        and name.type == "property_identifier"
        and IDENTIFIER.fullmatch(name.text)
        and any(child.type == "static" for child in member.children)
        and not any(child.type in {"get", "set"} for child in member.children)
    )


def _default_class(root: Node) -> bytes | None:
    """Only a single inline, named default class has a provable local owner."""
    result = None
    for statement in root.named_children:
        if statement.type != "export_statement":
            continue
        if any(c.type == "default" for c in statement.children):
            decl = statement.child_by_field_name("declaration")
            if result or not decl or decl.type != "class_declaration":
                return None
            name = decl.child_by_field_name("name")
            if not name or not IDENTIFIER.fullmatch(name.text):
                return None
            result = name.text
        else:
            # An alias exported *as* default competes for this key. A
            # re-export of another module's default under a new name does not.
            for clause in statement.named_children:
                if clause.type not in {"export_clause", "namespace_export"}:
                    continue
                for spec in clause.named_children:
                    key = spec.child_by_field_name("alias") or spec.child_by_field_name("name")
                    if (key or spec).text.strip(b"\"'") == b"default":
                        return None
    return result


def _class_key(root: Node, cls: bytes) -> bytes:
    """Use the module export key for matching, never the call site's alias."""
    return b"default" if _default_class(root) == cls else cls


def _declarations(scope, *, include_local=False):
    for stmt in scope.named_children:
        decl = stmt.child_by_field_name("declaration") or stmt
        if decl.type == "expression_statement" and decl.named_child_count == 1:
            decl = decl.named_children[0]
        if stmt.type == "import_statement":
            for item in _nodes(stmt):
                if item.type == "import_specifier":
                    local = item.child_by_field_name("alias") or item.child_by_field_name("name")
                    if local:
                        yield local.text, None
                elif item.type == "identifier" and item.parent.type in {
                    "import_clause",
                    "namespace_import",
                }:
                    yield item.text, None
        elif decl.type in {
            "ambient_declaration",
            "lexical_declaration",
            "variable_declaration",
        }:
            for item in decl.named_children:
                if name := item.child_by_field_name("name"):
                    yield name.text, None
        elif name := decl.child_by_field_name("name"):
            exported = stmt.type == "export_statement" and not any(
                c.type == "default" for c in stmt.children
            )
            local = include_local and stmt.type == "function_declaration"
            yield name.text, decl if exported or local else None
        elif stmt.type == "export_statement":
            for clause in stmt.named_children:
                if clause.type in {"export_clause", "namespace_export"}:
                    for item in clause.named_children:
                        public = (
                            item.child_by_field_name("alias")
                            or item.child_by_field_name("name")
                            or item
                        )
                        yield public.text.strip(b"\"'"), None


def _unique_declarations(scope, *, include_local=False):
    found = {}
    for name, decl in _declarations(scope, include_local=include_local):
        found[name] = None if name in found else decl
    return found


def _namespace_functions(root: Node, *, include_local=False) -> dict[tuple[bytes, bytes], Node]:
    """Include non-exported members only for resolution inside the same namespace."""
    if not any(
        stmt.type == "export_statement"
        and any(item.type == "internal_module" for item in stmt.named_children)
        for stmt in root.named_children
    ):
        return {}

    result = {}
    for owner, namespace in _unique_declarations(root).items():
        if not namespace or namespace.type != "internal_module" or not IDENTIFIER.fullmatch(owner):
            continue
        body = namespace.child_by_field_name("body")
        if not body or body.type != "statement_block":
            continue
        for name, fn in _unique_declarations(body, include_local=include_local).items():
            if fn and fn.type == "function_declaration" and IDENTIFIER.fullmatch(name):
                result[owner, name] = fn
    return result


def _namespace_target(fn: Node) -> dict:
    return {
        "binding": "namespace_function",
        "target_namespace_line": fn.parent.parent.parent.start_point.row + 1,
        "target_function_line": fn.start_point.row + 1,
    }


def _class_export_lines(member: Node) -> dict[str, int]:
    owner = member.parent.parent
    name = owner.child_by_field_name("name")
    export = next(child for child in owner.parent.children if child.type == "export")
    return {
        "export_line": export.start_point.row + 1,
        "export_end_line": name.end_point.row + 1,
    }


def _default_details(member: Node) -> dict[str, str | int]:
    """The import alias can differ from both the filename and the class name."""
    name = member.parent.parent.child_by_field_name("name")
    return {
        "import_kind": "default",
        "imported": name.text.decode(),
        **_class_export_lines(member),
    }


def _import_hint(module: str, key: bytes) -> bytes:
    # A default import can have any local name. Its relative path still names
    # the file, except for a directory import resolving to index.ts / index.ets.
    if key != b"default":
        return key
    stem = posixpath.splitext(posixpath.basename(module))[0]
    return b"" if stem == "index" else stem.encode()


def _exported_member(root: Node, cls: bytes, method: bytes) -> Node | None:
    """Require a unique class and member before filtering by dispatch kind."""
    default = cls == b"default"
    if default:
        actual = _default_class(root)
        if not actual:
            return None
        cls = actual
    declarations = []
    for statement in root.named_children:
        item = statement.child_by_field_name("declaration") or statement
        name = item.child_by_field_name("name")
        if name and name.text == cls:
            declarations.append((statement, item))
    if len(declarations) != 1:
        return None
    statement, item = declarations[0]
    body = item.child_by_field_name("body")
    if (
        statement.type != "export_statement"
        or item.type != "class_declaration"
        or any(c.type == "default" for c in statement.children) != default
        or not body
    ):
        return None
    targets = [
        m for m in body.named_children if (n := m.child_by_field_name("name")) and n.text == method
    ]
    return targets[0] if len(targets) == 1 else None


def _derived_classes(root, path, contents):
    """Only named export classes extending a relative, named class import."""
    if not root or b"extends" not in root.text:
        return {}
    names = list(_declarations(root))
    counts = Counter(name for name, _ in names)
    imports = {
        alias.text: (module, original, start, end)
        for alias, module, original, start, end, js, _ in _bindings(root, path, contents, None)
        if not js and original != b"default" and counts[alias.text] == 1 and module != path
    }
    result = {}
    for name, decl in names:
        if (
            not decl
            or decl.type != "class_declaration"
            or counts[name] != 1
            or not IDENTIFIER.fullmatch(name)
        ):
            continue
        if any(c.type == "decorator" for node in (decl, decl.parent) for c in node.children):
            continue
        heritage = next((c for c in decl.named_children if c.type == "class_heritage"), None)
        extends = heritage and next(
            (c for c in heritage.named_children if c.type == "extends_clause"), None
        )
        base = extends and extends.child_by_field_name("value")
        body = decl.child_by_field_name("body")
        if not base or not body or base.type != "identifier" or base.text not in imports:
            continue
        module, original, start, end = imports[base.text]
        if end > decl.start_point.row + 1 or body.end_point.row - decl.start_point.row > 159:
            continue
        # Reject computed names, static blocks and unknown class members. A
        # local field or accessor can shadow an inherited static method.
        excluded = set()
        for member in body.named_children:
            if member.type == "comment":
                continue
            key = member.child_by_field_name("name")
            if not key or key.type != "property_identifier" or not IDENTIFIER.fullmatch(key.text):
                break
            excluded.add(key.text)
        else:
            result[name] = (
                module,
                original,
                excluded,
                {
                    "binding": "inherited_static",
                    "derived_path": path,
                    "derived_line": decl.start_point.row + 1,
                    "derived_end_line": body.end_point.row + 1,
                    "extends_line": base.start_point.row + 1,
                    "base_import_line": start,
                    "base_import_end_line": end,
                    "base_class": original.decode(),
                    "base_local": base.text.decode(),
                },
            )
    return result


def _inherited_member(derived, method, parse):
    if not derived:
        return None
    path, original, excluded, details = derived
    if method in excluded:
        return None
    root = parse(path)
    member = root and _exported_member(root, original, method)
    if not member or not _static_method(member):
        return None
    owner = member.parent.parent
    if _unique_declarations(root).get(original) != owner or any(
        c.type == "decorator" or (c.type == "accessibility_modifier" and c.text != b"public")
        for node in (member, owner, owner.parent)
        for c in node.children
    ):
        return None
    return (
        path,
        member,
        {
            **details,
            "base_line": owner.start_point.row + 1,
            "base_method_line": member.start_point.row + 1,
        },
    )


# A necessary condition only. Declarations, imports and inheritance must
# still be established on the syntax tree. Match the same relative grammar
# as _module, including directory indexes and explicitly named extensions.
_RELATIVE_LITERAL = re.compile(rb"""['"](\.\.?/[A-Za-z0-9_./-]{1,240})['"]""")


def _local_inheritance(details, name):
    """Import coordinates describe the base. The receiver is a local declaration."""
    return {
        **details,
        "derived_local": True,
        "derived_class": name.decode(),
        "imported": details["base_class"],
        "import_line": details["base_import_line"],
        "import_end_line": details["base_import_end_line"],
    }


async def _derived_targets(contents, origin, parse):
    """Resolve aliases of one public base method under the caller scan budget."""
    path, base, method = origin
    if base == b"default" or not method:
        return {}
    result = {}
    stem = _import_hint(path, b"default")
    for i, (file, data) in enumerate(contents.items()):
        if i % 100 == 0:
            await anyio.lowlevel.checkpoint()
        if (
            file == path
            or not file.endswith(EXTENSIONS)
            or base not in data
            or stem not in data
            or b"extends" not in data
            or b"import" not in data
            or not any(
                stem in match[1] and _relative_module(file, match[1], contents) == path
                for match in _RELATIVE_LITERAL.finditer(data)
            )
        ):
            continue
        for name, derived in _derived_classes(parse(file), file, contents).items():
            if derived[:2] != (path, base):
                continue
            if inherited := _inherited_member(derived, method, parse):
                result[file, name, method] = inherited
    return result


def _initializer_call(field: Node) -> Node | None:
    """A direct Class.member() initializer is a site, never a callable field."""
    if field.type not in {"public_field_definition", "property_declaration"}:
        return None
    name = field.child_by_field_name("name")
    value = field.child_by_field_name("value")
    if (
        not name
        or name.type != "property_identifier"
        or not IDENTIFIER.fullmatch(name.text)
        or not value
        or value.type != "call_expression"
        or field.end_point.row - field.start_point.row > 20
        or any(c.type in {"static", "decorator", "get", "set"} for c in field.children)
    ):
        return None
    member = value.child_by_field_name("function")
    if not member or member.type != "member_expression":
        return None
    receiver = member.child_by_field_name("object")
    key = member.child_by_field_name("property")
    if (
        not receiver
        or receiver.type != "identifier"
        or not IDENTIFIER.fullmatch(receiver.text)
        or not key
        or key.type != "property_identifier"
        or not IDENTIFIER.fullmatch(key.text)
        or any(c.type in {"optional_chain", "?."} for n in (value, member) for c in n.children)
    ):
        return None
    return member


def _initializer_site(member: Node, root: Node):
    field = member.parent.parent
    if not field or _initializer_call(field) != member:
        return None
    body = field.parent
    if body.type not in {"struct_body", "class_body"}:
        return None
    owner = body.parent
    if owner.type not in {"struct_declaration", "class_declaration"}:
        return None
    outer = owner.parent.parent if owner.parent.type == "export_statement" else owner.parent
    name = owner.child_by_field_name("name")
    if outer != root or not name or not IDENTIFIER.fullmatch(name.text):
        return None
    key = field.child_by_field_name("name")
    if (
        sum(n == name.text for n, _ in _declarations(root)) != 1
        or sum(
            1
            for m in body.named_children
            if (k := m.child_by_field_name("name")) and k.text == key.text
        )
        != 1
    ):
        return None
    label = "struct_name" if owner.type == "struct_declaration" else "class_name"
    return field, {
        label: name.text.decode(),
        "caller_kind": "field_initializer",
        "owner_line": owner.start_point.row + 1,
    }


def _static_references(root: Node, classes: dict[bytes, Node], *, initializers=False):
    """Match only Class.method() with an unambiguous local class binding."""
    if not classes:
        return
    invalid = set()
    calls = []
    for node in _nodes(root):
        if node.type not in {
            "identifier",
            "type_identifier",
            "shorthand_property_identifier_pattern",
        }:
            continue
        alias = node.text
        if alias not in classes or node == classes[alias]:
            continue
        parent = node.parent
        # Allow type annotations and construction alongside static calls.
        if node.type == "type_identifier" and parent.child_by_field_name("name") != node:
            continue
        if parent.type == "new_expression" and parent.child_by_field_name("constructor") == node:
            continue
        if parent.type != "member_expression" or parent.child_by_field_name("object") != node:
            # Includes other imports, parameters, catch bindings and destructuring.
            # Skip this name throughout the file when the binding is uncertain.
            invalid.add(alias)
            continue
        key = parent.child_by_field_name("property")
        if (
            not key
            or key.type != "property_identifier"
            or not IDENTIFIER.fullmatch(key.text)
            or any(
                c.type in {"optional_chain", "?."}
                for expr in (parent, parent.parent)
                for c in expr.children
            )
        ):
            continue
        context = _caller(parent, allow_callback=True)
        if not context and initializers:
            context = _initializer_site(parent, root)
        if context:
            calls.append((node, context, key.text))
    namespaces = None
    for call in calls:
        if call[0].text in invalid:
            continue
        function, details = call[1]
        if "namespace_name" in details:
            if namespaces is None:
                namespaces = set(_namespace_functions(root).values())
            if function not in namespaces:
                continue
        yield call


def _component_edges(body: Node):
    """Build same-struct method edges once per body for a single traversal."""
    members: dict[bytes, list[Node]] = {}
    for member in body.named_children:
        name = member.child_by_field_name("name")
        if name:
            members.setdefault(name.text, []).append(member)
    edges: dict[bytes, list[tuple[Node, Node, dict[str, Any]]]] = {}
    unresolved: Counter[bytes] = Counter()
    for node in _nodes(body):
        if node.type != "member_expression":
            continue
        receiver = node.child_by_field_name("object")
        key = node.child_by_field_name("property")
        if (
            not receiver
            or receiver.type != "this"
            or not key
            or key.text not in members
            or len(members[key.text]) != 1
            or not _instance_callable(members[key.text][0])
            or any(
                child.type in {"optional_chain", "?."}
                for expr in (node, node.parent)
                for child in expr.children
            )
        ):
            continue
        context = _caller(node)
        if not context:
            # An unhandled callback is a possible gap, never an accepted edge.
            if (
                node.parent.type == "call_expression"
                and node.parent.child_by_field_name("function") == node
            ):
                unresolved[key.text] += 1
            continue
        method, details = context
        stored = details.get("callback_kind") == "field_options"
        if method.parent != body or (not stored and not _instance_callable(method)):
            continue
        if stored and len(members[method.child_by_field_name("name").text]) != 1:
            continue
        edges.setdefault(key.text, []).append((node, method, details))

    return edges, unresolved


def _method_sites(
    target: Node,
    path: str,
    depth: int,
    limit: int,
    *,
    direct_capacity: int = 0,
    cache: dict | None = None,
) -> dict[str, Any]:
    """Index only direct this.name() edges in the identical ArkUI struct body."""
    report: dict[str, Any] = {"locations": [], "limited": False}
    body = target.parent
    if not body or body.type != "struct_body" or not _instance_callable(target):
        return report
    if cache is None:
        edges, unresolved = _component_edges(body)
    else:
        if body.id not in cache:
            cache[body.id] = _component_edges(body)
        edges, unresolved = cache[body.id]
        name = target.child_by_field_name("name").text
        if unresolved[name]:
            report["unresolved"] = unresolved[name]

    frontier = [target]
    visited = {target.id}
    for hop in range(1, min(depth, 2) + 1):
        upstream: dict[int, Node] = {}
        for callee in frontier:
            key = callee.child_by_field_name("name").text
            for site, method, details in edges.get(key, []):
                if method.id in visited:
                    continue
                if "event" not in details and "callback_line" not in details:
                    upstream[method.id] = method
                report["locations"].append(
                    {
                        **details,
                        "path": path,
                        "hop": hop,
                        "name": method.child_by_field_name("name").text.decode(),
                        "callee": key.decode(),
                        "callee_line": callee.start_point.row + 1,
                        "call_line": site.start_point.row + 1,
                        "call_byte_column": site.start_point.column + 1,
                        "start_line": method.start_point.row + 1,
                        "end_line": method.end_point.row + 1,
                    }
                )
        if hop == 1 and direct_capacity and len(report["locations"]) > limit:
            limit = direct_capacity
            break
        visited.update(upstream)
        frontier = list(upstream.values())
    # When repeated calls in a single handler fill the limit, present one
    # per registration first. Additional hits can still share a read window.
    rows = report["locations"]
    seen = set()
    primary, repeated = [], []
    for row in rows:
        group = (row["start_line"], row.get("event_line"), row["callee"])
        (repeated if group in seen else primary).append(row)
        seen.add(group)
    cap = min(limit, direct_capacity or 6)
    report["locations"] = (primary + repeated)[:cap]
    report["limited"] = len(rows) > cap
    return report


def method_callers(
    data: bytes,
    path: str,
    symbol: str,
    lines: str,
    depth: int,
    limit: int,
) -> dict[str, Any] | None:
    """Require both the native outline's owner and its exact source span."""
    if not ARKTS_LANGUAGE or not path.endswith(".ets") or len(data) > MAX_FILE_BYTES:
        return None
    root = Parser(ARKTS_LANGUAGE).parse(data).root_node
    if root.has_error:
        return None
    targets = []
    for statement in root.named_children:
        owner = statement.child_by_field_name("declaration") or statement
        if owner.type != "struct_declaration":
            continue
        name = owner.child_by_field_name("name")
        body = owner.child_by_field_name("body")
        if not name or not body or not IDENTIFIER.fullmatch(name.text):
            continue
        for method in body.named_children:
            if not _instance_callable(method):
                continue
            key = method.child_by_field_name("name").text.decode()
            if symbol.endswith("." + name.text.decode() + "." + key):
                targets.append(method)
    if len(targets) != 1:
        return None
    target = targets[0]
    if lines != f"{target.start_point.row + 1}-{target.end_point.row + 1}":
        return None
    return _method_sites(target, path, depth, limit)


def _function_references(root, bindings, *, namespace_local=False):
    if not bindings:
        return
    # Fail closed on duplicate bindings, shadowing, destructuring and indirect
    # uses. Ignoring the entire file for that name can reduce recall.
    names = {local.text for local, *_ in bindings}
    occurrences: dict[bytes, list[Node]] = {name: [] for name in names}
    for node in _nodes(root):
        identifier = (
            node.type.endswith("identifier") or node.type == "shorthand_property_identifier_pattern"
        )
        # A method declaration and this.method are property names. They
        # do not shadow an imported function in a bare method() expression.
        if identifier and node.type != "property_identifier" and node.text in names:
            occurrences[node.text].append(node)
    for local, *_ in bindings:
        uses = [node for node in occurrences[local.text] if node != local]
        calls = [(node, _caller(node, namespace_local=namespace_local)) for node in uses]
        if not calls or any(function is None for _, function in calls):
            continue
        for node, context in calls:
            assert context
            yield node, context, None


# A named function has no member. For Class.method(), retain both names at each hop.
ImportTarget = tuple[str, bytes, bytes | None]


def _calls(
    root: Node, path: str, contents, targets: dict[ImportTarget, Node], packages, inherited=None
):
    wanted = {(module, name) for module, name, _ in targets}
    bindings = list(_bindings(root, path, contents, wanted, packages))
    functions = [b for b in bindings if (b[1], b[2], None) in targets]
    classes = {
        local.text: local
        for local, module, name, *_ in bindings
        if (module, name, None) not in targets
    }
    # A derived class can call its own inherited member without importing
    # itself. Only consider unambiguous class names already bound to this base.
    own = {name for file, name, _ in (inherited or {}) if file == path}
    if own:
        declarations = _unique_declarations(root)
        for name in own:
            if decl := declarations.get(name):
                classes[name] = decl.child_by_field_name("name")
    by_name = {b[0].text: b for b in bindings}
    references = chain(
        _function_references(root, functions),
        _static_references(root, classes, initializers=packages is not None),
    )
    namespaces = None
    for node, (function, details), member in references:
        if node.text in own:
            edge = inherited.get((path, node.text, member))
            if not edge:
                continue
            module, _, info = edge
            original = info["base_class"].encode()
            start, end = info["base_import_line"], info["base_import_end_line"]
            js, route = False, None
            details.update(_local_inheritance(info, node.text))
        else:
            _, module, original, start, end, js, route = by_name[node.text]
        target = targets.get((module, original, member))
        if target is None:
            continue
        caller = function.child_by_field_name("name")
        if not caller or not IDENTIFIER.fullmatch(caller.text):
            continue
        # The standalone import supplement retains its line-based contract.
        # Builtin navigation can distinguish multiple calls on a shared line.
        if packages is not None:
            details["call_byte_column"] = node.start_point.column + 1
        if not member and "namespace_name" in details:
            if namespaces is None:
                namespaces = _namespace_functions(root)
            if namespaces.get((details["namespace_name"].encode(), caller.text)) != function:
                continue
        if route:
            details["package_route"] = route
        if js:
            details["resolution"] = "js_to_ts_candidate"
        if original == b"default":
            details.update(_default_details(target))
        else:
            details["imported"] = original.decode()
        if member:
            details.setdefault("binding", "static_method")
            details["method"] = member.decode()
            if target.type == "function_declaration":
                details.update(_namespace_target(target))
        yield (
            {
                **details,
                "path": path,
                "name": caller.text.decode(),
                "target_path": module,
                "local": node.text.decode(),
                "import_line": start,
                "call_line": node.start_point.row + 1,
                "import_end_line": end,
                "start_line": function.start_point.row + 1,
                "end_line": function.end_point.row + 1,
            },
            function,
        )


def snapshot_parser(contents: dict[str, bytes], *, recover_styles: bool = False):
    """One parse budget and cache per navigation request."""
    report: dict[str, Any] = {
        "locations": [],
        "limited": False,
        "parse_errors": 0,
        "parsed_files": 0,
        "parsed_bytes": 0,
        "ets_grammar": "arkts" if ARKTS_LANGUAGE else "typescript",
        "kotlin_grammar": "tree-sitter-kotlin",
        "swift_grammar": "tree-sitter-swift",
        "java_grammar": "tree-sitter-java",
        "objc_grammar": "tree-sitter-objc",
    }
    parser = Parser(LANGUAGE)
    kotlin_parser = Parser(KOTLIN_LANGUAGE)
    swift_parser = Parser(SWIFT_LANGUAGE)
    java_parser = Parser(JAVA_LANGUAGE)
    objc_parser = Parser(OBJC_LANGUAGE)
    ets_parser = Parser(ARKTS_LANGUAGE) if ARKTS_LANGUAGE else parser
    roots: dict[str, Node | None] = {}

    def parse(file: str, *, file_limit: int = MAX_FILE_BYTES) -> Node | None:
        if file not in roots:
            data = contents[file]
            if (
                len(roots) >= MAX_FILES
                or len(data) > file_limit
                or report["parsed_bytes"] + len(data) > MAX_BYTES
            ):
                report["limited"] = True
                return None
            report["parsed_bytes"] += len(data)
            report["parsed_files"] += 1
            grammar = (
                ets_parser
                if file.endswith(".ets")
                else kotlin_parser
                if file.endswith((".kt", ".kts"))
                else java_parser
                if file.endswith(".java")
                else objc_parser
                if file.endswith((".m", ".mm", ".h"))
                else swift_parser
                if file.endswith(".swift")
                else parser
            )
            # Parse JSON5 object literals as data, preserving source line numbers.
            if posixpath.basename(file) == "oh-package.json5":
                data = b"const manifest=" + data
            root = grammar.parse(data).root_node
            if root.has_error:
                report["parse_errors"] += 1
                if (
                    recover_styles
                    and file.endswith(".ets")
                    and grammar is not parser
                    and _style_gaps_only(root)
                ):
                    # No rewriting or second parse. Keep the original byte positions
                    # and diagnostics. The result remains an incomplete navigation hint.
                    report["recovered_files"] = report.get("recovered_files", 0) + 1
                    roots[file] = root
                elif (
                    file.endswith(".mm")
                    and any(
                        node.type == "class_implementation" and not node.has_error
                        for node in root.named_children
                    )
                ):
                    # Objective-C++ is beyond this grammar. Preserve complete
                    # Objective-C implementations as outline-only candidates.
                    report["recovered_files"] = report.get("recovered_files", 0) + 1
                    roots[file] = root
                else:
                    roots[file] = None
            else:
                roots[file] = root
        return roots[file]

    return report, parse


async def import_callers(
    contents: dict[str, bytes],
    path: str,
    name: str,
    depth: int,
    limit: int,
    *,
    parser=None,
    packages=None,
) -> dict[str, Any]:
    """Resolve direct identifier calls, including selected ArkUI event callbacks."""
    report, parse = parser or snapshot_parser(contents)
    if (
        path not in contents
        or not path.endswith(EXTENSIONS)
        or not IDENTIFIER.fullmatch(name.encode())
    ):
        return report
    origin = parse(path)
    target = origin and _exported_function(origin, name.encode())
    if not target:
        return report
    return await _upstream(
        contents, (path, name.encode(), None), depth, limit, report, parse, target, packages
    )


async def static_method_callers(
    contents, path, symbol, lines, depth, limit, *, parser=None, packages=None, namespace=False
):
    """Check the exact outline span before expanding a named static method."""
    parts = symbol.rsplit(".", 2)
    if len(parts) != 3 or path not in contents or not path.endswith(EXTENSIONS):
        return None
    cls, method = (part.encode() for part in parts[1:])
    if not IDENTIFIER.fullmatch(cls) or not IDENTIFIER.fullmatch(method):
        return None
    report, parse = parser or snapshot_parser(contents)
    root = parse(path)
    if not root or cls == b"default":
        return None
    key = cls if namespace else _class_key(root, cls)
    target = (
        _namespace_functions(root).get((key, method))
        if namespace
        else _exported_member(root, key, method)
    )
    if not target or (not namespace and not _static_method(target)):
        return None
    if lines != f"{target.start_point.row + 1}-{target.end_point.row + 1}":
        return None
    return await _upstream(
        contents, (path, key, method), depth, limit, report, parse, target, packages
    )


def _admit_caller(report, row, limit, packages):
    """Keep named paths first, then direct and single-callback sites per hop.

    Only nested callbacks can be displaced. They never create upstream
    targets or method bridges. Stop scanning once no better site can fit.
    """
    rows = report["locations"]
    cap = min(limit, 6)
    if row["hop"] == 1:
        cap = report.get("_direct_capacity", cap)
    preferred = packages.preferred_caller if packages else None

    def deferred(site):
        return "outer_callback_lines" in site and site["path"] != preferred

    if len(rows) >= cap:
        report["limited"] = True
        if not rows or rows[-1]["hop"] != row["hop"] or not deferred(rows[-1]):
            return False
        if deferred(row):
            return True
        rows.pop()
    index = len(rows)
    if not deferred(row):
        while index and rows[index - 1]["hop"] == row["hop"] and deferred(rows[index - 1]):
            index -= 1
    rows.insert(index, row)
    return True


async def _upstream(
    contents, origin: ImportTarget, depth, limit, report, parse, target: Node, packages
):
    targets = {origin: target}
    inherited = {}
    if packages and origin[2] and _static_method(target):
        inherited = await _derived_targets(contents, origin, parse)
        targets.update({key: member for key, (_, member, _) in inherited.items()})
    visited = set(targets)
    bridges: dict[tuple[str, int], Node] = {}

    def site_key(row):
        return (
            row["path"],
            row["call_line"],
            row.get("call_byte_column"),
            row["target_path"],
            row["local"],
            row.get("method"),
        )

    for hop in range(1, min(depth, 2) + 1):
        upstream: dict[ImportTarget, Node] = {}
        hints = [(_import_hint(module, name), method) for module, name, method in targets]
        if packages:
            hints.extend(packages.hints(targets))
        for i, (file, data) in enumerate(contents.items()):
            if i % 100 == 0:
                await anyio.lowlevel.checkpoint()
            if (
                file == origin[0]
                or not file.endswith(EXTENSIONS)
                or b"import" not in data
                or not any(
                    name in data and (not member or member in data) for name, member in hints
                )
            ):
                continue
            root = parse(file)
            if not root:
                continue
            for row, caller in _calls(
                root, file, contents, targets, packages, inherited if hop == 1 else None
            ):
                if hop == 1 and inherited and row.get("binding") == "static_method":
                    key = (row["target_path"], row["imported"].encode(), row["method"].encode())
                    if key in inherited:
                        base_path, _, details = inherited[key]
                        row.update(details, target_path=base_path)
                if any(site_key(row) == site_key(old) for old in report["locations"]):
                    continue
                if not _admit_caller(report, {**row, "hop": hop}, limit, packages):
                    # External second hops share the first page. Their cap
                    # must not discard the component parents already collected.
                    if hop == 2 and report.get("_expand_components"):
                        add_method_bridges(report, bridges, limit)
                    return report
                if (
                    hop >= min(depth, 2)
                    or "callback_line" in row
                    or "event" in row
                    or row.get("caller_kind") == "field_initializer"
                ):
                    continue
                if "struct_name" in row:
                    bridges[file, caller.id] = caller
                name = row["name"].encode()
                if _static_method(caller) and "class_name" in row:
                    cls = row["class_name"].encode()
                    export = _class_key(root, cls)
                    if _exported_member(root, export, name) == caller:
                        upstream[file, export, name] = caller
                elif "namespace_name" in row:
                    upstream[file, row["namespace_name"].encode(), name] = caller
                elif _exported_function(root, name) == caller:
                    upstream[file, name, None] = caller
        # Cross-module second hops still need single-page parents.
        # Component sites can be obtained from the already parsed bodies.
        if len(report["locations"]) > min(limit, 6):
            break
        for previous in visited:
            upstream.pop(previous, None)
        if not upstream:
            break
        targets = upstream
        visited.update(targets)
    add_method_bridges(report, bridges, limit)
    return report


def add_method_bridges(report, bridges, limit):
    if len(report["locations"]) > min(limit, 6) and not report.get("_expand_components"):
        return
    cached = {}
    capacity = report.get("_direct_capacity", 0)
    # Local direct calls are merged later. Probe one more site per parent
    # from the same cached struct to distinguish a single edge from fan-out.
    pack = report.get("_expand_components") and limit < len(report["locations"]) < capacity
    for (file, _), method in bridges.items():
        used = len(report["locations"]) + len(report.get("method_locations", []))
        # Builtin inbound can page component callers after the direct rows.
        # Other transports and bidirectional queries retain the one-page cap.
        remaining = max(0, (capacity or min(limit, 6)) - used)
        if not remaining and capacity and not pack:
            report["limited"] = report["method_bridge_limited"] = True
            break
        probe = max(1, remaining) if pack else remaining
        extra = _method_sites(method, file, 1, probe, direct_capacity=probe, cache=cached)
        if report.get("_expand_components") and extra.get("unresolved"):
            report["unresolved_component_calls"] = (
                report.get("unresolved_component_calls", 0) + extra["unresolved"]
            )
            report["limited"] = True
        single = (
            pack
            and not extra["limited"]
            and not extra.get("unresolved")
            and len(extra["locations"]) == 1
        )
        if single:
            extra["locations"][0]["_single"] = True
        if extra["locations"] and (remaining or single):
            report.setdefault("method_locations", []).extend(
                {**site, "hop": 2} for site in extra["locations"]
            )
        if extra["limited"]:
            # The direct calls and the second hop share the response cap.
            # Preserve limited even when all files parsed successfully.
            report["limited"] = True
            report["method_bridge_limited"] = True
