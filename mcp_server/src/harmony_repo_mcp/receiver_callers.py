"""Instance calls through fields and typed static factory return values."""

from __future__ import annotations

from collections import Counter

import anyio
from tree_sitter import Node

from .import_callers import (
    EXTENSIONS,
    IDENTIFIER,
    _admit_caller,
    _bindings,
    _caller,
    _class_export_lines,
    _class_key,
    _default_details,
    _exported_member,
    _import_hint,
    _instance_callable,
    _nodes,
    _static_method,
    _static_references,
    add_method_bridges,
    snapshot_parser,
)


def _target(root: Node, symbol: str, lines: str) -> tuple[bytes, bytes, bytes, Node] | None:
    parts = symbol.rsplit(".", 2)
    if len(parts) != 3:
        return None
    cls, method = (s.encode() for s in parts[1:])
    if not IDENTIFIER.fullmatch(cls) or not IDENTIFIER.fullmatch(method):
        return None
    if cls == b"default":
        return None
    key = _class_key(root, cls)
    target = _exported_member(root, key, method)
    if not target or not _instance_callable(target):
        return None
    if lines != f"{target.start_point.row + 1}-{target.end_point.row + 1}":
        return None
    return cls, method, key, target


def _field_class(field: Node) -> tuple[bytes, str] | None:
    """Separate an initializer from an injected field's declared type."""
    if (
        field.type != "public_field_definition"
        or field.end_point.row - field.start_point.row > 40
        or any(c.type == "static" for c in field.children)
    ):
        return None
    annotation = field.child_by_field_name("type")
    declared = None
    if annotation:
        if annotation.named_child_count != 1:
            return None
        type_node = annotation.named_children[0]
        if type_node.type == "type_identifier":
            declared = type_node.text
        elif type_node.type == "union_type":
            members = type_node.named_children
            names = [member for member in members if member.type == "type_identifier"]
            nullable = (
                all(
                    member == names[0]
                    or (member.type == "literal_type" and member.text in {b"null", b"undefined"})
                    for member in members
                )
                if len(names) == 1
                else False
            )
            if not nullable:
                return None
            declared = names[0].text
        else:
            return None
    value = field.child_by_field_name("value")
    if not value:
        return (declared, "declared_type") if declared else None
    if value.type == "call_expression" and declared:
        # 明确的实例类型可为工厂、单例访问器和 getter 调用提供接收者类型。
        # 后续仍要求该类型绑定到精确的相对导入类声明。
        return declared, "declared_type"
    ctor = value.child_by_field_name("constructor")
    if (
        value.type != "new_expression"
        or not ctor
        or ctor.type != "identifier"
        or (declared and declared != ctor.text)
    ):
        return None
    return ctor.text, "constructor"


def _imports(root, candidates):
    if not candidates:
        return {}
    # Reject duplicate aliases, including imports from unrelated modules.
    names = Counter()
    for statement in root.named_children:
        if statement.type == "import_statement":
            for part in _nodes(statement):
                if part.type == "import_specifier":
                    local = part.child_by_field_name("alias") or part.child_by_field_name("name")
                    if local:
                        names[local.text] += 1
                elif part.type == "identifier" and part.parent.type in {
                    "import_clause",
                    "namespace_import",
                }:
                    names[part.text] += 1
        else:
            item = statement.child_by_field_name("declaration") or statement
            for member in item.named_children if item.type == "lexical_declaration" else [item]:
                name = member.child_by_field_name("name")
                if name:
                    names[name.text] += 1
    return {
        local.text: (module, original, start, end, js, route)
        for local, module, original, start, end, js, route in candidates
        if names[local.text] == 1
    }


def _sites(root, bindings, targets=None, callers=None):
    """Use identical field, assignment and call checks for both directions."""
    for statement in root.named_children:
        owner = statement.child_by_field_name("declaration") or statement
        if owner.type not in {"class_declaration", "struct_declaration"}:
            continue
        body = owner.child_by_field_name("body")
        if not body:
            continue
        names = Counter(
            n.text for item in body.named_children if (n := item.child_by_field_name("name"))
        )
        fields = {}
        for item in body.named_children:
            name = item.child_by_field_name("name")
            field = _field_class(item)
            if (
                not field
                or field[0] not in bindings
                or not name
                or names[name.text] != 1
                or not IDENTIFIER.fullmatch(name.text)
            ):
                continue
            fields[name.text] = (item, *field)
        if not fields:
            continue
        sites = []
        assigned: dict[bytes, list[int]] = {}
        for node in _nodes(body):
            if node.type != "member_expression":
                continue
            obj = node.child_by_field_name("object")
            key = node.child_by_field_name("property")
            if not obj or obj.type != "this" or not key or key.text not in fields:
                continue
            parent = node.parent
            if (
                parent.type in {"assignment_expression", "augmented_assignment_expression"}
                and parent.child_by_field_name("left") == node
            ):
                assigned.setdefault(key.text, []).append(node.start_point.row + 1)
                continue
            if parent.type != "member_expression" or parent.child_by_field_name("object") != node:
                continue
            member = parent.child_by_field_name("property")
            if not member or not IDENTIFIER.fullmatch(member.text):
                continue
            alias = fields[key.text][1]
            module, original, *_ = bindings[alias]
            edge = (module, original, member.text)
            if targets is not None and edge not in targets:
                continue
            context = _caller(parent, allow_callback=True)
            if (
                not context
                or context[0].parent != body
                or (callers is not None and context[0].id not in callers)
                or not _instance_callable(context[0])
                or any(
                    c.type in {"optional_chain", "?."}
                    for expr in (node, parent.parent)
                    for c in expr.children
                )
            ):
                continue
            # Only the receiver may be optional. An optional method invocation
            # or a method reference cannot establish this direct call site.
            if any(c.type == "optional_chain" for c in parent.children):
                context[1]["optional_receiver"] = True
            sites.append((key.text, node, context, edge))
        for key, node, (caller, details), edge in sites:
            field, cls, binding = fields[key]
            if key in assigned:
                if not field.child_by_field_name("type") or len(assigned[key]) > 2:
                    continue
                binding = "reassigned_type"
            _, _, start, end, js, route = bindings[cls]
            yield (
                {
                    **details,
                    **({"package_route": route} if route else {}),
                    "binding": binding,
                    **({"assignment_lines": assigned[key]} if key in assigned else {}),
                    "receiver": key.decode(),
                    "local": cls.decode(),
                    "import_line": start,
                    "import_end_line": end,
                    "field_line": field.start_point.row + 1,
                    "field_end_line": field.end_point.row + 1,
                    "call_line": node.start_point.row + 1,
                    "call_byte_column": node.start_point.column + 1,
                    "name": caller.child_by_field_name("name").text.decode(),
                    "start_line": caller.start_point.row + 1,
                    "end_line": caller.end_point.row + 1,
                    **({"resolution": "js_to_ts_candidate"} if js else {}),
                },
                caller,
                edge,
            )


def _factory(root, original, name):
    """A direct, synchronous factory declaring the imported class as its result."""
    method = _exported_member(root, original, name)
    if not method or not _static_method(method):
        return None
    owner = method.parent.parent
    # Both grammars can attach a method decorator to the class body.
    previous = method.prev_named_sibling
    while previous and previous.type == "comment":
        previous = previous.prev_named_sibling
    if previous and previous.type == "decorator":
        return None
    annotation = method.child_by_field_name("return_type")
    params = method.child_by_field_name("parameters")
    if (
        not annotation
        or annotation.named_child_count != 1
        or annotation.named_children[0].type != "type_identifier"
        or annotation.named_children[0].text != owner.child_by_field_name("name").text
        or not params
        or params.named_child_count
        or not method.child_by_field_name("body")
        or method.child_by_field_name("type_parameters")
        or owner.child_by_field_name("type_parameters")
        or method.end_point.row - method.start_point.row > 40
        or any(
            c.type in {"async", "*", "decorator"}
            or (c.type == "accessibility_modifier" and c.text != b"public")
            for c in method.children
        )
    ):
        return None
    return method


def _receiver_sites(root, bindings, parse, *, targets=None, callers=None):
    imports = _imports(root, bindings)
    if not imports:
        return
    yield from _sites(root, imports, targets, callers)
    aliases = {local.text: local for local, *_ in bindings if local.text in imports}
    factories = {}
    # Reuse the static-call shadowing rules. The accessor and the final
    # instance call are two distinct references within the same caller.
    for node, (caller, details), factory in _static_references(root, aliases):
        if callers is not None and caller.id not in callers:
            continue
        name = caller.child_by_field_name("name")
        if not name or not IDENTIFIER.fullmatch(name.text):
            continue
        if caller.type == "function_declaration":
            body = caller.child_by_field_name("body")
            if not body or not body.start_byte <= node.start_byte < body.end_byte:
                continue
        call = node.parent.parent
        member = call.parent
        args = call.child_by_field_name("arguments")
        if (
            not member
            or member.type != "member_expression"
            or member.child_by_field_name("object") != call
            or not args
            or args.named_child_count
            or call.child_by_field_name("type_arguments")
            or member.end_point.row - node.start_point.row > 15
            or any(
                c.type in {"optional_chain", "?."}
                for expr in (member, member.parent)
                for c in expr.children
            )
        ):
            continue
        prop = member.child_by_field_name("property")
        if not prop or prop.type != "property_identifier" or not IDENTIFIER.fullmatch(prop.text):
            continue
        module, original, start, end, js, route = imports[node.text]
        edge = (module, original, prop.text)
        if targets is not None and edge not in targets:
            continue
        if not _caller(member, allow_callback=True):
            continue
        key = (module, original, factory)
        if key not in factories:
            other = parse(module)
            factories[key] = other and _factory(other, original, factory)
        declaration = factories[key]
        if not declaration:
            continue
        yield (
            {
                **details,
                **_class_export_lines(declaration),
                "binding": "factory_return",
                "factory": factory.decode(),
                "factory_line": declaration.start_point.row + 1,
                "factory_end_line": declaration.end_point.row + 1,
                "receiver_line": node.start_point.row + 1,
                "target_path": module,
                "imported": original.decode(),
                "method": prop.text.decode(),
                "local": node.text.decode(),
                "import_line": start,
                "import_end_line": end,
                "call_line": prop.start_point.row + 1,
                "call_byte_column": prop.start_point.column + 1,
                "name": name.text.decode(),
                "start_line": caller.start_point.row + 1,
                "end_line": caller.end_point.row + 1,
                **({"package_route": route} if route else {}),
                **({"resolution": "js_to_ts_candidate"} if js else {}),
            },
            caller,
            edge,
        )


def receiver_edges(root, bindings, callers, parse):
    """Resolve all callers from this file's current frontier in one traversal."""
    if not bindings or not callers:
        return
    resolved = {}
    for site, caller, edge in _receiver_sites(root, bindings, parse, callers=callers):
        module, original, method = edge
        site.pop("call_byte_column")
        if edge not in resolved:
            other = parse(module)
            member = other and _exported_member(other, original, method)
            resolved[edge] = member if member and _instance_callable(member) else None
        declaration = resolved[edge]
        if declaration is None:
            continue
        if original == b"default":
            site.update(_default_details(declaration))
        if "callback_line" in site:
            site["lexical_arrow"] = True
        yield (
            caller,
            declaration,
            {
                **site,
                "path": module,
                "owner": site.get("imported", original.decode()),
                "name": method.decode(),
                "start_line": declaration.start_point.row + 1,
                "end_line": declaration.end_point.row + 1,
                "caller_name": site["name"],
                "caller_start_line": site["start_line"],
                "caller_end_line": site["end_line"],
            },
        )


def receiver_callees(contents, path, symbol, lines, project, *, parser=None):
    """Resolve field and factory receiver calls inside one known class method."""
    if path not in contents or not path.endswith(EXTENSIONS):
        return None
    _, parse = parser or snapshot_parser(contents)
    root = parse(path)
    parts = symbol.rsplit(".", 2)
    if not root or len(parts) != 3:
        return None
    owner_name, method_name = (part.encode() for part in parts[1:])
    matches = []
    for statement in root.named_children:
        owner = statement.child_by_field_name("declaration") or statement
        name = owner.child_by_field_name("name")
        body = owner.child_by_field_name("body")
        if (
            owner.type in {"class_declaration", "struct_declaration"}
            and name
            and name.text == owner_name
            and body
        ):
            matches.extend(
                m
                for m in body.named_children
                if (key := m.child_by_field_name("name")) and key.text == method_name
            )
    if len(matches) != 1:
        return None
    target = matches[0]
    if lines != f"{target.start_point.row + 1}-{target.end_point.row + 1}":
        return None
    bindings = list(_bindings(root, path, contents, None))
    return [
        {**site, "caller_path": path}
        for _, _, site in receiver_edges(root, bindings, {target.id}, parse)
    ]


async def receiver_callers(
    contents, path, symbol, lines, depth, limit, *, parser=None, packages=None
):
    if path not in contents or not path.endswith(EXTENSIONS):
        return None
    report, parse = parser or snapshot_parser(contents)
    root = parse(path)
    target = root and _target(root, symbol, lines)
    if not target:
        return None
    cls, method, export, member = target
    report.update(
        target=symbol, target_path=path, target_class=cls.decode(), method=method.decode()
    )
    bridges = {}
    targets = {(path, export, method): member}
    for hop in range(1, min(depth, 2) + 1):
        upstream = {}
        wanted = {(module, name) for module, name, _ in targets}
        hints = [(_import_hint(module, name), key) for module, name, key in targets]
        if packages:
            hints.extend(packages.hints(targets))
        for index, (file, data) in enumerate(contents.items()):
            if index % 100 == 0:
                await anyio.lowlevel.checkpoint()
            if (
                file == path
                or not file.endswith(EXTENSIONS)
                or b"import" not in data
                or not any(name in data and key in data for name, key in hints)
            ):
                continue
            # Both hops share the original cache, parse limits and output cap.
            root = parse(file, file_limit=256_000)
            if not root:
                continue
            bindings = list(_bindings(root, file, contents, wanted, packages))
            if not bindings:
                continue
            for site, caller, edge in _receiver_sites(root, bindings, parse, targets=targets):
                module, export, key = edge
                if not report.get("_expand_components"):
                    site.pop("call_byte_column")
                declaration = targets[edge]
                if "package_route" in site:
                    site.update(target_path=module, imported=export.decode(), method=key.decode())
                if export == b"default":
                    site.update(_default_details(declaration), target_path=module)
                if hop == 2:
                    site.update(
                        target_path=module,
                        imported=site.get("imported", export.decode()),
                        method=key.decode(),
                        callee_line=declaration.start_point.row + 1,
                    )
                if not _admit_caller(report, {**site, "path": file, "hop": hop}, limit, packages):
                    # External second hops share the first page. Their cap
                    # must not discard the component parents already collected.
                    if hop == 2 and report.get("_expand_components"):
                        add_method_bridges(report, bridges, limit)
                    return report
                if hop >= depth or hop == 2 or "event" in site or "callback_line" in site:
                    continue
                if "struct_name" in site:
                    bridges[file, caller.id] = caller
                elif "class_name" in site and _instance_callable(caller):
                    owner = site["class_name"].encode()
                    key = site["name"].encode()
                    export = _class_key(root, owner)
                    if _exported_member(root, export, key) == caller:
                        upstream[file, export, key] = caller
        if len(report["locations"]) > min(limit, 6):
            break
        if not upstream:
            break
        targets = upstream
    add_method_bridges(report, bridges, limit)
    return report
