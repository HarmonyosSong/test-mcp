"""Conservative Java callable indexing and bounded cross-file call resolution."""

from __future__ import annotations

import hashlib
import re
from collections import Counter
from dataclasses import dataclass, field

import tree_sitter_java
from tree_sitter import Language, Node, Parser

JAVA_LANGUAGE = Language(tree_sitter_java.language())
_OWNER_DECLARATIONS = {
    "class_declaration",
    "interface_declaration",
    "enum_declaration",
    "record_declaration",
}


def java_parser() -> Parser:
    return Parser(JAVA_LANGUAGE)


def java_definitions(root: Node, path: str, project: str):
    """Return unique direct and anonymous-class callables as symbol-node pairs."""
    if root.has_error:
        return []
    module = hashlib.sha256(path.encode()).hexdigest()[:32]
    declarations = [node for node in root.named_children if node.type in _OWNER_DECLARATIONS]
    owner_counts = Counter(_name(node) for node in declarations)
    found = []
    for declaration in declarations:
        owner = _name(declaration)
        body = declaration.child_by_field_name("body")
        if not owner or not body or owner_counts[owner] != 1:
            continue
        methods = _direct_methods(body)
        counts = Counter(_name(node) for node in methods)
        for node in methods:
            name = _name(node)
            if not name or counts[name] != 1:
                continue
            qn = ".".join([project, module, owner, name])
            found.append(
                (
                    {
                        "path": path,
                        "name": name,
                        "owner": owner,
                        "start": node.start_point.row + 1,
                        "end": node.end_point.row + 1,
                        "qn": qn,
                    },
                    node,
                )
            )
        if declaration.type != "class_declaration":
            continue
        anonymous_classes = _direct_anonymous_classes(declaration)
        for ordinal, anonymous_body in enumerate(anonymous_classes, 1):
            anonymous_owner = f"{owner}$Anonymous{ordinal}"
            anonymous_methods = [
                node
                for node in anonymous_body.named_children
                if node.type in {"method_declaration", "constructor_declaration"}
            ]
            anonymous_counts = Counter(_name(node) for node in anonymous_methods)
            for node in anonymous_methods:
                name = _name(node)
                if not name or anonymous_counts[name] != 1:
                    continue
                qn = ".".join([project, module, anonymous_owner, name])
                found.append(
                    (
                        {
                            "path": path,
                            "name": name,
                            "owner": anonymous_owner,
                            "start": node.start_point.row + 1,
                            "end": node.end_point.row + 1,
                            "qn": qn,
                        },
                        node,
                    )
                )
    return found


def java_calls(root: Node, definitions):
    """Find conservative same-owner calls and anonymous-to-enclosing candidates."""
    if root.has_error:
        return []
    by_id = {node.id: symbol for symbol, node in definitions}
    members = {}
    for symbol, node in definitions:
        members.setdefault((symbol["owner"], symbol["name"]), []).append((symbol, node))
    declarations = {
        name: node
        for node in root.named_children
        if node.type in _OWNER_DECLARATIONS and (name := _name(node))
    }
    anonymous_owners = {
        symbol["owner"] for symbol, _ in definitions if "$Anonymous" in symbol["owner"]
    }
    ambiguous_methods = _ambiguous_method_names(root)
    inherited_methods = _anonymous_supertype_methods(root)
    supertype_resolution = _anonymous_supertype_resolution(root)
    edges = []
    for invocation in _walk(root):
        if invocation.type != "method_invocation":
            continue
        caller_node = invocation.parent
        uncertain_scope = False
        while caller_node and caller_node.type not in {
            "method_declaration",
            "constructor_declaration",
        }:
            if caller_node.type in {"lambda_expression", "lambda_body"}:
                uncertain_scope = True
            caller_node = caller_node.parent
        caller = by_id.get(caller_node.id) if caller_node else None
        if not caller or uncertain_scope:
            continue
        owner = caller["owner"]
        anonymous_caller = owner in anonymous_owners
        declaration = declarations.get(owner)
        if not anonymous_caller and (not declaration or _has_supertypes(declaration)):
            continue
        name_node = invocation.child_by_field_name("name")
        if not name_node:
            continue
        name = name_node.text.decode()
        object_node = invocation.child_by_field_name("object")
        if object_node and object_node.type != "this":
            continue
        candidates = members.get((owner, name), [])
        details = {"binding": "java_this" if object_node else "java_unqualified"}
        if anonymous_caller:
            if len(candidates) > 1 or name in ambiguous_methods.get(owner, set()):
                continue
            if candidates:
                target, target_node = candidates[0]
                if _argument_count(invocation) != _parameter_count(target_node):
                    continue
                details["binding"] = (
                    "java_anonymous_this" if object_node else "java_anonymous_unqualified"
                )
            else:
                if object_node:
                    continue
                outer_owner = owner.split("$Anonymous", 1)[0]
                outer_candidates = members.get((outer_owner, name), [])
                if (
                    len(outer_candidates) != 1
                    or name in ambiguous_methods.get(outer_owner, set())
                    or name in inherited_methods.get(owner, set())
                ):
                    continue
                target, target_node = outer_candidates[0]
                if _argument_count(invocation) != _parameter_count(target_node):
                    continue
                outer_class = declarations.get(outer_owner)
                if not outer_class:
                    continue
                if _anonymous_in_static_context(caller_node) and not _modifier(
                    target_node, "static"
                ):
                    continue
                details = {
                    "binding": "java_anonymous_enclosing",
                    "resolution": "lexical_candidate",
                }
                if supertype_resolution.get(owner) == "unknown":
                    details["supertype_resolution"] = "unknown"
                if _is_virtual_target(target_node, outer_class):
                    details["dispatch"] = "virtual_candidate"
        else:
            if len(candidates) != 1 or candidates[0][0] == caller:
                continue
            target, target_node = candidates[0]
            if _argument_count(invocation) != _parameter_count(target_node):
                continue
            # Preserve the compile-time target as a candidate when runtime
            # dispatch may select a subclass override.
            if _is_virtual_target(target_node, declaration):
                details["resolution"] = "lexical_candidate"
                details["dispatch"] = "virtual_candidate"
            if _modifier(caller_node, "static") and (
                object_node or not _modifier(target_node, "static")
            ):
                continue
        details["call_byte_column"] = invocation.start_point.column + 1
        edges.append(
            (
                caller,
                target,
                invocation.start_point.row + 1,
                details,
            )
        )
    return edges


@dataclass
class _JavaType:
    path: str
    package: str
    name: str
    node: Node
    methods: dict[str, tuple[dict, Node]] = field(default_factory=dict)
    ambiguous_methods: set[str] = field(default_factory=set)


@dataclass
class _JavaFile:
    path: str
    package: str
    root: Node
    imports: dict[str, str | None] = field(default_factory=dict)
    import_nodes: dict[str, Node] = field(default_factory=dict)
    static_imports: dict[str, list[str]] = field(default_factory=dict)
    static_import_nodes: dict[str, list[Node]] = field(default_factory=dict)
    static_stars: list[str] = field(default_factory=list)
    static_star_nodes: dict[str, Node] = field(default_factory=dict)
    types: dict[str, list[_JavaType]] = field(default_factory=dict)
    definitions: list[tuple[dict, Node]] = field(default_factory=list)


_PACKAGE = re.compile(rb"\bpackage\s+([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)\s*;")
_TYPE_DECLARATION = re.compile(rb"\b(?:class|interface|enum|record)\s+([A-Za-z_$][\w$]*)")
_IMPORT = re.compile(
    rb"^import\s+(static\s+)?([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*)(\.\*)?\s*;$"
)


class _JavaProject:
    """按词法候选调度 AST；词法结果只用于阻断或定位，不作为连边证据。"""

    def __init__(self, contents, parse, project):
        self.contents = contents
        self.parse = parse
        self.project = project
        self.files: dict[str, _JavaFile | None] = {}
        self.declaration_paths: dict[str, set[str]] = {}
        for path, data in contents.items():
            if not path.endswith(".java"):
                continue
            package_match = _PACKAGE.search(data)
            package = package_match.group(1).decode() if package_match else ""
            for match in _TYPE_DECLARATION.finditer(data):
                owner = match.group(1).decode()
                qn = ".".join(filter(None, [package, owner]))
                self.declaration_paths.setdefault(qn, set()).add(path)

    def load(self, path):
        if path in self.files:
            return self.files[path]
        root = self.parse(path)
        self.files[path] = None
        if not root:
            return None
        package_node = next(
            (node for node in root.named_children if node.type == "package_declaration"), None
        )
        package_match = _PACKAGE.search(package_node.text) if package_node else None
        package = package_match.group(1).decode() if package_match else ""
        info = _JavaFile(path, package, root)
        self.files[path] = info
        for node in root.named_children:
            if node.type != "import_declaration":
                continue
            match = _IMPORT.match(node.text.strip())
            if not match:
                continue
            is_static, qualified, star = match.groups()
            name = qualified.decode()
            if not is_static:
                if star:
                    continue
                alias = name.rsplit(".", 1)[-1]
                if alias in info.imports and info.imports[alias] != name:
                    info.imports[alias] = None
                else:
                    info.imports[alias] = name
                    info.import_nodes[alias] = node
                continue
            if star:
                info.static_stars.append(name)
                info.static_star_nodes[name] = node
            else:
                owner, member = name.rsplit(".", 1)
                info.static_imports.setdefault(member, []).append(owner)
                info.static_import_nodes.setdefault(member, []).append(node)
        definitions = java_definitions(root, path, self.project)
        info.definitions = definitions
        ambiguous = _ambiguous_method_names(root)
        for declaration in root.named_children:
            if declaration.type not in _OWNER_DECLARATIONS:
                continue
            owner = _name(declaration)
            if not owner:
                continue
            java_type = _JavaType(
                path,
                package,
                owner,
                declaration,
                {
                    symbol["name"]: (symbol, method)
                    for symbol, method in definitions
                    if symbol["owner"] == owner
                },
                ambiguous.get(owner, set()),
            )
            info.types.setdefault(owner, []).append(java_type)
        return info

    def resolve_type(self, source: _JavaFile, name: str):
        if not name or not re.fullmatch(r"[A-Za-z_$][\w$]*", name):
            return None
        local = source.types.get(name, [])
        if local:
            return local[0] if len(local) == 1 else None
        imported = source.imports.get(name)
        if name in source.imports and imported is None:
            return None
        qn = imported or ".".join(filter(None, [source.package, name]))
        paths = self.declaration_paths.get(qn, set())
        if len(paths) != 1:
            return None
        target = self.load(next(iter(paths)))
        if not target:
            return None
        candidates = target.types.get(name, [])
        if len(candidates) != 1:
            return None
        candidate = candidates[0]
        expected = ".".join(filter(None, [target.package, name]))
        return candidate if expected == qn else None

    def definitions(self):
        return [
            (symbol, node)
            for info in self.files.values()
            if info
            for symbol, node in info.definitions
        ]

    def edges(self):
        found = []
        index = 0
        while index < len(self.files):
            path = list(self.files)[index]
            index += 1
            info = self.files[path]
            if not info:
                continue
            found.extend(java_calls(info.root, info.definitions))
            found.extend(self._explicit_edges(info))
        unique = {}
        for caller, callee, line, details in found:
            key = (caller["qn"], callee["qn"], line, details["binding"])
            unique[key] = (caller, callee, line, details)
        return list(unique.values())

    def _explicit_edges(self, source: _JavaFile):
        by_id = {node.id: symbol for symbol, node in source.definitions}
        found = []
        for invocation in _walk(source.root):
            if invocation.type != "method_invocation":
                continue
            caller_node = invocation.parent
            uncertain_scope = False
            while caller_node and caller_node.type not in {
                "method_declaration",
                "constructor_declaration",
            }:
                if caller_node.type in {"lambda_expression", "lambda_body"}:
                    uncertain_scope = True
                caller_node = caller_node.parent
            caller = by_id.get(caller_node.id) if caller_node else None
            if not caller or uncertain_scope or "$Anonymous" in caller["owner"]:
                continue
            name_node = invocation.child_by_field_name("name")
            if not name_node:
                continue
            name = name_node.text.decode()
            object_node = invocation.child_by_field_name("object")
            if object_node and object_node.type != "this":
                resolved = self._receiver(source, caller_node, invocation, object_node)
                if not resolved:
                    continue
                java_type, binding, import_node = resolved
                target = self._member(source, caller, java_type, name, invocation)
                if not target:
                    continue
                symbol, method = target
                if binding == "java_type" and not _modifier(method, "static"):
                    continue
                details = {"binding": binding}
                if import_node:
                    details.update(
                        imported=_import_text(import_node),
                        import_line=import_node.start_point.row + 1,
                    )
            elif not object_node:
                resolved = self._static_import(source, caller, caller_node, name, invocation)
                if not resolved:
                    continue
                symbol, method, import_node = resolved
                details = {
                    "binding": "java_static_import",
                    "imported": _import_text(import_node),
                    "import_line": import_node.start_point.row + 1,
                }
            else:
                continue
            if _is_virtual_target(method, self._target_owner(symbol, method)):
                details["resolution"] = "lexical_candidate"
                details["dispatch"] = "virtual_candidate"
            details["call_byte_column"] = invocation.start_point.column + 1
            found.append((caller, symbol, invocation.start_point.row + 1, details))
        return found

    def _target_owner(self, symbol, method):
        info = self.files.get(symbol["path"])
        if info:
            candidates = info.types.get(symbol["owner"], [])
            if len(candidates) == 1:
                return candidates[0].node
        # 目标定义一定来自已加载文件；缺失 owner 时使用 conservatively virtual 的占位判断。
        return method

    def _receiver(self, source, caller, invocation, object_node):
        if object_node.type == "identifier":
            identifier = object_node.text.decode()
            variables = _visible_variables(caller, invocation, identifier)
            if variables:
                declaration = variables[-1]
                type_node = _variable_declaration_type(declaration)
                type_name = _type_name(type_node) if type_node else ""
                if _has_type_shadow(caller, invocation, type_name):
                    return None
                java_type = self.resolve_type(source, type_name)
                return (
                    (java_type, "java_typed_receiver", source.import_nodes.get(type_name))
                    if java_type
                    else None
                )
            if _has_inherited_or_field_shadow(caller) or _has_type_shadow(
                caller, invocation, identifier
            ):
                return None
            java_type = self.resolve_type(source, identifier)
            return (
                (java_type, "java_type", source.import_nodes.get(identifier))
                if java_type
                else None
            )
        if object_node.type == "object_creation_expression":
            created = object_node.child_by_field_name("type")
            type_name = _type_name(created) if created else ""
            if _has_type_shadow(caller, invocation, type_name):
                return None
            java_type = self.resolve_type(source, type_name)
            return (
                (java_type, "java_typed_receiver", source.import_nodes.get(type_name))
                if java_type
                else None
            )
        if object_node.type == "method_invocation":
            inner_object = object_node.child_by_field_name("object")
            inner_name = object_node.child_by_field_name("name")
            if not inner_object or inner_object.type != "identifier" or not inner_name:
                return None
            identifier = inner_object.text.decode()
            if (
                _visible_variables(caller, invocation, identifier)
                or _has_inherited_or_field_shadow(caller)
                or _has_type_shadow(caller, invocation, identifier)
            ):
                return None
            owner = self.resolve_type(source, identifier)
            if not owner:
                return None
            inner = self._member(source, caller, owner, inner_name.text.decode(), object_node)
            if not inner:
                return None
            symbol, method = inner
            if not _modifier(method, "static"):
                return None
            returned = method.child_by_field_name("type")
            type_name = _type_name(returned) if returned else ""
            target_info = self.files.get(symbol["path"])
            if not target_info:
                return None
            java_type = self.resolve_type(target_info, type_name)
            return (
                (java_type, "java_return_receiver", source.import_nodes.get(identifier))
                if java_type
                else None
            )
        return None

    def _member(self, source, caller, java_type, name, invocation):
        if name in java_type.ambiguous_methods:
            return None
        target = java_type.methods.get(name)
        if not target:
            return None
        symbol, method = target
        parameters = method.child_by_field_name("parameters")
        if parameters and any(
            child.type == "spread_parameter" for child in _walk(parameters)
        ):
            return None
        if _argument_count(invocation) != _parameter_count(method):
            return None
        if not _accessible(source, caller, java_type, method):
            return None
        return symbol, method

    def _static_import(self, source, caller, caller_node, name, invocation):
        owner_node = self._owner_declaration(caller_node)
        if not owner_node or _has_supertypes(owner_node):
            return None
        owner = _name(owner_node)
        owner_types = source.types.get(owner, [])
        if len(owner_types) != 1:
            return None
        if name in owner_types[0].methods or name in owner_types[0].ambiguous_methods:
            return None
        single = source.static_imports.get(name, [])
        if len(single) > 1:
            return None
        owners = single or source.static_stars
        import_nodes = (
            source.static_import_nodes.get(name, [])
            if single
            else [source.static_star_nodes[item] for item in owners]
        )
        candidates = []
        for index, imported_owner in enumerate(owners):
            imported_name = imported_owner.rsplit(".", 1)[-1]
            imported_info = self._load_imported_owner(imported_owner)
            if not imported_info:
                return None
            java_types = imported_info.types.get(imported_name, [])
            if len(java_types) != 1:
                return None
            target = self._member(source, caller, java_types[0], name, invocation)
            if target and _modifier(target[1], "static"):
                candidates.append((*target, import_nodes[index]))
        if single and not candidates:
            return None
        return candidates[0] if len(candidates) == 1 else None

    def _load_imported_owner(self, qualified):
        paths = self.declaration_paths.get(qualified, set())
        if len(paths) != 1:
            return None
        return self.load(next(iter(paths)))

    @staticmethod
    def _owner_declaration(caller_node):
        current = caller_node.parent
        while current and current.type not in _OWNER_DECLARATIONS:
            current = current.parent
        return current


def _import_text(node):
    return node.text.decode().strip().removeprefix("import").removesuffix(";").strip()


def _accessible(source, caller, java_type, method):
    same_package = source.package == java_type.package
    if not _modifier(java_type.node, "public") and not same_package:
        return False
    if _modifier(method, "private"):
        return source.path == java_type.path and caller["owner"] == java_type.name
    if java_type.node.type == "interface_declaration":
        return True
    return _modifier(method, "public") or same_package


def _has_type_shadow(caller, invocation, identifier):
    """嵌套或局部类型优先于 import；本节点不解析其成员时保守阻断。"""
    if not identifier:
        return False
    owner = caller.parent
    while owner:
        if owner.type in _OWNER_DECLARATIONS:
            body = owner.child_by_field_name("body")
            if body and any(
                child.type in _OWNER_DECLARATIONS and _name(child) == identifier
                for child in body.named_children
            ):
                return True
        owner = owner.parent
    body = caller.child_by_field_name("body")
    if not body:
        return False
    for declaration in _walk(body):
        if (
            declaration.type not in _OWNER_DECLARATIONS
            or _name(declaration) != identifier
            or declaration.start_byte >= invocation.start_byte
        ):
            continue
        scope = declaration.parent
        ancestor = invocation.parent
        while ancestor and ancestor != scope:
            ancestor = ancestor.parent
        if scope and ancestor == scope:
            return True
    return False


def _visible_variables(caller, invocation, identifier):
    found = []
    parameters = caller.child_by_field_name("parameters")
    if parameters:
        for parameter in _walk(parameters):
            if (
                parameter.type in {"formal_parameter", "spread_parameter"}
                and _name(parameter) == identifier
            ):
                found.append(parameter)
    body = caller.child_by_field_name("body")
    if body:
        for declaration in _walk(body):
            if (
                declaration.type
                not in {
                    "variable_declarator",
                    "catch_formal_parameter",
                    "enhanced_for_statement",
                }
                or _name(declaration) != identifier
            ):
                continue
            if declaration.start_byte >= invocation.start_byte:
                continue
            scope = (
                declaration
                if declaration.type == "enhanced_for_statement"
                else declaration.parent
            )
            while scope and scope.type not in {
                "block",
                "for_statement",
                "enhanced_for_statement",
                "catch_clause",
                "try_statement",
                "constructor_body",
            }:
                scope = scope.parent
            ancestor = invocation.parent
            while ancestor and ancestor != scope:
                ancestor = ancestor.parent
            if scope and ancestor == scope:
                found.append(declaration)
    if not found:
        owner = caller.parent
        while owner and owner.type not in _OWNER_DECLARATIONS:
            owner = owner.parent
        class_body = owner.child_by_field_name("body") if owner else None
        if class_body:
            for field_node in class_body.named_children:
                if field_node.type != "field_declaration":
                    continue
                for declaration in _walk(field_node):
                    if (
                        declaration.type == "variable_declarator"
                        and _name(declaration) == identifier
                    ):
                        found.append(declaration)
    return sorted(found, key=lambda node: node.start_byte)


def _variable_declaration_type(declaration):
    if declaration.type in {"formal_parameter", "spread_parameter"}:
        return declaration.child_by_field_name("type")
    current = declaration
    while current and current.type not in {
        "local_variable_declaration",
        "field_declaration",
        "enhanced_for_statement",
        "catch_formal_parameter",
    }:
        current = current.parent
    if current and current.type == "catch_formal_parameter":
        types = [
            child
            for child in _walk(current)
            if child.type in {"type_identifier", "scoped_type_identifier"}
        ]
        return types[0] if len(types) == 1 else None
    return current.child_by_field_name("type") if current else None


def _has_inherited_or_field_shadow(caller):
    # 已知变量已在 _visible_variables 处理；这里阻断未知继承字段遮蔽类型名。
    owner = caller.parent
    while owner and owner.type not in _OWNER_DECLARATIONS:
        owner = owner.parent
    return bool(owner and _has_supertypes(owner))


def java_project_calls(contents, parse, project, target, direction, depth):
    """建立有界项目级 Java 边，并返回边和本次实际解析出的全部定义。"""
    project_index = _JavaProject(contents, parse, project)
    project_index.load(target["path"])

    def load_callers(name):
        pattern = re.compile(rb"\b" + re.escape(name.encode()) + rb"\s*\(")
        for path in sorted(contents):
            if path.endswith(".java") and pattern.search(contents[path]):
                project_index.load(path)

    if direction != "outbound":
        load_callers(target["name"])
    edges = project_index.edges()
    if depth >= 2 and direction != "outbound":
        callers = {
            caller["name"]
            for caller, callee, _, _ in edges
            if callee["qn"] == target["qn"]
        }
        for name in sorted(callers):
            load_callers(name)
        edges = project_index.edges()
    return edges, project_index.definitions()


def _direct_anonymous_classes(declaration: Node):
    """Find anonymous class bodies lexically enclosed by one top-level class."""
    found = []

    def visit(node: Node):
        for child in node.named_children:
            if child.type == "lambda_expression":
                continue
            if child.type in {
                "class_declaration",
                "interface_declaration",
                "enum_declaration",
                "record_declaration",
                "annotation_type_declaration",
            }:
                continue
            if child.type == "class_body" and child.parent.type == "object_creation_expression":
                found.append(child)
                continue
            visit(child)

    body = declaration.child_by_field_name("body")
    if body:
        visit(body)
    return found


def _argument_count(invocation: Node) -> int:
    arguments = invocation.child_by_field_name("arguments")
    return len(arguments.named_children) if arguments else 0


def _parameter_count(method: Node) -> int:
    parameters = method.child_by_field_name("parameters")
    return len(parameters.named_children) if parameters else 0


def _anonymous_in_static_context(caller_node: Node) -> bool:
    creation = caller_node
    while creation and creation.type != "object_creation_expression":
        creation = creation.parent
    current = creation.parent if creation else None
    while current and current.type not in {"class_declaration", "interface_declaration"}:
        if current.type in {"method_declaration", "constructor_declaration"}:
            return _modifier(current, "static")
        if current.type == "field_declaration":
            return _modifier(current, "static")
        if current.type == "static_initializer":
            return True
        current = current.parent
    return False


def _ambiguous_method_names(root: Node):
    ambiguous = {}
    for declaration in root.named_children:
        if declaration.type not in _OWNER_DECLARATIONS:
            continue
        owner = _name(declaration)
        if not owner:
            continue
        body = declaration.child_by_field_name("body")
        if body:
            counts = Counter(_name(node) for node in _direct_methods(body))
            ambiguous[owner] = {name for name, count in counts.items() if count > 1}
        if declaration.type != "class_declaration":
            continue
        for ordinal, anonymous_body in enumerate(_direct_anonymous_classes(declaration), 1):
            counts = Counter(
                _name(node)
                for node in anonymous_body.named_children
                if node.type in {"method_declaration", "constructor_declaration"}
            )
            anon_owner = f"{owner}$Anonymous{ordinal}"
            ambiguous[anon_owner] = {name for name, count in counts.items() if count > 1}
    return ambiguous


def _anonymous_supertype_methods(root: Node):
    declarations = {
        _name(node): node
        for node in root.named_children
        if node.type in {"class_declaration", "interface_declaration"} and _name(node)
    }
    methods = {}
    for declaration in root.named_children:
        if declaration.type != "class_declaration":
            continue
        owner = _name(declaration)
        for ordinal, anonymous_body in enumerate(_direct_anonymous_classes(declaration), 1):
            creation = anonymous_body.parent
            created_type = creation.child_by_field_name("type")
            type_name = _type_name(created_type) if created_type else ""
            found = set()
            pending = [type_name]
            visited = set()
            while pending:
                current_name = pending.pop()
                if current_name in visited:
                    continue
                visited.add(current_name)
                supertype = declarations.get(current_name)
                if not supertype:
                    continue
                body = supertype.child_by_field_name("body")
                if body:
                    found.update(
                        _name(member)
                        for member in body.named_children
                        if member.type in {"method_declaration", "constructor_declaration"}
                    )
                parent_nodes = [
                    supertype.child_by_field_name(field_name)
                    for field_name in ("superclass", "interfaces")
                ]
                parent_nodes.extend(
                    child
                    for child in supertype.named_children
                    if child.type == "extends_interfaces"
                )
                for parents in parent_nodes:
                    if parents:
                        pending.extend(
                            name for name in _type_names(parents) if name not in visited
                        )
            methods[f"{owner}$Anonymous{ordinal}"] = found
    return methods


def _anonymous_supertype_resolution(root: Node):
    """Report whether each anonymous class's visible supertype chain is complete."""
    declarations = {
        _name(node): node
        for node in root.named_children
        if node.type in {"class_declaration", "interface_declaration"} and _name(node)
    }
    statuses = {}
    for declaration in root.named_children:
        if declaration.type != "class_declaration":
            continue
        owner = _name(declaration)
        for ordinal, anonymous_body in enumerate(_direct_anonymous_classes(declaration), 1):
            creation = anonymous_body.parent
            created_type = creation.child_by_field_name("type")
            type_name = _type_name(created_type) if created_type else ""
            pending = [type_name] if type_name else []
            visited = set()
            unknown = not bool(type_name)
            while pending:
                current_name = pending.pop()
                if current_name in visited:
                    continue
                visited.add(current_name)
                supertype = declarations.get(current_name)
                if not supertype:
                    unknown = True
                    continue
                parents = [
                    supertype.child_by_field_name(field_name)
                    for field_name in ("superclass", "interfaces")
                ]
                parents.extend(
                    child
                    for child in supertype.named_children
                    if child.type == "extends_interfaces"
                )
                for parent in parents:
                    if parent:
                        pending.extend(
                            name for name in _type_names(parent) if name not in visited
                        )
            statuses[f"{owner}$Anonymous{ordinal}"] = (
                "unknown" if unknown else "known"
            )
    return statuses


def _type_names(node: Node):
    return [
        _type_name(child)
        for child in _walk(node)
        if child.type in {"type_identifier", "scoped_type_identifier"}
    ]


def _type_name(node: Node) -> str:
    if node.type == "scoped_type_identifier":
        return node.text.decode().split(".")[-1]
    if node.type in {"type_identifier", "generic_type"}:
        identifiers = [
            child for child in _walk(node) if child.type == "type_identifier"
        ]
        return identifiers[0].text.decode() if identifiers else ""
    return ""


def _name(node: Node) -> str:
    name = node.child_by_field_name("name")
    return name.text.decode() if name else ""


def _direct_methods(body: Node):
    methods = []
    for child in body.named_children:
        if child.type in {"method_declaration", "constructor_declaration"}:
            methods.append(child)
        elif child.type == "enum_body_declarations":
            methods.extend(
                member
                for member in child.named_children
                if member.type in {"method_declaration", "constructor_declaration"}
            )
    return methods


def _has_supertypes(declaration: Node) -> bool:
    return any(
        declaration.child_by_field_name(field_name)
        for field_name in ("superclass", "interfaces")
    ) or any(
        child.type == "extends_interfaces" for child in declaration.named_children
    )


def _walk(root: Node):
    stack = [root]
    while stack:
        node = stack.pop()
        yield node
        stack.extend(reversed(node.named_children))


def _modifier(node: Node, modifier: str) -> bool:
    modifiers = next((child for child in node.named_children if child.type == "modifiers"), None)
    return bool(modifiers and re.search(rb"\b" + modifier.encode() + rb"\b", modifiers.text))


def _is_virtual_target(method: Node, owner: Node) -> bool:
    owner_is_final = owner.type == "record_declaration" or _modifier(owner, "final")
    if owner.type == "enum_declaration":
        body = owner.child_by_field_name("body")
        owner_is_final = bool(body) and not any(
            constant.child_by_field_name("body") is not None
            for constant in body.named_children
            if constant.type == "enum_constant"
        )
    return not owner_is_final and not any(
        _modifier(method, modifier) for modifier in ("private", "static", "final")
    )
